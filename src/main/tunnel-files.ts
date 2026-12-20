import { applicationRoot } from './resources'
import { terminateTree } from './platform'
import { cloudHostAskpass, expandHomePath, findCloudHost } from './cloud-hosts'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { APP_HOME } from '../shared/protocol'
import { remoteTarget, type RemoteTarget } from '../shared/remote'
import { childEnv, resolveBinary } from './exec'
import { protocolJson, protocolLines, type ProtocolLinesEmitter } from './protocol-lines'
import type { Engine } from '../shared/types'

export function tunnelDirectory() {
  return (
    process.env.AEXUS_BOT_TUNNEL_DIR ||
    (process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, 'Modules/Tunnel'))
      ? path.join(process.resourcesPath, 'Modules/Tunnel')
      : path.join(applicationRoot(), 'Modules/Tunnel'))
  )
}

export const python = () => {
  const candidate = resolveBinary('python3', process.env.AEXUS_BOT_PYTHON)
  return process.platform === 'win32' && candidate === 'python3'
    ? resolveBinary('python', process.env.AEXUS_BOT_PYTHON)
    : candidate
}

export function tunnelConfig(target: RemoteTarget) {
  const value: Record<string, unknown> = {
    host: target.host,
    directory: target.directory,
    os: target.os,
    cli_bin: target.cliBin,
    port: target.port,
    proxy_jump: target.jump,
  }
  for (const [key, field] of [
    ['identityFile', 'identity_file'],
    ['knownHosts', 'known_hosts'],
    ['sshConfig', 'ssh_config'],
  ] as const) {
    const file = target[key]
    if (!file) continue
    const resolved = expandHomePath(file)
    if (!path.isAbsolute(resolved)) throw new Error('SSH 文件配置必须使用绝对路径或 ~/')
    if (!fs.existsSync(resolved)) {
      throw new Error(
        `SSH ${key === 'identityFile' ? '私钥' : key === 'knownHosts' ? '主机信任文件' : '配置文件'}不存在：${resolved}。请在 Cloud Hosts 修复文件路径；这不是员工管理权限错误。`,
      )
    }
    value[field] = resolved
  }
  if (target.credentialId) value.askpass = cloudHostAskpass(target.credentialId, target)
  return value
}

export type RemoteLaunch = { cwd: string; args: string[]; server: { command: string; args: string[] }; instructions: string }

export function remoteError(message: string) {
  const missing = message.match(/Target working directory does not exist: ([^\r\n]+)/)
  return new Error(
    missing
      ? `云端工作目录不存在：${missing[1]}。请在员工资料中重新绑定已有目录，或恢复原目录后重试连接。重试不会自动恢复已删除的文件。`
      : message,
  )
}

function bridge(operation: string, input: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(python(), [path.join(tunnelDirectory(), 'bridge.py'), operation], {
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    trackRemoteChild(child)
    child.once('close', () => untrackRemoteChild(child))
    let out = ''
    let error = ''
    const timer = setTimeout(() => {
      terminateTree(child, true)
      reject(new Error('SSH 连接超时，请检查主机、密钥和 known_hosts'))
    }, 25000)
    timer.unref?.()
    child.stdout.on('data', (v) => (out += v))
    child.stderr.on('data', (v) => (error += v))
    child.stdin.on('error', () => {})
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) return reject(remoteError(error.trim() || 'Tunnel 连接失败'))
      try {
        resolve(JSON.parse(out))
      } catch {
        reject(new Error('Tunnel 返回无效响应'))
      }
    })
    child.stdin.end(JSON.stringify(input))
  })
}

export function checkRemote(value: unknown) {
  const target = remoteTarget(value)
  if (!target) throw new Error('请先配置云主机')
  return bridge('check', { target: tunnelConfig(target) })
}

export function pingRemote(value: unknown) {
  const target = remoteTarget(value)
  if (!target) throw new Error('请先配置云主机')
  return bridge('ping', { target: tunnelConfig(target) })
}

export function prepareRemote(id: string, engine: Engine, target: RemoteTarget): Promise<RemoteLaunch> {
  return bridge('prepare', { engine, target: tunnelConfig(target), session: path.join(APP_HOME, 'tunnel', id) })
}

export const MAX_CONSECUTIVE_REMOTE_TIMEOUTS = 3
const FATAL_TUNNEL_ERROR_CODES = new Set([
  'TUNNEL_CIRCUIT_OPEN',
  'EPIPE',
  'ECONNRESET',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
])

export function isFatalTunnelError(error: unknown, client?: { isAlive(): boolean }): boolean {
  if (client && !client.isAlive()) return true
  const code = (error as { code?: unknown } | undefined)?.code
  if (typeof code === 'string' && FATAL_TUNNEL_ERROR_CODES.has(code)) return true
  const msg = String((error as Error | undefined)?.message ?? error ?? '').trim()
  return msg === 'SSH 连接已断开' || msg === 'SSH 文件连接已关闭'
}

const activeRemoteChildren = new Set<ChildProcessWithoutNullStreams>()
let remoteChildExitHookRegistered = false

function trackRemoteChild(child: ChildProcessWithoutNullStreams) {
  activeRemoteChildren.add(child)
  if (!remoteChildExitHookRegistered) {
    remoteChildExitHookRegistered = true
    process.on('exit', () => {
      for (const c of activeRemoteChildren) {
        try { terminateTree(c, true) } catch {}
      }
    })
  }
}

function untrackRemoteChild(child: ChildProcessWithoutNullStreams) {
  activeRemoteChildren.delete(child)
}

/** One SSH-backed RPC connection per employee's file browser, separate from agent cwd changes. */
export class RemoteFiles {
  child: ChildProcessWithoutNullStreams
  rl?: ProtocolLinesEmitter
  killTimer?: ReturnType<typeof setTimeout>
  sequence = 0
  pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  error = ''
  ready: Promise<any>
  consecutiveTimeouts = 0
  closed = false
  onBroken?: () => void

  constructor(launch: RemoteLaunch) {
    this.child = spawn(launch.server.command, launch.server.args, {
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    trackRemoteChild(this.child)
    const cleanupProcessTracking = () => {
      untrackRemoteChild(this.child)
      if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = undefined }
    }
    const closeLines = () => {
      try { this.rl?.close() } catch {}
    }
    this.child.once('exit', cleanupProcessTracking)
    this.child.stderr.on('data', (v) => (this.error = (this.error + v).slice(-4000)))
    this.child.stdin.on('error', (e) => { this.closed = true; this.fail(e); this.onBroken?.() })
    this.child.on('error', (e) => { cleanupProcessTracking(); closeLines(); this.closed = true; this.fail(e); this.onBroken?.() })
    this.child.on('close', () => {
      cleanupProcessTracking()
      closeLines()
      this.closed = true
      this.fail(remoteError(this.error.trim() || 'SSH 连接已断开'))
      this.onBroken?.()
    })
    this.rl = protocolLines(this.child.stdout, { maxLineBytes: 64 * 1024 * 1024 })
    this.rl.on('error', (e: unknown) => {
      closeLines()
      this.closed = true
      this.fail(e instanceof Error ? e : new Error(String(e)))
      this.onBroken?.()
      this.terminateProcess()
    })
    this.rl.on('line', (line: string) => {
      let reply: any
      try { reply = JSON.parse(line) } catch { return }
      if (!reply || typeof reply !== 'object' || reply.id === undefined) return
      const pending = this.pending.get(reply.id)
      if (!pending) return
      this.consecutiveTimeouts = 0
      clearTimeout(pending.timer)
      this.pending.delete(reply.id)
      if (reply.error) pending.reject(new Error(reply.error.message))
      else pending.resolve(reply.result)
    })
    this.ready = this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'aexus-bot-files', version: '1' },
    })
    void this.ready.catch(() => this.close())
  }

  isAlive(): boolean {
    return (
      !this.closed &&
      !this.child.killed &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      Boolean(this.child.stdin) &&
      !this.child.stdin.destroyed &&
      !this.child.stdin.writableEnded &&
      this.child.stdin.writable
    )
  }

  fail(error: Error) {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
      item.reject(error)
    }
    this.pending.clear()
  }

  request(method: string, params: Record<string, unknown>, timeout = 25000): Promise<any> {
    if (!this.isAlive()) return Promise.reject(remoteError(this.error.trim() || 'SSH 连接已断开'))
    return new Promise((resolve, reject) => {
      const id = ++this.sequence
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        this.consecutiveTimeouts += 1
        const circuitBroken = this.consecutiveTimeouts >= MAX_CONSECUTIVE_REMOTE_TIMEOUTS || !this.isAlive()
        const err = Object.assign(new Error('远程文件操作超时'), {
          code: circuitBroken ? 'TUNNEL_CIRCUIT_OPEN' : 'TUNNEL_REQUEST_TIMEOUT',
        })
        reject(err)
        if (circuitBroken) this.close()
      }, timeout)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.child.stdin.write(protocolJson({ jsonrpc: '2.0', id, method, params }) + '\n', (writeErr) => {
          if (writeErr && this.pending.delete(id)) {
            clearTimeout(timer)
            reject(writeErr)
            if (!this.isAlive()) this.close()
          }
        })
      } catch (writeErr) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(writeErr instanceof Error ? writeErr : new Error(String(writeErr)))
        if (!this.isAlive()) this.close()
      }
    })
  }

  async call(operation: string, args: Record<string, unknown>, timeout = 25000) {
    await this.ready
    return this.request('tools/call', { name: 'workspace', arguments: { operation, args } }, timeout)
  }

  terminateProcess(force = false) {
    if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = undefined }
    try { this.rl?.close() } catch {}
    try { this.child.stdin?.end(); this.child.stdin?.destroy() } catch {}
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      untrackRemoteChild(this.child)
      return
    }
    terminateTree(this.child, force)
    if (!force) {
      const t = setTimeout(() => {
        this.killTimer = undefined
        if (this.child.exitCode === null && this.child.signalCode === null) terminateTree(this.child, true)
      }, 80)
      t.unref?.()
      this.killTimer = t
    } else {
      try { this.child.stdout?.destroy(); this.child.stderr?.destroy() } catch {}
    }
    this.child.unref?.()
  }

  close(force = false) {
    if (this.closed) {
      if (force) this.terminateProcess(true)
      return
    }
    this.closed = true
    this.fail(new Error('SSH 文件连接已关闭'))
    this.terminateProcess(force)
    this.onBroken?.()
  }
}

export function cleanupTunnelSessionDir(sessionId: string) {
  try { fs.rmSync(path.join(APP_HOME, 'tunnel', sessionId), { recursive: true, force: true }) } catch {}
}

const REMOTE_FILES_IDLE_MS = 5 * 60_000
const MAX_CONNECTIONS_PER_ID = 12

type ConnectionEntry = {
  key: string
  hostKey: string
  sessionId: string
  evicted: boolean
  timedOut?: boolean
  client: Promise<RemoteFiles>
  instance?: RemoteFiles
  inFlight: number
  lastUsedAt: number
  idleTimer?: ReturnType<typeof setTimeout>
}

const connections = new Map<string, Map<string, ConnectionEntry>>()
const hostConsecutiveTimeouts = new Map<string, number>()

function hostCircuitKey(target: RemoteTarget): string {
  return JSON.stringify({
    credentialId: target.credentialId || undefined,
    host: target.host,
    port: target.port ?? 22,
    sshConfig: target.sshConfig || undefined,
    identityFile: target.identityFile || undefined,
    jump: target.jump || undefined,
  })
}

function recordPoolTimeout(entry: ConnectionEntry, error: unknown, client?: RemoteFiles) {
  let strikes = hostConsecutiveTimeouts.get(entry.hostKey) ?? 0
  if (!entry.timedOut) {
    entry.timedOut = true
    strikes += 1
    hostConsecutiveTimeouts.set(entry.hostKey, strikes)
  }
  if (client) client.consecutiveTimeouts = strikes
  if (strikes >= MAX_CONSECUTIVE_REMOTE_TIMEOUTS && error && typeof error === 'object') {
    ;(error as { code?: string }).code = 'TUNNEL_CIRCUIT_OPEN'
  }
}

const isEntryIdle = (entry: ConnectionEntry): boolean =>
  entry.inFlight === 0 && Boolean(entry.instance) && entry.instance!.pending.size === 0

function clearEntryIdleTimer(entry: ConnectionEntry) {
  if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined }
}

function armEntryIdleTimer(id: string, entry: ConnectionEntry) {
  clearEntryIdleTimer(entry)
  if (entry.evicted || !isEntryIdle(entry)) return
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = undefined
    if (!entry.evicted && isEntryIdle(entry)) evictConnection(id, entry.key, entry)
  }, REMOTE_FILES_IDLE_MS)
  entry.idleTimer.unref?.()
}

function evictEntry(id: string, bucket: Map<string, ConnectionEntry>, key: string, item: ConnectionEntry) {
  item.evicted = true
  clearEntryIdleTimer(item)
  bucket.delete(key)
  if (bucket.size === 0) connections.delete(id)
  if (item.instance) {
    item.instance.close()
    cleanupTunnelSessionDir(item.sessionId)
  } else {
    void item.client.then((client) => client.close()).catch(() => {}).finally(() => cleanupTunnelSessionDir(item.sessionId))
  }
}

function evictConnection(id: string, key?: string, expected?: ConnectionEntry) {
  const bucket = connections.get(id)
  if (!bucket) return
  if (key === undefined) {
    for (const [entryKey, item] of [...bucket.entries()]) {
      if (expected && item !== expected) continue
      evictEntry(id, bucket, entryKey, item)
    }
    return
  }
  const item = bucket.get(key)
  if (!item || (expected && item !== expected)) return
  evictEntry(id, bucket, key, item)
}

function evictOldestIdleIfOverCapacity(id: string, maxSize: number) {
  const bucket = connections.get(id)
  if (!bucket || bucket.size <= maxSize) return
  while (bucket.size > maxSize) {
    let oldestKey: string | undefined
    let oldestEntry: ConnectionEntry | undefined
    for (const [entryKey, candidate] of bucket.entries()) {
      if (!isEntryIdle(candidate)) continue
      if (!oldestEntry || candidate.lastUsedAt < oldestEntry.lastUsedAt) {
        oldestKey = entryKey
        oldestEntry = candidate
      }
    }
    if (!oldestEntry || oldestKey === undefined) break
    evictEntry(id, bucket, oldestKey, oldestEntry)
  }
}

export function remoteFilesPoolStats() {
  let entries = 0
  let active = 0
  for (const bucket of connections.values()) {
    entries += bucket.size
    for (const entry of bucket.values()) if (!isEntryIdle(entry)) active += 1
  }
  return { ids: connections.size, entries, active, idle: entries - active }
}

export async function remoteFiles(
  id: string,
  target: RemoteTarget,
  operation: string,
  args: Record<string, unknown>,
  timeout = 25000,
) {
  const key = JSON.stringify(target)
  const hostKey = hostCircuitKey(target)
  let bucket = connections.get(id)
  let item = bucket?.get(key)
  if (!item || item.evicted || (item.instance && !item.instance.isAlive())) {
    if (item) evictConnection(id, key, item)
    bucket = connections.get(id)
    if (!bucket) { bucket = new Map<string, ConnectionEntry>(); connections.set(id, bucket) }
    if (bucket.size >= MAX_CONNECTIONS_PER_ID) evictOldestIdleIfOverCapacity(id, MAX_CONNECTIONS_PER_ID - 1)
    const sessionId = `${id}-files-${randomUUID()}`
    const entry: ConnectionEntry = {
      key,
      hostKey,
      sessionId,
      evicted: false,
      inFlight: 0,
      lastUsedAt: Date.now(),
      client: Promise.resolve().then(async () => {
        let launch: RemoteLaunch
        try { launch = await prepareRemote(sessionId, 'codex', target) } catch (err) {
          cleanupTunnelSessionDir(sessionId)
          throw err
        }
        if (entry.evicted || connections.get(id)?.get(key) !== entry) {
          entry.evicted = true
          cleanupTunnelSessionDir(sessionId)
          throw new Error('SSH 文件连接已关闭')
        }
        const rf = new RemoteFiles(launch)
        entry.instance = rf
        rf.onBroken = () => evictConnection(id, key, entry)
        try { await rf.ready } catch (err) {
          rf.close()
          cleanupTunnelSessionDir(sessionId)
          throw err
        }
        if (entry.evicted || connections.get(id)?.get(key) !== entry) {
          entry.evicted = true
          rf.close()
          cleanupTunnelSessionDir(sessionId)
          throw new Error('SSH 文件连接已关闭')
        }
        return rf
      }),
    }
    item = entry
    bucket.set(key, entry)
  }
  const activeEntry = item
  activeEntry.inFlight += 1
  activeEntry.lastUsedAt = Date.now()
  clearEntryIdleTimer(activeEntry)
  try {
    let client: RemoteFiles
    try { client = await activeEntry.client } catch (error) {
      const initCode = (error as { code?: unknown } | undefined)?.code
      if (initCode === 'TUNNEL_REQUEST_TIMEOUT' || initCode === 'TUNNEL_CIRCUIT_OPEN') {
        recordPoolTimeout(activeEntry, error, activeEntry.instance)
      }
      evictConnection(id, key, activeEntry)
      throw error
    }
    let reply: any
    try { reply = await client.call(operation, args, timeout) } catch (error) {
      const errCode = (error as { code?: unknown } | undefined)?.code
      if (errCode === 'TUNNEL_REQUEST_TIMEOUT' || errCode === 'TUNNEL_CIRCUIT_OPEN') {
        recordPoolTimeout(activeEntry, error, client)
        evictConnection(id, key, activeEntry)
      } else if (client.consecutiveTimeouts >= MAX_CONSECUTIVE_REMOTE_TIMEOUTS || isFatalTunnelError(error, client)) {
        evictConnection(id, key, activeEntry)
      }
      throw error
    }
    hostConsecutiveTimeouts.delete(hostKey)
    const value = JSON.parse(reply.content[0].text)
    if (reply.isError) throw remoteError(value.error || '远程文件操作失败')
    return value
  } finally {
    activeEntry.inFlight = Math.max(0, activeEntry.inFlight - 1)
    activeEntry.lastUsedAt = Date.now()
    if (!activeEntry.evicted && isEntryIdle(activeEntry)) {
      armEntryIdleTimer(id, activeEntry)
      evictOldestIdleIfOverCapacity(id, MAX_CONNECTIONS_PER_ID)
    }
  }
}

const activeTunnelTools = new Set<() => void>()
export function closeRemote(id: string) {
  const bucket = connections.get(id)
  if (bucket) {
    for (const item of bucket.values()) hostConsecutiveTimeouts.delete(item.hostKey)
  }
  evictConnection(id)
}
export function closeRemoteTarget(id: string, target: RemoteTarget) {
  hostConsecutiveTimeouts.delete(hostCircuitKey(target))
  evictConnection(id, JSON.stringify(target))
}

export function matchesHostTargetKey(
  targetKeyJson: string,
  hostId: string,
  specs: Array<Partial<RemoteTarget> | undefined>,
): boolean {
  let parsed: Partial<RemoteTarget>
  try { parsed = JSON.parse(targetKeyJson) as Partial<RemoteTarget> } catch { return false }
  if (!parsed || typeof parsed !== 'object') return false
  if (parsed.credentialId && parsed.credentialId === hostId) return true
  for (const spec of specs) {
    if (spec?.host && parsed.host === spec.host && (parsed.port ?? 22) === (spec.port ?? 22)) return true
  }
  return false
}

export const hostConnectionId = (hostId: string) =>
  'host-' + createHash('sha256').update(hostId).digest('hex').slice(0, 20)

export function evictRemoteFilesForHost(
  hostId: string,
  ...hostSpecs: Array<Partial<RemoteTarget> | undefined>
): Array<Partial<RemoteTarget>> {
  const specs = hostSpecs.filter((item): item is Partial<RemoteTarget> => Boolean(item))
  const stored = findCloudHost(hostId)
  if (stored) specs.push(stored)
  closeRemote(hostConnectionId(hostId))
  closeRemote('host-' + hostId)
  closeRemote('host-files-' + hostId)
  for (const [outerId, bucket] of [...connections.entries()]) {
    for (const [entryKey, item] of [...bucket.entries()]) {
      if (matchesHostTargetKey(entryKey, hostId, specs)) {
        hostConsecutiveTimeouts.delete(item.hostKey)
        evictConnection(outerId, entryKey, item)
      }
    }
  }
  for (const circuitKey of [...hostConsecutiveTimeouts.keys()]) {
    if (matchesHostTargetKey(circuitKey, hostId, specs)) hostConsecutiveTimeouts.delete(circuitKey)
  }
  return specs
}

export function closeAllRemoteFilesAndTools() {
  for (const id of [...connections.keys()]) closeRemote(id)
  hostConsecutiveTimeouts.clear()
  for (const closeToolSet of [...activeTunnelTools]) { try { closeToolSet() } catch {} }
  activeTunnelTools.clear()
}

/** Engine-owned MCP connection, separate from the file browser and host commands. */
export async function openTunnelTools(launch: RemoteLaunch) {
  const allowed = ['execute', 'read_file', 'write_file', 'edit_file', 'list_files']
  let client: RemoteFiles | undefined
  let closed = false
  let queue: Promise<unknown> = Promise.resolve()
  let lastObservedCwd: string | undefined
  let remoteIsWindows = false
  const liveClients = new Set<RemoteFiles>()
  const abortedClients = new WeakSet<RemoteFiles>()
  const initializedClients = new WeakMap<RemoteFiles, Promise<RemoteFiles>>()
  const spawnClient = (): RemoteFiles => {
    const created = new RemoteFiles(launch)
    liveClients.add(created)
    const unregister = () => liveClients.delete(created)
    created.child.once('exit', unregister)
    created.child.once('close', unregister)
    if (created.child.exitCode !== null || created.child.signalCode !== null) liveClients.delete(created)
    return created
  }
  const connection = async () => {
    if (closed) throw Error('Tunnel connection closed')
    const current = client && client.isAlive() ? client : (client = spawnClient())
    let initPromise = initializedClients.get(current)
    if (!initPromise) {
      initPromise = (async () => {
        const initResult = await current.ready
        const envInfo = initResult?.environment
        if (typeof envInfo?.os === 'string') remoteIsWindows = envInfo.os.toLowerCase().startsWith('win')
        const startCwd = typeof envInfo?.cwd === 'string' && envInfo.cwd.trim() ? envInfo.cwd.trim() : undefined
        if (!lastObservedCwd && startCwd) {
          lastObservedCwd = startCwd
        } else if (lastObservedCwd && (!startCwd || lastObservedCwd !== startCwd)) {
          const targetDir = lastObservedCwd
          const restoreCommand = remoteIsWindows
            ? `if (Test-Path -LiteralPath '${targetDir.replaceAll("'", "''")}' -PathType Container) { Set-Location -LiteralPath '${targetDir.replaceAll("'", "''")}' }`
            : `if [ -d '${targetDir.replaceAll("'", "'\\''")}' ]; then cd -- '${targetDir.replaceAll("'", "'\\''")}'; fi`
          const restoreReply = await current.request('tools/call', { name: 'execute', arguments: { command: restoreCommand, timeout: 10 } }, 15000)
          try {
            const parsed = JSON.parse(restoreReply?.content?.[0]?.text ?? '')
            if (typeof parsed?.cwd === 'string' && parsed.cwd.trim()) lastObservedCwd = parsed.cwd.trim()
          } catch {}
        }
        return current
      })()
      initializedClients.set(current, initPromise)
    }
    try { await initPromise } catch (err) {
      if (client === current) client = undefined
      current.close(true)
      throw err
    }
    if (closed) {
      if (client === current) client = undefined
      current.close(true)
      throw Error('Tunnel connection closed')
    }
    return current
  }
  const close = () => {
    closed = true
    activeTunnelTools.delete(close)
    client = undefined
    for (const tracked of [...liveClients]) tracked.close(abortedClients.has(tracked))
  }
  activeTunnelTools.add(close)
  try {
    const catalog = await (await connection()).request('tools/list', {})
    const tools = (catalog.tools as { name: string; description: string; inputSchema: Record<string, unknown> }[]).filter((tool) => allowed.includes(tool.name))
    if (allowed.some((name) => !tools.some((tool) => tool.name === name))) throw Error('Tunnel workspace tools are missing')
    const perform = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
      if (!allowed.includes(name)) throw Error('Only Tunnel workspace tools are permitted')
      if (closed) throw Error('Tunnel connection closed')
      if (signal?.aborted) throw Error('Interrupted')
      const current = await connection()
      if (closed) { current.close(true); throw Error('Tunnel connection closed') }
      if (signal?.aborted) throw Error('Interrupted')
      let cancelled = false
      const cancel = () => {
        if (cancelled) return
        cancelled = true
        abortedClients.add(current)
        if (client === current) client = undefined
        if (closed || !current.isAlive()) { current.close(true); return }
        try {
          current.child.stdin.write(protocolJson({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }) + '\n')
          void current.request('ping', {}, 2500).catch(() => {}).finally(() => current.close(closed))
        } catch { current.close(true) }
      }
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        const reply = await current.request('tools/call', { name, arguments: args }, name === 'execute' ? (Math.min(600, Math.max(0.1, Number(args.timeout) || 120)) + 10) * 1000 : 30000)
        if (cancelled || signal?.aborted) throw Error('Interrupted')
        if (name === 'execute') {
          try {
            const parsed = JSON.parse(reply?.content?.[0]?.text ?? '')
            if (typeof parsed?.cwd === 'string' && parsed.cwd.trim()) lastObservedCwd = parsed.cwd.trim()
          } catch {}
        }
        return reply
      } catch (error) { cancel(); throw error } finally { signal?.removeEventListener('abort', cancel) }
    }
    return {
      tools,
      close,
      call(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
        if (closed) return Promise.reject(Error('Tunnel connection closed'))
        const result = queue.then(() => perform(name, args, signal))
        queue = result.catch(() => {})
        return result
      },
    }
  } catch (error) { close(); throw error }
}
