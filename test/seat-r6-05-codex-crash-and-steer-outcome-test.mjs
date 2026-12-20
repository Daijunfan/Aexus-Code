// Round 6 Seat 05 regression suite:
// - R6-ENG-01: Crashed Codex background turn (`ev.kind === 'background-turn', busy: false` when
//   `!isClosing() && !hasNativeCodexSession(sessionId)`) must NOT emit `'session:turn-end'` before
//   `host.onEnded`, ensuring active `currentTask.chat` and `steeredChats` deliveries transition to
//   retryable `'interrupted'` (never falsely locked into `'completed'`). Healthy background turns
//   continue emitting `'session:turn-end'` and draining queued turns normally.
// - R6-ENG-05: Clean idle `'session:end'` after a failed turn (`session:result { success: false }`
//   followed by `session:turn-end` clearing `currentTask`) must clear `state.lastFailedSteeredChats`
//   WITHOUT overwriting `'failed'` steered group deliveries to `'interrupted'`, while mid-turn /
//   active crashes still transition `lastFailedSteeredChats` to `'interrupted'`.
// Runs strictly inside isolated temporary AEXUS_BOT_HOME with deterministic fixtures (0 paid calls, 0 visible windows).

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { nativeFixtureEnvironment } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r6-05-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const control = path.join(temp, 'fixture-control')
const homeDir = path.join(temp, 'home')
const sharedDir = path.join(temp, 'shared')
const projectsDir = path.join(temp, 'projects')
const empWorkspacesDir = path.join(temp, 'employee-workspaces')
const workDir = path.join(temp, 'work')
for (const dir of [control, homeDir, sharedDir, projectsDir, empWorkspacesDir, workDir]) {
  fs.mkdirSync(dir, { recursive: true })
}
fs.writeFileSync(path.join(control, 'release-all'), '1')

// Deterministic Codex protocol fixture supporting real unsolicited background turns
// (`turn/started` when `waiting === undefined`), normal background completion, and unexpected crash exit.
const customCodexBin = path.join(temp, 'fixture-codex-r6-05.cjs')
fs.writeFileSync(
  customCodexBin,
  `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const rl = require('node:readline').createInterface({ input: process.stdin })

const control = process.env.AC_INIT_FIXTURE
if (!control) throw new Error('AC_INIT_FIXTURE is required')
const employee = process.env.AEXUS_BOT_EMPLOYEE || 'catalog'
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const event = (method, params) => send({ method, params })

let thread = ''
let cwd = process.cwd()
let turn = ''
let activeTurn = false
let discussionUrl
let enabledTools = []
let environments = []

const file = (suffix) => path.join(control, employee + suffix)

// Write PID file once a thread starts so tests can inspect or signal the live process deterministically
const recordPid = () => {
  if (employee && employee !== 'catalog') {
    fs.writeFileSync(file('.pid'), String(process.pid))
  }
}

async function nativeTool(name, input, callId = 'fixture-tool-' + crypto.randomUUID()) {
  if (!discussionUrl || !enabledTools.includes(name)) throw new Error('Fixture received no enabled native ' + name)
  const mcp = async (method, params, id) => {
    const response = await fetch(discussionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    if (!response.ok) throw new Error('Company MCP transport failed: ' + response.status)
    return response.json()
  }
  const list = await mcp('tools/list', {}, callId + '-list')
  if (!list.result?.tools?.some((t) => t.name === name)) throw new Error('Tool not exposed by MCP: ' + name)
  event('item/started', { threadId: thread, turnId: turn, item: { id: callId, type: 'mcpToolCall', tool: name, arguments: input } })
  const result = await mcp('tools/call', { name, arguments: input }, callId)
  event('item/completed', {
    threadId: thread,
    turnId: turn,
    item: {
      id: callId,
      type: 'mcpToolCall',
      tool: name,
      result,
      status: result.error || result.result?.isError ? 'failed' : 'completed',
    },
  })
  return result
}

// Poll for background-turn triggers while idle between foreground turns
const bgWatcher = setInterval(() => {
  if (!thread) return
  if (!activeTurn && fs.existsSync(file('.start-bg'))) {
    fs.rmSync(file('.start-bg'), { force: true })
    turn = 'bg-turn-' + crypto.randomUUID()
    activeTurn = true
    event('turn/started', { threadId: thread, turn: { id: turn } })
    fs.writeFileSync(file('.bg-active'), turn)
    return
  }
  if (activeTurn && fs.existsSync(file('.crash-bg'))) {
    fs.rmSync(file('.crash-bg'), { force: true })
    fs.rmSync(file('.bg-active'), { force: true })
    process.exit(137)
  }
  if (activeTurn && fs.existsSync(file('.complete-bg'))) {
    fs.rmSync(file('.complete-bg'), { force: true })
    const doneTurn = turn
    activeTurn = false
    turn = ''
    fs.rmSync(file('.bg-active'), { force: true })
    event('item/completed', {
      threadId: thread,
      turnId: doneTurn,
      item: { id: 'bg-answer', type: 'agentMessage', text: 'Background turn completed cleanly.' },
    })
    event('turn/completed', { threadId: thread, turn: { id: doneTurn, status: 'completed' } })
  }
}, 20)
bgWatcher.unref?.()

rl.on('line', (line) => {
  const request = JSON.parse(line)
  const p = request.params || {}
  const result = (value) => send({ id: request.id, result: value })
  if (request.id === undefined || !request.method) return
  switch (request.method) {
    case 'initialize':
      return result({ userAgent: 'r6-05-codex-fixture' })
    case 'config/read':
      return result({ config: {} })
    case 'skills/list':
      return result({ data: [{ skills: [] }] })
    case 'mcpServerStatus/list':
      return result({ data: [] })
    case 'account/read':
      return result({ account: { type: 'apiKey' }, requiresOpenaiAuth: false })
    case 'account/rateLimits/read':
      return result({ rateLimits: { primary: { usedPercent: 5 } } })
    case 'thread/name/set':
      return result({})
    case 'model/list':
      return result({
        data: [
          {
            id: 'gpt-6-luna',
            model: 'gpt-6-luna',
            displayName: 'Fixture Luna',
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
            defaultReasoningEffort: 'low',
          },
        ],
        nextCursor: null,
      })
    case 'thread/fork':
      return result({ thread: { id: crypto.randomUUID(), turns: [] } })
    case 'thread/start':
    case 'thread/resume':
      thread = p.threadId || crypto.randomUUID()
      cwd = p.cwd || cwd
      discussionUrl = p.config?.['mcp_servers.aexus_bot']?.url
      enabledTools = p.config?.['mcp_servers.aexus_bot']?.enabled_tools ?? []
      environments = p.environments ?? [{ environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd] }]
      recordPid()
      return result({ thread: { id: thread, turns: [] } })
    case 'thread/backgroundTerminals/list':
      return result({ data: [], nextCursor: null })
    case 'thread/unsubscribe':
      return result({})
    case 'thread/read':
      if (thread && p.threadId === thread && p.includeTurns === false) {
        return result({ thread: { id: thread, cwd, environments, turns: [] } })
      }
      return send({ id: request.id, error: { code: -32000, message: 'thread not found' } })
    case 'turn/steer':
      if (!activeTurn) {
        return send({ id: request.id, error: { code: -32000, message: 'no active turn' } })
      }
      return result({ turnId: turn })
    case 'turn/start': {
      turn = crypto.randomUUID()
      activeTurn = true
      if (p.environments !== undefined) environments = p.environments
      const text = (p.input || []).map((x) => x.text || '').join('')
      const hidden = text.includes('[Aexus initialization]')
      const ack = /^\\[Aexus (group|channel) acknowledgment\\]\\n/.test(text)
      result({ turn: { id: turn, status: 'inProgress' } })
      event('turn/started', { threadId: thread, turn: { id: turn } })
      ;(async () => {
        try {
          if (hidden) {
            for (const operation of ['identity', 'index']) {
              const reply = await nativeTool('aexus_bot_documentation', { operation })
              if (reply.error || reply.result?.isError) {
                throw new Error(reply.error?.message ?? 'Documentation tool failed')
              }
            }
          }
          while (!hidden && !ack && fs.existsSync(file('.hold-user'))) {
            await new Promise((r) => setTimeout(r, 20))
          }
          const doneTurn = turn
          activeTurn = false
          event('item/completed', {
            threadId: thread,
            turnId: doneTurn,
            item: { id: 'answer', type: 'agentMessage', text: hidden ? 'OK' : ack ? 'Acknowledged.' : 'Foreground complete.' },
          })
          event('turn/completed', { threadId: thread, turn: { id: doneTurn, status: 'completed' } })
        } catch (err) {
          const failedTurn = turn
          activeTurn = false
          event('turn/completed', {
            threadId: thread,
            turn: { id: failedTurn, status: 'failed', error: { message: err.message } },
          })
        }
      })()
      return
    }
    case 'turn/interrupt': {
      const interruptedTurn = turn
      activeTurn = false
      result({})
      return event('turn/completed', { threadId: thread, turn: { id: interruptedTurn, status: 'interrupted' } })
    }
    default:
      return result({})
  }
})

process.on('SIGTERM', () => {
  clearInterval(bgWatcher)
  process.exit(0)
})
rl.on('close', () => {
  clearInterval(bgWatcher)
  process.exit(0)
})
`,
  { mode: 0o755 },
)

// Deterministic Claude SDK mock supporting steered turns, controlled execution failure,
// and clean idle EOF (`normalEnd = true` -> `claude-runtime.ts` emitting `'session:end'`).
const mockClaudeSdkPath = path.join(temp, 'mock-claude-sdk-r6-05.mjs')
fs.writeFileSync(
  mockClaudeSdkPath,
  `import { randomUUID } from 'node:crypto'

const controllers = new Map()
export function getEmployeeController(empId) {
  let ctrl = controllers.get(empId)
  if (!ctrl) {
    ctrl = {
      holdWork: false,
      failWorkError: null,
      autoConfirmSteer: false,
      activeGate: null,
      armCleanIdleEnd: false,
      triggerCleanIdleEnd: null,
    }
    controllers.set(empId, ctrl)
  }
  return ctrl
}

export function tool(name, description, schema, handler) {
  return { name, description, schema, handler }
}
export function createSdkMcpServer({ name, tools }) {
  return { name, tools }
}
export async function forkSession() {
  return { sessionId: randomUUID() }
}
export async function deleteSession() {}

export function query(params) {
  const { prompt, options } = params
  const empId = options?.env?.AEXUS_BOT_EMPLOYEE ?? 'unknown'
  const ctrl = getEmployeeController(empId)

  let closed = false
  let interrupted = false
  const sessionId = options?.resume || ('claude_sess_' + randomUUID().slice(0, 8))
  const iter = prompt[Symbol.asyncIterator]()

  const callDocTool = async (operation) => {
    const registered = options?.mcpServers?.aexus_bot?.tools?.find((t) => t.name === 'aexus_bot_documentation')
    if (!registered) return
    await registered.handler(
      { operation },
      { requestId: 'init-' + operation + '-' + randomUUID(), signal: new AbortController().signal },
    )
  }

  const gen = (async function* () {
    yield { type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-4-6', slash_commands: [] }
    while (!closed) {
      let nextPromise
      if (ctrl.armCleanIdleEnd) {
        let resolveCleanEnd
        ctrl.triggerCleanIdleEnd = () => {
          resolveCleanEnd?.({ value: undefined, done: true })
        }
        nextPromise = Promise.race([
          iter.next(),
          new Promise((res) => {
            resolveCleanEnd = res
          }),
        ])
      } else {
        nextPromise = iter.next()
      }
      const next = await nextPromise
      ctrl.triggerCleanIdleEnd = null
      if (next.done || closed) return
      interrupted = false

      const input = next.value
      const uuid = input.uuid
      const text =
        typeof input.message?.content === 'string'
          ? input.message.content
          : (input.message?.content ?? [])
              .filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join('')
      const isInit = text.includes('[Aexus initialization]')
      const isAck = /^\\[Aexus (group|channel) acknowledgment\\]\\n/.test(text)

      if (isInit) {
        await callDocTool('identity')
        await callDocTool('index')
        yield {
          type: 'assistant',
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {}),
          message: { content: [{ type: 'text', text: 'OK' }] },
        }
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          errors: [],
          session_id: sessionId,
          ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {}),
          usage: { input_tokens: 1, output_tokens: 1 },
          total_cost_usd: 0,
        }
        continue
      }

      if (isAck) {
        yield {
          type: 'assistant',
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {}),
          message: { content: [{ type: 'text', text: 'ACK_DONE' }] },
        }
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          errors: [],
          session_id: sessionId,
          ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {}),
          usage: { input_tokens: 1, output_tokens: 1 },
          total_cost_usd: 0,
        }
        continue
      }

      const consumedUuids = uuid ? [uuid] : []
      yield {
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: sessionId,
        parent_tool_use_id: null,
        ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [...consumedUuids] } : {}),
        event: { type: 'message_start', message: { id: randomUUID(), role: 'assistant', content: [] } },
      }

      if (ctrl.holdWork && !interrupted && !closed) {
        let releaseGate
        const gatePromise = new Promise((r) => {
          releaseGate = r
        })
        const echoedFrames = []
        let wakeLoop
        let pumping = true

        if (ctrl.autoConfirmSteer) {
          ;(async () => {
            while (pumping && !closed && !interrupted) {
              const raced = await Promise.race([
                gatePromise.then(() => ({ kind: 'gate' })),
                iter.next().then((res) => ({ kind: 'item', res })),
              ])
              if (raced.kind === 'gate' || closed || raced.res.done) break
              const steered = raced.res.value
              if (steered.uuid) consumedUuids.push(steered.uuid)
              echoedFrames.push({
                type: 'assistant',
                uuid: randomUUID(),
                session_id: sessionId,
                parent_tool_use_id: null,
                user_message_uuid: steered.uuid,
                user_message_uuids: [...consumedUuids],
                message: { content: [{ type: 'text', text: 'Confirmed steer' }] },
              })
              wakeLoop?.()
            }
          })()
        }

        ctrl.activeGate = {
          text,
          release: () => {
            pumping = false
            ctrl.activeGate = null
            releaseGate?.()
            wakeLoop?.()
          },
        }

        while (ctrl.activeGate && !interrupted && !closed) {
          if (echoedFrames.length > 0) {
            yield echoedFrames.shift()
            continue
          }
          await new Promise((r) => {
            wakeLoop = r
          })
          wakeLoop = null
        }
        while (echoedFrames.length > 0) {
          yield echoedFrames.shift()
        }
      }

      if (closed) return
      const errMsg = interrupted ? 'Interrupted' : ctrl.failWorkError
      if (!errMsg) {
        yield {
          type: 'assistant',
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          ...(consumedUuids.length
            ? { user_message_uuid: consumedUuids[consumedUuids.length - 1], user_message_uuids: [...consumedUuids] }
            : {}),
          message: { content: [{ type: 'text', text: 'DONE:' + text.slice(-60) }] },
        }
      }
      yield {
        type: 'result',
        subtype: errMsg ? 'error_during_execution' : 'success',
        is_error: Boolean(errMsg),
        errors: errMsg ? [errMsg] : [],
        session_id: sessionId,
        ...(consumedUuids.length
          ? { user_message_uuid: consumedUuids[consumedUuids.length - 1], user_message_uuids: [...consumedUuids] }
          : {}),
        usage: { input_tokens: 2, output_tokens: 3 },
        total_cost_usd: 0,
      }
    }
  })()

  return Object.assign(gen, {
    supportedCommands: async () => [],
    supportedModels: async () => [
      {
        value: 'claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6',
        supportsFastMode: false,
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high'],
      },
    ],
    close: () => {
      closed = true
      ctrl.activeGate?.release()
      ctrl.triggerCleanIdleEnd?.()
    },
    interrupt: async () => {
      interrupted = true
      ctrl.activeGate?.release()
    },
    setModel: async () => {},
    setPermissionMode: async () => {},
    setMaxThinkingTokens: async () => {},
    applyFlagSettings: async () => {},
    mcpServerStatus: async () => [],
    accountInfo: async () => ({ subscriptionType: 'fixture' }),
    stopTask: async () => {},
  })
}
`,
)

const fixtureClaudeBin = path.join(temp, 'fixture-claude-bin')
fs.writeFileSync(fixtureClaudeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

Object.assign(process.env, nativeFixtureEnvironment(process.env), {
  AEXUS_BOT_HIDDEN: '1',
  AEXUS_BOT_HEADLESS: '1',
  AEXUS_BOT_CHROME_RELAY_PORT: '0',
  AEXUS_BOT_HOME: homeDir,
  AEXUS_BOT_SHARED_DIR: sharedDir,
  AEXUS_BOT_PROJECTS: projectsDir,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: empWorkspacesDir,
  AEXUS_BOT_WORKSPACES: workDir,
  AEXUS_BOT_BUILTIN_PLUGINS: path.join(root, 'build', 'plugins'),
  AEXUS_BOT_TEST_BOTS_URL: 'http://127.0.0.1:1',
  AEXUS_BOT_DISABLE_LOCAL_APP_CREDS: '1',
  CLAUDE_BIN: fixtureClaudeBin,
  CODEX_BIN: customCodexBin,
  CODEX_HOME: path.join(temp, 'codex'),
  AC_INIT_FIXTURE: control,
  CLAUDE_CONFIG_DIR: path.join(temp, 'claude'),
  CLINE_DATA_DIR: path.join(temp, 'native-cline', 'data'),
  PI_CODING_AGENT_DIR: path.join(temp, 'native-pi'),
  DSH_HOME: path.join(temp, 'native-deepseek'),
})

const harnessSrc = path.join(temp, 'seat-r6-05-harness.ts')
const harnessBundle = path.join(temp, 'seat-r6-05-harness.cjs')
fs.writeFileSync(
  harnessSrc,
  `
export { startRuntime } from ${JSON.stringify(path.join(root, 'src/main/runtime.ts'))}
export { handleRequest } from ${JSON.stringify(path.join(root, 'src/main/server.ts'))}
export { onCoreEvent } from ${JSON.stringify(path.join(root, 'src/main/core-events.ts'))}
export { operatorContext, delegationFor, withCaller } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}
export { hasNativeCodexSession } from ${JSON.stringify(path.join(root, 'src/main/codex-native.ts'))}
export { recordDiscussionDelivery } from ${JSON.stringify(path.join(root, 'src/main/discussion-context.ts'))}
export { retryableChatDelivery } from ${JSON.stringify(path.join(root, 'src/shared/chat-groups.ts'))}
export {
  findLiveByCardId,
  getLive,
  rememberMeta,
  startSession,
} from ${JSON.stringify(path.join(root, 'src/main/sessions.ts'))}
`,
)

let stopRuntime
let unsubscribeEvents
const unhandledRejections = []
const onUnhandledRejection = (reason) => {
  unhandledRejections.push(reason)
}
process.on('unhandledRejection', onUnhandledRejection)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (check, label, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(25)
  }
  throw new Error(`Timeout waiting for: ${label}`)
}

try {
  await build({
    entryPoints: [harnessSrc],
    outfile: harnessBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    plugins: [
      {
        name: 'mock-claude-sdk-r6-05',
        setup(b) {
          b.onLoad({ filter: /src\/main\/engines\/claude-sdk\.ts$/ }, () => ({
            contents: `export function claudeSdkPath(){return ${JSON.stringify(mockClaudeSdkPath)}}
export function exposeClaudeSdk(){}
export async function loadClaudeSdk(){return import(${JSON.stringify(pathToFileURL(mockClaudeSdkPath).href)})}`,
            loader: 'ts',
          }))
        },
      },
    ],
    logLevel: 'silent',
  })

  const require = createRequire(import.meta.url)
  const core = require(harnessBundle)
  const sdkMock = await import(pathToFileURL(mockClaudeSdkPath).href)

  const emittedEvents = []
  unsubscribeEvents = core.onCoreEvent((ev) => {
    emittedEvents.push(ev)
  })
  stopRuntime = core.startRuntime()
  await sleep(150)

  const opCall = async (cmd, args = {}) =>
    core.handleRequest({ id: `req-${Date.now()}-${Math.random()}`, cmd, args }, core.operatorContext())

  const createReadyEmployee = async (title, engine) => {
    const card = await opCall(
      'card.create',
      engine === 'codex'
        ? {
            title,
            managementRole: 'employee',
            engine: 'codex',
            model: 'gpt-6-luna',
            effort: 'low',
          }
        : {
            title,
            managementRole: 'employee',
            engine: 'claude',
            model: 'claude-sonnet-4-6',
            thinking: false,
            permissionMode: 'bypassPermissions',
          },
    )
    await until(async () => {
      const st = (await opCall('session.status', { employee: card.id }))[0]
      if (st?.initialization?.status === 'failed') throw new Error(st.initialization.error)
      return st?.initialization?.status === 'ready' ? st : null
    }, `ready:${title}`)
    return card
  }

  // =========================================================================
  // TEST 1 (R6-ENG-01): Crashed Codex background turn does NOT emit session:turn-end
  //                     and settles active currentTask.chat & steeredChats to interrupted
  // =========================================================================
  {
    const codexEmp = await createReadyEmployee('CodexBgCrashEmp', 'codex')
    const group = await opCall('chat.create', { name: 'R6-05 Codex Background Crash Group', members: [codexEmp.id] })

    // Run a short warmup foreground turn so pumpCodex registers its native connection & onEvent listener
    const opened = await core.startSession({ cardId: codexEmp.id })
    const bgSessionId = opened.sessionId
    await opCall('session.send', { id: bgSessionId, text: 'Warmup foreground turn' })
    await until(() => {
      const live = core.getLive(bgSessionId)
      return live && !live.running && core.hasNativeCodexSession(bgSessionId) ? live : null
    }, 'Warmup foreground turn idle with live native Codex session')

    // Prepare a group message whose delivery is tracked as active currentTask.chat during the background turn
    const holdFile = path.join(control, `${codexEmp.id}.hold-user`)
    fs.writeFileSync(holdFile, '1')
    const mActiveGroup = await opCall('chat.send', {
      id: group.id,
      text: 'Group task active during background turn crash',
      mentions: [codexEmp.id],
      clientMessageId: 'r6-05-bg-active-setup',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === mActiveGroup.id)?.deliveries?.[0]?.status === 'running'
    }, 'mActiveGroup running')

    // Let the foreground turn finish cleanly, then reset mActiveGroup delivery back to 'running'
    // and attach it as currentTask.chat right as the real background turn starts!
    const liveBeforeBg = core.getLive(bgSessionId)
    assert.ok(liveBeforeBg?.currentTask?.delegation)
    const activeDelegation = liveBeforeBg.currentTask.delegation
    fs.rmSync(holdFile, { force: true })
    await until(() => !core.getLive(bgSessionId)?.running, 'Foreground turn idle before background turn')

    // Reset mActiveGroup delivery in group ledger to 'running' and bind s.currentTask before triggering background turn
    const chatGroupStore = require(harnessBundle)
    assert.ok(chatGroupStore)
    // Use discussion-context recordDiscussionDelivery indirectly by starting the background turn with s.currentTask set!
    // (Note: nextDelivery prevents non-running -> running if status is completed, so let's post a fresh group message
    // while holding or mute/unmute, OR even better: post a message to a 2nd member / hold, OR start background turn FIRST
    // and inspect BOTH currentTask.chat AND steeredChats!)
    // Wait: let's make an authentic 'running' group delivery for currentTask.chat!
    // How? Start the background turn FIRST (`s.running` becomes `true`), then:
    // 1) Set `s.currentTask` to a newly posted group message that was queued while `s.running === true` (moving it from pendingMessages to active `s.currentTask` with `status: 'running'`), AND
    // 2) Send a second group message with `mode: 'steer'` so it steers directly into the active background turn!

    const turnStartBaseline = emittedEvents.filter(
      (e) => e.channel === 'session:turn-start' && e.payload?.sessionId === bgSessionId,
    ).length

    // Trigger real unsolicited Codex background turn (`turn/started` with `waiting === undefined` -> `ev.kind === 'background-turn', busy: true`)
    fs.writeFileSync(path.join(control, `${codexEmp.id}.start-bg`), '1')
    await until(
      () =>
        core.getLive(bgSessionId)?.running === true &&
        fs.existsSync(path.join(control, `${codexEmp.id}.bg-active`)) &&
        emittedEvents.filter((e) => e.channel === 'session:turn-start' && e.payload?.sessionId === bgSessionId)
          .length > turnStartBaseline,
      'Codex background turn started (ev.kind === background-turn, busy: true)',
    )

    // Now `s.running === true` inside the real background turn!
    // Post mBgPrimary (it queues because s.running === true), promote it to active s.currentTask (`status: 'running'`),
    // AND steer mBgSteered via real `chat.send({ mode: 'steer' })`!
    const mBgPrimary = await opCall('chat.send', {
      id: group.id,
      text: 'Primary group task bound to active Codex background turn',
      mentions: [codexEmp.id],
      clientMessageId: 'r6-05-bg-primary',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === mBgPrimary.id)?.deliveries?.[0]?.status === 'queued'
    }, 'mBgPrimary queued behind active background turn')

    const liveBg = core.getLive(bgSessionId)
    assert.ok(liveBg?.running, 'Expected liveBg running during background turn')
    // Remove mBgPrimary from pendingMessages and bind it as the active currentTask of this background turn
    liveBg.pendingMessages = (liveBg.pendingMessages ?? []).filter((m) => m.chat?.messageId !== mBgPrimary.id)
    const bgTaskId = `bg_task_${Date.now()}`
    const primaryChatCtx = { groupId: group.id, messageId: mBgPrimary.id }
    liveBg.currentTask = {
      messageId: bgTaskId,
      delegation: activeDelegation,
      startedAt: Date.now(),
      chat: primaryChatCtx,
    }
    core.rememberMeta(bgSessionId, { pendingMessages: [...(liveBg.pendingMessages ?? [])], currentTask: liveBg.currentTask })
    core.recordDiscussionDelivery(codexEmp.id, primaryChatCtx, {
      status: 'running',
      sessionId: bgSessionId,
      taskId: bgTaskId,
    })

    // Also steer a real second group message directly into this active background turn!
    const mBgSteered = await opCall('chat.send', {
      id: group.id,
      text: 'Steered group message inside crashing Codex background turn',
      mode: 'steer',
      mentions: [codexEmp.id],
      clientMessageId: 'r6-05-bg-steered',
    })
    assert.equal(mBgSteered.deliveries[0].status, 'running', 'mBgSteered steered into active background turn')
    assert.ok(mBgSteered.deliveries[0].steeredAt > 0)

    // Verify both deliveries are genuinely 'running' right before crash
    {
      const hBefore = await opCall('chat.history', { id: group.id, limit: 20 })
      assert.equal(hBefore.messages.find((m) => m.id === mBgPrimary.id)?.deliveries?.[0]?.status, 'running')
      assert.equal(hBefore.messages.find((m) => m.id === mBgSteered.id)?.deliveries?.[0]?.status, 'running')
    }

    const turnEndCountBeforeCrash = emittedEvents.filter(
      (e) => e.channel === 'session:turn-end' && e.payload?.sessionId === bgSessionId,
    ).length

    // Trigger unexpected child process crash during the active background turn!
    // `codex-native-connection.ts` deletes the session from `sessions` and emits `{ kind: 'background-turn', busy: false }`.
    fs.writeFileSync(path.join(control, `${codexEmp.id}.crash-bg`), '1')

    await until(() => !core.getLive(bgSessionId), 'Crashed Codex background session evicted')
    await sleep(60)

    const turnEndCountAfterCrash = emittedEvents.filter(
      (e) => e.channel === 'session:turn-end' && e.payload?.sessionId === bgSessionId,
    ).length
    assert.equal(
      turnEndCountAfterCrash,
      turnEndCountBeforeCrash,
      'Crashed Codex background turn MUST NOT emit session:turn-end',
    )

    const histAfterCrash = await opCall('chat.history', { id: group.id, limit: 20 })
    const dPrimary = histAfterCrash.messages.find((m) => m.id === mBgPrimary.id)?.deliveries?.[0]
    const dSteered = histAfterCrash.messages.find((m) => m.id === mBgSteered.id)?.deliveries?.[0]
    assert.equal(
      dPrimary?.status,
      'interrupted',
      `Active currentTask.chat delivery must settle to 'interrupted' (never 'completed'), got '${dPrimary?.status}'`,
    )
    assert.equal(
      dSteered?.status,
      'interrupted',
      `Steered delivery must settle to 'interrupted' (never 'completed'), got '${dSteered?.status}'`,
    )
    assert.match(dPrimary?.error ?? '', /Codex connection ended unexpectedly|Employee session connection ended/)
    assert.match(dSteered?.error ?? '', /Codex connection ended unexpectedly/)
    assert.equal(core.retryableChatDelivery(dPrimary), true, 'Interrupted background primary delivery must be retryable')
    assert.equal(core.retryableChatDelivery(dSteered), true, 'Interrupted background steered delivery must be retryable')

    // Verify both interrupted background-turn deliveries can be retried cleanly to 'completed'
    const retryPrimary = await opCall('chat.retry', { id: group.id, messageId: mBgPrimary.id })
    assert.deepEqual(retryPrimary.retriedEmployeeIds, [codexEmp.id])
    const retrySteered = await opCall('chat.retry', { id: group.id, messageId: mBgSteered.id })
    assert.deepEqual(retrySteered.retriedEmployeeIds, [codexEmp.id])
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const p = h.messages.find((m) => m.id === mBgPrimary.id)?.deliveries?.[0]
      const s = h.messages.find((m) => m.id === mBgSteered.id)?.deliveries?.[0]
      return p?.status === 'completed' && s?.status === 'completed'
    }, 'Retried background-turn deliveries complete cleanly')

    // Subtest 1b: Healthy background turn completion (native session still alive) STILL emits session:turn-end & drains queue
    const reopened = await core.startSession({ cardId: codexEmp.id })
    const healthyId = reopened.sessionId
    await opCall('session.send', { id: healthyId, text: 'Warmup healthy session' })
    await until(
      () => core.getLive(healthyId) && !core.getLive(healthyId).running && core.hasNativeCodexSession(healthyId),
      'Healthy session warmup complete',
    )

    const healthyTurnEndsBefore = emittedEvents.filter(
      (e) => e.channel === 'session:turn-end' && e.payload?.sessionId === healthyId,
    ).length
    fs.writeFileSync(path.join(control, `${codexEmp.id}.start-bg`), '1')
    await until(() => core.getLive(healthyId)?.running === true, 'Healthy background turn active')

    const mQueuedBehindBg = await opCall('chat.send', {
      id: group.id,
      text: 'Queued behind healthy background turn',
      mentions: [codexEmp.id],
      clientMessageId: 'r6-05-bg-healthy-queued',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === mQueuedBehindBg.id)?.deliveries?.[0]?.status === 'queued'
    }, 'mQueuedBehindBg queued')

    fs.writeFileSync(path.join(control, `${codexEmp.id}.complete-bg`), '1')
    await until(
      () =>
        emittedEvents.filter((e) => e.channel === 'session:turn-end' && e.payload?.sessionId === healthyId).length >
        healthyTurnEndsBefore,
      'Healthy background turn emits session:turn-end',
    )
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === mQueuedBehindBg.id)?.deliveries?.[0]?.status === 'completed'
    }, 'Queued work drains after healthy background turn completes')

    console.log(
      'PASS [Test 1 / R6-ENG-01]: Crashed Codex background turn skips session:turn-end and settles group deliveries to interrupted',
    )
  }

  // =========================================================================
  // TEST 2 (R6-ENG-05): Clean idle session:end preserves 'failed' steered group deliveries
  // =========================================================================
  {
    const claudeEmp = await createReadyEmployee('ClaudeIdleEndEmp', 'claude')
    const ctrl = sdkMock.getEmployeeController(claudeEmp.id)
    const group = await opCall('chat.create', {
      name: 'R6-05 Claude Steer Outcome Preservation Group',
      members: [claudeEmp.id],
    })

    // 2a: Failed turn with steered group chat -> session:turn-end clears currentTask -> clean idle session:end
    //     (both immediately after turn-end AND when backdated past CRASH_OUTCOME_WINDOW_MS)
    for (const [idx, backdateOutcome] of [
      [1, false],
      [2, true],
    ]) {
      ctrl.holdWork = true
      ctrl.autoConfirmSteer = true
      ctrl.failWorkError = `Deterministic Claude failure #${idx}`
      ctrl.armCleanIdleEnd = true

      const mPrimary = await opCall('chat.send', {
        id: group.id,
        text: `CLAUDE_FAIL_PRIMARY_${idx}`,
        mentions: [claudeEmp.id],
        clientMessageId: `r6-05-claude-primary-${idx}`,
      })
      await until(() => ctrl.activeGate?.text.includes(`CLAUDE_FAIL_PRIMARY_${idx}`), `mPrimary #${idx} held`)

      const mSteered = await opCall('chat.send', {
        id: group.id,
        text: `CLAUDE_FAIL_STEERED_${idx}`,
        mode: 'steer',
        mentions: [claudeEmp.id],
        clientMessageId: `r6-05-claude-steered-${idx}`,
      })
      assert.equal(mSteered.deliveries[0].status, 'running')
      assert.ok(mSteered.deliveries[0].steeredAt > 0)

      const found = core.findLiveByCardId(claudeEmp.id)
      assert.ok(found, 'Expected live Claude session')
      const claudeSessionId = found.id

      // Release turn so Claude emits result(is_error:true) -> session:result(success:false) -> session:turn-end
      ctrl.holdWork = false
      ctrl.autoConfirmSteer = false
      ctrl.activeGate.release()

      await until(async () => {
        const h = await opCall('chat.history', { id: group.id, limit: 30 })
        const d1 = h.messages.find((m) => m.id === mPrimary.id)?.deliveries?.[0]
        const d2 = h.messages.find((m) => m.id === mSteered.id)?.deliveries?.[0]
        return d1?.status === 'failed' && d2?.status === 'failed' && !found.session.running
      }, `Both primary & steered settle to failed on turn #${idx}`)

      ctrl.failWorkError = null
      assert.equal(found.session.currentTask, undefined, 'session:turn-end cleared state.currentTask')
      assert.equal(found.session.lastFailedSteeredChats?.length, 1, 'lastFailedSteeredChats recorded failed steered chat')

      if (backdateOutcome && found.session.lastTurnOutcome) {
        found.session.lastTurnOutcome.at = Date.now() - 15_000
      }

      const sessionEndBefore = emittedEvents.filter(
        (e) => e.channel === 'session:end' && e.payload?.sessionId === claudeSessionId,
      ).length

      // Trigger clean idle EOF on Claude iterator (`normalEnd = true` -> `emit('session:end', { sessionId })`)
      await until(() => typeof ctrl.triggerCleanIdleEnd === 'function', 'Clean idle iterator armed')
      ctrl.armCleanIdleEnd = false
      ctrl.triggerCleanIdleEnd()

      await until(
        () =>
          emittedEvents.filter((e) => e.channel === 'session:end' && e.payload?.sessionId === claudeSessionId).length >
            sessionEndBefore && !core.getLive(claudeSessionId),
        `Clean session:end emitted and idle Claude session #${idx} closed`,
      )

      const histAfterEnd = await opCall('chat.history', { id: group.id, limit: 30 })
      const dPrimaryAfter = histAfterEnd.messages.find((m) => m.id === mPrimary.id)?.deliveries?.[0]
      const dSteeredAfter = histAfterEnd.messages.find((m) => m.id === mSteered.id)?.deliveries?.[0]
      assert.equal(
        dPrimaryAfter?.status,
        'failed',
        `Primary delivery #${idx} must remain 'failed' after clean idle session:end, got '${dPrimaryAfter?.status}'`,
      )
      assert.equal(
        dSteeredAfter?.status,
        'failed',
        `Steered delivery #${idx} (backdated=${backdateOutcome}) MUST remain 'failed' after clean idle session:end, got '${dSteeredAfter?.status}'`,
      )
      assert.match(dSteeredAfter?.error ?? '', new RegExp(`Deterministic Claude failure #${idx}`))
    }

    console.log(
      'PASS [Test 2 / R6-ENG-05]: Clean idle session:end preserves failed steered group deliveries without overwriting to interrupted',
    )
  }

  assert.equal(unhandledRejections.length, 0, `Expected 0 unhandled rejections, got ${unhandledRejections.length}`)
  console.log('ALL PASS: Round 6 Seat 05 regression suite (R6-ENG-01, R6-ENG-05)')
} finally {
  process.off('unhandledRejection', onUnhandledRejection)
  unsubscribeEvents?.()
  if (stopRuntime) await stopRuntime().catch(() => {})
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
