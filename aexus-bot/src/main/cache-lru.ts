import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { writeFileNoFollowSync } from './fs/path-guard'

export type DiskCacheLimits = {
  maxBytes: number
  maxFiles: number
  maxAgeMs?: number
  staleTmpMs?: number
}

const DEFAULT_STALE_TMP_MS = 5 * 60 * 1000

const inFlightByDir = new Map<string, Promise<void>>()
const queuedLimitsByDir = new Map<string, DiskCacheLimits>()

function isTempCacheFilename(name: string): boolean {
  return name.endsWith('.tmp') || /\.tmp-[a-z0-9-]+$/i.test(name)
}

/**
 * Atomically persists `data` to `targetPath` via a randomized `.tmp` file opened with
 * `O_CREAT | O_EXCL | O_NOFOLLOW`, rejecting symbolic links at `targetPath`, and
 * guaranteeing `.tmp` cleanup in `finally` on any write or rename failure.
 */
export async function writeAtomicCacheFile(
  targetPath: string,
  data: Buffer | Uint8Array | string,
  mode = 0o600,
): Promise<void> {
  const dir = path.dirname(targetPath)
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })

  const existing = await fsp.lstat(targetPath).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null
    throw err
  })
  if (existing?.isSymbolicLink()) {
    throw Object.assign(new Error('Refusing to overwrite symbolic link in cache'), { code: 'ELOOP' })
  }

  const rand = crypto.randomBytes(6).toString('hex')
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${rand}.tmp`
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0)

  try {
    const handle = await fsp.open(tmp, openFlags, mode)
    try {
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
      let offset = 0
      while (offset < buf.byteLength) {
        const { bytesWritten } = await handle.write(buf, offset, buf.byteLength - offset)
        if (bytesWritten <= 0) throw new Error('Short write while persisting cache file')
        offset += bytesWritten
      }
      await handle.chmod(mode).catch(() => {})
    } finally {
      await handle.close().catch(() => {})
    }

    const beforeRename = await fsp.lstat(targetPath).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null
      throw err
    })
    if (beforeRename?.isSymbolicLink()) {
      throw Object.assign(new Error('Refusing to overwrite symbolic link in cache'), { code: 'ELOOP' })
    }
    await fsp.rename(tmp, targetPath)
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {})
  }
}

/**
 * Synchronous `O_NOFOLLOW` file write delegating to canonical `fs/path-guard.ts` (`writeFileNoFollowSync` / `openNoFollowWrite`).
 */
export function writeNoFollowFileSync(
  targetPath: string,
  data: Buffer | Uint8Array | string,
  mode = 0o600,
): void {
  writeFileNoFollowSync(targetPath, data, mode)
}

type CacheFileEntry = {
  filePath: string
  size: number
  lastUsedMs: number
  mtimeMs: number
}

async function runSinglePrunePass(rootDir: string, limits: DiskCacheLimits): Promise<void> {
  const maxBytes = Math.max(0, limits.maxBytes)
  const maxFiles = Math.max(0, limits.maxFiles)
  const staleTmpMs = limits.staleTmpMs ?? DEFAULT_STALE_TMP_MS
  const now = Date.now()

  const rootStat = await fsp.lstat(rootDir).catch(() => null)
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return

  const entries: CacheFileEntry[] = []
  let totalBytes = 0

  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const currentDir = stack.pop()!
    let dirents: fs.Dirent[]
    try {
      dirents = await fsp.readdir(currentDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of dirents) {
      const fullPath = path.join(currentDir, dirent.name)
      let st: fs.Stats
      try {
        st = await fsp.lstat(fullPath)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) {
        await fsp.unlink(fullPath).catch(() => {})
        continue
      }
      if (st.isDirectory()) {
        stack.push(fullPath)
        continue
      }
      if (!st.isFile()) continue

      if (isTempCacheFilename(dirent.name)) {
        const ageMs = now - (st.mtimeMs || st.ctimeMs || 0)
        if (ageMs >= staleTmpMs) {
          await fsp.rm(fullPath, { force: true }).catch(() => {})
        }
        continue
      }

      const lastUsedMs = Math.max(st.atimeMs || 0, st.mtimeMs || 0)
      if (limits.maxAgeMs !== undefined && limits.maxAgeMs >= 0 && now - lastUsedMs > limits.maxAgeMs) {
        await fsp.rm(fullPath, { force: true }).catch(() => {})
        continue
      }

      entries.push({
        filePath: fullPath,
        size: st.size,
        lastUsedMs,
        mtimeMs: st.mtimeMs || 0,
      })
      totalBytes += st.size
    }
  }

  if (entries.length <= maxFiles && totalBytes <= maxBytes) return

  entries.sort(
    (a, b) =>
      a.lastUsedMs - b.lastUsedMs ||
      a.mtimeMs - b.mtimeMs ||
      a.filePath.localeCompare(b.filePath),
  )

  let count = entries.length
  for (const entry of entries) {
    if (count <= maxFiles && totalBytes <= maxBytes) break
    await fsp.rm(entry.filePath, { force: true }).catch(() => {})
    count -= 1
    totalBytes -= entry.size
  }
}

/**
 * Serialized per-directory bounded LRU disk cache pruner.
 * Removes stale `*.tmp` files older than `staleTmpMs` (default 5 minutes), unlinks entries
 * exceeding `maxAgeMs`, and evicts least-recently-used files (`atimeMs`/`mtimeMs` ascending)
 * until both file count `<= maxFiles` and total bytes `<= maxBytes`.
 */
export function pruneDiskCacheDir(dir: string, limits: DiskCacheLimits): Promise<void> {
  const key = path.resolve(dir)
  const active = inFlightByDir.get(key)
  if (active) {
    const prev = queuedLimitsByDir.get(key)
    queuedLimitsByDir.set(
      key,
      prev
        ? {
            maxBytes: Math.min(prev.maxBytes, limits.maxBytes),
            maxFiles: Math.min(prev.maxFiles, limits.maxFiles),
            maxAgeMs:
              prev.maxAgeMs !== undefined && limits.maxAgeMs !== undefined
                ? Math.min(prev.maxAgeMs, limits.maxAgeMs)
                : (limits.maxAgeMs ?? prev.maxAgeMs),
            staleTmpMs:
              prev.staleTmpMs !== undefined && limits.staleTmpMs !== undefined
                ? Math.min(prev.staleTmpMs, limits.staleTmpMs)
                : (limits.staleTmpMs ?? prev.staleTmpMs),
          }
        : limits,
    )
    return active
  }

  const runner = (async () => {
    let nextLimits: DiskCacheLimits | undefined = limits
    while (nextLimits) {
      const current = nextLimits
      await runSinglePrunePass(key, current)
      nextLimits = queuedLimitsByDir.get(key)
      if (nextLimits) queuedLimitsByDir.delete(key)
    }
  })().finally(() => {
    inFlightByDir.delete(key)
    queuedLimitsByDir.delete(key)
  })

  inFlightByDir.set(key, runner)
  return runner
}
