import fs from 'node:fs'
import path from 'node:path'
import { assetFileKind } from '../../shared/asset-presentation'
import { type LibraryDomainId } from '../../shared/library-api'
import { employeeSettings } from '../../shared/types'
import { catalogReadOnly as chatCatalog } from '../chat-group-store'
import { groupMediaRoot } from '../chat-groups'
import { all as queryChannels } from '../channel-store'
import { workspaceForMember } from '../conversation-workspaces'
import { directMediaRoot } from '../direct-messages'
import { sharedDirectory } from '../shared-directory'
import { readStoreReadOnly } from '../store'
import { buildLibrarySnippet, LIBRARY_SKIP_DIRS, LIBRARY_TEXT_EXTENSIONS } from './search-schema'

export const TEXT_EXTENSIONS = LIBRARY_TEXT_EXTENSIONS
export const SKIP_DIRS = LIBRARY_SKIP_DIRS
export const buildSnippet = buildLibrarySnippet

export const READER_COMPATIBLE_EXT = new Set([
  'pdf',
  'epub',
  'mobi',
  'azw3',
  'docx',
  'doc',
  'rtf',
  'md',
  'markdown',
  'txt',
  'html',
  'htm',
  'xhtml',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'mp3',
  'm4a',
  'wav',
  'mp4',
  'mov',
  'webm',
])

export const OVERVIEW_TTL_MS = 60_000
export const DIRECT_STORAGE_TTL_MS = 60_000
export const MAX_WALK_BYTES_ENTRIES = 5000
export const MAX_HIGHLIGHT_CANDIDATES = 20
export const LOCAL_SCAN_CONCURRENCY = 4
const MEDIA_ROOT_CACHE_TTL_MS = 5_000

const mediaRootExistsCache = new Map<string, { at: number; exists: boolean }>()

export function invalidateDomainRootsCache(): void {
  mediaRootExistsCache.clear()
}

export const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<Array<R | undefined>> {
  if (!items.length) return []
  const cap = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R | undefined>(items.length)
  let cursor = 0
  const runners = Array.from({ length: cap }, async () => {
    while (true) {
      if (shouldStop?.()) return
      const idx = cursor++
      if (idx >= items.length) return
      results[idx] = await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
  return results
}

export function insertBounded<T>(list: T[], item: T, limit: number, before: (a: T, b: T) => number): void {
  let index = 0
  while (index < list.length && before(list[index], item) <= 0) index++
  if (index >= limit) return
  list.splice(index, 0, item)
  if (list.length > limit) list.pop()
}

export function isReaderCompatibleFile(name: string): boolean {
  const ext = name.split('.').at(-1)?.toLowerCase() ?? ''
  return READER_COMPATIBLE_EXT.has(ext)
}

export type ScannedFile = {
  name: string
  relPath: string
  fullPath: string
  bytes: number
  modifiedAt: number
  kind: string
}

export type WalkResult = {
  files: ScannedFile[]
  totalBytes: number
  fileCount: number
}

export async function scanDirectory(
  root: string,
  options: { maxFiles?: number; collectFiles?: boolean; includeHiddenBytes?: boolean; signal?: AbortSignal } = {},
): Promise<WalkResult> {
  const result: WalkResult = { files: [], totalBytes: 0, fileCount: 0 }
  if (!root || options.signal?.aborted) return result
  try {
    if (!(await fs.promises.stat(root)).isDirectory()) return result
  } catch {
    return result
  }
  if (options.signal?.aborted) return result
  const maxFiles = options.maxFiles ?? 4000
  const collectFiles = options.collectFiles !== false
  const stack: Array<{ dir: string; rel: string; hidden: boolean }> = [{ dir: root, rel: '', hidden: false }]
  let visited = 0
  let processed = 0

  while (stack.length && visited < maxFiles && !options.signal?.aborted) {
    const current = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (options.signal?.aborted) break
      // Never monopolize the Electron main thread, even for huge trees.
      if (++processed % 80 === 0) await yieldToEventLoop()
      if (entry.isSymbolicLink() || entry.name === '.DS_Store') continue
      if (entry.name.startsWith('.agents-transfer-')) continue
      if (SKIP_DIRS.has(entry.name)) {
        if (options.includeHiddenBytes && ['.margin-reader', '.mininotion'].includes(entry.name)) {
          result.totalBytes += await walkBytesOnly(path.join(current.dir, entry.name))
        }
        continue
      }
      const fullPath = path.join(current.dir, entry.name)
      const relPath = current.rel ? `${current.rel}/${entry.name}` : entry.name
      const hidden = current.hidden || entry.name.startsWith('.')
      if (entry.isDirectory()) {
        stack.push({ dir: fullPath, rel: relPath, hidden })
      } else if (entry.isFile()) {
        visited++
        let stat: fs.Stats
        try {
          stat = await fs.promises.lstat(fullPath)
        } catch {
          continue
        }
        result.totalBytes += stat.size
        if (!hidden) {
          result.fileCount++
          if (collectFiles) {
            result.files.push({
              name: entry.name,
              relPath,
              fullPath,
              bytes: stat.size,
              modifiedAt: stat.mtimeMs,
              kind: assetFileKind(entry.name),
            })
          }
        }
        if (visited >= maxFiles) break
      }
    }
  }
  return result
}

export async function walkBytesOnly(root: string): Promise<number> {
  let bytes = 0
  try {
    if (!(await fs.promises.stat(root)).isDirectory()) return 0
  } catch {
    return 0
  }
  const stack = [root]
  let scanned = 0
  while (stack.length && scanned < MAX_WALK_BYTES_ENTRIES) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (scanned >= MAX_WALK_BYTES_ENTRIES) return bytes
      if (entry.isSymbolicLink()) continue
      scanned++
      if (scanned % 200 === 0) await yieldToEventLoop()
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) {
        try {
          bytes += (await fs.promises.lstat(full)).size
        } catch {
          /* Ignore transient temp files. */
        }
      }
    }
  }
  return bytes
}

export type DomainRootDescriptor = {
  assetId: string
  root: string
  domain: LibraryDomainId
  domainLabel: string
  ownerLabel: string
  employeeId?: string
  conversation?: string
  hostId?: string
  remote?: boolean
}

type DomainRootCandidate = {
  descriptor: DomainRootDescriptor
  optionalMediaCheck?: boolean
}

function buildDomainRootCandidates(): {
  candidates: DomainRootCandidate[]
  privateCount: number
  groupCount: number
} {
  const store = readStoreReadOnly()
  const candidates: DomainRootCandidate[] = [
    {
      descriptor: {
        assetId: 'shared',
        root: sharedDirectory(),
        domain: 'shared',
        domainLabel: 'Shared Workspace',
        ownerLabel: 'Shared',
      },
    },
  ]

  const activeEmployees = store.sessions.filter((card) => !card.deleting)
  for (const card of activeEmployees) {
    const settings = employeeSettings(store, card)
    candidates.push({
      descriptor: {
        assetId: 'employee:' + card.id,
        root: card.cwd,
        domain: 'employees',
        domainLabel: 'Employee Workspaces',
        ownerLabel: card.title,
        employeeId: card.id,
        hostId: settings.mode === 'cloud' ? settings.hostId : undefined,
        remote: settings.mode === 'cloud',
      },
    })
    candidates.push({
      optionalMediaCheck: true,
      descriptor: {
        assetId: 'published:direct:' + card.id,
        root: directMediaRoot(card.id),
        domain: 'privateChats',
        domainLabel: 'Private Chat Storage',
        ownerLabel: `${card.title} (Private)`,
        employeeId: card.id,
      },
    })
  }

  const groups = chatCatalog().groups
  for (const group of groups) {
    const ref = 'group:' + group.id
    try {
      const ws = workspaceForMember(ref, undefined, false)
      candidates.push({
        descriptor: {
          assetId: ref,
          root: ws.root,
          domain: 'groupsAndChannels',
          domainLabel: 'Groups & Channels',
          ownerLabel: group.name,
          conversation: ref,
          hostId: ws.storage?.kind === 'remote' ? ws.storage.hostId : undefined,
          remote: ws.storage?.kind === 'remote',
        },
      })
    } catch {
      /* Ignore missing workspace during scan. */
    }
    candidates.push({
      optionalMediaCheck: true,
      descriptor: {
        assetId: 'published:group:' + group.id,
        root: groupMediaRoot(group.id),
        domain: 'groupsAndChannels',
        domainLabel: 'Groups & Channels',
        ownerLabel: `${group.name} / Media`,
        conversation: ref,
      },
    })
  }

  const channels = queryChannels('SELECT id, name FROM channels')
  for (const ch of channels) {
    const ref = 'channel:' + String(ch.id)
    try {
      const ws = workspaceForMember(ref, undefined, false)
      candidates.push({
        descriptor: {
          assetId: ref,
          root: ws.root,
          domain: 'groupsAndChannels',
          domainLabel: 'Groups & Channels',
          ownerLabel: String(ch.name),
          conversation: ref,
          hostId: ws.storage?.kind === 'remote' ? ws.storage.hostId : undefined,
          remote: ws.storage?.kind === 'remote',
        },
      })
    } catch {
      /* Ignore channel without materialized local workspace. */
    }
  }

  return {
    candidates,
    privateCount: activeEmployees.length,
    groupCount: groups.length + channels.length,
  }
}

function cacheMediaRootExists(rootPath: string, exists: boolean): boolean {
  if (mediaRootExistsCache.size > 1024) mediaRootExistsCache.clear()
  mediaRootExistsCache.set(rootPath, { at: Date.now(), exists })
  return exists
}

function checkMediaRootCachedSync(rootPath: string): boolean {
  const hit = mediaRootExistsCache.get(rootPath)
  if (hit && Date.now() - hit.at < MEDIA_ROOT_CACHE_TTL_MS) return hit.exists
  return cacheMediaRootExists(rootPath, fs.existsSync(rootPath))
}

async function checkMediaRootCachedAsync(rootPath: string, refresh = false): Promise<boolean> {
  if (!refresh) {
    const hit = mediaRootExistsCache.get(rootPath)
    if (hit && Date.now() - hit.at < MEDIA_ROOT_CACHE_TTL_MS) return hit.exists
  }
  try {
    await fs.promises.access(rootPath)
    return cacheMediaRootExists(rootPath, true)
  } catch {
    return cacheMediaRootExists(rootPath, false)
  }
}

export function collectDomainRoots(): {
  descriptors: DomainRootDescriptor[]
  privateCount: number
  groupCount: number
} {
  const { candidates, privateCount, groupCount } = buildDomainRootCandidates()
  const descriptors: DomainRootDescriptor[] = []
  for (const item of candidates) {
    if (!item.optionalMediaCheck || checkMediaRootCachedSync(item.descriptor.root)) {
      descriptors.push(item.descriptor)
    }
  }
  return { descriptors, privateCount, groupCount }
}

/**
 * Non-blocking domain root discovery replacing per-employee / per-group synchronous
 * `fs.existsSync` calls with bounded 4-way async `fs.promises.access` probes.
 */
export async function collectDomainRootsAsync(
  options: { signal?: AbortSignal; refresh?: boolean } = {},
): Promise<{
  descriptors: DomainRootDescriptor[]
  privateCount: number
  groupCount: number
}> {
  const { candidates, privateCount, groupCount } = buildDomainRootCandidates()
  if (options.signal?.aborted) {
    return { descriptors: [], privateCount, groupCount }
  }
  const optionalIndices: number[] = []
  for (let i = 0; i < candidates.length; i++) {
    if (candidates[i].optionalMediaCheck) optionalIndices.push(i)
  }
  const existence = await mapWithConcurrency(
    optionalIndices,
    LOCAL_SCAN_CONCURRENCY,
    (candidateIndex) => checkMediaRootCachedAsync(candidates[candidateIndex].descriptor.root, options.refresh === true),
    () => Boolean(options.signal?.aborted),
  )
  if (options.signal?.aborted) {
    return { descriptors: [], privateCount, groupCount }
  }
  const allowedOptional = new Set<number>()
  for (let i = 0; i < optionalIndices.length; i++) {
    if (existence[i]) allowedOptional.add(optionalIndices[i])
  }
  const descriptors: DomainRootDescriptor[] = []
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i]
    if (!item.optionalMediaCheck || allowedOptional.has(i)) {
      descriptors.push(item.descriptor)
    }
  }
  return { descriptors, privateCount, groupCount }
}
