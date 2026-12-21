import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { APP_HOME } from '../shared/protocol'
import { DIRECT_ATTACHMENT_PREFIX, DIRECT_UPLOAD_PREFIX, type DirectEntry } from '../shared/direct-messages'
import { attachmentInfo, attachmentPaths, type MessageAttachment } from '../shared/message-attachments'
import { imageDimensions } from './image-dimensions'
import { attachmentLocation, workspaceFiles, workspacePath } from './files'
import { remoteFiles, closeRemote } from './tunnel'
import type { FileEndpoint } from './transfers'

export type AttachmentSource = FileEndpoint & { bytes: number; modifiedAt: number; binding?: string }
export type DirectStateEntry = DirectEntry & { sources?: Record<string, AttachmentSource> }
export type DirectLedgerState = { version: 1; revision: number; readSequence: number; entries: DirectStateEntry[] }

export const directRootDirectory = path.join(APP_HOME, 'direct')
export const mediaDirectory = (employee: string) => path.join(directRootDirectory, 'media', employee)
export const uploadsDirectory = (employee: string) => path.join(directRootDirectory, 'uploads', employee)

const REMOTE_CHUNK = 262144

type SourceAvailabilityMemo = {
  version: string
  resolvedByKey: Map<string, string>
}

const sourceAvailabilityCache = new Map<string, SourceAvailabilityMemo>()

export function invalidateDirectSourceAvailability(employeeId?: string, dmId?: string): void {
  if (!employeeId) {
    sourceAvailabilityCache.clear()
    return
  }
  if (!dmId) {
    sourceAvailabilityCache.delete(employeeId)
    return
  }
  const memo = sourceAvailabilityCache.get(employeeId)
  if (!memo) return
  const prefix = dmId + '\n'
  for (const key of [...memo.resolvedByKey.keys()]) {
    if (key.startsWith(prefix)) {
      memo.resolvedByKey.delete(key)
    }
  }
}

export function uploadLocation(employee: string, reference: string) {
  if (!reference.startsWith(DIRECT_UPLOAD_PREFIX)) throw Error('Invalid private upload path')
  const rest = reference.slice(DIRECT_UPLOAD_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) throw Error('Invalid private upload path')
  const id = rest.slice(0, slash)
  const name = rest.slice(slash + 1)
  if (!/^[a-f0-9-]{36}$/i.test(id) || !name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw Error('Invalid private upload path')
  }
  const root = path.join(uploadsDirectory(employee), id)
  return { id, root, name, full: path.join(root, name) }
}

export function readImageMeta(res: any): { mimeType?: string; dimensions?: { width: number; height: number } } {
  if (!res) return {}
  const dims =
    typeof res.width === 'number' && typeof res.height === 'number'
      ? { width: res.width, height: res.height }
      : typeof res.data === 'string'
        ? imageDimensions(Buffer.from(res.data, 'base64'))
        : undefined
  return { mimeType: res.mimeType, dimensions: dims }
}

export async function storeLocalCopy(
  folder: string,
  fileUuid: string,
  sourceFull: string,
  sourceRoot: string,
  sourcePath: string,
  info: { bytes: number; modifiedAt: number },
  name: string,
  kind: 'image' | 'file',
  id: string,
  mimeType?: string,
  dimensions?: { width: number; height: number },
) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  const target = path.join(folder, fileUuid)
  const reference = DIRECT_ATTACHMENT_PREFIX + id + '/' + fileUuid
  await fs.promises.copyFile(sourceFull, target, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
  await fs.promises.chmod(target, 0o600)
  const after = workspaceFiles(sourceRoot, 'copy-info', { path: sourcePath })
  if (!after.exists || !after.regular || after.bytes !== info.bytes || after.modifiedAt !== info.modifiedAt) {
    throw Error('Attachment changed while sending; retry with the unchanged file')
  }
  const copied = workspaceFiles(folder, 'copy-info', { path: fileUuid })
  const descriptor = { ...attachmentInfo(name, info, kind, mimeType, dimensions), path: reference }
  return {
    descriptor,
    source: {
      root: folder,
      path: fileUuid,
      name: descriptor.name,
      bytes: Number(copied.bytes),
      modifiedAt: Number(copied.modifiedAt),
    } as AttachmentSource,
  }
}

export async function storeRemoteCopy(
  folder: string,
  fileUuid: string,
  sessionKey: string,
  remote: NonNullable<FileEndpoint['remote']>,
  sourcePath: string,
  info: { bytes: number; modifiedAt: number },
  name: string,
  kind: 'image' | 'file',
  id: string,
  mimeType?: string,
  dimensions?: { width: number; height: number },
  signal?: AbortSignal,
) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  const target = path.join(folder, fileUuid)
  const reference = DIRECT_ATTACHMENT_PREFIX + id + '/' + fileUuid
  const fd = await fs.promises.open(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
  try {
    let offset = 0
    while (offset < info.bytes) {
      signal?.throwIfAborted()
      const chunk = await remoteFiles(sessionKey, remote, 'copy-read', {
        path: sourcePath,
        offset,
        length: Math.min(REMOTE_CHUNK, info.bytes - offset),
      })
      const buffer = Buffer.from(chunk.data, 'base64')
      if (!buffer.length) throw Error('Remote attachment ended unexpectedly')
      await fd.write(buffer, 0, buffer.length, offset)
      offset += buffer.length
    }
  } finally {
    await fd.close()
  }
  const after = await remoteFiles(sessionKey, remote, 'copy-info', { path: sourcePath })
  if (!after.exists || !after.regular || after.bytes !== info.bytes || after.modifiedAt !== info.modifiedAt) {
    throw Error('Attachment changed while sending; retry with the unchanged file')
  }
  const copied = workspaceFiles(folder, 'copy-info', { path: fileUuid })
  const descriptor = { ...attachmentInfo(name, info, kind, mimeType, dimensions), path: reference }
  return {
    descriptor,
    source: {
      root: folder,
      path: fileUuid,
      name: descriptor.name,
      bytes: Number(copied.bytes),
      modifiedAt: Number(copied.modifiedAt),
    } as AttachmentSource,
  }
}

export function resolveDirectAttachmentSource(
  employee: string,
  reference: string,
  source: AttachmentSource,
): AttachmentSource {
  if (source.remote) return source
  if (fs.existsSync(path.join(source.root, source.path))) return source
  if (reference.startsWith(DIRECT_ATTACHMENT_PREFIX)) {
    const rest = reference.slice(DIRECT_ATTACHMENT_PREFIX.length)
    const slash = rest.indexOf('/')
    const dmId = slash > 0 ? rest.slice(0, slash) : ''
    if (dmId && !dmId.includes('..') && !dmId.includes('/') && !dmId.includes('\\')) {
      const canonicalRoot = path.join(mediaDirectory(employee), dmId)
      if (fs.existsSync(path.join(canonicalRoot, source.path))) return { ...source, root: canonicalRoot }
    }
  }
  const normalized = source.root.replaceAll('\\', '/')
  const marker = '/direct/media/' + employee + '/'
  const idx = normalized.lastIndexOf(marker)
  if (idx >= 0) {
    const dmTail = normalized.slice(idx + marker.length)
    if (dmTail && !dmTail.includes('..')) {
      const rebasedRoot = path.join(mediaDirectory(employee), dmTail)
      if (fs.existsSync(path.join(rebasedRoot, source.path))) return { ...source, root: rebasedRoot }
    }
  }
  return source
}

const normalizeBindingHome = (value: string) => {
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length !== 2) return value
    const [cwd, remote] = parsed
    if (!remote || typeof remote !== 'object') return value
    const nextRemote = { ...(remote as Record<string, unknown>) }
    for (const key of ['identityFile', 'knownHosts', 'sshConfig']) {
      const v = nextRemote[key]
      if (typeof v === 'string') {
        const norm = v.replaceAll('\\', '/')
        const idx = norm.indexOf('/cloud-hosts/ssh/')
        if (idx >= 0) nextRemote[key] = path.join(APP_HOME, norm.slice(idx + 1))
      }
    }
    return JSON.stringify([cwd, nextRemote])
  } catch {
    return value
  }
}

export const sameBinding = (actual: string, expected: string) =>
  actual === expected || normalizeBindingHome(actual) === normalizeBindingHome(expected)

export function candidateLocalSourcePaths(
  entry: DirectStateEntry,
  reference: string,
  rawSource: AttachmentSource,
  targetEmployee?: string,
): string[] {
  const paths: string[] = [path.join(rawSource.root, rawSource.path)]
  const addUnique = (candidate: string) => {
    if (!paths.includes(candidate)) paths.push(candidate)
  }
  const authorEmp = entry.author.kind === 'agent' ? entry.author.employeeId : undefined
  for (const emp of [targetEmployee, authorEmp]) {
    if (!emp) continue
    if (reference.startsWith(DIRECT_ATTACHMENT_PREFIX)) {
      const rest = reference.slice(DIRECT_ATTACHMENT_PREFIX.length)
      const slash = rest.indexOf('/')
      const dmId = slash > 0 ? rest.slice(0, slash) : ''
      if (dmId && !dmId.includes('..') && !dmId.includes('/') && !dmId.includes('\\')) {
        addUnique(path.join(mediaDirectory(emp), dmId, rawSource.path))
      }
    }
    const normalized = rawSource.root.replaceAll('\\', '/')
    const marker = '/direct/media/' + emp + '/'
    const idx = normalized.lastIndexOf(marker)
    if (idx >= 0) {
      const dmTail = normalized.slice(idx + marker.length)
      if (dmTail && !dmTail.includes('..')) addUnique(path.join(mediaDirectory(emp), dmTail, rawSource.path))
    }
  }
  if (reference.startsWith(DIRECT_ATTACHMENT_PREFIX)) {
    const rest = reference.slice(DIRECT_ATTACHMENT_PREFIX.length)
    const slash = rest.indexOf('/')
    const dmId = slash > 0 ? rest.slice(0, slash) : ''
    const normalized = rawSource.root.replaceAll('\\', '/')
    const m = normalized.match(/\/direct\/media\/([^/]+)\//)
    if (dmId && m?.[1]) addUnique(path.join(mediaDirectory(m[1]), dmId, rawSource.path))
  }
  return paths
}

/**
 * Per-entry nested existence lookup. Never trusts parent `media/<employee>` `mtimeMs`,
 * which does not change on POSIX/APFS when `<media>/<employee>/<dmId>/<uuid>` is deleted.
 */
export function buildSourceAvailabilityLookup(
  employee: string,
  ver: string,
): (entry: DirectStateEntry, reference: string) => boolean {
  let memo = sourceAvailabilityCache.get(employee)
  if (!memo || memo.version !== ver) {
    if (sourceAvailabilityCache.size > 256) sourceAvailabilityCache.clear()
    memo = { version: ver, resolvedByKey: new Map() }
    sourceAvailabilityCache.set(employee, memo)
  }
  const resolvedByKey = memo.resolvedByKey
  const passResults = new Map<string, boolean>()

  return (entry: DirectStateEntry, reference: string): boolean => {
    const rawSource = entry.sources?.[reference]
    if (!rawSource) return false
    if (rawSource.remote) return true
    const cacheKey = entry.id + '\n' + reference
    const passHit = passResults.get(cacheKey)
    if (passHit !== undefined) return passHit

    const knownPath = resolvedByKey.get(cacheKey)
    if (knownPath !== undefined) {
      if (fs.lstatSync(knownPath, { throwIfNoEntry: false }) !== undefined) {
        passResults.set(cacheKey, true)
        return true
      }
      resolvedByKey.delete(cacheKey)
    }

    const candidates = candidateLocalSourcePaths(entry, reference, rawSource, employee)
    let ok = false
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]
      if (candidate === knownPath) continue
      if (fs.lstatSync(candidate, { throwIfNoEntry: false }) !== undefined) {
        resolvedByKey.set(cacheKey, candidate)
        ok = true
        break
      }
    }
    passResults.set(cacheKey, ok)
    return ok
  }
}

export function directoryStats(root: string): { files: number; bytes: number } {
  if (!fs.existsSync(root)) return { files: 0, bytes: 0 }
  let files = 0
  let bytes = 0
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        files++
        bytes += fs.lstatSync(full).size
      }
    }
  }
  walk(root)
  return { files, bytes }
}

type DirectoryStats = { mtimeMs: number; files: number; bytes: number }
const directoryStatsCache = new Map<string, DirectoryStats>()
const yieldEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

export function clearDirectDirectoryStatsCache(): void {
  directoryStatsCache.clear()
}

/** Non-blocking walk with a per-directory memo keyed by the directory's own mtime. */
export async function directoryStatsAsync(root: string): Promise<{ files: number; bytes: number }> {
  let processed = 0
  const visit = async (current: string): Promise<{ files: number; bytes: number }> => {
    let stat: fs.Stats
    try {
      stat = await fs.promises.stat(current)
    } catch {
      directoryStatsCache.delete(current)
      return { files: 0, bytes: 0 }
    }
    if (!stat.isDirectory()) {
      directoryStatsCache.delete(current)
      return { files: 0, bytes: 0 }
    }
    const cached = directoryStatsCache.get(current)
    if (cached && cached.mtimeMs === stat.mtimeMs) return { files: cached.files, bytes: cached.bytes }
    let files = 0
    let bytes = 0
    let entries: fs.Dirent[] = []
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true })
    } catch {
      directoryStatsCache.set(current, { mtimeMs: stat.mtimeMs, files: 0, bytes: 0 })
      return { files: 0, bytes: 0 }
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        const child = await visit(full)
        files += child.files
        bytes += child.bytes
      } else if (entry.isFile()) {
        try {
          const info = await fs.promises.lstat(full)
          files++
          bytes += info.size
        } catch {
          /* Ignore transient files. */
        }
      }
      if (++processed % 50 === 0) await yieldEventLoop()
    }
    const result = { files, bytes }
    if (directoryStatsCache.size > 20000) directoryStatsCache.clear()
    directoryStatsCache.set(current, { mtimeMs: stat.mtimeMs, ...result })
    return result
  }
  return visit(root)
}

export async function countAvailableSourcesAsync(
  entries: readonly DirectStateEntry[],
  employee?: string,
): Promise<number> {
  const candidateGroups: string[][] = []
  const allPaths: string[] = []
  let remoteCount = 0
  for (const entry of entries) {
    for (const att of entry.attachments) {
      const source = entry.sources?.[att.path]
      if (!source) continue
      if (source.remote) remoteCount++
      else {
        const candidates = candidateLocalSourcePaths(entry, att.path, source, employee)
        candidateGroups.push(candidates)
        for (let i = 0; i < candidates.length; i++) allPaths.push(candidates[i])
      }
    }
  }
  if (!candidateGroups.length) return remoteCount
  const checked = new Map<string, boolean>()
  const unique = [...new Set(allPaths)]
  for (let i = 0; i < unique.length; i += 32) {
    const batch = unique.slice(i, i + 32)
    const results = await Promise.all(
      batch.map((p) =>
        fs.promises.access(p).then(
          () => true,
          () => false,
        ),
      ),
    )
    for (let j = 0; j < batch.length; j++) checked.set(batch[j], results[j])
  }
  let localCount = 0
  for (const group of candidateGroups) {
    if (group.some((p) => checked.get(p))) localCount++
  }
  return remoteCount + localCount
}

/**
 * Materialize legacy workspace-bound DM attachments locally without clobbering concurrent DM sends.
 * Runs inside per-employee `enqueueDirectWrite`, performs async I/O, then re-reads latest state
 * to merge materialized attachment sources by `entry.id`.
 */
export async function materializeLegacyDirectAttachmentsWithMerge(
  employee: string,
  hooks: {
    readStateReadOnly: (employee: string) => Readonly<DirectLedgerState>
    readEditableState: (employee: string) => DirectLedgerState
    writeDirectSync: (employee: string, value: DirectLedgerState) => void
  },
): Promise<number> {
  const snapshot = hooks.readStateReadOnly(employee)
  if (!snapshot.entries.length) return 0
  const mediaBase = path.resolve(mediaDirectory(employee))
  const patchesByEntryId = new Map<string, Record<string, AttachmentSource>>()
  let migratedCount = 0

  try {
    await Promise.all(
      snapshot.entries.map(async (raw) => {
        if (!raw.sources || !Object.keys(raw.sources).length) return
        const migratedRefs: Record<string, AttachmentSource> = {}
        let entryChanged = false
        for (const [ref, src] of Object.entries(raw.sources)) {
          if (ref.startsWith(DIRECT_UPLOAD_PREFIX)) continue
          const resolvedRoot = src.remote ? '' : path.resolve(src.root)
          const alreadyLocalMedia =
            !src.remote && (resolvedRoot === mediaBase || resolvedRoot.startsWith(mediaBase + path.sep))
          if (alreadyLocalMedia && !src.binding) continue
          if (alreadyLocalMedia && src.binding) {
            const { binding: _b, ...clean } = src
            migratedRefs[ref] = clean
            entryChanged = true
            migratedCount++
            continue
          }
          const folder = path.join(mediaDirectory(employee), raw.id)
          const fileUuid = randomUUID()
          try {
            if (src.remote) {
              const info = await remoteFiles('direct-mig-' + employee, src.remote, 'copy-info', { path: src.path })
              if (!info?.exists || !info.regular || info.symlink) continue
              const stored = await storeRemoteCopy(
                folder,
                fileUuid,
                'direct-mig-' + employee,
                src.remote,
                src.path,
                {
                  ...info,
                  exists: true,
                  regular: true,
                  bytes: Number(info.bytes),
                  modifiedAt: Number(info.modifiedAt),
                },
                src.name ?? path.basename(src.path),
                'file',
                raw.id,
              )
              migratedRefs[ref] = stored.source
              entryChanged = true
              migratedCount++
            } else {
              const srcFull = path.join(src.root, src.path)
              if (!fs.existsSync(srcFull)) continue
              const info = workspaceFiles(src.root, 'copy-info', { path: src.path })
              if (!info?.exists || !info.regular || info.symlink) continue
              const stored = await storeLocalCopy(
                folder,
                fileUuid,
                srcFull,
                src.root,
                src.path,
                {
                  ...info,
                  exists: true,
                  regular: true,
                  bytes: Number(info.bytes),
                  modifiedAt: Number(info.modifiedAt),
                },
                src.name ?? path.basename(src.path),
                'file',
                raw.id,
              )
              migratedRefs[ref] = stored.source
              entryChanged = true
              migratedCount++
            }
          } catch {
            /* Best-effort: leave unreadable legacy reference intact rather than failing migration. */
          }
        }
        if (entryChanged) {
          patchesByEntryId.set(raw.id, migratedRefs)
        }
      }),
    )
  } finally {
    closeRemote('direct-mig-' + employee)
  }

  if (migratedCount > 0 && patchesByEntryId.size > 0) {
    // Re-read the latest state so any concurrent dm.send / dm.post / receipts during async copy survive intact.
    const latest = hooks.readEditableState(employee)
    let appliedAny = false
    const mergedEntries = latest.entries.map((entry) => {
      const patchSources = patchesByEntryId.get(entry.id)
      if (!patchSources || !entry.sources) return entry
      appliedAny = true
      return {
        ...entry,
        sources: {
          ...entry.sources,
          ...patchSources,
        },
      }
    })
    if (appliedAny) {
      hooks.writeDirectSync(employee, {
        ...latest,
        revision: latest.revision + 1,
        entries: mergedEntries,
      })
    }
  }
  return migratedCount
}

/** Copy published direct-message entries and local media files independently for a cloned employee. */
export function buildCopiedDirectEntries(
  sourceId: string,
  targetId: string,
  entries: readonly DirectStateEntry[],
  boot: string,
  effectiveDeliveryState: (entry: DirectStateEntry) => NonNullable<DirectEntry['delivery']>['state'] | undefined,
): DirectStateEntry[] {
  const sourceMediaBase = path.resolve(mediaDirectory(sourceId))
  const targetMediaBase = path.resolve(mediaDirectory(targetId))
  return entries.map((raw) => {
    const cloned = structuredClone(raw)
    delete (cloned as { clientMessageId?: string }).clientMessageId
    if (cloned.delivery) {
      const effective = effectiveDeliveryState(raw) ?? 'accepted'
      cloned.delivery = {
        ...cloned.delivery,
        state: effective === 'preparing' || effective === 'queued' ? 'accepted' : effective,
        boot,
      }
    }
    if (cloned.sources) {
      const nextSources: Record<string, AttachmentSource> = {}
      for (const [ref, src] of Object.entries(cloned.sources)) {
        if (ref.startsWith(DIRECT_UPLOAD_PREFIX)) continue
        if (!src.remote) {
          const resolvedRoot = path.resolve(src.root)
          if (resolvedRoot === sourceMediaBase || resolvedRoot.startsWith(sourceMediaBase + path.sep)) {
            const relDir = path.relative(sourceMediaBase, resolvedRoot)
            const srcFile = path.join(resolvedRoot, src.path)
            try {
              const st = fs.lstatSync(srcFile)
              if (st.isFile() && !st.isSymbolicLink()) {
                const dstDir = path.join(targetMediaBase, relDir)
                const dstFile = path.join(dstDir, src.path)
                fs.mkdirSync(path.dirname(dstFile), { recursive: true, mode: 0o700 })
                fs.copyFileSync(srcFile, dstFile)
                const dstStat = fs.lstatSync(dstFile)
                nextSources[ref] = {
                  ...src,
                  root: dstDir,
                  bytes: dstStat.size,
                  modifiedAt: dstStat.mtimeMs,
                  binding: undefined,
                }
                continue
              }
            } catch {}
          }
        }
        const { binding: _b, ...rest } = src
        nextSources[ref] = rest
      }
      cloned.sources = Object.keys(nextSources).length ? nextSources : undefined
    }
    return cloned
  })
}

/** Materialize private message attachments under APP_HOME/direct/media/<employee>/<id>. */
export async function materializeDirectSendAttachments(
  employee: string,
  id: string,
  images: unknown,
  files: unknown,
  hooks: {
    signal?: AbortSignal
    assertReadable: (employee: string) => void
    resolveExistingEndpoint: (employee: string, reference: string) => FileEndpoint & Pick<MessageAttachment, 'workspacePath' | 'hostWorkspacePath'>
    resolveExecutionTarget: (employee: string) => { root: string; remote?: FileEndpoint['remote']; binding: string }
    currentBinding: (employee: string) => string
  },
): Promise<{ attachments: MessageAttachment[]; sources: Record<string, AttachmentSource> }> {
  const photos = attachmentPaths(images)
  const docs = attachmentPaths(files)
  const sources: Record<string, AttachmentSource> = {}
  const result: MessageAttachment[] = []
  let stampBinding: string | undefined
  const folder = path.join(mediaDirectory(employee), id)
  try {
    for (const [value, kind] of [
      ...photos.map((p) => [p, 'image'] as const),
      ...docs.map((p) => [p, 'file'] as const),
    ]) {
      hooks.signal?.throwIfAborted()
      hooks.assertReadable(employee)
      const fileUuid = randomUUID()
      if (value.startsWith(DIRECT_UPLOAD_PREFIX)) {
        const upload = uploadLocation(employee, value)
        const info = workspaceFiles(upload.root, 'copy-info', { path: upload.name })
        if (!info.exists || !info.regular || info.symlink) throw Error('Only existing regular files can be sent')
        const meta = kind === 'image' ? readImageMeta(workspaceFiles(upload.root, 'read-image', { path: upload.name })) : {}
        const stored = await storeLocalCopy(
          folder,
          fileUuid,
          upload.full,
          upload.root,
          upload.name,
          info,
          upload.name,
          kind,
          id,
          meta.mimeType,
          meta.dimensions,
        )
        sources[stored.descriptor.path] = stored.source
        result.push(stored.descriptor)
        continue
      }
      if (value.startsWith(DIRECT_ATTACHMENT_PREFIX)) {
        const existing = hooks.resolveExistingEndpoint(employee, value)
        await existing.validate?.('copy-info', { path: existing.path })
        const name = existing.name ?? path.basename(existing.path)
        const { workspacePath: relative, hostWorkspacePath } = existing
        const location = relative ? { workspacePath: relative, hostWorkspacePath } : {}
        if (existing.remote) {
          const info = await remoteFiles('direct-post-' + id, existing.remote, 'copy-info', { path: existing.path })
          if (!info.exists || !info.regular || info.symlink) throw Error('Only existing regular files can be sent')
          const meta =
            kind === 'image'
              ? readImageMeta(await remoteFiles('direct-post-' + id, existing.remote, 'read-image', { path: existing.path }))
              : {}
          const stored = await storeRemoteCopy(
            folder,
            fileUuid,
            'direct-post-' + id,
            existing.remote,
            existing.path,
            info,
            name,
            kind,
            id,
            meta.mimeType,
            meta.dimensions,
            hooks.signal,
          )
          sources[stored.descriptor.path] = stored.source
          result.push({ ...stored.descriptor, ...location })
        } else {
          const info = workspaceFiles(existing.root, 'copy-info', { path: existing.path })
          if (!info.exists || !info.regular || info.symlink) throw Error('Only existing regular files can be sent')
          const meta =
            kind === 'image' ? readImageMeta(workspaceFiles(existing.root, 'read-image', { path: existing.path })) : {}
          const stored = await storeLocalCopy(
            folder,
            fileUuid,
            path.join(existing.root, existing.path),
            existing.root,
            existing.path,
            info,
            name,
            kind,
            id,
            meta.mimeType,
            meta.dimensions,
          )
          sources[stored.descriptor.path] = stored.source
          result.push({ ...stored.descriptor, ...location })
        }
        continue
      }
      const execTarget = hooks.resolveExecutionTarget(employee)
      if (stampBinding === undefined) stampBinding = execTarget.binding
      const location = attachmentLocation(execTarget.root, value, execTarget.remote?.os)
      const relative = location.workspacePath
      const request = (operation: string) =>
        execTarget.remote
          ? remoteFiles('direct-post-' + id, execTarget.remote, operation, { path: relative })
          : Promise.resolve(workspaceFiles(execTarget.root, operation, { path: relative }))
      const info = await request('copy-info')
      if (!info.exists || !info.regular || info.symlink) throw Error('Only existing regular files can be sent')
      const meta = kind === 'image' ? readImageMeta(await request('read-image')) : {}
      const stored = execTarget.remote
        ? await storeRemoteCopy(
            folder,
            fileUuid,
            'direct-post-' + id,
            execTarget.remote,
            relative,
            info,
            relative,
            kind,
            id,
            meta.mimeType,
            meta.dimensions,
            hooks.signal,
          )
        : await storeLocalCopy(
            folder,
            fileUuid,
            workspacePath(execTarget.root, relative),
            execTarget.root,
            relative,
            info,
            relative,
            kind,
            id,
            meta.mimeType,
            meta.dimensions,
          )
      sources[stored.descriptor.path] = stored.source
      result.push({ ...stored.descriptor, ...location })
    }
    if (stampBinding !== undefined && hooks.currentBinding(employee) !== stampBinding) {
      throw Error('Employee workspace changed while sending')
    }
    return { attachments: result, sources }
  } finally {
    closeRemote('direct-post-' + id)
  }
}
