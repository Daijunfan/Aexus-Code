import { storageFolderName } from '../shared/storage-folder'
import { allocateUniqueSlug, employeeFolderSlug, RESERVED_WORKSPACE_CONTAINER_SET } from '../shared/directory-names'
import { cloudHostTarget, findCloudHost } from './cloud-hosts'
import { randomUUID } from 'node:crypto'
import { employeeSettings, type Store } from '../shared/types'
import { chooseEmployeeWorkspace, cloudDirectory, cloudRelative, normalizeRemotePath, sameRemotePath } from './workspaces'
import path from 'node:path'
import type { RemoteTarget } from '../shared/remote'
import {
  RemoteFiles,
  cleanupTunnelSessionDir,
  closeAllRemoteFilesAndTools,
  evictRemoteFilesForHost,
  hostConnectionId,
  isFatalTunnelError,
  matchesHostTargetKey,
  prepareRemote,
  remoteError,
  remoteFiles,
} from './tunnel-files'

export {
  tunnelDirectory,
  python,
  tunnelConfig,
  checkRemote,
  pingRemote,
  prepareRemote,
  isFatalTunnelError,
  RemoteFiles,
  remoteFilesPoolStats,
  remoteFiles,
  closeRemote,
  closeRemoteTarget,
  hostConnectionId,
  openTunnelTools,
  type RemoteLaunch,
} from './tunnel-files'

/** Employee creation uses the same directory contract locally and under centralized workspaces or a selected Cloud Host. */
export async function resolveEmployeeWorkspace(
  store: Readonly<Store>,
  opts: {
    title: string
    folderName?: string
    cwd?: string
    directoryMode?: string
    id?: string
    preview?: boolean
    workspaceMode?: 'local' | 'cloud'
    hostId?: string | null
    remoteDir?: string
    allowSharedWithId?: string
  },
): Promise<{ cwd: string; remoteRoot?: string; remote?: RemoteTarget }> {
  const existing = opts.id ? store.sessions.find((card) => card.id === opts.id) : undefined
  const existingConfig = existing ? employeeSettings(store, existing) : undefined
  const explicitLocal = opts.workspaceMode === 'local' || opts.hostId === null || opts.hostId === ''
  const explicitHostId = typeof opts.hostId === 'string' && opts.hostId.trim() ? opts.hostId.trim() : undefined
  const hostId = explicitLocal ? undefined : explicitHostId ?? (existingConfig?.mode === 'cloud' ? existingConfig.hostId : undefined)
  if (opts.workspaceMode === 'cloud' && !hostId) throw new Error('请先选择已注册的云主机')
  if (!hostId) {
    const sharedCard = opts.allowSharedWithId ? store.sessions.find((card) => card.id === opts.allowSharedWithId) : undefined
    const localOwnerId = opts.allowSharedWithId
      ? sharedCard && employeeSettings(store, sharedCard).mode === 'build'
        ? sharedCard.id
        : undefined
      : explicitLocal
        ? existingConfig?.mode === 'build'
          ? opts.id
          : undefined
        : opts.id
    return {
      cwd: chooseEmployeeWorkspace(
        store,
        opts.title,
        opts.folderName,
        opts.cwd,
        opts.directoryMode,
        localOwnerId,
        opts.preview,
      ),
    }
  }
  if (opts.directoryMode !== undefined && !['default', 'bind', 'create', 'existing'].includes(opts.directoryMode)) {
    throw new Error('请选择默认生成或绑定已有文件夹')
  }
  const sameHostExisting = existing && existingConfig?.mode === 'cloud' && existingConfig.hostId === hostId ? existing : undefined
  const explicitRemoteDir = opts.remoteDir?.trim() || undefined
  const explicitCwd = opts.cwd?.trim() || undefined
  const generated = opts.directoryMode === 'default' || (!opts.directoryMode && !explicitCwd)
  const initialRemoteBase = explicitRemoteDir ?? sameHostExisting?.remoteRoot ?? (!generated && explicitCwd ? explicitCwd : undefined)
  let targetHost = cloudHostTarget(hostId, initialRemoteBase)
  let config = { mode: 'cloud' as const, hostId, directory: targetHost.directory, remote: targetHost }
  const explicitFolderName = opts.folderName?.trim()
  const ownId = opts.allowSharedWithId ?? opts.id
  let name: string
  if (explicitFolderName) {
    name = storageFolderName(explicitFolderName)
  } else if (generated) {
    const baseSlug = employeeFolderSlug(opts.title)
    const connId = hostConnectionId(hostId)
    const pathsCheck = targetHost.os === 'windows' ? path.win32 : path.posix
    const usedOnHost = new Set(
      store.sessions
        .filter((c) => !c.deleting && c.id !== ownId && c.hostId === hostId)
        .map((c) => normalizeRemotePath(targetHost.os, pathsCheck.resolve(c.cwd))),
    )
    name = await allocateUniqueSlug(
      baseSlug,
      async (candidate) => {
        if (RESERVED_WORKSPACE_CONTAINER_SET.has(candidate)) return true
        const candTarget = cloudDirectory(config, candidate)
        if (
          ownId &&
          store.sessions.some((c) => c.id === ownId && c.hostId === hostId && sameRemotePath(targetHost.os, c.cwd, candTarget))
        ) {
          return false
        }
        if (usedOnHost.has(normalizeRemotePath(targetHost.os, pathsCheck.resolve(candTarget)))) return true
        if (opts.preview) return false
        try {
          const info = await remoteFiles(connId, targetHost, 'copy-info', { path: cloudRelative(config, candTarget) })
          return Boolean(info?.exists)
        } catch {
          return false
        }
      },
      ownId ?? opts.title,
    )
  } else {
    name = employeeFolderSlug(opts.title)
  }
  if (!generated && !explicitCwd && !explicitRemoteDir) throw new Error('请选择云端工作文件夹')
  if (generated && (!name || name === '.' || name === '..' || /[\\/\0]/.test(name))) {
    throw new Error('默认文件夹名称不能含路径分隔符')
  }
  const requested = generated ? name : explicitCwd || explicitRemoteDir || ''
  let target = cloudDirectory(config, requested)
  let rel = cloudRelative(config, target)
  const paths = targetHost.os === 'windows' ? path.win32 : path.posix
  const requestedAbsolute = paths.isAbsolute(requested) || (targetHost.os === 'windows' && /^[a-z]:[\\/]/i.test(requested))
  const escapesBase =
    rel === '..' || rel.startsWith('../') || paths.isAbsolute(rel) || (targetHost.os === 'windows' && /^[a-z]:[\\/]/i.test(rel))
  if (!generated && requestedAbsolute && escapesBase) {
    targetHost = cloudHostTarget(hostId, target)
    config = { mode: 'cloud' as const, hostId, directory: targetHost.directory, remote: targetHost }
    target = cloudDirectory(config, '.')
    rel = '.'
  }
  const own = Boolean(
    ownId && store.sessions.some((c) => c.id === ownId && c.hostId === hostId && sameRemotePath(targetHost.os, c.cwd, target)),
  )
  if (generated && explicitCwd && !sameRemotePath(targetHost.os, cloudDirectory(config, explicitCwd), target)) {
    throw new Error('默认工作目录由远端父目录和文件夹名生成')
  }
  const result = await remoteFiles(hostConnectionId(hostId), targetHost, 'directory', {
    path: rel,
    create: generated || opts.directoryMode === 'create',
    exclusive: !own,
    preview: opts.preview,
  })
  return { cwd: result.path, remoteRoot: targetHost.directory, remote: { ...targetHost, directory: result.path } }
}

const EXEC_POOL_IDLE_MS = 5 * 60_000
const EXEC_POOL_MAX_PER_HOST = 2

type PooledExecEntry = {
  id: string
  key: string
  generation: number
  keyGeneration: number
  client: RemoteFiles
  busy: boolean
  idleTimer?: ReturnType<typeof setTimeout>
}

const execPool = new Map<string, PooledExecEntry[]>()
const execInflight = new Map<string, number>()
const execWaiters = new Map<string, Array<() => void>>()
const execKeyGenerations = new Map<string, number>()
let poolGeneration = 0
let execPoolPreparedTotal = 0
let execPoolReusedTotal = 0

function getExecKeyGeneration(key: string): number {
  return execKeyGenerations.get(key) ?? 0
}

function notifyExecWaiter(key: string) {
  const queue = execWaiters.get(key)
  if (!queue || queue.length === 0) return
  const next = queue.shift()!
  if (queue.length === 0) execWaiters.delete(key)
  next()
}

function destroyExecEntry(entry: PooledExecEntry) {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = undefined
  }
  const bucket = execPool.get(entry.key)
  if (bucket) {
    const idx = bucket.indexOf(entry)
    if (idx >= 0) bucket.splice(idx, 1)
    if (bucket.length === 0) execPool.delete(entry.key)
  }
  try {
    entry.client.close()
  } catch {
    /* ignore */
  }
  cleanupTunnelSessionDir(entry.id)
  notifyExecWaiter(entry.key)
}

function scheduleExecIdleEviction(entry: PooledExecEntry) {
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  entry.idleTimer = setTimeout(() => {
    if (!entry.busy) destroyExecEntry(entry)
  }, EXEC_POOL_IDLE_MS)
  entry.idleTimer.unref?.()
}

export function closeRemoteExecPoolForHost(
  hostId: string,
  ...hostSpecs: Array<Partial<RemoteTarget> | undefined>
): void {
  const specs = hostSpecs.filter(Boolean)
  const stored = findCloudHost(hostId)
  if (stored) specs.push(stored)
  const keys = new Set<string>([...execPool.keys(), ...execInflight.keys(), ...execWaiters.keys()])
  for (const key of keys) {
    if (!matchesHostTargetKey(key, hostId, specs)) continue
    execKeyGenerations.set(key, getExecKeyGeneration(key) + 1)
    const bucket = execPool.get(key)
    if (bucket) {
      for (const entry of [...bucket]) {
        destroyExecEntry(entry)
      }
    }
    const queue = execWaiters.get(key)
    if (queue) {
      execWaiters.delete(key)
      for (const wake of queue) wake()
    }
  }
}

export function closeRemoteExecPool() {
  poolGeneration += 1
  execKeyGenerations.clear()
  for (const bucket of [...execPool.values()]) {
    for (const entry of [...bucket]) {
      destroyExecEntry(entry)
    }
  }
  execPool.clear()
  for (const [key, queue] of [...execWaiters.entries()]) {
    execWaiters.delete(key)
    for (const wake of queue) wake()
  }
}

export function remoteExecPoolStats() {
  let pooled = 0
  let busy = 0
  for (const bucket of execPool.values()) {
    pooled += bucket.length
    busy += bucket.filter((e) => e.busy).length
  }
  let inflight = 0
  for (const count of execInflight.values()) inflight += count
  let queued = 0
  for (const queue of execWaiters.values()) queued += queue.length
  return {
    hosts: execPool.size,
    pooled,
    busy,
    idle: pooled - busy,
    inflight,
    queued,
    generation: poolGeneration,
    preparedTotal: execPoolPreparedTotal,
    reusedTotal: execPoolReusedTotal,
  }
}

async function acquireExecEntry(
  target: RemoteTarget,
  expectedGen = poolGeneration,
): Promise<{ entry: PooledExecEntry; reused: boolean }> {
  const key = JSON.stringify(target)
  const startGen = expectedGen
  const startKeyGen = getExecKeyGeneration(key)
  while (true) {
    if (poolGeneration !== startGen || getExecKeyGeneration(key) !== startKeyGen) {
      throw new Error('SSH 文件连接已关闭')
    }
    const bucket = execPool.get(key)
    if (bucket) {
      for (const stale of bucket.filter((e) => !e.busy && !e.client.isAlive())) {
        destroyExecEntry(stale)
      }
    }
    const liveBucket = execPool.get(key) ?? []
    const idle = liveBucket.find(
      (e) => !e.busy && e.generation === startGen && e.keyGeneration === startKeyGen && e.client.isAlive(),
    )
    if (idle) {
      if (idle.idleTimer) {
        clearTimeout(idle.idleTimer)
        idle.idleTimer = undefined
      }
      idle.busy = true
      execPoolReusedTotal += 1
      return { entry: idle, reused: true }
    }
    const inflightCount = execInflight.get(key) ?? 0
    if (liveBucket.length + inflightCount < EXEC_POOL_MAX_PER_HOST) {
      execInflight.set(key, inflightCount + 1)
      break
    }
    await new Promise<void>((resolve) => {
      const queue = execWaiters.get(key) ?? []
      queue.push(resolve)
      execWaiters.set(key, queue)
    })
  }

  const id = 'host-cmd-' + randomUUID()
  execPoolPreparedTotal += 1
  let registered = false
  try {
    const launch = await prepareRemote(id, 'codex', target)
    if (poolGeneration !== startGen || getExecKeyGeneration(key) !== startKeyGen) {
      cleanupTunnelSessionDir(id)
      throw new Error('SSH 文件连接已关闭')
    }
    const client = new RemoteFiles(launch)
    try {
      await client.ready
    } catch (error) {
      client.close()
      cleanupTunnelSessionDir(id)
      throw error
    }
    if (poolGeneration !== startGen || getExecKeyGeneration(key) !== startKeyGen) {
      client.close()
      cleanupTunnelSessionDir(id)
      throw new Error('SSH 文件连接已关闭')
    }
    const entry: PooledExecEntry = { id, key, generation: startGen, keyGeneration: startKeyGen, client, busy: true }
    client.child.once('close', () => {
      const list = execPool.get(key)
      if (!list) return
      const idx = list.indexOf(entry)
      if (idx >= 0) {
        if (entry.idleTimer) clearTimeout(entry.idleTimer)
        list.splice(idx, 1)
        if (list.length === 0) execPool.delete(key)
        cleanupTunnelSessionDir(entry.id)
        notifyExecWaiter(key)
      }
    })
    const currentBucket = execPool.get(key) ?? []
    currentBucket.push(entry)
    execPool.set(key, currentBucket)
    registered = true
    return { entry, reused: false }
  } finally {
    const rem = (execInflight.get(key) ?? 1) - 1
    if (rem <= 0) execInflight.delete(key)
    else execInflight.set(key, rem)
    if (!registered) notifyExecWaiter(key)
  }
}

function releaseExecEntry(entry: PooledExecEntry, healthy: boolean) {
  entry.busy = false
  const bucket = execPool.get(entry.key)
  if (
    !healthy ||
    entry.generation !== poolGeneration ||
    entry.keyGeneration !== getExecKeyGeneration(entry.key) ||
    !bucket ||
    !bucket.includes(entry) ||
    !entry.client.isAlive() ||
    bucket.length > EXEC_POOL_MAX_PER_HOST
  ) {
    destroyExecEntry(entry)
    return
  }
  scheduleExecIdleEviction(entry)
  notifyExecWaiter(entry.key)
}

/** Pooled persistent SSH MCP connection per host; reuses authenticated Tunnel sessions instead of cold-starting Python + SSH handshake on every command. */
export async function executeRemote(target: RemoteTarget, command: string, timeout = 120) {
  if (!command.trim() || !Number.isFinite(timeout) || timeout < 0.1 || timeout > 600) {
    throw new Error('command 非空，timeout 必须为 0.1–600 秒')
  }
  const startGen = poolGeneration
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { entry, reused } = await acquireExecEntry(target, startGen)
    let healthy = false
    try {
      const reply = await entry.client.request(
        'tools/call',
        { name: 'execute', arguments: { command, timeout } },
        (timeout + 10) * 1000,
      )
      healthy = true
      const result = JSON.parse(reply.content[0].text)
      if (reply.isError && typeof result.exit_code !== 'number') throw remoteError(result.error || '远程命令失败')
      return result
    } catch (error) {
      const droppedIdle =
        reused &&
        attempt === 0 &&
        entry.generation === poolGeneration &&
        poolGeneration === startGen &&
        isFatalTunnelError(error, entry.client)
      releaseExecEntry(entry, false)
      // Transparently recover once if an idle pooled SSH connection dropped before completing.
      if (droppedIdle) {
        continue
      }
      throw error
    } finally {
      if (healthy) releaseExecEntry(entry, true)
    }
  }
  throw new Error('远程命令失败')
}

export function closeRemoteForHost(
  hostId: string,
  ...hostSpecs: Array<Partial<RemoteTarget> | undefined>
): void {
  const specs = evictRemoteFilesForHost(hostId, ...hostSpecs)
  closeRemoteExecPoolForHost(hostId, ...specs)
}

export function closeRemoteFiles() {
  closeAllRemoteFilesAndTools()
  closeRemoteExecPool()
}

export const stopTunnel = closeRemoteFiles
