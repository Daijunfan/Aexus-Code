import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {hostname} from 'node:os'
import {spawnSync} from 'node:child_process'
import {APP_HOME,SOCKET_PATH} from '../shared/protocol'

export type RuntimeLockOptions = {
  homeDir?: string
  socketPath?: string
  probeTimeoutMs?: number
}

type LockPayload = {
  pid: number
  host: string
  nonce: string
}

const EVICT_LOCK_STALE_MS = 5_000
const MAX_LOCK_ATTEMPTS = 6
const SYNC_SPIN_WAIT_MS = 4
const syncSleepBuf = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  try {
    Atomics.wait(syncSleepBuf, 0, 0, ms)
  } catch {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      /* Fallback busy wait on worker threads disallowing Atomics.wait. */
    }
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function parseLockPayload(raw: string): LockPayload {
  const parsed = JSON.parse(raw)
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof parsed.pid !== 'number' ||
    typeof parsed.host !== 'string' ||
    typeof parsed.nonce !== 'string'
  ) {
    throw new Error('Malformed runtime.lock payload')
  }
  return parsed as LockPayload
}

function readExistingLockSync(file: string): { stat: fs.BigIntStats; payload: LockPayload } | null {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stat) return null
  if (stat.isSymbolicLink()) {
    throw new Error('Invalid runtime.lock; inspect the service before removing it')
  }
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    return { stat, payload: parseLockPayload(raw) }
  } catch {
    throw new Error('Invalid runtime.lock; inspect the service before removing it')
  }
}

/**
 * Create a fully populated lockfile exclusively so peers never observe a 0-byte file
 * or overwrite a concurrent winner (`link(2)` is atomic and fails with `EEXIST`).
 */
function createExclusivePopulatedLockSync(file: string, serialized: string): bigint {
  const staging = `${file}.init.${process.pid}.${randomUUID()}.tmp`
  try {
    const fd = fs.openSync(staging, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    let ino: bigint
    try {
      fs.writeFileSync(fd, serialized, 'utf8')
      ino = fs.fstatSync(fd, { bigint: true }).ino
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.linkSync(staging, file)
      return ino
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException).code
      if (code === 'EEXIST') throw linkErr
      // Filesystems without hardlink support fall back to direct O_CREAT | O_EXCL open.
      const exclFd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
      try {
        fs.writeFileSync(exclFd, serialized, 'utf8')
        return fs.fstatSync(exclFd, { bigint: true }).ino
      } finally {
        fs.closeSync(exclFd)
      }
    }
  } finally {
    fs.rmSync(staging, { force: true })
  }
}

function tryAcquireEvictMutexSync(evictFile: string): boolean {
  try {
    const fd = fs.openSync(evictFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    try {
      fs.writeFileSync(fd, String(process.pid), 'utf8')
    } finally {
      fs.closeSync(fd)
    }
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const st = fs.lstatSync(evictFile, { throwIfNoEntry: false })
    if (st && Date.now() - st.mtimeMs > EVICT_LOCK_STALE_MS) {
      try {
        const staleTmp = `${evictFile}.expired.${process.pid}.${Date.now()}`
        fs.renameSync(evictFile, staleTmp)
        fs.rmSync(staleTmp, { force: true })
      } catch {}
    }
    return false
  }
}

function evictVerifiedStaleLockSync(file: string, expectedIno: bigint, expectedNonce: string): boolean {
  const evictFile = `${file}.evict`
  if (!tryAcquireEvictMutexSync(evictFile)) {
    return false
  }
  try {
    const current = readExistingLockSync(file)
    if (!current) return true
    if (current.stat.ino !== expectedIno || current.payload.nonce !== expectedNonce) {
      return false
    }
    if (current.payload.host === hostname() && isPidAlive(current.payload.pid)) {
      throw new Error('Aexus Bot already owns this data directory (PID ' + current.payload.pid + ')')
    }
    const staleTemp = `${file}.stale.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
    try {
      fs.renameSync(file, staleTemp)
      fs.rmSync(staleTemp, { force: true })
      return true
    } catch (error) {
      fs.rmSync(staleTemp, { force: true })
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw error
    }
  } finally {
    fs.rmSync(evictFile, { force: true })
  }
}

function buildReleaseHandler(file: string, acquiredIno: bigint, nonce: string): () => void {
  let released = false
  const release = () => {
    if (released) return
    released = true
    const evictFile = `${file}.evict`
    const hasMutex = tryAcquireEvictMutexSync(evictFile)
    try {
      const current = readExistingLockSync(file)
      if (!current) return
      if (current.stat.ino === acquiredIno && current.payload.nonce === nonce) {
        const trash = `${file}.rel.${process.pid}.${randomUUID().slice(0, 8)}`
        try {
          fs.renameSync(file, trash)
          fs.rmSync(trash, { force: true })
        } catch {
          try {
            const recheck = readExistingLockSync(file)
            if (recheck && recheck.stat.ino === acquiredIno && recheck.payload.nonce === nonce) {
              fs.unlinkSync(file)
            }
          } catch {}
        }
      }
    } catch {
      /* Ignore cleanup races during process teardown. */
    } finally {
      if (hasMutex) fs.rmSync(evictFile, { force: true })
    }
  }
  process.once('exit', release)
  return () => {
    process.removeListener('exit', release)
    release()
  }
}

function acquireLockFileCoreSync(homeDir: string): { file: string; release: () => void } {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const file = path.join(homeDir, 'runtime.lock')
  const nonce = randomUUID()
  const serialized = JSON.stringify({ pid: process.pid, host: hostname(), nonce })
  let acquiredIno: bigint | undefined

  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt++) {
    try {
      acquiredIno = createExclusivePopulatedLockSync(file, serialized)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = readExistingLockSync(file)
      if (!existing) {
        // Peer just released or finished evicting stale lock; retry immediately.
        continue
      }
      const { stat: oldStat, payload: old } = existing
      if (old.host !== hostname()) {
        throw new Error('Data directory is already owned by a different host')
      }
      if (isPidAlive(old.pid)) {
        throw new Error('Aexus Bot already owns this data directory (PID ' + old.pid + ')')
      }
      if (attempt === MAX_LOCK_ATTEMPTS - 1) {
        throw new Error('Runtime lock changed; retry startup')
      }
      const evicted = evictVerifiedStaleLockSync(file, oldStat.ino, old.nonce)
      if (!evicted) {
        sleepSync(SYNC_SPIN_WAIT_MS)
      }
    }
  }

  if (acquiredIno === undefined) {
    throw new Error('Runtime lock changed; retry startup')
  }
  return { file, release: buildReleaseHandler(file, acquiredIno, nonce) }
}

function probeExistingSocketAsync(socketPath: string, timeoutMs: number): Promise<'active' | 'inactive'> {
  return new Promise((resolve) => {
    let settled = false
    const socket = net.createConnection(socketPath)
    const finish = (state: 'active' | 'inactive') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.destroy()
      resolve(state)
    }
    const timer = setTimeout(() => finish('active'), timeoutMs)
    timer.unref?.()
    socket.once('connect', () => finish('active'))
    socket.once('error', () => finish('inactive'))
  })
}

/** One writer per data directory, acquired before any startup migration. */
export function acquireRuntimeLock(options?: RuntimeLockOptions): () => void {
  const homeDir = options?.homeDir ?? APP_HOME
  const socketPath = options?.socketPath ?? SOCKET_PATH
  const { release } = acquireLockFileCoreSync(homeDir)
  try {
    // An older desktop may not yet have a lock. Probe its endpoint before migration.
    if (process.platform !== 'win32' && fs.existsSync(socketPath)) {
      const probe = spawnSync(
        process.execPath,
        [
          '-e',
          `const s=require('node:net').connect(process.argv[1]);s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(2),1000)`,
          socketPath,
        ],
        {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          timeout: options?.probeTimeoutMs ? Math.max(options.probeTimeoutMs * 2, 1000) : 2000,
          stdio: 'ignore',
        },
      )
      if (probe.status !== 1) {
        throw new Error('An existing service owns or is probing this data directory')
      }
    }
  } catch (err) {
    release()
    throw err
  }
  return release
}

/** Async startup variant probing existing Unix domain sockets via non-blocking net.createConnection. */
export async function acquireRuntimeLockAsync(options?: RuntimeLockOptions): Promise<() => void> {
  const homeDir = options?.homeDir ?? APP_HOME
  const socketPath = options?.socketPath ?? SOCKET_PATH
  const probeTimeoutMs = options?.probeTimeoutMs ?? 500
  const { release } = acquireLockFileCoreSync(homeDir)
  try {
    if (process.platform !== 'win32' && fs.existsSync(socketPath)) {
      const socketStatus = await probeExistingSocketAsync(socketPath, probeTimeoutMs)
      if (socketStatus !== 'inactive') {
        throw new Error('An existing service owns or is probing this data directory')
      }
    }
  } catch (err) {
    release()
    throw err
  }
  return release
}
