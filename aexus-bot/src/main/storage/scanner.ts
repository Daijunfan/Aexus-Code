import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { LibraryDomainId } from '../../shared/library-api'
import { APP_HOME } from '../../shared/protocol'
import type { StorageCleanupMode } from '../../shared/storage-governance'
import { atomicJson, invalidateCachedJsonFile, readJson } from '../atomic-file'
import { cancelGroupPersist, deleteGroupFileSafe, directory as chatDirectory, flushGroupIfNotInFlight, restoreGroupFileFromDisk } from '../chat-group-store'
import { cancelDirectPersist, deleteDirectFileSafe, directDirectory, flushDirectIfNotInFlight, invalidateDirectConversationCache, restoreDirectFileFromDisk } from '../direct-messages'
import { cancelTranscriptPersist, deleteTranscriptFileSafe, flushTranscriptIfNotInFlight, restoreTranscriptFromDisk, transcriptDirectory } from '../transcripts'
import { invalidateWorkspacePathCache } from '../workspaces'
import { resolveSafePath } from './guard'

export const CACHE_DIR_NAMES = new Set([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.next',
  '.cache',
  '.turbo',
  '.parcel-cache',
  '.pytest_cache',
  'dist',
  'build',
  'out',
  'tmp',
  '.tmp',
])

export const CACHE_FILE_EXT = new Set(['log', 'tmp', 'temp', 'bak', 'dmp'])
export const PROTECTED_SYSTEM_DIRS = new Set(['.git', '.aexus-bot', '.margin-reader', '.mininotion'])


export type StorageHistoryState = {
  version: 1
  snapshots: Array<{
    at: number
    totalBytes: number
    totalFiles: number
    domains: Record<string, { bytes: number; files: number }>
  }>
}

export type TrashManifest = {
  version: 1
  trashId: string
  createdAt: number
  ownerEmployeeId?: string
  domain: LibraryDomainId
  sourceRoot: string
  items: Array<{ originalPath: string; trashedRel: string; bytes: number; isDirectory: boolean }>
  totalBytes: number
  removedFiles: number
}


const historyFile = () => path.join(APP_HOME, 'storage-history.json')
export const trashBaseDir = () => path.join(APP_HOME, 'storage-trash')

export function readHistory(): StorageHistoryState {
  return readJson<StorageHistoryState>(
    historyFile(),
    () => ({ version: 1, snapshots: [] }),
    (v) => (v as StorageHistoryState)?.version === 1 && Array.isArray((v as StorageHistoryState)?.snapshots),
  )
}

export function saveHistory(state: StorageHistoryState): void {
  atomicJson(historyFile(), { version: 1, snapshots: state.snapshots.slice(-30) }, true)
}


type ScannedEntry = {
  fullPath: string
  relPath: string
  bytes: number
  modifiedAt: number
  ext: string
  isCache: boolean
  cacheCategory?: string
}

export function walkStorageTree(
  root: string,
  options: { maxEntries?: number; staleCutoffMs?: number; includeDuplicates?: boolean; top?: number } = {},
) {
  const maxEntries = options.maxEntries ?? 6000
  const topN = options.top ?? 12
  const staleCutoff = options.staleCutoffMs ?? Date.now() - 14 * 86400_000
  const result = {
    exists: false,
    root,
    totalBytes: 0,
    fileCount: 0,
    dirCount: 0,
    topDirectories: [] as Array<{ relPath: string; bytes: number; fileCount: number; isCache: boolean }>,
    largestFiles: [] as Array<{ relPath: string; bytes: number; modifiedAt: number; isCache: boolean }>,
    buildArtifacts: [] as Array<{ relPath: string; kind: string; bytes: number; fileCount: number }>,
    staleFiles: [] as Array<{ relPath: string; bytes: number; modifiedAt: number }>,
    staleBytes: 0,
    reclaimableCacheBytes: 0,
    duplicates: [] as Array<{ sha256: string; bytes: number; wastedBytes: number; paths: string[] }>,
    duplicateWastedBytes: 0,
    truncated: false,
  }
  if (!root || !fs.existsSync(root)) return result
  const canonical = fs.realpathSync(root)
  if (!fs.statSync(canonical).isDirectory()) return result
  result.exists = true

  const topDirBuckets = new Map<string, { bytes: number; fileCount: number; isCache: boolean }>()
  const allFiles: ScannedEntry[] = []
  let visited = 0

  const measureSubtree = (dir: string): { bytes: number; files: number } => {
    let bytes = 0
    let files = 0
    const stack = [dir]
    while (stack.length && visited < maxEntries) {
      const cur = stack.pop()!
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const full = path.join(cur, entry.name)
        if (entry.isDirectory()) {
          result.dirCount++
          stack.push(full)
        } else if (entry.isFile()) {
          visited++
          try {
            const st = fs.statSync(full)
            bytes += st.size
            files++
          } catch {}
        }
        if (visited >= maxEntries) {
          result.truncated = true
          break
        }
      }
    }
    return { bytes, files }
  }

  const stack: Array<{ dir: string; depth: number; topKey: string | null }> = [{ dir: canonical, depth: 0, topKey: null }]
  while (stack.length && visited < maxEntries) {
    const { dir, depth, topKey } = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (PROTECTED_SYSTEM_DIRS.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      const rel = path.relative(canonical, full)
      const bucketKey = topKey ?? entry.name

      if (entry.isDirectory()) {
        result.dirCount++
        if (CACHE_DIR_NAMES.has(entry.name)) {
          const measured = measureSubtree(full)
          result.totalBytes += measured.bytes
          result.fileCount += measured.files
          result.reclaimableCacheBytes += measured.bytes
          result.buildArtifacts.push({ relPath: rel, kind: entry.name, bytes: measured.bytes, fileCount: measured.files })
          const bucket = topDirBuckets.get(bucketKey) ?? { bytes: 0, fileCount: 0, isCache: depth === 0 }
          bucket.bytes += measured.bytes
          bucket.fileCount += measured.files
          topDirBuckets.set(bucketKey, bucket)
          continue
        }
        if (depth < 8) stack.push({ dir: full, depth: depth + 1, topKey: bucketKey })
      } else if (entry.isFile()) {
        visited++
        try {
          const st = fs.statSync(full)
          const ext = path.extname(entry.name).slice(1).toLowerCase()
          const isCacheFile = CACHE_FILE_EXT.has(ext)
          result.totalBytes += st.size
          result.fileCount++
          if (isCacheFile) result.reclaimableCacheBytes += st.size
          const bucket = topDirBuckets.get(topKey ?? '(root files)') ?? { bytes: 0, fileCount: 0, isCache: false }
          bucket.bytes += st.size
          bucket.fileCount++
          topDirBuckets.set(topKey ?? '(root files)', bucket)
          allFiles.push({
            fullPath: full,
            relPath: rel,
            bytes: st.size,
            modifiedAt: st.mtimeMs,
            ext,
            isCache: isCacheFile,
            cacheCategory: isCacheFile ? `*.${ext}` : undefined,
          })
          if (st.mtimeMs < staleCutoff && st.size > 0) {
            result.staleBytes += st.size
            if (result.staleFiles.length < topN) {
              result.staleFiles.push({ relPath: rel, bytes: st.size, modifiedAt: st.mtimeMs })
            }
          }
        } catch {}
      }
      if (visited >= maxEntries) {
        result.truncated = true
        break
      }
    }
  }

  result.topDirectories = [...topDirBuckets.entries()]
    .map(([relPath, stats]) => ({ relPath, ...stats }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, topN)
  result.largestFiles = allFiles
    .slice()
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, topN)
    .map(({ relPath, bytes, modifiedAt, isCache }) => ({ relPath, bytes, modifiedAt, isCache }))
  result.buildArtifacts.sort((a, b) => b.bytes - a.bytes)
  result.staleFiles.sort((a, b) => b.bytes - a.bytes)

  if (options.includeDuplicates !== false) {
    const bySize = new Map<number, ScannedEntry[]>()
    for (const f of allFiles) {
      if (f.bytes < 1024 || f.bytes > 64 * 1024 * 1024) continue
      const list = bySize.get(f.bytes) ?? []
      list.push(f)
      bySize.set(f.bytes, list)
    }
    const dupGroups: Array<{ sha256: string; bytes: number; wastedBytes: number; paths: string[] }> = []
    let hashedCount = 0
    for (const [size, group] of bySize) {
      if (group.length < 2 || hashedCount > 150) continue
      const byHash = new Map<string, string[]>()
      for (const item of group) {
        try {
          const sha = crypto.createHash('sha256').update(fs.readFileSync(item.fullPath)).digest('hex')
          hashedCount++
          const paths = byHash.get(sha) ?? []
          paths.push(item.relPath)
          byHash.set(sha, paths)
        } catch {}
      }
      for (const [sha256, paths] of byHash) {
        if (paths.length >= 2) {
          const wastedBytes = size * (paths.length - 1)
          result.duplicateWastedBytes += wastedBytes
          dupGroups.push({ sha256, bytes: size, wastedBytes, paths })
        }
      }
    }
    result.duplicates = dupGroups.sort((a, b) => b.wastedBytes - a.wastedBytes).slice(0, topN)
  }

  return result
}

export function collectCleanupCandidates(root: string, mode: StorageCleanupMode, explicitPaths?: string[], relativeDir?: string) {
  const canonicalRoot = fs.realpathSync(root)
  const targetDir = relativeDir ? resolveSafePath(canonicalRoot, relativeDir) : canonicalRoot
  const candidates: Array<{ fullPath: string; relPath: string; bytes: number; fileCount: number; isDirectory: boolean; category: string }> = []

  const measurePath = (p: string): { bytes: number; files: number; isDirectory: boolean } => {
    const st = fs.lstatSync(p)
    if (st.isSymbolicLink()) throw Error('Cannot clean symlink directly: ' + path.relative(canonicalRoot, p))
    if (!st.isDirectory()) return { bytes: st.size, files: 1, isDirectory: false }
    let bytes = 0
    let files = 0
    const stack = [p]
    while (stack.length) {
      const cur = stack.pop()!
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        if (e.isSymbolicLink()) continue
        const child = path.join(cur, e.name)
        if (e.isDirectory()) stack.push(child)
        else if (e.isFile()) {
          bytes += fs.statSync(child).size
          files++
        }
      }
    }
    return { bytes, files, isDirectory: true }
  }

  if (mode === 'targets') {
    if (!explicitPaths?.length) throw Error('mode=targets requires non-empty paths array')
    for (const rel of explicitPaths) {
      const resolved = resolveSafePath(targetDir, rel)
      if (resolved === canonicalRoot) throw Error('Use mode=empty-dir with user authorization to empty a root directory')
      if (!fs.existsSync(resolved)) continue
      const m = measurePath(resolved)
      candidates.push({
        fullPath: resolved,
        relPath: path.relative(canonicalRoot, resolved),
        bytes: m.bytes,
        fileCount: m.files,
        isDirectory: m.isDirectory,
        category: m.isDirectory ? 'directory' : path.extname(resolved).slice(1).toLowerCase() || 'file',
      })
    }
  } else if (mode === 'empty-dir') {
    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) throw Error('Target directory does not exist')
    for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
      if (PROTECTED_SYSTEM_DIRS.has(entry.name) || entry.isSymbolicLink()) continue
      const full = path.join(targetDir, entry.name)
      const m = measurePath(full)
      candidates.push({
        fullPath: full,
        relPath: path.relative(canonicalRoot, full),
        bytes: m.bytes,
        fileCount: m.files,
        isDirectory: m.isDirectory,
        category: m.isDirectory ? 'directory' : path.extname(entry.name).slice(1).toLowerCase() || 'file',
      })
    }
  } else {
    // mode === 'cache': ONLY safe build/temp cache directories and temp/log files!
    const walkCache = (dir: string, depth: number) => {
      if (depth > 6) return
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (PROTECTED_SYSTEM_DIRS.has(entry.name) || entry.isSymbolicLink()) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (CACHE_DIR_NAMES.has(entry.name)) {
            const m = measurePath(full)
            candidates.push({
              fullPath: full,
              relPath: path.relative(canonicalRoot, full),
              bytes: m.bytes,
              fileCount: m.files,
              isDirectory: true,
              category: entry.name,
            })
          } else {
            walkCache(full, depth + 1)
          }
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).slice(1).toLowerCase()
          if (CACHE_FILE_EXT.has(ext)) {
            const st = fs.statSync(full)
            candidates.push({
              fullPath: full,
              relPath: path.relative(canonicalRoot, full),
              bytes: st.size,
              fileCount: 1,
              isDirectory: false,
              category: `*.${ext}`,
            })
          }
        }
      }
    }
    walkCache(targetDir, 0)
  }

  const byCat = new Map<string, { count: number; bytes: number }>()
  let totalBytes = 0
  let totalFiles = 0
  let dirCount = 0
  for (const c of candidates) {
    totalBytes += c.bytes
    totalFiles += c.fileCount
    if (c.isDirectory) dirCount++
    const bucket = byCat.get(c.category) ?? { count: 0, bytes: 0 }
    bucket.count += c.fileCount
    bucket.bytes += c.bytes
    byCat.set(c.category, bucket)
  }

  return {
    targetDir,
    candidates,
    preview: {
      fileCount: totalFiles,
      dirCount,
      totalBytes,
      samplePaths: candidates.slice(0, 12).map((c) => c.relPath),
      categories: [...byCat.entries()].map(([kind, stats]) => ({ kind, ...stats })).sort((a, b) => b.bytes - a.bytes),
    },
  }
}

function canonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  try {
    if (fs.existsSync(resolved)) return fs.realpathSync(resolved)
    let ancestor = path.dirname(resolved)
    let suffix = path.basename(resolved)
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor)
      if (parent === ancestor) break
      suffix = path.join(path.basename(ancestor), suffix)
      ancestor = parent
    }
    if (fs.existsSync(ancestor)) {
      return path.join(fs.realpathSync(ancestor), suffix)
    }
  } catch {}
  return resolved
}

function extractTargetChatGroupIds(targetPath: string): string[] {
  try {
    const chatsRoot = canonicalPath(chatDirectory)
    const resolved = canonicalPath(targetPath)
    if (resolved === chatsRoot || chatsRoot.startsWith(resolved + path.sep)) {
      if (!fs.existsSync(chatsRoot)) return []
      return fs
        .readdirSync(chatsRoot)
        .map((name) => /^(cg_[a-f0-9-]{36})\.json$/.exec(name)?.[1])
        .filter((gid): gid is string => Boolean(gid))
    }
    if (path.dirname(resolved) === chatsRoot) {
      const match = /^(cg_[a-f0-9-]{36})\.json$/.exec(path.basename(resolved))
      if (match) return [match[1]]
    }
  } catch {}
  return []
}

function extractTargetTranscriptIds(targetPath: string): string[] {
  try {
    const transRoot = canonicalPath(transcriptDirectory)
    const resolved = canonicalPath(targetPath)
    if (resolved === transRoot || transRoot.startsWith(resolved + path.sep)) {
      if (!fs.existsSync(transRoot)) return []
      return fs
        .readdirSync(transRoot)
        .map((name) => /^([a-z0-9_-]+)\.json$/i.exec(name)?.[1])
        .filter((tid): tid is string => Boolean(tid))
    }
    if (path.dirname(resolved) === transRoot) {
      const match = /^([a-z0-9_-]+)\.json$/i.exec(path.basename(resolved))
      if (match) return [match[1]]
    }
  } catch {}
  return []
}

function extractTargetDirectEmployeeIds(targetPath: string): string[] {
  try {
    const directRoot = canonicalPath(directDirectory)
    const resolved = canonicalPath(targetPath)
    if (resolved === directRoot || directRoot.startsWith(resolved + path.sep)) {
      return ['*']
    }
    if (resolved.startsWith(directRoot + path.sep)) {
      const relParts = path.relative(directRoot, resolved).split(path.sep)
      if (relParts.length === 1) {
        if (relParts[0] === 'media' || relParts[0] === 'uploads') return ['*']
        const match = /^([a-z0-9_-]+)\.json$/i.exec(relParts[0])
        if (match) return [match[1]]
      } else if ((relParts[0] === 'media' || relParts[0] === 'uploads') && relParts[1]) {
        return [relParts[1]]
      }
    }
  } catch {}
  return []
}

function invalidateJsonFilesUnder(targetPath: string): void {
  const normalized = targetPath.endsWith('.previous') ? targetPath.slice(0, -9) : targetPath
  if (normalized.endsWith('.json')) {
    invalidateCachedJsonFile(normalized)
  }
  try {
    if (!fs.existsSync(targetPath)) return
    const st = fs.lstatSync(targetPath)
    if (!st.isDirectory() || st.isSymbolicLink()) return
    const stack = [targetPath]
    let visited = 0
    while (stack.length && visited < 256) {
      const cur = stack.pop()!
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue
        const full = path.join(cur, e.name)
        if (e.isDirectory()) {
          stack.push(full)
        } else if (e.isFile()) {
          visited++
          const base = full.endsWith('.previous') ? full.slice(0, -9) : full
          if (base.endsWith('.json')) invalidateCachedJsonFile(base)
        }
        if (visited >= 256) break
      }
    }
  } catch {}
}

/**
 * Reconcile all in-memory stores, tombstones, generation counters, JSON parse caches,
 * and workspace path caches immediately after restoring a trashed file or directory.
 */
export function reconcileRestoredStoragePath(restoredPath: string): void {
  invalidateWorkspacePathCache(restoredPath)
  invalidateJsonFilesUnder(restoredPath)
  for (const gid of extractTargetChatGroupIds(restoredPath)) {
    restoreGroupFileFromDisk(gid)
  }
  for (const tid of extractTargetTranscriptIds(restoredPath)) {
    restoreTranscriptFromDisk(tid)
  }
  const restoredDirectIds = new Set<string>()
  for (const did of extractDirectJsonTargetIds(restoredPath)) {
    restoreDirectFileFromDisk(did)
    restoredDirectIds.add(did)
  }
  for (const empId of extractTargetDirectEmployeeIds(restoredPath)) {
    if (empId === '*') {
      invalidateDirectConversationCache()
    } else if (!restoredDirectIds.has(empId)) {
      invalidateDirectConversationCache(empId)
    }
  }
}

function extractDirectJsonTargetIds(targetPath: string): string[] {
  try {
    const directRoot = canonicalPath(directDirectory)
    const resolved = canonicalPath(targetPath)
    if (resolved === directRoot || directRoot.startsWith(resolved + path.sep)) {
      if (!fs.existsSync(directRoot)) return []
      return fs
        .readdirSync(directRoot)
        .map((name) => /^([a-z0-9_-]+)\.json$/i.exec(name)?.[1])
        .filter((id): id is string => Boolean(id))
    }
    if (path.dirname(resolved) === directRoot) {
      const m = /^([a-z0-9_-]+)\.json$/i.exec(path.basename(resolved))
      if (m) return [m[1]]
    }
  } catch {}
  return []
}

export function executeCandidatesCleanup(
  root: string,
  domain: LibraryDomainId,
  candidates: ReturnType<typeof collectCleanupCandidates>['candidates'],
  options: { recoverable: boolean; ownerEmployeeId?: string },
): { removedFiles: number; freedBytes: number; trashId?: string } {
  let removedFiles = 0
  let freedBytes = 0
  if (!candidates.length) return { removedFiles: 0, freedBytes: 0 }

  if (!options.recoverable) {
    for (const c of candidates) {
      if (!fs.existsSync(c.fullPath)) continue
      const groupIds = extractTargetChatGroupIds(c.fullPath)
      const transcriptIds = extractTargetTranscriptIds(c.fullPath)
      const directJsonIds = extractDirectJsonTargetIds(c.fullPath)
      const directEmpIds = extractTargetDirectEmployeeIds(c.fullPath)
      invalidateJsonFilesUnder(c.fullPath)
      for (const gid of groupIds) deleteGroupFileSafe(gid)
      for (const tid of transcriptIds) deleteTranscriptFileSafe(tid)
      for (const did of directJsonIds) deleteDirectFileSafe(did)
      if (fs.existsSync(c.fullPath)) fs.rmSync(c.fullPath, { recursive: true, force: true })
      for (const empId of directEmpIds) {
        if (empId === '*') invalidateDirectConversationCache()
        else if (!directJsonIds.includes(empId)) invalidateDirectConversationCache(empId)
      }
      invalidateWorkspacePathCache(c.fullPath)
      removedFiles += c.fileCount
      freedBytes += c.bytes
    }
    return { removedFiles, freedBytes }
  }

  const trashId = 'trash_' + crypto.randomUUID()
  const batchDir = path.join(trashBaseDir(), trashId)
  const payloadDir = path.join(batchDir, 'items')
  fs.mkdirSync(payloadDir, { recursive: true, mode: 0o700 })
  const manifestItems: TrashManifest['items'] = []

  for (const [idx, c] of candidates.entries()) {
    const groupIds = extractTargetChatGroupIds(c.fullPath)
    const transcriptIds = extractTargetTranscriptIds(c.fullPath)
    const directJsonIds = extractDirectJsonTargetIds(c.fullPath)
    const directEmpIds = extractTargetDirectEmployeeIds(c.fullPath)
    // Materialize any timer-pending committed messages onto disk before moving to recoverable trash
    // (while leaving any already in-flight write untouched so anti-zombie cleanup intercepts it).
    for (const gid of groupIds) flushGroupIfNotInFlight(gid)
    for (const tid of transcriptIds) flushTranscriptIfNotInFlight(tid)
    for (const did of directJsonIds) flushDirectIfNotInFlight(did)
    if (!fs.existsSync(c.fullPath)) continue
    invalidateJsonFilesUnder(c.fullPath)
    for (const gid of groupIds) cancelGroupPersist(gid)
    for (const tid of transcriptIds) cancelTranscriptPersist(tid)
    for (const did of directJsonIds) cancelDirectPersist(did)
    const trashedRel = `${idx}-${path.basename(c.fullPath)}`
    const dest = path.join(payloadDir, trashedRel)
    try {
      fs.renameSync(c.fullPath, dest)
    } catch {
      fs.cpSync(c.fullPath, dest, { recursive: true })
      fs.rmSync(c.fullPath, { recursive: true, force: true })
    }
    for (const gid of groupIds) deleteGroupFileSafe(gid)
    for (const tid of transcriptIds) deleteTranscriptFileSafe(tid)
    for (const did of directJsonIds) deleteDirectFileSafe(did)
    for (const empId of directEmpIds) {
      if (empId === '*') invalidateDirectConversationCache()
      else if (!directJsonIds.includes(empId)) invalidateDirectConversationCache(empId)
    }
    invalidateWorkspacePathCache(c.fullPath)
    manifestItems.push({ originalPath: c.fullPath, trashedRel, bytes: c.bytes, isDirectory: c.isDirectory })
    removedFiles += c.fileCount
    freedBytes += c.bytes
  }

  const manifest: TrashManifest = {
    version: 1,
    trashId,
    createdAt: Date.now(),
    ...(options.ownerEmployeeId ? { ownerEmployeeId: options.ownerEmployeeId } : {}),
    domain,
    sourceRoot: fs.realpathSync(root),
    items: manifestItems,
    totalBytes: freedBytes,
    removedFiles,
  }
  atomicJson(path.join(batchDir, 'manifest.json'), manifest, true)
  return { removedFiles, freedBytes, trashId }
}

