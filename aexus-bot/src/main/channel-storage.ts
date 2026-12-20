import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ChannelRecord, ChannelStorage, ChannelStorageInfo, ChannelStorageInput } from '../shared/channels'
import { allocateUniqueSlug, allocateUniqueSlugSync, normalizeFolderSlug, RESERVED_WORKSPACE_CONTAINER_SET } from '../shared/directory-names'
import { APP_HOME } from '../shared/protocol'
import { storageFolderName } from '../shared/storage-folder'
import type { StorageMigrationProgress } from '../shared/storage-migration'
import { readJson } from './atomic-file'
import {
  CHANNEL_MANAGED_DIR, channelAvatarRelPath, channelMediaRelPath, channelRemoteTarget, deleteChannelAssetRelPaths,
  extMimeType, mimeExtension, normalizeRelPath, putChannelAssetBytes, putChannelAssetBytesLocalSync,
  readChannelAssetBytes, readChannelAssetBytesLocalSync, sha256Buffer, sha256FileSync,
} from './channel-asset-io'
import { channelRemoteOp, closeChannelStoragePool } from './channel-storage-pool'
import { channelStorageSettings } from './channel-storage-transport'
import { all, canonicalChannelId, mediaDirectory, one, run } from './channel-store'
import { cloudHostTarget, listCloudHosts } from './cloud-hosts'
import { safeLstat } from './fs/path-guard'
import { readStoreReadOnly } from './store'
import { assertSafeStorageDirectoryPath, defaultLocalEntityRoot } from './workspaces'

export {
  CHANNEL_MANAGED_DIR, channelAvatarRelPath, channelMediaRelPath, channelRemoteOp, channelRemoteTarget,
  closeChannelStoragePool, deleteChannelAssetRelPaths, extMimeType, mimeExtension, normalizeRelPath,
  putChannelAssetBytes, putChannelAssetBytesLocalSync, readChannelAssetBytes, readChannelAssetBytesLocalSync,
  sha256Buffer, sha256FileSync,
}

const fail = (message: string, code = 'INVALID_CHANNEL_STORAGE', status = 400) =>
  Object.assign(new Error(message), { code, status })

export type ChannelAssetKind = 'media' | 'source_avatar' | 'channel_avatar' | 'file_import'

export type ChannelAssetLocation = {
  assetKey: string; kind: ChannelAssetKind; assetId: string; channelId: string; storageRel: string
  sha256?: string; bytes?: number; mimeType?: string; name?: string; updatedAt: number
}

export function assetLocationKey(kind: ChannelAssetKind, assetId: string): string {
  return `${kind}:${assetId}`
}

function rowToAssetLocation(row: Record<string, any>): ChannelAssetLocation {
  return {
    assetKey: String(row.asset_key),
    kind: row.kind as ChannelAssetKind,
    assetId: String(row.asset_id),
    channelId: String(row.channel_id),
    storageRel: String(row.storage_rel),
    ...(row.sha256 ? { sha256: String(row.sha256) } : {}),
    ...(row.bytes !== null && row.bytes !== undefined ? { bytes: Number(row.bytes) } : {}),
    ...(row.mime_type ? { mimeType: String(row.mime_type) } : {}),
    ...(row.name ? { name: String(row.name) } : {}),
    updatedAt: Number(row.updated_at),
  }
}

export function getAssetLocation(kind: ChannelAssetKind, assetId: string): ChannelAssetLocation | undefined {
  const row = one('SELECT * FROM channel_asset_locations WHERE asset_key=?', assetLocationKey(kind, assetId))
  return row ? rowToAssetLocation(row) : undefined
}

export function setAssetLocation(entry: {
  kind: ChannelAssetKind; assetId: string; channelId: string; storageRel: string
  sha256?: string; bytes?: number; mimeType?: string; name?: string; updatedAt?: number
}): void {
  const key = assetLocationKey(entry.kind, entry.assetId)
  const rel = normalizeRelPath(entry.storageRel)
  run(
    `INSERT INTO channel_asset_locations(asset_key,kind,asset_id,channel_id,storage_rel,sha256,bytes,mime_type,name,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(asset_key) DO UPDATE SET
      channel_id=excluded.channel_id, storage_rel=excluded.storage_rel,
      sha256=COALESCE(excluded.sha256,channel_asset_locations.sha256),
      bytes=COALESCE(excluded.bytes,channel_asset_locations.bytes),
      mime_type=COALESCE(excluded.mime_type,channel_asset_locations.mime_type),
      name=COALESCE(excluded.name,channel_asset_locations.name),
      updated_at=excluded.updated_at`,
    key, entry.kind, entry.assetId, entry.channelId, rel,
    entry.sha256 ?? null, entry.bytes ?? null, entry.mimeType ?? null, entry.name ?? null,
    entry.updatedAt ?? Date.now(),
  )
}

export function deleteAssetLocation(kind: ChannelAssetKind, assetId: string): void {
  run('DELETE FROM channel_asset_locations WHERE asset_key=?', assetLocationKey(kind, assetId))
}

export function listChannelAssetLocations(channelId: string, kind?: ChannelAssetKind): ChannelAssetLocation[] {
  const rows = kind
    ? all('SELECT * FROM channel_asset_locations WHERE channel_id=? AND kind=?', channelId, kind)
    : all('SELECT * FROM channel_asset_locations WHERE channel_id=?', channelId)
  return rows.map(rowToAssetLocation)
}

export function parseChannelStorage(raw: unknown, hostNameMap?: Map<string, string>): ChannelStorage | undefined {
  if (!raw) return undefined
  let parsed: any
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw) } catch { return undefined }
  } else if (typeof raw === 'object') {
    parsed = raw
  }
  if (!parsed || (parsed.kind !== 'local' && parsed.kind !== 'remote') || typeof parsed.directory !== 'string' || !parsed.directory.trim()) {
    return undefined
  }
  const storage: ChannelStorage = {
    kind: parsed.kind,
    directory: parsed.directory,
    ...(parsed.kind === 'remote' && typeof parsed.hostId === 'string' && parsed.hostId.trim() ? { hostId: parsed.hostId.trim() } : {}),
    ...(typeof parsed.hostName === 'string' && parsed.hostName.trim() ? { hostName: parsed.hostName.trim() } : {}),
    ...(typeof parsed.slug === 'string' && parsed.slug.trim() ? { slug: parsed.slug.trim() } : {}),
    ...(typeof parsed.managed === 'boolean' ? { managed: parsed.managed } : {}),
    ...(Number.isSafeInteger(parsed.migratedAt) ? { migratedAt: Number(parsed.migratedAt) } : {}),
    storageVersion: 1,
  }
  if (storage.kind === 'remote' && storage.hostId) {
    let resolvedName = hostNameMap?.get(storage.hostId)
    if (!resolvedName && !hostNameMap) {
      try { resolvedName = listCloudHosts().find((h) => h.id === storage.hostId)?.name } catch { /* ignore */ }
    }
    if (resolvedName) storage.hostName = resolvedName
  }
  return storage
}

export function getChannelStorage(channelId: string): ChannelStorage | undefined {
  const row = one('SELECT config FROM channel_storage WHERE channel_id=?', canonicalChannelId(channelId))
  return row ? parseChannelStorage(row.config) : undefined
}

export function listAllChannelStorage(): Map<string, ChannelStorage> {
  const hosts = new Map<string, string>()
  try { for (const h of listCloudHosts()) hosts.set(h.id, h.name) } catch { /* ignore */ }
  const map = new Map<string, ChannelStorage>()
  for (const row of all('SELECT channel_id,config FROM channel_storage')) {
    const parsed = parseChannelStorage(row.config, hosts)
    if (parsed) map.set(String(row.channel_id), parsed)
  }
  return map
}

export function setChannelStorage(channelId: string, storage: ChannelStorage | null): void {
  const id = canonicalChannelId(channelId)
  if (storage === null) {
    run('DELETE FROM channel_storage WHERE channel_id=?', id)
    return
  }
  const normalized: ChannelStorage = {
    kind: storage.kind,
    directory: storage.directory,
    ...(storage.kind === 'remote' && storage.hostId ? { hostId: storage.hostId } : {}),
    ...(storage.hostName ? { hostName: storage.hostName } : {}),
    ...(storage.slug ? { slug: storage.slug } : {}),
    ...(storage.managed !== undefined ? { managed: storage.managed } : {}),
    ...(storage.migratedAt !== undefined ? { migratedAt: storage.migratedAt } : {}),
    storageVersion: 1,
  }
  run(
    'INSERT INTO channel_storage(channel_id,config,updated_at) VALUES(?,?,?) ON CONFLICT(channel_id) DO UPDATE SET config=excluded.config,updated_at=excluded.updated_at',
    id, JSON.stringify(normalized), Date.now(),
  )
}

export function legacyChannelWorkspaceDir(channelId: string, channelName?: string): string {
  const id = canonicalChannelId(channelId)
  const metaDir = path.join(APP_HOME, 'conversation-workspaces', 'channel', id)
  const state = readJson<{ folderName?: string }>(path.join(metaDir, 'workspace.json'), () => ({}))
  const name = state.folderName?.trim() || normalizeFolderSlug(channelName ?? String(one('SELECT name FROM channels WHERE id=?', id)?.name ?? id), 'channel', 48)
  return path.join(metaDir, name)
}

export function effectiveChannelStorage(channelId: string, channelName?: string): { storage: ChannelStorage; legacyLocal: boolean } {
  const id = canonicalChannelId(channelId)
  const configured = getChannelStorage(id)
  if (configured) return { storage: configured, legacyLocal: false }
  const dir = legacyChannelWorkspaceDir(id, channelName)
  return {
    storage: { kind: 'local', directory: dir, slug: path.basename(dir), managed: true, storageVersion: 1 },
    legacyLocal: true,
  }
}

function assertSafeChannelPath(targetPath: string, rawInputPath: string, allowHomeRoot: boolean): void {
  try {
    assertSafeStorageDirectoryPath(targetPath, {
      label: 'Channel storage',
      rawInputPath,
      allowHomeRoot,
    })
  } catch (err) {
    throw fail(err instanceof Error ? err.message : String(err))
  }
}

export function assertSafeLocalChannelDir(candidate: string): string {
  if (!candidate || !path.isAbsolute(candidate) || /[\0\r\n]/.test(candidate)) {
    throw fail('Choose an absolute local folder path')
  }
  const resolved = path.resolve(candidate)
  assertSafeChannelPath(resolved, candidate, true)
  let ancestor = resolved
  while (!safeLstat(ancestor)) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }
  const st = safeLstat(ancestor)
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) throw fail('Choose a physical directory without symbolic links')
    const canonicalAncestor = fs.realpathSync(ancestor)
    const canonical = ancestor === resolved ? canonicalAncestor : path.resolve(canonicalAncestor, path.relative(ancestor, resolved))
    assertSafeChannelPath(canonical, candidate, true)
    return canonical
  }
  return resolved
}

function normalizeRemoteChannelPathKey(directory: string, os?: 'linux' | 'macos' | 'windows'): string {
  return os === 'windows' ? path.win32.resolve(directory).toLowerCase() : path.posix.resolve(directory)
}

export function channelUsedPaths(hostId: string | undefined, excludeChannelId?: string, os?: 'linux' | 'macos' | 'windows'): Set<string> {
  const used = new Set<string>()
  const resolvedOs = os ?? (hostId ? (() => { try { return cloudHostTarget(hostId).os } catch { return undefined } })() : undefined)
  for (const [cid, st] of listAllChannelStorage()) {
    if (excludeChannelId && cid === excludeChannelId) continue
    if (hostId) {
      if (st.kind === 'remote' && st.hostId === hostId) used.add(normalizeRemoteChannelPathKey(st.directory, resolvedOs))
    } else if (st.kind === 'local') {
      const localPath = fs.existsSync(st.directory) ? fs.realpathSync(st.directory) : path.resolve(st.directory)
      used.add(process.platform === 'win32' ? localPath.toLowerCase() : localPath)
    }
  }
  return used
}

export function normalizeChannelStorageInput(args: {
  storage?: ChannelStorageInput; hostId?: string | null; storageDir?: string
  directory?: string; folderName?: string; mode?: 'create' | 'bind'
}): ChannelStorageInput | undefined {
  const base = args.storage ?? {}
  const hasTop = args.hostId !== undefined || args.storageDir !== undefined || args.directory !== undefined || args.folderName !== undefined || args.mode !== undefined
  if (!args.storage && !hasTop) return undefined
  const hostId = args.hostId !== undefined ? args.hostId : base.hostId
  const directory = args.storageDir ?? args.directory ?? base.directory
  const folderName = args.folderName ?? base.folderName
  const mode = args.mode ?? base.mode
  return {
    ...(hostId !== undefined ? { hostId } : {}),
    ...(directory !== undefined ? { directory } : {}),
    ...(folderName !== undefined ? { folderName } : {}),
    ...(mode !== undefined ? { mode } : {}),
  }
}

export type ResolvedChannelStoragePlan = {
  storage: ChannelStorage; mode: 'create' | 'bind'; parentDirectory: string
  relativePath: string; hostName?: string; os?: 'linux' | 'macos' | 'windows'
}

export async function resolveChannelStoragePlan(opts: {
  channelId?: string; name: string; input?: ChannelStorageInput; checkRemoteExistence?: boolean
}): Promise<ResolvedChannelStoragePlan> {
  const input = opts.input ?? {}
  const mode: 'create' | 'bind' = input.mode ?? 'create'
  if (mode !== 'create' && mode !== 'bind') throw fail('Storage mode must be create or bind')
  if (mode === 'bind' && input.folderName !== undefined) throw fail('folderName applies only when creating a new storage folder')
  const hostId = typeof input.hostId === 'string' && input.hostId.trim() ? input.hostId.trim() : undefined
  const explicitDir = typeof input.directory === 'string' && input.directory.trim() ? input.directory.trim() : undefined
  const explicitFolder = typeof input.folderName === 'string' && input.folderName.trim() ? input.folderName.trim() : undefined
  if (mode === 'bind' && !explicitDir) throw fail('Choose an existing storage directory when mode is bind')

  const baseSlug = explicitFolder ? storageFolderName(explicitFolder) : normalizeFolderSlug(opts.name, 'channel', 64)
  if (hostId) {
    const hostRecord = listCloudHosts().find((h) => h.id === hostId)
    const baseTarget = cloudHostTarget(hostId, explicitDir || undefined)
    const paths = baseTarget.os === 'windows' ? path.win32 : path.posix
    if (mode === 'bind') {
      const boundDir = paths.resolve(baseTarget.directory)
      const slug = paths.basename(boundDir) || baseSlug
      return {
        storage: { kind: 'remote', hostId, ...(hostRecord?.name ? { hostName: hostRecord.name } : {}), directory: boundDir, slug, managed: false, storageVersion: 1 },
        mode: 'bind', parentDirectory: paths.dirname(boundDir), relativePath: '.', hostName: hostRecord?.name, os: baseTarget.os,
      }
    }
    const parentDir = explicitDir ? paths.resolve(baseTarget.directory) : paths.join(paths.resolve(baseTarget.directory), 'channels')
    const used = channelUsedPaths(hostId, opts.channelId, baseTarget.os)
    const chosenSlug = explicitFolder
      ? baseSlug
      : await allocateUniqueSlug(
          baseSlug,
          async (candidate) => {
            if (RESERVED_WORKSPACE_CONTAINER_SET.has(candidate)) return true
            const full = paths.resolve(parentDir, candidate)
            if (used.has(normalizeRemoteChannelPathKey(full, baseTarget.os))) return true
            if (opts.checkRemoteExistence) {
              try {
                const info = await channelRemoteOp<{ exists?: boolean }>(hostId, cloudHostTarget(hostId, parentDir), 'copy-info', { path: candidate })
                return Boolean(info?.exists)
              } catch { return false }
            }
            return false
          },
          opts.channelId ?? opts.name,
        )
    const fullDir = paths.resolve(parentDir, chosenSlug)
    if (used.has(normalizeRemoteChannelPathKey(fullDir, baseTarget.os))) {
      throw fail(`Remote folder is already assigned to another channel: ${fullDir}`, 'STORAGE_PATH_CONFLICT', 409)
    }
    return {
      storage: { kind: 'remote', hostId, ...(hostRecord?.name ? { hostName: hostRecord.name } : {}), directory: fullDir, slug: chosenSlug, managed: true, storageVersion: 1 },
      mode: 'create', parentDirectory: parentDir, relativePath: chosenSlug, hostName: hostRecord?.name, os: baseTarget.os,
    }
  }

  const store = readStoreReadOnly()
  if (mode === 'bind') {
    const boundDir = assertSafeLocalChannelDir(explicitDir!)
    assertSafeChannelPath(boundDir, explicitDir!, false)
    return {
      storage: { kind: 'local', directory: boundDir, slug: path.basename(boundDir) || baseSlug, managed: false, storageVersion: 1 },
      mode: 'bind', parentDirectory: path.dirname(boundDir), relativePath: '.',
    }
  }
  const parentDir = explicitDir ? assertSafeLocalChannelDir(explicitDir) : assertSafeLocalChannelDir(defaultLocalEntityRoot(store, 'channel'))
  const used = channelUsedPaths(undefined, opts.channelId)
  const localKey = (target: string) => (process.platform === 'win32' ? target.toLowerCase() : target)
  const chosenSlug = explicitFolder
    ? baseSlug
    : allocateUniqueSlugSync(
        baseSlug,
        (candidate) => {
          if (RESERVED_WORKSPACE_CONTAINER_SET.has(candidate)) return true
          const full = path.resolve(parentDir, candidate)
          return used.has(localKey(full)) || fs.existsSync(full)
        },
        opts.channelId ?? opts.name,
      )
  const fullDir = assertSafeLocalChannelDir(path.resolve(parentDir, chosenSlug))
  if (used.has(localKey(fullDir))) throw fail(`Local folder is already assigned to another channel: ${fullDir}`, 'STORAGE_PATH_CONFLICT', 409)
  return {
    storage: { kind: 'local', directory: fullDir, slug: chosenSlug, managed: true, storageVersion: 1 },
    mode: 'create', parentDirectory: parentDir, relativePath: chosenSlug,
  }
}

function initLocalManagedScaffold(rootDir: string, channelId: string, name: string): void {
  for (const sub of [
    CHANNEL_MANAGED_DIR, `${CHANNEL_MANAGED_DIR}/media`, `${CHANNEL_MANAGED_DIR}/previews`,
    `${CHANNEL_MANAGED_DIR}/avatars`, `${CHANNEL_MANAGED_DIR}/avatars/sources`, `${CHANNEL_MANAGED_DIR}/documents`,
  ]) {
    fs.mkdirSync(path.join(rootDir, sub), { recursive: true, mode: 0o700 })
  }
  const manifestPath = path.join(rootDir, CHANNEL_MANAGED_DIR, 'manifest.json')
  if (!fs.existsSync(manifestPath)) {
    const tmp = `${manifestPath}.${randomUUID()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, channelId, name, createdAt: Date.now() }, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, manifestPath)
  }
}

export function prepareChannelStorageLocalSync(channelId: string, name: string, input?: ChannelStorageInput): ChannelStorage {
  if (input?.hostId) throw fail('Remote channel storage requires asynchronous channel creation')
  const mode: 'create' | 'bind' = input?.mode ?? 'create'
  if (mode === 'bind' && input?.folderName !== undefined) throw fail('folderName applies only when creating a new storage folder')
  const explicitDir = typeof input?.directory === 'string' && input.directory.trim() ? input.directory.trim() : undefined
  const explicitFolder = typeof input?.folderName === 'string' && input.folderName.trim() ? input.folderName.trim() : undefined
  if (mode === 'bind' && !explicitDir) throw fail('Choose an existing storage directory when mode is bind')

  const baseSlug = explicitFolder ? storageFolderName(explicitFolder) : normalizeFolderSlug(name, 'channel', 64)
  let directory: string
  let slug: string
  let managed: boolean

  if (mode === 'bind') {
    directory = assertSafeLocalChannelDir(explicitDir!)
    assertSafeChannelPath(directory, explicitDir!, false)
    const st = safeLstat(directory)
    if (!st) throw fail('Selected local channel directory does not exist')
    if (!st.isDirectory() || st.isSymbolicLink()) throw fail('Choose a physical directory without symbolic links')
    slug = path.basename(directory) || baseSlug
    managed = false
  } else {
    const store = readStoreReadOnly()
    const parentDir = explicitDir ? assertSafeLocalChannelDir(explicitDir) : assertSafeLocalChannelDir(defaultLocalEntityRoot(store, 'channel'))
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 })
    const used = channelUsedPaths(undefined, channelId)
    const localKey = (target: string) => (process.platform === 'win32' ? target.toLowerCase() : target)
    slug = explicitFolder
      ? baseSlug
      : allocateUniqueSlugSync(
          baseSlug,
          (candidate) => {
            if (RESERVED_WORKSPACE_CONTAINER_SET.has(candidate)) return true
            const full = path.resolve(parentDir, candidate)
            return used.has(localKey(full)) || fs.existsSync(full)
          },
          channelId,
        )
    directory = assertSafeLocalChannelDir(path.resolve(parentDir, slug))
    if (used.has(localKey(directory))) throw fail('Local folder is already assigned to another channel', 'STORAGE_PATH_CONFLICT', 409)
    if (fs.existsSync(directory)) throw fail('Folder already exists; use bind mode or another folder name', 'STORAGE_EXISTS', 409)
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    managed = true
  }
  initLocalManagedScaffold(directory, channelId, name)
  return { kind: 'local', directory, slug, managed, storageVersion: 1 }
}

export async function prepareChannelStorage(channelId: string, name: string, input?: ChannelStorageInput): Promise<ChannelStorage> {
  if (!input?.hostId) return prepareChannelStorageLocalSync(channelId, name, input)
  const plan = await resolveChannelStoragePlan({ channelId, name, input, checkRemoteExistence: true })
  const hostId = plan.storage.hostId!
  const hostDefault = cloudHostTarget(hostId)
  const paths = hostDefault.os === 'windows' ? path.win32 : path.posix

  if (plan.mode === 'create') {
    const parentTarget = cloudHostTarget(hostId, hostDefault.directory)
    const relParent = paths.relative(paths.resolve(hostDefault.directory), paths.resolve(plan.parentDirectory))
    if (relParent && relParent !== '.' && !relParent.startsWith('..') && !paths.isAbsolute(relParent)) {
      await channelRemoteOp(hostId, parentTarget, 'mkdir-parents', { path: relParent.split(paths.sep).join('/') })
    } else if (paths.resolve(plan.parentDirectory) !== paths.resolve(hostDefault.directory)) {
      await channelRemoteOp(hostId, cloudHostTarget(hostId, plan.parentDirectory), 'directory', { path: '.', create: true })
    }
    const created = await channelRemoteOp<{ path: string }>(hostId, cloudHostTarget(hostId, plan.parentDirectory), 'directory', {
      path: plan.relativePath, create: true, exclusive: true,
    })
    plan.storage.directory = created.path
  } else {
    const verified = await channelRemoteOp<{ path: string }>(hostId, cloudHostTarget(hostId, plan.storage.directory), 'directory', {
      path: '.', create: false,
    })
    plan.storage.directory = verified.path
  }

  const manifestData = Buffer.from(JSON.stringify({ version: 1, channelId, name, createdAt: Date.now() }, null, 2) + '\n', 'utf8')
  await channelRemoteOp(hostId, cloudHostTarget(hostId, plan.storage.directory), 'channel-asset-put', {
    path: `${CHANNEL_MANAGED_DIR}/manifest.json`, data: manifestData.toString('base64'), sha256: sha256Buffer(manifestData),
  })
  return plan.storage
}

type FenceState = { inFlight: number; fenced: boolean; drainWaiters: Array<() => void>; fenceWaiters: Array<() => void> }

export type ChannelMigrationDelta = {
  kind: 'media' | 'source_avatar' | 'channel_avatar' | 'file'; assetId: string
  relPath?: string; data?: Buffer; mimeType?: string; name?: string; sha256?: string
}

const channelFences = new Map<string, FenceState>()
const migrationDeltas = new Map<string, ChannelMigrationDelta[]>()

function getFence(channelId: string): FenceState {
  let state = channelFences.get(channelId)
  if (!state) {
    state = { inFlight: 0, fenced: false, drainWaiters: [], fenceWaiters: [] }
    channelFences.set(channelId, state)
  }
  return state
}

export async function withChannelWriteGuard<T>(channelId: string, work: () => Promise<T> | T): Promise<T> {
  const id = canonicalChannelId(channelId)
  const state = getFence(id)
  while (state.fenced) await new Promise<void>((resolve) => state.fenceWaiters.push(resolve))
  state.inFlight += 1
  try {
    return await work()
  } finally {
    state.inFlight = Math.max(0, state.inFlight - 1)
    if (state.inFlight === 0 && state.drainWaiters.length) {
      for (const wake of state.drainWaiters.splice(0)) wake()
    }
    if (!state.fenced && state.inFlight === 0 && !state.fenceWaiters.length && !state.drainWaiters.length) {
      channelFences.delete(id)
    }
  }
}

export async function acquireChannelWriteFence(channelId: string): Promise<() => void> {
  const id = canonicalChannelId(channelId)
  const state = getFence(id)
  while (state.fenced) await new Promise<void>((resolve) => state.fenceWaiters.push(resolve))
  state.fenced = true
  if (state.inFlight > 0) await new Promise<void>((resolve) => state.drainWaiters.push(resolve))
  let released = false
  return () => {
    if (released) return
    released = true
    state.fenced = false
    for (const wake of state.fenceWaiters.splice(0)) wake()
    if (state.inFlight === 0 && !state.drainWaiters.length && !state.fenceWaiters.length) channelFences.delete(id)
  }
}

export function startMigrationDeltaTracking(channelId: string): void {
  migrationDeltas.set(canonicalChannelId(channelId), [])
}

export function recordMigrationDelta(channelId: string, entry: ChannelMigrationDelta): void {
  migrationDeltas.get(canonicalChannelId(channelId))?.push(entry)
}

export function drainMigrationDeltas(channelId: string): ChannelMigrationDelta[] {
  const bucket = migrationDeltas.get(canonicalChannelId(channelId))
  return bucket && bucket.length ? bucket.splice(0) : []
}

export function stopMigrationDeltaTracking(channelId: string): void {
  migrationDeltas.delete(canonicalChannelId(channelId))
}

function scanLocalDirBytes(rootDir: string, skipManaged = true): { files: number; bytes: number } {
  if (!fs.existsSync(rootDir)) return { files: 0, bytes: 0 }
  let files = 0
  let bytes = 0
  const stack = [rootDir]
  while (stack.length) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.name === '.aexus-bot' || entry.name.startsWith('.agents-transfer-') || entry.name.startsWith('.aexus-channel-migrate-')) continue
      if (skipManaged && dir === rootDir && entry.name === CHANNEL_MANAGED_DIR) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) {
        try { bytes += fs.lstatSync(full).size; files += 1 } catch { /* ignore */ }
      }
    }
  }
  return { files, bytes }
}

function activeMigrationForChannel(channelId: string): StorageMigrationProgress | null {
  const row = one("SELECT progress FROM channel_migrations WHERE channel_id=? AND state='running' ORDER BY updated_at DESC LIMIT 1", channelId)
  if (!row?.progress) return null
  try { return JSON.parse(String(row.progress)) as StorageMigrationProgress } catch { return null }
}

export function buildChannelStorageInfo(channelId: string): ChannelStorageInfo {
  const id = canonicalChannelId(channelId)
  const row = one('SELECT id,name,kind FROM channels WHERE id=?', id)
  if (!row) throw fail('Unknown news channel', 'CHANNEL_NOT_FOUND', 404)
  const { storage, legacyLocal } = effectiveChannelStorage(id, String(row.name))
  const sources = all('SELECT id FROM sources WHERE channel_id=?', id).map((r) => String(r.id))
  const sourcesJson = JSON.stringify(sources)

  const mediaStats = sources.length
    ? one('SELECT COUNT(*) AS count, COALESCE(SUM(bytes),0) AS bytes FROM media WHERE source_id IN (SELECT value FROM json_each(?))', sourcesJson)
    : undefined
  const mediaLocStats = one("SELECT COUNT(*) AS count, COALESCE(SUM(COALESCE(bytes,0)),0) AS bytes FROM channel_asset_locations WHERE channel_id=? AND kind='media'", id)
  const mediaCount = Math.max(Number(mediaStats?.count ?? 0), Number(mediaLocStats?.count ?? 0))
  const mediaBytes = Math.max(Number(mediaStats?.bytes ?? 0), Number(mediaLocStats?.bytes ?? 0))

  let documentCount = 0
  let documentBytes = 0
  if (sources.length) {
    for (const p of all("SELECT remote_files FROM posts WHERE source_id IN (SELECT value FROM json_each(?)) AND state='active' AND remote_files<>'[]'", sourcesJson)) {
      try {
        const list = JSON.parse(String(p.remote_files)) as Array<{ bytes?: number }>
        documentCount += list.length
        for (const item of list) documentBytes += Number(item?.bytes ?? 0)
      } catch { /* ignore */ }
    }
  }

  let avatarCount = one('SELECT 1 FROM channel_avatars WHERE channel_id=?', id) ? 1 : 0
  if (sources.length) {
    avatarCount += Number(one('SELECT COUNT(*) AS count FROM source_avatars WHERE source_id IN (SELECT value FROM json_each(?))', sourcesJson)?.count ?? 0)
  }

  let workspaceFiles = 0
  let workspaceBytes = 0
  if (storage.kind === 'local') {
    const scanned = scanLocalDirBytes(storage.directory, true)
    workspaceFiles = scanned.files
    workspaceBytes = scanned.bytes
  } else {
    const importLocs = all("SELECT COALESCE(bytes,0) AS bytes FROM channel_asset_locations WHERE channel_id=? AND kind='file_import'", id)
    workspaceFiles = importLocs.length
    workspaceBytes = importLocs.reduce((sum, item) => sum + Number(item.bytes ?? 0), 0)
  }

  let legacyLocalBytes = 0
  const legacyDir = legacyChannelWorkspaceDir(id, String(row.name))
  if (fs.existsSync(legacyDir)) legacyLocalBytes += scanLocalDirBytes(legacyDir, false).bytes
  if (sources.length) {
    for (const m of all('SELECT file FROM media WHERE source_id IN (SELECT value FROM json_each(?))', sourcesJson)) {
      const full = path.resolve(mediaDirectory, String(m.file))
      if (path.dirname(full) === path.resolve(mediaDirectory) && fs.existsSync(full)) {
        try { legacyLocalBytes += fs.lstatSync(full).size } catch { /* ignore */ }
      }
    }
    legacyLocalBytes += Number(one('SELECT COALESCE(SUM(length(data)),0) AS bytes FROM source_avatars WHERE source_id IN (SELECT value FROM json_each(?))', sourcesJson)?.bytes ?? 0)
  }
  legacyLocalBytes += Number(one('SELECT COALESCE(length(data),0) AS bytes FROM channel_avatars WHERE channel_id=?', id)?.bytes ?? 0)

  return {
    channelId: id, name: String(row.name), kind: row.kind as ChannelRecord['kind'], storage, legacyLocal,
    mediaCount, mediaBytes, documentCount, documentBytes, avatarCount, workspaceFiles, workspaceBytes,
    legacyLocalBytes, usesGlobalCollectorArchive: Boolean(channelStorageSettings()), activeMigration: activeMigrationForChannel(id),
  }
}

export function getChannelStorageInfo(channelId?: string): ChannelStorageInfo | ChannelStorageInfo[] {
  if (channelId !== undefined) return buildChannelStorageInfo(channelId)
  return all('SELECT id FROM channels WHERE id NOT IN (SELECT alias FROM channel_aliases) ORDER BY created_at,id')
    .map((r) => buildChannelStorageInfo(String(r.id)))
}
