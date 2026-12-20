import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ChannelStorage } from '../shared/channels'
import type { RemoteTarget } from '../shared/remote'
import { channelAsset } from './channel-content'
import {
  CHANNEL_MANAGED_DIR, channelAvatarRelPath, channelMediaRelPath, channelRemoteOp, channelRemoteTarget,
  closeChannelStoragePool, getAssetLocation, mimeExtension, normalizeRelPath, sha256Buffer, sha256FileSync,
} from './channel-storage'
import { channelStorageRpc, channelStorageSettings } from './channel-storage-transport'
import { all, mediaDirectory, one } from './channel-store'
import { isInside, safeLstat } from './fs/path-guard'
import { hostPathApi } from './migration-job'

const WORKER_CONCURRENCY = 4, SMALL_BATCH_THRESHOLD = 512 * 1024, SMALL_BATCH_MAX_ITEMS = 16
const SMALL_BATCH_MAX_BYTES = 4 * 1024 * 1024, STREAM_CHUNK_SIZE = 256 * 1024, ABORT_HARD_CLOSE_GRACE_MS = 150

export const failChannelMigration = (message: string, code = 'CHANNEL_MIGRATION_ERROR', status = 400, cause?: unknown) =>
  Object.assign(new Error(message, cause !== undefined ? { cause } : undefined), { code, status })

export type MigrationSource =
  | { kind: 'local-file'; absPath: string; legacyMediaFile?: string }
  | { kind: 'remote-file'; hostId: string; target: RemoteTarget; relPath: string; absPath?: string }
  | { kind: 'buffer'; data: Buffer } | { kind: 'collector-asset'; assetId: string }

export type MigrationItem = {
  destRel: string; bytes: number; sha256: string; source: MigrationSource; assetId?: string; mimeType?: string; name?: string
  assetKind?: 'media' | 'source_avatar' | 'channel_avatar' | 'file_import' | 'workspace'
  fileImportKey?: { postId: string; fileId: string; sha256: string }
}

const cancelError = (signal?: AbortSignal) =>
  signal?.reason instanceof Error ? signal.reason : failChannelMigration('Channel migration cancelled', 'MIGRATION_CANCELLED', 499)

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelError(signal)
}

export async function withAbortSignal<T>(signal: AbortSignal | undefined, op: () => Promise<T>, hostIdsToAbortOnHang?: readonly (string | undefined)[]): Promise<T> {
  throwIfAborted(signal)
  const task = op()
  if (!signal) return task
  let settled = false, hardTimer: ReturnType<typeof setTimeout> | undefined
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => { settled = true; if (hardTimer) clearTimeout(hardTimer); signal.removeEventListener('abort', onAbort) }
    const onAbort = () => {
      if (settled) return
      if (hostIdsToAbortOnHang?.length) {
        hardTimer = setTimeout(() => { if (!settled) for (const hid of hostIdsToAbortOnHang) if (hid) closeChannelStoragePool(hid) }, ABORT_HARD_CLOSE_GRACE_MS)
        hardTimer.unref?.()
      }
      reject(cancelError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    task.then(
      (val) => { const wasAborted = signal.aborted; cleanup(); if (wasAborted) reject(cancelError(signal)); else resolve(val) },
      (err) => { cleanup(); reject(err) },
    )
  })
}

export function scanLocalWorkspaceFiles(rootDir: string, includeManaged: boolean): Array<{ relPath: string; absPath: string; bytes: number; sha256: string }> {
  const items: Array<{ relPath: string; absPath: string; bytes: number; sha256: string }> = []
  if (!fs.existsSync(rootDir)) return items
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootDir, rel: '' }]
  while (stack.length) {
    const cur = stack.pop()!
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(cur.abs, { withFileTypes: true }) } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && cur.abs === rootDir) continue
      throw failChannelMigration(`Failed scanning local channel workspace (${cur.abs}): ${(err as Error)?.message ?? String(err)}`, 'MIGRATION_SCAN_FAILED', 500, err)
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const lower = entry.name.toLowerCase()
      if (entry.name === '.DS_Store' || lower === '.aexus-bot' || lower === '.margin-reader' || lower.startsWith('.agents-transfer-') || lower.startsWith('.aexus-channel-migrate-') || lower.startsWith('.aexus-migrate-')) continue
      const rel = cur.rel ? `${cur.rel}/${entry.name}` : entry.name
      if (!includeManaged && rel.toLowerCase() === CHANNEL_MANAGED_DIR) continue
      if (rel === `${CHANNEL_MANAGED_DIR}/previews` || rel === `${CHANNEL_MANAGED_DIR}/manifest.json`) continue
      const abs = path.join(cur.abs, entry.name)
      if (entry.isDirectory()) stack.push({ abs, rel })
      else if (entry.isFile()) { const d = sha256FileSync(abs); items.push({ relPath: rel, absPath: abs, bytes: d.bytes, sha256: d.sha256 }) }
    }
  }
  return items
}

function resolveStoredChannelAssetItem(params: {
  from: ChannelStorage; fromRemoteTarget?: RemoteTarget; remoteManagedMap: ReadonlyMap<string, { bytes: number; sha256: string }>
  existingRel: string; destRel: string; fallbackSha: string; assetKind: 'media' | 'channel_avatar' | 'source_avatar'
  assetId: string; mimeType: string; name: string
}): MigrationItem | undefined {
  const rel = normalizeRelPath(params.existingRel)
  if (params.from.kind === 'local') {
    const abs = path.resolve(params.from.directory, rel)
    if (isInside(params.from.directory, abs, { realpath: true }) && fs.existsSync(abs) && !fs.lstatSync(abs).isSymbolicLink()) {
      const d = sha256FileSync(abs)
      return { destRel: params.destRel, bytes: d.bytes, sha256: d.sha256, source: { kind: 'local-file', absPath: abs }, assetKind: params.assetKind, assetId: params.assetId, mimeType: params.mimeType, name: params.name }
    }
    return undefined
  }
  if (params.fromRemoteTarget && params.from.hostId) {
    const meta = params.remoteManagedMap.get(rel)
    if (meta) {
      const absPath = hostPathApi(params.fromRemoteTarget.os).join(params.from.directory, rel)
      return { destRel: params.destRel, bytes: meta.bytes, sha256: meta.sha256 || params.fallbackSha, source: { kind: 'remote-file', hostId: params.from.hostId, target: params.fromRemoteTarget, relPath: rel, absPath }, assetKind: params.assetKind, assetId: params.assetId, mimeType: params.mimeType, name: params.name }
    }
  }
  return undefined
}

async function fetchRemoteChannelInventory(hostId: string, target: RemoteTarget, includeManaged: boolean, signal?: AbortSignal): Promise<Array<{ path: string; bytes: number; sha256?: string }>> {
  try {
    const inv = await withAbortSignal(signal, () => channelRemoteOp<{ entries?: Array<{ path: string; bytes: number; sha256?: string }> }>(hostId, target, 'channel-tree-inventory', { includeManaged, computeSha256: true }, 180_000), [hostId])
    return inv?.entries ?? []
  } catch (err) {
    if (signal?.aborted || (err as { code?: string })?.code === 'MIGRATION_CANCELLED') throw err
    const msg = err instanceof Error ? err.message : String(err)
    throw failChannelMigration(`Failed scanning remote channel storage (${hostId}:${target.directory}): ${msg}`, 'MIGRATION_SCAN_FAILED', 502, err)
  }
}

export async function scanChannelMigrationItems(opts: {
  channelId: string; from: ChannelStorage; fromLegacyLocal: boolean; to: ChannelStorage; materializeCollectorAssets: boolean; signal?: AbortSignal
}) {
  const { channelId, from, materializeCollectorAssets, signal } = opts
  const byDest = new Map<string, MigrationItem>(), legacyMediaToClean: string[] = [], sourceAvatarBlobIds: string[] = []
  let channelAvatarHasBlob = false
  const fileImportMappings: Array<{ postId: string; fileId: string; sha256: string; destRel: string }> = []
  const sources = all('SELECT id FROM sources WHERE channel_id=?', channelId).map((r) => String(r.id))
  const sourcesJson = JSON.stringify(sources)
  const postCount = sources.length ? Number(one("SELECT COUNT(*) AS n FROM posts WHERE source_id IN (SELECT value FROM json_each(?)) AND state='active'", sourcesJson)?.n ?? 0) : 0

  let fromRemoteTarget: RemoteTarget | undefined
  if (from.kind === 'remote') {
    try { fromRemoteTarget = channelRemoteTarget(from) } catch (err) {
      throw failChannelMigration(`Remote channel source host is unavailable (${from.hostId ?? 'unknown'}): ${(err as Error)?.message ?? String(err)}`, 'MIGRATION_SCAN_FAILED', 502, err)
    }
    if (!fromRemoteTarget || !from.hostId) throw failChannelMigration('Remote channel source host is unavailable or unconfigured', 'MIGRATION_SCAN_FAILED', 502)
  }

  if (from.kind === 'local') {
    for (const f of scanLocalWorkspaceFiles(from.directory, false)) {
      throwIfAborted(signal)
      byDest.set(f.relPath, { destRel: f.relPath, bytes: f.bytes, sha256: f.sha256, source: { kind: 'local-file', absPath: f.absPath }, assetKind: 'workspace' })
    }
  } else if (fromRemoteTarget && from.hostId) {
    const pathsMod = hostPathApi(fromRemoteTarget.os)
    for (const entry of await fetchRemoteChannelInventory(from.hostId, fromRemoteTarget, false, signal)) {
      const rel = normalizeRelPath(entry.path)
      byDest.set(rel, { destRel: rel, bytes: Number(entry.bytes), sha256: String(entry.sha256 ?? ''), source: { kind: 'remote-file', hostId: from.hostId, target: fromRemoteTarget, relPath: rel, absPath: pathsMod.join(from.directory, rel) }, assetKind: 'workspace' })
    }
  }

  const mediaRows = sources.length ? all('SELECT * FROM media WHERE source_id IN (SELECT value FROM json_each(?))', sourcesJson) : []
  const mediaLocRows = all("SELECT * FROM channel_asset_locations WHERE channel_id=? AND kind='media'", channelId)
  const seenMediaIds = new Set<string>(), globalArchive = channelStorageSettings()
  const remoteManagedMap = new Map<string, { bytes: number; sha256: string }>()
  if (from.kind === 'remote' && fromRemoteTarget && from.hostId) {
    for (const entry of await fetchRemoteChannelInventory(from.hostId, fromRemoteTarget, true, signal)) {
      const rel = normalizeRelPath(entry.path)
      if (rel.startsWith(`${CHANNEL_MANAGED_DIR}/`)) remoteManagedMap.set(rel, { bytes: Number(entry.bytes), sha256: String(entry.sha256 ?? '') })
    }
  }

  const addMediaCandidate = (m: { id: string; sha256: string; bytes: number; mimeType: string; name: string; legacyFile?: string; existingRel?: string }) => {
    if (seenMediaIds.has(m.id)) return
    seenMediaIds.add(m.id)
    const destRel = m.existingRel ? normalizeRelPath(m.existingRel) : channelMediaRelPath(m.id, m.sha256, mimeExtension(m.mimeType))
    if (m.existingRel) {
      const stored = resolveStoredChannelAssetItem({ from, fromRemoteTarget, remoteManagedMap, existingRel: m.existingRel, destRel, fallbackSha: m.sha256, assetKind: 'media', assetId: m.id, mimeType: m.mimeType, name: m.name })
      if (stored) { byDest.set(destRel, stored); return }
    }
    if (m.legacyFile) {
      const abs = path.resolve(mediaDirectory, m.legacyFile)
      if (path.dirname(abs) === path.resolve(mediaDirectory) && fs.existsSync(abs) && !fs.lstatSync(abs).isSymbolicLink()) {
        const d = sha256FileSync(abs); legacyMediaToClean.push(m.legacyFile)
        byDest.set(destRel, { destRel, bytes: d.bytes, sha256: d.sha256, source: { kind: 'local-file', absPath: abs, legacyMediaFile: m.legacyFile }, assetKind: 'media', assetId: m.id, mimeType: m.mimeType, name: m.name })
        return
      }
    }
    const mem = channelAsset(m.id)
    if (mem && mem.data.length > 0) {
      byDest.set(destRel, { destRel, bytes: mem.data.length, sha256: sha256Buffer(mem.data), source: { kind: 'buffer', data: mem.data }, assetKind: 'media', assetId: m.id, mimeType: m.mimeType || mem.mimeType, name: m.name })
      return
    }
    if (materializeCollectorAssets && globalArchive) {
      byDest.set(destRel, { destRel, bytes: m.bytes, sha256: m.sha256, source: { kind: 'collector-asset', assetId: m.id }, assetKind: 'media', assetId: m.id, mimeType: m.mimeType, name: m.name })
    }
  }

  for (const row of mediaRows) {
    const loc = getAssetLocation('media', String(row.id))
    addMediaCandidate({ id: String(row.id), sha256: String(row.sha256), bytes: Number(row.bytes), mimeType: String(row.mime_type), name: String(row.name), legacyFile: String(row.file), existingRel: loc?.storageRel })
  }
  for (const loc of mediaLocRows) {
    if (!seenMediaIds.has(String(loc.asset_id))) {
      addMediaCandidate({ id: String(loc.asset_id), sha256: String(loc.sha256 ?? ''), bytes: Number(loc.bytes ?? 0), mimeType: String(loc.mime_type ?? 'application/octet-stream'), name: String(loc.name ?? loc.asset_id), existingRel: String(loc.storage_rel) })
    }
  }

  const addAvatarRow = (row: Record<string, any>, assetKind: 'channel_avatar' | 'source_avatar', assetId: string, defaultRel: string, onBlob: () => void) => {
    const loc = getAssetLocation(assetKind, assetId), destRel = loc?.storageRel ? normalizeRelPath(loc.storageRel) : defaultRel
    const blob = row.data ? Buffer.from(row.data) : Buffer.alloc(0)
    if (blob.length > 0) {
      onBlob()
      byDest.set(destRel, { destRel, bytes: blob.length, sha256: sha256Buffer(blob), source: { kind: 'buffer', data: blob }, assetKind, assetId, mimeType: String(row.mime_type), name: String(row.name) })
    } else if (loc?.storageRel) {
      const stored = resolveStoredChannelAssetItem({ from, fromRemoteTarget, remoteManagedMap, existingRel: loc.storageRel, destRel, fallbackSha: String(row.sha256 ?? ''), assetKind, assetId, mimeType: String(row.mime_type), name: String(row.name) })
      if (stored) byDest.set(destRel, stored)
    }
  }

  const chAv = one('SELECT * FROM channel_avatars WHERE channel_id=?', channelId)
  if (chAv) addAvatarRow(chAv, 'channel_avatar', channelId, channelAvatarRelPath('channel', channelId, mimeExtension(String(chAv.mime_type))), () => { channelAvatarHasBlob = true })
  if (sources.length) {
    for (const av of all('SELECT * FROM source_avatars WHERE source_id IN (SELECT value FROM json_each(?))', sourcesJson)) {
      const sid = String(av.source_id)
      addAvatarRow(av, 'source_avatar', sid, channelAvatarRelPath('source', sid, mimeExtension(String(av.mime_type))), () => sourceAvatarBlobIds.push(sid))
    }
    for (const imp of all('SELECT fi.post_id, fi.file_id, fi.sha256, fi.path FROM channel_file_imports fi JOIN posts p ON p.id=fi.post_id WHERE p.source_id IN (SELECT value FROM json_each(?))', sourcesJson)) {
      const postId = String(imp.post_id), fileId = String(imp.file_id), sha256 = String(imp.sha256), savedPath = String(imp.path)
      const loc = getAssetLocation('file_import', `${postId}:${fileId}`)
      const destRel = loc?.storageRel ? normalizeRelPath(loc.storageRel)
        : from.kind === 'local' && path.isAbsolute(savedPath) && isInside(from.directory, savedPath, { realpath: true })
          ? normalizeRelPath(path.relative(from.directory, savedPath).split(path.sep).join('/'))
          : normalizeRelPath(!path.isAbsolute(savedPath) ? savedPath : path.basename(savedPath))
      if (!byDest.has(destRel) && path.isAbsolute(savedPath) && fs.existsSync(savedPath) && !fs.lstatSync(savedPath).isSymbolicLink()) {
        const d = sha256FileSync(savedPath)
        byDest.set(destRel, { destRel, bytes: d.bytes, sha256: d.sha256, source: { kind: 'local-file', absPath: savedPath }, assetKind: 'file_import', assetId: `${postId}:${fileId}`, fileImportKey: { postId, fileId, sha256 } })
      }
      if (byDest.has(destRel)) fileImportMappings.push({ postId, fileId, sha256, destRel })
    }
  }
  return { items: [...byDest.values()], postCount, mediaCount: mediaRows.length, legacyMediaToClean, sourceAvatarBlobIds, channelAvatarHasBlob, fileImportMappings }
}

async function readSourceBytes(source: MigrationSource, signal?: AbortSignal): Promise<Buffer> {
  throwIfAborted(signal)
  if (source.kind === 'buffer') return source.data
  if (source.kind === 'local-file') return withAbortSignal(signal, () => fs.promises.readFile(source.absPath))
  if (source.kind === 'collector-asset') {
    const res = await withAbortSignal(signal, () => channelStorageRpc<{ data: string }>('asset-read', { id: source.assetId }))
    return Buffer.from(res.data, 'base64')
  }
  const res = await withAbortSignal(signal, () => channelRemoteOp<{ data: string }>(source.hostId, source.target, 'channel-asset-read', { path: source.relPath }), [source.hostId])
  return Buffer.from(res.data, 'base64')
}

async function streamFileSourceChunks(source: Extract<MigrationSource, { kind: 'local-file' | 'remote-file' }>, signal: AbortSignal, onChunk: (chunk: Buffer, offset: number) => Promise<void>): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256')
  let offset = 0
  if (source.kind === 'local-file') {
    const inFd = await fs.promises.open(source.absPath, 'r'), buf = Buffer.allocUnsafe(STREAM_CHUNK_SIZE)
    try {
      for (;;) {
        throwIfAborted(signal)
        const { bytesRead } = await inFd.read(buf, 0, buf.length, null)
        if (!bytesRead) break
        const chunk = buf.subarray(0, bytesRead)
        hash.update(chunk); await onChunk(chunk, offset); offset += bytesRead
      }
    } finally { await inFd.close() }
  } else {
    for (;;) {
      const chunkRes = await withAbortSignal(signal, () => channelRemoteOp<{ data: string; bytes: number }>(source.hostId, source.target, 'copy-read', { path: source.relPath, offset, length: STREAM_CHUNK_SIZE, allowManagedChannel: true }), [source.hostId])
      const chunk = Buffer.from(chunkRes.data, 'base64')
      if (!chunk.length) break
      hash.update(chunk); await onChunk(chunk, offset); offset += chunk.length
      if (chunk.length < STREAM_CHUNK_SIZE) break
    }
  }
  return { bytes: offset, sha256: hash.digest('hex') }
}

async function writeLocalStagedFileStreamed(stageDir: string, item: MigrationItem, signal: AbortSignal, onBytes: (delta: number) => void): Promise<{ bytes: number; sha256: string }> {
  const full = path.resolve(stageDir, item.destRel)
  if (!isInside(stageDir, full, { realpath: true })) throw failChannelMigration('Invalid staged destination path')
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 })
  const tmp = `${full}.${randomUUID()}.tmp`
  try {
    if (item.source.kind === 'buffer' || item.source.kind === 'collector-asset') {
      const data = await readSourceBytes(item.source, signal), digest = sha256Buffer(data)
      if (item.sha256 && digest !== item.sha256) throw failChannelMigration(`Checksum mismatch for ${item.destRel}`, 'CHECKSUM_MISMATCH', 409)
      throwIfAborted(signal)
      await fs.promises.writeFile(tmp, data, { mode: 0o600 }); await fs.promises.rename(tmp, full); onBytes(data.length)
      return { bytes: data.length, sha256: digest }
    }
    const outFd = await fs.promises.open(tmp, 'w', 0o600)
    let streamed: { bytes: number; sha256: string }
    try { streamed = await streamFileSourceChunks(item.source, signal, async (chunk, offset) => { await outFd.write(chunk, 0, chunk.length, offset); onBytes(chunk.length) }) } finally { await outFd.close() }
    if (item.sha256 && streamed.sha256 !== item.sha256) throw failChannelMigration(`Checksum mismatch for ${item.destRel}`, 'CHECKSUM_MISMATCH', 409)
    throwIfAborted(signal)
    await fs.promises.rename(tmp, full)
    return streamed
  } finally { await fs.promises.rm(tmp, { force: true }).catch(() => {}) }
}

async function writeRemoteStagedFileStreamed(targetHostId: string, stageTarget: RemoteTarget, item: MigrationItem, signal: AbortSignal, onBytes: (delta: number) => void): Promise<{ bytes: number; sha256: string }> {
  throwIfAborted(signal)
  if (item.source.kind === 'remote-file' && item.source.hostId === targetHostId && item.source.absPath && item.bytes > 0 && item.sha256) {
    const absPath = item.source.absPath
    const imported = await withAbortSignal(signal, () => channelRemoteOp<{ imported?: boolean; bytes?: number; sha256?: string; reason?: string }>(targetHostId, stageTarget, 'channel-asset-import', { sourcePath: absPath, to: item.destRel, bytes: item.bytes, sha256: item.sha256, verifyImage: false }, 120_000), [targetHostId])
    if (!imported?.imported) throw failChannelMigration(`Same-host import failed for ${item.destRel}: ${imported?.reason ?? 'unknown'}`, 'IMPORT_FAILED', 409)
    const bytes = Number(imported.bytes ?? item.bytes); onBytes(bytes)
    return { bytes, sha256: String(imported.sha256 ?? item.sha256) }
  }
  if (item.bytes <= SMALL_BATCH_THRESHOLD || item.source.kind === 'buffer' || item.source.kind === 'collector-asset') {
    const data = await readSourceBytes(item.source, signal), digest = sha256Buffer(data)
    if (item.sha256 && digest !== item.sha256) throw failChannelMigration(`Checksum mismatch for ${item.destRel}`, 'CHECKSUM_MISMATCH', 409)
    await withAbortSignal(signal, () => channelRemoteOp(targetHostId, stageTarget, 'channel-asset-put', { path: item.destRel, data: data.toString('base64'), sha256: digest }), [targetHostId])
    onBytes(data.length)
    return { bytes: data.length, sha256: digest }
  }
  const tempRel = `.agents-transfer-${randomUUID()}`
  try {
    const streamed = await streamFileSourceChunks(item.source, signal, async (chunk, offset) => {
      await withAbortSignal(signal, () => channelRemoteOp(targetHostId, stageTarget, 'copy-write', { path: tempRel, offset, data: chunk.toString('base64'), allowManagedChannel: true }), [targetHostId])
      onBytes(chunk.length)
    })
    if (item.sha256 && streamed.sha256 !== item.sha256) throw failChannelMigration(`Checksum mismatch for ${item.destRel}`, 'CHECKSUM_MISMATCH', 409)
    const dirPart = path.posix.dirname(item.destRel)
    if (dirPart && dirPart !== '.') await withAbortSignal(signal, () => channelRemoteOp(targetHostId, stageTarget, 'mkdir-parents', { path: dirPart, allowManagedChannel: true }), [targetHostId])
    await withAbortSignal(signal, () => channelRemoteOp(targetHostId, stageTarget, 'copy-replace', { path: tempRel, to: item.destRel, allowManagedChannel: true, force: true }), [targetHostId])
    return streamed
  } catch (error) {
    await channelRemoteOp(targetHostId, stageTarget, 'copy-remove', { path: tempRel, allowManagedChannel: true }).catch(() => {})
    throw error
  }
}

export async function transferItemsToStage(opts: {
  items: MigrationItem[]; target: ChannelStorage; stageDir: string; stageRemoteTarget?: RemoteTarget; signal: AbortSignal
  trackTask: <R>(task: Promise<R>) => Promise<R>; onProgress: (deltaFiles: number, deltaBytes: number, currentFile?: string) => void
}): Promise<Map<string, { bytes: number; sha256: string }>> {
  const { items, target, stageDir, stageRemoteTarget, signal, trackTask, onProgress } = opts
  const verifiedMap = new Map<string, { bytes: number; sha256: string }>()
  const batchEligible: MigrationItem[] = [], individual: MigrationItem[] = []
  for (const item of items) {
    const sameRemote = target.kind === 'remote' && item.source.kind === 'remote-file' && item.source.hostId === target.hostId && Boolean(item.source.absPath)
    if (target.kind === 'remote' && !sameRemote && item.bytes <= SMALL_BATCH_THRESHOLD && item.source.kind !== 'collector-asset') batchEligible.push(item)
    else individual.push(item)
  }
  type Task = { kind: 'batch'; list: MigrationItem[] } | { kind: 'single'; item: MigrationItem }
  const tasks: Task[] = []
  let curBatch: MigrationItem[] = [], curBatchBytes = 0
  for (const item of batchEligible) {
    if (curBatch.length >= SMALL_BATCH_MAX_ITEMS || (curBatch.length > 0 && curBatchBytes + item.bytes > SMALL_BATCH_MAX_BYTES)) {
      tasks.push({ kind: 'batch', list: curBatch }); curBatch = []; curBatchBytes = 0
    }
    curBatch.push(item); curBatchBytes += item.bytes
  }
  if (curBatch.length) tasks.push({ kind: 'batch', list: curBatch })
  for (const item of individual) tasks.push({ kind: 'single', item })

  let cursor = 0
  const runWorker = async () => {
    for (;;) {
      throwIfAborted(signal)
      const idx = cursor++
      if (idx >= tasks.length) return
      const task = tasks[idx]
      if (task.kind === 'batch' && target.kind === 'remote' && stageRemoteTarget && target.hostId) {
        const payloadItems: Array<{ path: string; data: string; sha256: string; bytes: number }> = []
        for (const item of task.list) {
          const data = await readSourceBytes(item.source, signal), digest = sha256Buffer(data)
          if (item.sha256 && digest !== item.sha256) throw failChannelMigration(`Checksum mismatch for ${item.destRel}`, 'CHECKSUM_MISMATCH', 409)
          payloadItems.push({ path: item.destRel, data: data.toString('base64'), sha256: digest, bytes: data.length })
        }
        await withAbortSignal(signal, () => channelRemoteOp(target.hostId!, stageRemoteTarget, 'channel-batch-put', { items: payloadItems.map(({ path: p, data, sha256 }) => ({ path: p, data, sha256 })) }, 120_000), [target.hostId])
        let batchBytes = 0, lastPath: string | undefined
        for (const p of payloadItems) { verifiedMap.set(p.path, { bytes: p.bytes, sha256: p.sha256 }); batchBytes += p.bytes; lastPath = p.path }
        onProgress(payloadItems.length, batchBytes, lastPath)
      } else if (task.kind === 'single') {
        const item = task.item
        onProgress(0, 0, item.destRel)
        const onBytes = (delta: number) => onProgress(0, delta, item.destRel)
        const res = target.kind === 'local'
          ? await writeLocalStagedFileStreamed(stageDir, item, signal, onBytes)
          : await writeRemoteStagedFileStreamed(target.hostId!, stageRemoteTarget!, item, signal, onBytes)
        verifiedMap.set(item.destRel, res); onProgress(1, 0, item.destRel)
      }
    }
  }
  const workers = Array.from({ length: Math.min(WORKER_CONCURRENCY, Math.max(1, tasks.length)) }, () => trackTask(runWorker()))
  const firstRejected = (await Promise.allSettled(workers)).find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (firstRejected) throw firstRejected.reason
  return verifiedMap
}

export async function verifyStageManifest(opts: {
  target: ChannelStorage; stageDir: string; stageRemoteTarget?: RemoteTarget; expected: Map<string, { bytes: number; sha256: string }>; signal: AbortSignal
}): Promise<void> {
  const { target, stageDir, stageRemoteTarget, expected, signal } = opts
  const entries = [...expected.entries()].map(([p, meta]) => ({ path: p, bytes: meta.bytes, sha256: meta.sha256 }))
  if (target.kind === 'local') {
    throwIfAborted(signal)
    const actualFiles = scanLocalWorkspaceFiles(stageDir, true)
    if (actualFiles.length !== entries.length) throw failChannelMigration(`Verification file count mismatch: expected ${entries.length}, found ${actualFiles.length}`, 'VERIFY_FAILED', 409)
    const actualMap = new Map(actualFiles.map((f) => [f.relPath, f]))
    for (const exp of entries) {
      const actual = actualMap.get(exp.path)
      if (!actual) throw failChannelMigration(`Verification missing staged file: ${exp.path}`, 'VERIFY_FAILED', 409)
      if (actual.bytes !== exp.bytes || actual.sha256 !== exp.sha256) throw failChannelMigration(`Verification checksum mismatch for ${exp.path}`, 'VERIFY_FAILED', 409)
    }
    return
  }
  const hostId = target.hostId!
  if (entries.length === 0) {
    const res = await withAbortSignal(signal, () => channelRemoteOp<{ ok?: boolean }>(hostId, stageRemoteTarget!, 'channel-verify-manifest', { entries: [], exactCount: 0 }), [hostId])
    if (!res?.ok) throw failChannelMigration('Remote verification failed for empty staging manifest', 'VERIFY_FAILED', 409)
    return
  }
  for (let offset = 0; offset < entries.length; offset += 500) {
    const batch = entries.slice(offset, offset + 500)
    const res = await withAbortSignal(signal, () => channelRemoteOp<{ ok?: boolean; failed?: Array<{ path: string; reason: string }>; actualCount?: number }>(hostId, stageRemoteTarget!, 'channel-verify-manifest', { entries: batch, ...(offset + 500 >= entries.length ? { exactCount: entries.length } : {}) }, 180_000), [hostId])
    if (!res?.ok) {
      const first = res?.failed?.[0]
      throw failChannelMigration(first ? `Remote verification failed on ${first.path}: ${first.reason}` : `Remote verification file count mismatch (expected ${entries.length}, got ${res?.actualCount})`, 'VERIFY_FAILED', 409)
    }
  }
}

export function promoteLocalStage(
  stageDir: string, finalDir: string, mode: 'create' | 'bind',
  hooks?: { renameSync?: (oldPath: fs.PathLike, newPath: fs.PathLike) => void },
): void {
  const renameOp = hooks?.renameSync ?? fs.renameSync
  if (mode === 'create') {
    if (safeLstat(finalDir)) throw failChannelMigration(`Target folder already exists: ${finalDir}`, 'STORAGE_EXISTS', 409)
    renameOp(stageDir, finalDir)
    return
  }
  const finalStat = safeLstat(finalDir)
  if (finalStat && (finalStat.isSymbolicLink() || !finalStat.isDirectory())) throw failChannelMigration(`Target bind path is not a physical directory: ${finalDir}`, 'STORAGE_CONFLICT', 409)
  const wasNewTargetDir = !finalStat, wasExistingEmptyDir = Boolean(finalStat && fs.readdirSync(finalDir).length === 0)
  const stageManaged = path.join(stageDir, CHANNEL_MANAGED_DIR), destManaged = path.join(finalDir, CHANNEL_MANAGED_DIR)
  const existingManagedStat = safeLstat(destManaged)
  if (existingManagedStat && (existingManagedStat.isSymbolicLink() || !existingManagedStat.isDirectory())) {
    throw failChannelMigration(`Target managed metadata path is obstructed: ${destManaged}`, 'STORAGE_CONFLICT', 409)
  }
  const assertNoBindConflicts = (srcRoot: string, dstRoot: string): void => {
    for (const entry of fs.readdirSync(srcRoot, { withFileTypes: true })) {
      if (srcRoot === stageDir && entry.name.toLowerCase() === CHANNEL_MANAGED_DIR.toLowerCase()) continue
      const src = path.join(srcRoot, entry.name), dst = path.join(dstRoot, entry.name), dstStat = safeLstat(dst), rel = path.relative(finalDir, dst)
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (dstStat && (dstStat.isSymbolicLink() || !dstStat.isDirectory())) throw failChannelMigration(`Target directory conflicts with existing entry: ${rel}`, 'STORAGE_CONFLICT', 409)
        assertNoBindConflicts(src, dst)
      } else if (dstStat) {
        throw failChannelMigration(`Target folder already contains conflicting entry: ${rel}`, 'STORAGE_CONFLICT', 409)
      }
    }
  }
  assertNoBindConflicts(stageDir, finalDir)

  const backupManaged = `${destManaged}.bak-${randomUUID()}`, movedFiles: Array<{ src: string; dst: string }> = [], createdDirs: string[] = []
  let backedUp = false, managedMoved = false
  try {
    if (wasNewTargetDir) fs.mkdirSync(finalDir, { recursive: true, mode: 0o700 })
    if (safeLstat(stageManaged)) {
      if (safeLstat(destManaged)) { fs.renameSync(destManaged, backupManaged); backedUp = true }
      renameOp(stageManaged, destManaged); managedMoved = true
    }
    const moveEntries = (srcRoot: string, dstRoot: string): void => {
      for (const entry of fs.readdirSync(srcRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (srcRoot === stageDir && entry.name.toLowerCase() === CHANNEL_MANAGED_DIR.toLowerCase()) continue
        const src = path.join(srcRoot, entry.name), dst = path.join(dstRoot, entry.name)
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          if (!safeLstat(dst)) { fs.mkdirSync(dst, { mode: 0o700 }); createdDirs.push(dst) }
          moveEntries(src, dst)
        } else { renameOp(src, dst); movedFiles.push({ src, dst }) }
      }
    }
    moveEntries(stageDir, finalDir)
    if (backedUp) fs.rmSync(backupManaged, { recursive: true, force: true })
    fs.rmSync(stageDir, { recursive: true, force: true })
  } catch (error) {
    for (const { src, dst } of [...movedFiles].reverse()) {
      try { if (safeLstat(dst)) { fs.mkdirSync(path.dirname(src), { recursive: true, mode: 0o700 }); fs.renameSync(dst, src) } } catch {}
    }
    for (const dir of [...createdDirs].reverse()) {
      try { if (safeLstat(dir)?.isDirectory() && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir) } catch {}
    }
    try {
      const revertManaged = () => {
        if (!safeLstat(destManaged)) return
        if (managedMoved && !safeLstat(stageManaged)) { try { fs.renameSync(destManaged, stageManaged) } catch { fs.rmSync(destManaged, { recursive: true, force: true }) } }
        else fs.rmSync(destManaged, { recursive: true, force: true })
      }
      if (backedUp && safeLstat(backupManaged)) { revertManaged(); fs.renameSync(backupManaged, destManaged) }
      else if (managedMoved) revertManaged()
    } catch {}
    if (wasNewTargetDir) { try { if (safeLstat(finalDir)?.isDirectory() && fs.readdirSync(finalDir).length === 0) fs.rmdirSync(finalDir) } catch {} }
    else if (wasExistingEmptyDir && !safeLstat(finalDir)) { try { fs.mkdirSync(finalDir, { recursive: true, mode: 0o700 }) } catch {} }
    throw error
  }
}
