import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { RequestContext } from '../../shared/management'
import type { PluginCreatedResource, PluginResource, PluginScope } from '../../shared/plugin-access'
import type { PluginRequest, PluginResponse, PluginRuntime } from '../../shared/plugins'
import { isAppAdministrator, requestContext, withCaller } from '../authorization'
import { dispatchPluginHostRequest } from '../core/dispatch/port'
import { canonicalizePath } from '../fs/path-guard'
import { terminateTree } from '../platform'
import { applicationRoot } from '../resources'
import type {
  PluginWorkerCallback,
  PluginWorkerEventNotification,
  PluginWorkerInit,
  PluginWorkerRequest,
  PluginWorkerResponse,
} from './plugin-worker'

type PluginWorkerRequestDraft =
  | { op: 'init'; payload: PluginWorkerInit }
  | { op: 'invoke'; method: string; args: Record<string, unknown> }
  | { op: 'dispose' }

const DEFAULT_MAX_PLUGIN_WORKERS = 16
const DEFAULT_WORKER_IDLE_TTL_MS = 10 * 60 * 1000
const DEFAULT_WORKER_CALL_TIMEOUT_MS = 30_000

const PLUGIN_SANDBOX_OR_INIT_ERROR_RE =
  /cannot (?:import|require|access|load|invoke) privileged|cannot import unsupported URL scheme|cannot load unsupported module URL|escapes (?:its package|allowed workspace boundary)|ESM plugin sandbox|Dynamic ESM import\(\)|Network access is disabled|Plugin must (?:export createPlugin|implement request)|Plugin (?:paths must be relative|relative module not found|ESM module not found)|Code generation from strings disallowed|timed out after/i

export function shouldFallbackFromAsarPermissionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const anyErr = err as { message?: unknown; code?: unknown; fromWorkerReply?: unknown }
  const msg = typeof anyErr.message === 'string' ? anyErr.message : String(err)
  if (PLUGIN_SANDBOX_OR_INIT_ERROR_RE.test(msg)) {
    return false
  }
  if (anyErr.fromWorkerReply === true) {
    return anyErr.code === 'ERR_ACCESS_DENIED' && /\.asar(?:[\\/]|$)/i.test(msg)
  }
  return (
    anyErr.code === 'ERR_ACCESS_DENIED' ||
    /ERR_ACCESS_DENIED|--permission|--experimental-permission|\.asar/i.test(msg) ||
    /Plugin worker exited unexpectedly \(code=(?!0\b)/i.test(msg)
  )
}

let maxPluginWorkers = DEFAULT_MAX_PLUGIN_WORKERS
let workerIdleTtlMs = DEFAULT_WORKER_IDLE_TTL_MS
let workerCallTimeoutMs = DEFAULT_WORKER_CALL_TIMEOUT_MS

export function setPluginWorkerLimitsForTests(limits?: {
  maxWorkers?: number
  idleTtlMs?: number
  callTimeoutMs?: number
}): void {
  maxPluginWorkers = limits?.maxWorkers ?? DEFAULT_MAX_PLUGIN_WORKERS
  workerIdleTtlMs = limits?.idleTtlMs ?? DEFAULT_WORKER_IDLE_TTL_MS
  workerCallTimeoutMs = limits?.callTimeoutMs ?? DEFAULT_WORKER_CALL_TIMEOUT_MS
}

type ActiveWorkerHandle = {
  instanceKey: string
  pluginId: string
  createdAt: number
  lastUsedAt: number
  inFlightCount: number
  subscriptionCount: number
  dispose: () => Promise<void>
}

const activeWorkers = new Map<string, ActiveWorkerHandle>()

export function activePluginWorkerCount(): number {
  return activeWorkers.size
}

function resolvePluginWorkerEntry(): string {
  const sibling = path.join(__dirname, 'plugin-worker.js')
  if (fs.existsSync(sibling)) return sibling
  const appRoot = applicationRoot()
  const built = path.join(appRoot, 'out', 'main', 'plugin-worker.js')
  const tsSource = path.join(appRoot, 'src', 'main', 'plugins', 'plugin-worker.ts')
  if (fs.existsSync(built)) {
    if (!fs.existsSync(tsSource)) return built
    try {
      if (fs.statSync(built).mtimeMs >= fs.statSync(tsSource).mtimeMs) return built
    } catch {
      return built
    }
  }
  if (fs.existsSync(tsSource)) return tsSource
  return built
}

function detectNodePermissionFlag(): '--permission' | '--experimental-permission' | null {
  const flags = process.allowedNodeEnvironmentFlags
  if (flags?.has('--permission')) return '--permission'
  if (flags?.has('--experimental-permission')) return '--experimental-permission'
  return null
}

function buildSanitizedWorkerEnv(workspace: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '',
    NODE_ENV: process.env.NODE_ENV || 'production',
    LANG: process.env.LANG || 'en_US.UTF-8',
    AEXUS_BOT_PLUGIN_WORKER: '1',
  }
  if (process.platform === 'win32') {
    env.SystemRoot = process.env.SystemRoot || 'C:\\Windows'
    env.TEMP = workspace
    env.TMP = workspace
  } else {
    env.TMPDIR = workspace
  }
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  return env
}

function buildWorkerNodeFlags(workerEntry: string, payload: PluginWorkerInit, useNodePermission: boolean): string[] {
  const flags: string[] = ['--max-old-space-size=256', '--disallow-code-generation-from-strings']
  const permFlag = useNodePermission ? detectNodePermissionFlag() : null
  if (permFlag) {
    flags.push(permFlag)
    const readPaths = new Set<string>([
      canonicalizePath(path.dirname(workerEntry)),
      canonicalizePath(payload.pluginRoot),
      canonicalizePath(payload.workspace),
    ])
    if (payload.workspaceBase) {
      readPaths.add(canonicalizePath(payload.workspaceBase))
    }
    if (process.resourcesPath) {
      const asarPath = path.join(process.resourcesPath, 'app.asar')
      if (fs.existsSync(asarPath)) readPaths.add(canonicalizePath(asarPath))
    }
    for (const rp of readPaths) {
      flags.push(`--allow-fs-read=${rp}`)
    }
    const writePaths = new Set<string>([canonicalizePath(payload.workspace)])
    if (payload.workspaceBase) {
      writePaths.add(canonicalizePath(payload.workspaceBase))
    }
    for (const wp of writePaths) {
      flags.push(`--allow-fs-write=${wp}`)
    }
  }
  return flags
}

async function enforcePluginWorkerCap(): Promise<void> {
  while (activeWorkers.size >= maxPluginWorkers) {
    const candidates = [...activeWorkers.values()].sort((a, b) => {
      const aBusy = (a.inFlightCount > 0 ? 2 : 0) + (a.subscriptionCount > 0 ? 1 : 0)
      const bBusy = (b.inFlightCount > 0 ? 2 : 0) + (b.subscriptionCount > 0 ? 1 : 0)
      if (aBusy !== bBusy) return aBusy - bBusy
      return a.lastUsedAt - b.lastUsedAt || a.createdAt - b.createdAt
    })
    const victim = candidates[0]
    if (!victim) break
    await victim.dispose()
  }
}

export async function evictPluginWorkersById(pluginId: string): Promise<void> {
  const matching = [...activeWorkers.values()].filter((w) => w.pluginId === pluginId)
  await Promise.all(matching.map((w) => w.dispose()))
}

export async function closeAllPluginWorkers(): Promise<void> {
  await Promise.all([...activeWorkers.values()].map((w) => w.dispose().catch(() => {})))
  activeWorkers.clear()
}

type WorkerCapabilities = {
  resources: boolean
  requestScoped: boolean
  subscribe: boolean
  readAsset: boolean
  close: boolean
}

export async function createOutOfProcessPluginCore(
  instanceKey: string,
  payload: PluginWorkerInit,
  onWorkerEvicted: (key: string) => void,
): Promise<PluginRuntime> {
  await enforcePluginWorkerCap()
  const workerEntry = resolvePluginWorkerEntry()
  const isAsar = workerEntry.includes('.asar')

  const launchOnce = async (usePermissionFlag: boolean): Promise<PluginRuntime> => {
    const nodeFlags = buildWorkerNodeFlags(workerEntry, payload, usePermissionFlag)
    const child: ChildProcess = spawn(process.execPath, [...nodeFlags, workerEntry], {
      cwd: payload.workspace,
      env: buildSanitizedWorkerEnv(payload.workspace),
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
      detached: false,
    })

    let stderrTail = ''
    child.stdout?.resume()
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048)
    })

    let nextReqId = 1
    let nextSubId = 1
    let disposed = false
    let exited = false

    const pendingCalls = new Map<
      number,
      {
        resolve: (val: any) => void
        reject: (err: Error) => void
        timer: NodeJS.Timeout
        caller?: RequestContext
      }
    >()
    const subscribers = new Map<number, (event: unknown) => void>()
    let idleTimer: NodeJS.Timeout | undefined

    const cleanupOnExit = (reason: Error) => {
      if (exited) return
      exited = true
      if (idleTimer) clearTimeout(idleTimer)
      activeWorkers.delete(instanceKey)
      onWorkerEvicted(instanceKey)
      subscribers.clear()
      for (const pending of pendingCalls.values()) {
        clearTimeout(pending.timer)
        pending.reject(reason)
      }
      pendingCalls.clear()
    }

    const handleRef: ActiveWorkerHandle = {
      instanceKey,
      pluginId: payload.pluginId,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      inFlightCount: 0,
      subscriptionCount: 0,
      dispose: async () => {
        if (disposed) return
        disposed = true
        if (idleTimer) clearTimeout(idleTimer)
        activeWorkers.delete(instanceKey)
        onWorkerEvicted(instanceKey)
        if (!exited && child.connected) {
          try {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 1_500)
              t.unref?.()
              const id = nextReqId++
              pendingCalls.set(id, {
                resolve: () => {
                  clearTimeout(t)
                  resolve()
                },
                reject: () => {
                  clearTimeout(t)
                  resolve()
                },
                timer: t,
              })
              child.send({ id, op: 'dispose' } satisfies PluginWorkerRequest)
            })
          } catch {}
        }
        terminateTree(child, true)
        cleanupOnExit(new Error('Plugin worker disposed'))
      },
    }

    const refreshIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer)
      if (disposed || exited) return
      idleTimer = setTimeout(() => {
        if (disposed || exited) return
        if (handleRef.inFlightCount > 0 || handleRef.subscriptionCount > 0) {
          refreshIdleTimer()
          return
        }
        if (Date.now() - handleRef.lastUsedAt >= workerIdleTtlMs) {
          void handleRef.dispose()
        } else {
          refreshIdleTimer()
        }
      }, workerIdleTtlMs)
      idleTimer.unref?.()
    }

    child.on('error', (err) => {
      cleanupOnExit(new Error(`Plugin worker exited unexpectedly: ${err.message}`))
    })
    child.on('exit', (code, signal) => {
      const detail = stderrTail.trim() ? ` (${stderrTail.trim().split('\n').pop()})` : ''
      cleanupOnExit(
        disposed
          ? new Error('Plugin worker closed')
          : new Error(`Plugin worker exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})${detail}`),
      )
    })

    child.on('message', async (rawMsg: unknown) => {
      if (!rawMsg || typeof rawMsg !== 'object') return
      const msg = rawMsg as PluginWorkerResponse | PluginWorkerCallback | PluginWorkerEventNotification

      if ('op' in msg && msg.op === 'pluginEvent') {
        subscribers.get(msg.subId)?.(msg.event)
        return
      }

      if ('op' in msg && msg.op === 'hostRpc') {
        const callerCtx = msg.parentId !== undefined ? pendingCalls.get(msg.parentId)?.caller : undefined
        if (!callerCtx) {
          if (child.connected && !exited) {
            child.send({
              id: msg.id,
              op: 'hostRpcReply',
              ok: false,
              error: 'Plugin host request requires an active caller context',
            })
          }
          return
        }
        try {
          const allowedEmployeeId =
            callerCtx.principal.kind === 'agent' && !isAppAdministrator(callerCtx.principal)
              ? callerCtx.principal.employeeId
              : undefined
          const result = await withCaller(callerCtx, () =>
            dispatchPluginHostRequest(
              { cmd: msg.cmd, args: msg.args },
              {
                pluginId: payload.pluginId,
                workspace: payload.workspace,
                workspaceBase: payload.workspaceBase,
                declaredHostCommands: payload.declaredHostCommands,
                trustedBuiltIn: false,
                allowedEmployeeId,
              },
            ),
          )
          if (child.connected && !exited) child.send({ id: msg.id, op: 'hostRpcReply', ok: true, result })
        } catch (err) {
          if (child.connected && !exited) {
            child.send({ id: msg.id, op: 'hostRpcReply', ok: false, error: (err as Error)?.message || String(err) })
          }
        }
        return
      }

      if ('ok' in msg && typeof msg.id === 'number') {
        const pending = pendingCalls.get(msg.id)
        if (!pending) return
        pendingCalls.delete(msg.id)
        clearTimeout(pending.timer)
        if (msg.ok) {
          pending.resolve(msg.result)
        } else {
          const rpcErr = Object.assign(new Error(msg.error || 'Plugin worker operation failed'), {
            fromWorkerReply: true,
            ...(msg.code ? { code: msg.code } : {}),
          })
          pending.reject(rpcErr)
        }
      }
    })

    const sendRpc = <T = any>(draft: PluginWorkerRequestDraft): Promise<T> => {
      if (exited || disposed || !child.connected) {
        return Promise.reject(new Error('Plugin worker exited unexpectedly'))
      }
      let caller: RequestContext | undefined
      try {
        caller = requestContext()
      } catch {}
      const id = nextReqId++
      handleRef.inFlightCount++
      handleRef.lastUsedAt = Date.now()
      refreshIdleTimer()
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingCalls.delete(id)
          terminateTree(child, true)
          cleanupOnExit(new Error(`Plugin worker timed out after ${workerCallTimeoutMs}ms`))
          reject(new Error(`Plugin worker timed out after ${workerCallTimeoutMs}ms`))
        }, workerCallTimeoutMs)
        timer.unref?.()
        pendingCalls.set(id, { resolve, reject, timer, caller })
        child.send({ ...draft, id } as PluginWorkerRequest)
      }).finally(() => {
        handleRef.inFlightCount = Math.max(0, handleRef.inFlightCount - 1)
        handleRef.lastUsedAt = Date.now()
        refreshIdleTimer()
      })
    }

    let initReply: { capabilities: WorkerCapabilities }
    try {
      initReply = await sendRpc<{ capabilities: WorkerCapabilities }>({ op: 'init', payload })
    } catch (err) {
      terminateTree(child, true)
      throw err
    }

    activeWorkers.set(instanceKey, handleRef)
    refreshIdleTimer()

    const caps = initReply.capabilities
    return {
      request: (request: PluginRequest) => sendRpc<PluginResponse>({ op: 'invoke', method: 'request', args: { request } }),
      ...(caps.resources
        ? { resources: () => sendRpc<PluginResource[]>({ op: 'invoke', method: 'resources', args: {} }) }
        : {}),
      ...(caps.requestScoped
        ? {
            requestScoped: (request: PluginRequest, scope: PluginScope) =>
              sendRpc<PluginResponse & { createdResources?: PluginCreatedResource[] }>({
                op: 'invoke',
                method: 'requestScoped',
                args: { request, scope },
              }),
          }
        : {}),
      ...(caps.readAsset
        ? {
            readAsset: async (assetPath: string) => {
              const res = await sendRpc<{ bytesBase64: string; mimeType: string }>({
                op: 'invoke',
                method: 'readAsset',
                args: { path: assetPath },
              })
              return { bytes: new Uint8Array(Buffer.from(res.bytesBase64, 'base64')), mimeType: res.mimeType }
            },
          }
        : {}),
      ...(caps.subscribe
        ? {
            subscribe: async (listener, options) => {
              const subId = nextSubId++
              subscribers.set(subId, listener)
              handleRef.subscriptionCount = subscribers.size
              try {
                await sendRpc({ op: 'invoke', method: 'subscribe', args: { subId, options } })
              } catch (err) {
                subscribers.delete(subId)
                handleRef.subscriptionCount = subscribers.size
                throw err
              }
              return () => {
                if (!subscribers.delete(subId)) return
                handleRef.subscriptionCount = subscribers.size
                if (!exited && !disposed && child.connected) {
                  void sendRpc({ op: 'invoke', method: 'unsubscribe', args: { subId } }).catch(() => {})
                }
              }
            },
          }
        : {}),
      close: () => handleRef.dispose(),
    }
  }

  if (isAsar && detectNodePermissionFlag()) {
    try {
      return await launchOnce(true)
    } catch (err) {
      if (!shouldFallbackFromAsarPermissionError(err)) {
        throw err
      }
      return await launchOnce(false)
    }
  }
  return await launchOnce(true)
}
