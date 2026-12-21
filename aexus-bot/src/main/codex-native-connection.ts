import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { APP_HOME, SOCKET_PATH } from '../shared/protocol'
import type { Store } from '../shared/types'
import { spawnEmployeeProcess } from './agent-process-isolation'
import { API_TOOL } from './api-tool'
import { codexControlCwd, openCodexExecutor } from './codex-executor'
import { createCodexLineHandler } from './codex-native-events'
import { exitListeners, sessions } from './codex-native-state'
import { nativeExecutionConfig, RemoteStartupError, type Args, type NativeConnection, type WaitingTurnState } from './codex-native-types'
import { gracefulTerminateChild } from './codex-process'
import { DISCUSSION_TOOL } from './discussion-tool'
import { DOCUMENTATION_TOOL } from './documentation-tool'
import { engineProcessEnvironment } from './engines/configuration'
import { acquireCodexStartup } from './engines/startup'
import { childEnv } from './exec'
import { nativeWorkerEnv } from './native-worker-env'
import { terminateTree } from './platform'
import { employeeInstructions } from './plugins/documents'
import { createJsonlRequestMap, protocolLines, safeWriteJsonLine } from './protocol-lines'
import { remoteAgentBin } from './remote-agent-access'
import { spawnRemoteAgent } from './remote-agent-process'
import { buildAccess, buildRunDirectory } from './build-api'
import { workCodexConfig } from './scope'
import { readStoreReadOnly } from './store'
import { closeWorkerProcesses } from './worker-processes'

const ISOLATED_CODEX_CONFIG = {
  'skills.include_instructions': false,
  'skills.bundled.enabled': false,
  'include_apps_instructions': false,
  'memories.use_memories': false,
  'memories.generate_memories': false,
  'features.memories': false,
  'features.chronicle': false,
  'features.plugins': false,
  'features.apps': false,
  'features.hooks': false,
  'features.multi_agent': false,
}

export async function connect(binary: string, initial: Args): Promise<NativeConnection> {
  initial.signal.throwIfAborted()
  const profile = initial.employeeId
    ? readStoreReadOnly().sessions.find((card) => card.id === initial.employeeId)?.nativeConfigRoot
    : undefined
  const releaseStartup = await acquireCodexStartup(initial.nativeRemote, profile, initial.signal)
  try {
    let args = initial
    let threadId = initial.resumeId ?? ''
    let turnId = ''
    let loaded = false
    let working = false
    let inRun = false
    let intentionalClose = false
    let stderr = ''
    let dead = false
    let compact = false
    let loadedInstructions = ''
    let loadedPolicy = ''
    let loadedPhase = 'work'
    let configuredModel = initial.nativeWorker ? undefined : initial.model
    let restoreEnvironments:
      | Array<{ environmentId: string; cwd: string; runtimeWorkspaceRoots: string[] }>
      | undefined
    let waiting: WaitingTurnState | undefined
    let closing: Promise<void> | undefined
    let executor: Awaited<ReturnType<typeof openCodexExecutor>> | undefined
    let executorClosed = false
    let spawnedChild: ChildProcessWithoutNullStreams | undefined
    let ended: Promise<unknown> | undefined
    let lines: ReturnType<typeof protocolLines> | undefined
    let requests: ReturnType<typeof createJsonlRequestMap> | undefined
    const lifetime = new AbortController()
    const incoming = new Map<string | number, AbortController>()

    const receipt = () => {
      if (!waiting?.acceptedTurnId) return
      const activeTurnId = waiting.acceptedTurnId
      if (!waiting.delivered) {
        waiting.delivered = true
        args.onEvent({ kind: 'input-receipt', stage: 'delivered', turnId: activeTurnId })
      }
      if (!waiting.read && waiting.processing.has(activeTurnId)) {
        waiting.read = true
        args.onEvent({ kind: 'input-receipt', stage: 'read', turnId: activeTurnId })
      }
    }

    const fail = (error: Error) => {
      requests?.failAll(error)
      waiting?.reject(error)
    }

    const closeExecutor = async () => {
      if (!executor || executorClosed) return
      executorClosed = true
      await executor.close()
    }

    const closeInternal = (explicit: boolean) => {
      if (explicit) intentionalClose = true
      return (closing ??= (async () => {
        dead = true
        lifetime.abort()
        const activeIncoming = [...incoming.values()]
        incoming.clear()
        for (const c of activeIncoming) c.abort()
        if (explicit) {
          const reason =
            initial.signal.aborted && initial.signal.reason instanceof Error
              ? initial.signal.reason
              : args.signal.aborted && args.signal.reason instanceof Error
                ? args.signal.reason
                : new Error('Codex connection closed')
          fail(reason)
        }
        try {
          if (spawnedChild) {
            const activeChild = spawnedChild
            const activeEnded = ended ?? Promise.resolve()
            const finish = async () => {
              try {
                await gracefulTerminateChild(activeChild, activeEnded, 2000)
              } finally {
                lines?.close()
              }
            }
            // Native Workers already enforce their owned tree in closeEntry. Employee
            // sessions need the same ownership capture before a parent can exit.
            if (initial.nativeWorker) await finish()
            else await closeWorkerProcesses([activeChild], finish)
          } else {
            lines?.close()
          }
        } finally {
          lines?.close()
          requests?.clearTimers()
          await closeExecutor()
        }
      })())
    }

    const close = () => closeInternal(true)
    const localControl = !!args.employeeId && !args.remote
    const abortStartup = () => {
      void close().catch(() => {})
    }
    initial.signal.addEventListener('abort', abortStartup, { once: true })
    let nativeConfig: Record<string, any>
    let child!: ChildProcessWithoutNullStreams
    let call!: (method: string, params: unknown) => Promise<any>
    try {
      initial.signal.throwIfAborted()
      executor =
        args.remote && !args.nativeRemote
          ? await openCodexExecutor({ ...args.remote, cliBin: remoteAgentBin(args.employeeId) })
          : undefined
      initial.signal.throwIfAborted()
      // Register both profiles up front so permission changes can reuse the native connection.
      const sockets = [SOCKET_PATH]
      // Include the run directory for windows opened after app-server starts.
      if (localControl && args.buildApiGranted) sockets.push(buildRunDirectory(), ...buildAccess().sockets)
      const controlFlags = localControl ? ['readonly', 'workspace'].flatMap(name => {
        const profile = 'permissions.aexus-bot-' + name
        return [
          '-c', profile + '.extends=":' + (name === 'readonly' ? 'read-only' : 'workspace') + '"',
          '-c', profile + '.network.enabled=true',
          '-c', profile + '.network.unix_sockets={' + sockets.map(socket => JSON.stringify(socket) + '="allow"').join(',') + '}',
        ]
      }) : []
      const flags = [
        // Codex requires a default for named profiles. workCodexConfig supplies its own when active.
        ...(localControl && (!args.workRoot || args.sandbox === 'danger-full-access')
          ? ['-c', 'default_permissions=":read-only"'] : []),
        ...controlFlags,
        ...(!args.nativeWorker && args.model ? ['-c', `model=${JSON.stringify(args.model)}`] : []),
        ...(!args.nativeWorker && args.effort
          ? ['-c', `model_reasoning_effort=${JSON.stringify(args.effort)}`]
          : []),
        ...(!args.nativeWorker
          ? ['-c', `service_tier=${JSON.stringify(args.serviceTier ?? 'default')}`, '-c', 'features.fast_mode=true']
          : []),
      ]
      const environment = {
        ...engineProcessEnvironment('codex', childEnv(args.cwd, args.workRoot)),
        ...(executor ? { CODEX_EXEC_SERVER_URL: executor.url } : {}),
      }
      child = args.nativeRemote
        ? spawnRemoteAgent(
            args.nativeRemote,
            'codex',
            [...flags, ...(!args.nativeWorker ? ['--disable', 'multi_agent'] : []), 'app-server', '--listen', 'stdio://'],
            undefined,
            args.employeeId,
          )
        : spawnEmployeeProcess(
            args.employeeId,
            binary,
            [
              ...(args.remote
                ? nativeExecutionConfig()
                : args.workRoot
                  ? workCodexConfig(args.cwd, args.permissionRoot ?? args.workRoot, localControl ? sockets : undefined, args.sandbox !== 'danger-full-access')
                  : []),
              ...flags,
              ...(!args.nativeWorker ? ['--disable', 'multi_agent'] : []),
              'app-server',
            ],
            {
              detached: process.platform !== 'win32',
              windowsHide: true,
              cwd: args.remote ? APP_HOME : args.cwd,
              env: args.nativeWorker ? nativeWorkerEnv(environment) : environment,
            },
          )
      spawnedChild = child
      ended = once(child, 'close').catch(() => {})
      args.onProcess?.(child)
      initial.signal.throwIfAborted()

      const activeLines = protocolLines(child.stdout)
      lines = activeLines
      const activeRequests = createJsonlRequestMap({
        stream: child.stdin,
        isDead: () => dead,
        closedMessage: 'Codex connection closed',
        formatTimeout: (method) => `${method} timed out`,
        defaultTimeoutMs: 30000,
      })
      requests = activeRequests
      call = (method: string, params: unknown) => activeRequests.call(method, params)

      child.stderr.on('data', (data) => {
        stderr = (stderr + data).slice(-4000)
        console.error('[codex]', String(data).trim())
      })
      child.on('error', (error) => {
        dead = true
        fail(error)
      })
      child.stdin.on('error', fail)

      activeLines.on('error', (error: Error) => {
        dead = true
        fail(error)
        if (!closing) void closeInternal(false).catch(() => {})
      })

      child.on('close', () => {
        const background = working && !waiting && !closing
        const unexpectedIdleExit = !inRun && !intentionalClose
        const exitReason = executor?.error() || stderr.trim() || 'Codex native process exited unexpectedly'
        dead = true
        working = false
        turnId = ''
        if (initial.connectionId && sessions.get(initial.connectionId)?.pid() === child.pid) {
          sessions.delete(initial.connectionId)
        }
        if (background) args.onEvent({ kind: 'background-turn', busy: false })
        fail(new Error(executor?.error() || stderr.trim() || 'Working process stopped'))
        if (!closing) void closeInternal(false).catch(() => {})
        if (unexpectedIdleExit && initial.connectionId) {
          exitListeners.get(initial.connectionId)?.(exitReason)
        }
      })

      activeLines.on(
        'line',
        createCodexLineHandler({
          getArgs: () => args,
          getWaiting: () => waiting,
          receipt,
          getThreadId: () => threadId,
          setThreadId: (next) => { threadId = next },
          getTurnId: () => turnId,
          setTurnId: (next) => { turnId = next },
          setLoaded: (next) => { loaded = next },
          setWorking: (next) => { working = next },
          getCompact: () => compact,
          incoming,
          lifetime,
          child,
          requests: activeRequests,
        }),
      )

      await call('initialize', {
        clientInfo: { name: 'aexus_bot', version: '1' },
        capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: true },
      })
      safeWriteJsonLine(child.stdin, { method: 'initialized' })
      releaseStartup()
      nativeConfig =
        (
          await call('config/read', {
            includeLayers: false,
            cwd: initial.nativeRemote ? initial.cwd : codexControlCwd(initial.cwd, initial.remote),
          })
        ).config ?? {}
      if (!configuredModel) {
        configuredModel = nativeConfig.model
        if (!configuredModel) {
          const catalog = await call('model/list', { limit: 100 })
          const model = (catalog.data ?? []).find((item: any) => item.isDefault) ?? catalog.data?.[0]
          configuredModel = model?.model ?? model?.id
        }
      }
      if (!configuredModel) {
        throw Error('Codex 未返回可用默认模型；请在引擎设置中选择账户可用的模型')
      }
    } catch (error) {
      await close()
      await closeExecutor()
      throw error
    } finally {
      initial.signal.removeEventListener('abort', abortStartup)
    }

    return {
      close,
      call,
      pid: () => child.pid,
      threadId: () => threadId,
      turnId: () => turnId,
      alive: () =>
        !dead && child.exitCode == null && child.signalCode == null && (!executor || executor.connected()),
      busy: () => working,
      async run(next: Args, onTurnReady?: () => void) {
        inRun = true
        args = next
        const runSignal = next.signal
        turnId = ''
        let killTimer: NodeJS.Timeout | undefined
        let effectivePrompt = args.prompt
        let clearFallback: (() => void) | undefined
        const abort = () => {
          if (threadId && turnId) {
            void call('turn/interrupt', { threadId, turnId }).catch(() => {})
          } else {
            terminateTree(child, false)
          }
          if (!killTimer) {
            killTimer = setTimeout(() => {
              if (runSignal.aborted && !closing) void close().catch(() => {})
            }, 2000)
            killTimer.unref?.()
          }
        }
        runSignal.addEventListener('abort', abort, { once: true })
        try {
          runSignal.throwIfAborted()
          if (args.remote && !args.nativeRemote) {
            try {
              await call('environment/info', { environmentId: 'remote' })
            } catch (error) {
              if (intentionalClose) throw error
              throw new RemoteStartupError(error instanceof Error ? error.message : String(error))
            }
          }
          const environments =
            args.remote && !args.nativeRemote
              ? [
                  {
                    environmentId: 'remote',
                    cwd: args.remote.directory,
                    runtimeWorkspaceRoots: [args.remote.directory],
                  },
                ]
              : undefined
          const controlCwd = args.nativeRemote ? args.cwd : codexControlCwd(args.cwd, args.remote)
          const windows = args.remote?.os === 'windows'
          const sandbox =
            args.remote && (windows || (args.remoteAdmin && !args.planMode))
              ? 'danger-full-access'
              : args.sandbox
          const permissionProfile =
            args.workRoot && args.sandbox !== 'danger-full-access'
              ? 'aexus-bot-work'
              : localControl && args.sandbox === 'read-only'
                ? 'aexus-bot-readonly'
                : localControl && args.buildApiGranted && args.sandbox === 'workspace-write'
                  ? 'aexus-bot-workspace'
                  : undefined
          const policy = permissionProfile
            ? { permissions: permissionProfile }
            : {
                sandboxPolicy: {
                  type:
                    sandbox === 'workspace-write'
                      ? 'workspaceWrite'
                      : sandbox === 'read-only'
                        ? 'readOnly'
                        : 'dangerFullAccess',
                  ...(sandbox === 'workspace-write'
                    ? {
                        writableRoots: [controlCwd],
                        networkAccess: true,
                        excludeTmpdirEnvVar: true,
                        excludeSlashTmp: true,
                      }
                    : {}),
                },
              }
          const store = readStoreReadOnly()
          const saved = args.employeeId
            ? store.sessions.find((card) => card.id === args.employeeId)
            : undefined
          const bootstrap = saved ? employeeInstructions(saved, store as Store) : undefined
          const phase = args.acknowledging ? 'acknowledgment' : args.initializing ? 'initialization' : 'work'
          const reading = phase !== 'work'
          if (
            loaded &&
            (phase !== loadedPhase ||
              (bootstrap ?? '') !== loadedInstructions ||
              (permissionProfile ?? sandbox) !== loadedPolicy)
          ) {
            // Reloading an actor can release its background terminals. Never terminate
            // employee work just to switch the reading-stage tool catalog.
            const terminals = await call('thread/backgroundTerminals/list', { threadId, limit: 1 })
            if (!Array.isArray(terminals.data)) {
              throw Error('This Codex runtime cannot verify background terminal safety')
            }
            if (terminals.data.length) {
              throw Error(
                'Finish or stop the existing Codex background terminals before initialization or shared-message reading; no terminal was stopped.',
              )
            }
            if (reading && !restoreEnvironments) {
              const original = (await call('thread/read', { threadId, includeTurns: false })).thread
                ?.environments
              if (!Array.isArray(original)) {
                throw Error('This Codex runtime cannot isolate reading from workspace tools')
              }
              restoreEnvironments = original
            }
            await call('thread/unsubscribe', { threadId })
            loaded = false
          }
          if (!loaded) {
            const options: { config?: Record<string, unknown>; [key: string]: unknown } = {
              cwd: controlCwd,
              ...(bootstrap ? { developerInstructions: bootstrap } : {}),
              model: args.model || configuredModel,
              approvalPolicy: args.approvalPolicy ?? 'never',
              serviceTier: args.serviceTier ?? null,
              ...(permissionProfile ? { permissions: permissionProfile } : { sandbox }),
              ...(args.remote && !args.nativeRemote ? { config: { ...ISOLATED_CODEX_CONFIG } } : {}),
            }
            if (reading) {
              if (args.initializing && !args.discussionUrl) {
                throw Error('The initialization documentation tool is unavailable')
              }
              options.config = {
                ...options.config,
                ...ISOLATED_CODEX_CONFIG,
                'features.multi_agent_v2': false,
                'agents.enabled': false,
                'agents.max_depth': 0,
                ...Object.fromEntries(
                  Object.keys(nativeConfig.mcp_servers ?? {}).map((name) => [`mcp_servers.${name}.enabled`, false]),
                ),
              }
            }
            if (args.discussionUrl) {
              const names =
                phase === 'acknowledgment'
                  ? []
                  : phase === 'initialization'
                    ? [DOCUMENTATION_TOOL.name]
                    : [DOCUMENTATION_TOOL.name, API_TOOL.name, DISCUSSION_TOOL.name]
              options.config = {
                ...options.config,
                'mcp_servers.aexus_bot': {
                  enabled: names.length > 0,
                  url: args.discussionUrl,
                  enabled_tools: names,
                  tools: Object.fromEntries(names.map((name) => [name, { approval_mode: 'approve' }])),
                },
              }
            }
            // Employee clones must own their history so removing one employee cannot invalidate another.
            const resumeId = threadId || args.resumeId
            let started: any
            if (resumeId) {
              try {
                started = await call('thread/resume', { threadId: resumeId, ...options })
              } catch (resumeError) {
                if (!reading && args.employeeId) {
                  const employeeCtx = await import('./employee-context')
                  if (employeeCtx.activateClonedContextFallback(args.employeeId)) {
                    threadId = ''
                    const fallbackPrompt = employeeCtx.prepareInlineClonedContextFallback(args.employeeId)
                    if (fallbackPrompt) {
                      effectivePrompt = effectivePrompt
                        ? `${fallbackPrompt}\n\n${effectivePrompt}`
                        : fallbackPrompt
                      const cardId = args.employeeId
                      clearFallback = () => employeeCtx.clearInlineClonedContextFallback(cardId)
                    }
                    started = await call('thread/start', { ...options, environments, historyMode: 'legacy' })
                  } else throw resumeError
                } else throw resumeError
              }
            } else {
              started = await call('thread/start', { ...options, environments, historyMode: 'legacy' })
            }
            threadId = started.thread.id
            loaded = true
            loadedInstructions = bootstrap ?? ''
            loadedPolicy = permissionProfile ?? sandbox
            loadedPhase = phase
            args.onEvent({ kind: 'thread', threadId })
          }
          if (reading && !restoreEnvironments) {
            const original = (await call('thread/read', { threadId, includeTurns: false })).thread?.environments
            if (!Array.isArray(original)) {
              throw Error('This Codex runtime cannot isolate reading from workspace tools')
            }
            restoreEnvironments = original
          }
          const turnEnvironments = reading ? [] : (restoreEnvironments ?? environments)
          const settings = {
            threadId,
            cwd: controlCwd,
            model: args.model || configuredModel,
            effort: args.effort ?? null,
            serviceTier: args.serviceTier ?? null,
            approvalPolicy: args.approvalPolicy ?? 'never',
            collaborationMode: {
              mode: args.planMode ? 'plan' : 'default',
              settings: {
                model: args.model || configuredModel,
                reasoning_effort: args.effort ?? null,
                developer_instructions: null,
              },
            },
            ...policy,
          }
          await call('thread/settings/update', settings)
          args.signal.throwIfAborted()
          const action = args.prompt.match(/^\/(compact|review)(?:\s+([\s\S]*))?$/)
          compact = action?.[1] === 'compact'
          if (restoreEnvironments && !reading && action) {
            throw Error(
              'Send a regular message to restore the workspace before using /review or /compact after an acknowledgment.',
            )
          }
          const target = action?.[2]?.startsWith('--base ')
            ? { type: 'baseBranch', branch: action[2].slice(7).trim() }
            : action?.[2]?.startsWith('--commit ')
              ? { type: 'commit', sha: action[2].slice(9).trim(), title: null }
              : action?.[2]
                ? { type: 'custom', instructions: action[2] }
                : { type: 'uncommittedChanges' }
          await new Promise<void>((resolve, reject) => {
            const current: WaitingTurnState = {
              resolve,
              reject,
              processing: new Set<string>(),
              onTurnReady: !reading && !compact ? onTurnReady : undefined,
            }
            waiting = current
            working = true
            const operation = compact
              ? call('thread/compact/start', { threadId })
              : action?.[1] === 'review'
                ? call('review/start', { threadId, delivery: 'inline', target })
                : call('turn/start', {
                    ...settings,
                    environments: turnEnvironments,
                    input: [
                      ...(effectivePrompt ? [{ type: 'text', text: effectivePrompt }] : []),
                      ...(args.images ?? []).map((image) => ({
                        type: 'image',
                        url: `data:${image.mimeType};base64,${image.data}`,
                      })),
                    ],
                  })
            void operation.then((result) => {
              if (result.turn) {
                turnId = result.turn.id
                if (waiting === current) {
                  current.turnId = turnId
                  current.acceptedTurnId = turnId
                  if (!reading && !action) restoreEnvironments = undefined
                  receipt()
                  current.onTurnReady?.()
                }
              }
              if (runSignal.aborted) abort()
            }, reject)
          })
        } catch (error) {
          clearFallback?.()
          working = false
          throw error
        } finally {
          inRun = false
          clearTimeout(killTimer)
          killTimer = undefined
          turnId = ''
          working = false
          waiting = undefined
          runSignal.removeEventListener('abort', abort)
        }
      },
    }
  } finally {
    releaseStartup()
  }
}
