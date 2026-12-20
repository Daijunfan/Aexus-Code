import fs from 'node:fs'
import path from 'node:path'
import type { ChannelStorage } from '../shared/channels'
import { APP_HOME } from '../shared/protocol'
import type { RemoteTarget } from '../shared/remote'
import type { MigrationStage, MigrationStatus, StorageLocationSummary, StorageMigrationPlan, StorageMigrationProgress } from '../shared/storage-migration'
import { assetIndex } from './asset-index'
import { requireAppAdministrator } from './authorization'
import { failChannelMigration as fail, promoteLocalStage, scanChannelMigrationItems, throwIfAborted, transferItemsToStage, verifyStageManifest, withAbortSignal, type MigrationItem } from './channel-migration-staging'
import { clearDiskSourceAvatarBlobs, compactChannelDatabase, flushChannelMetadataNow } from './channel-persistence'
import { CHANNEL_MANAGED_DIR, acquireChannelWriteFence, channelRemoteOp, channelRemoteTarget, deleteChannelAssetRelPaths, drainMigrationDeltas, effectiveChannelStorage, listAllChannelStorage, normalizeChannelStorageInput, normalizeRelPath, resolveChannelStoragePlan, setAssetLocation, setChannelStorage, sha256Buffer, startMigrationDeltaTracking, stopMigrationDeltaTracking } from './channel-storage'
import { channelStorageSettings } from './channel-storage-transport'
import { all, canonicalChannelId, changed, db, mediaDirectory, one, run, transaction } from './channel-store'
import { catalogReadOnly as chatGroupsReadOnly } from './chat-group-store'
import { cloudHostTarget, listCloudHosts } from './cloud-hosts'
import { invalidateRemoteMemberDirsCache, sharedFilesChanged } from './conversation-workspaces'
import { isInside } from './fs/path-guard'
import { invalidateLibraryOverview } from './library/overview'
import { MAX_RETAINED_JOBS, PROGRESS_THROTTLE_MS, buildStorageLocationSummary, createMigrationJobRunner, hashMigrationFingerprint, hostPathApi, isHostAncestorOrEqual, isHostPathOverlap, isSameHostPath, resolveHostPath, sameRemoteHostIdentity, type HostOs, type ManagedJobRecord } from './migration-job'
import { applicationRoot } from './resources'
import { readStoreReadOnly } from './store'
import { pingRemote } from './tunnel'
import { centralizedWorkspacesRoot } from './workspaces'

export { promoteLocalStage, scanChannelMigrationItems }

export type ChannelMigrateInput = {
  id: string; hostId?: string | null; storageDir?: string; directory?: string; folderName?: string
  mode?: 'create' | 'bind'; keepSource?: boolean; materializeCollectorAssets?: boolean
  expectedRevision?: number; dryRun?: boolean; wait?: boolean; clientRequestId?: string
}

type ChannelJobRecord = ManagedJobRecord
type ChannelPersistMeta = { clientRequestId?: string; fingerprint?: string; cleanupPending?: boolean; cleanupPlan?: unknown }

let preVerifyTestHook: ((ctx: { jobId: string; channelId: string; stageDir: string; target: ChannelStorage }) => Promise<void> | void) | undefined
export function __setChannelMigrationPreVerifyHook(fn: typeof preVerifyTestHook): void { preVerifyTestHook = fn }

function toPublicChannelProgress(job: ChannelJobRecord): StorageMigrationProgress {
  const { owner: _o, clientRequestId: _c, fingerprint: _f, ...pub } = job; return { ...pub }
}
function persistChannelJob(job: ChannelJobRecord, meta: ChannelPersistMeta = {}): void {
  const now = Date.now(); job.updatedAt = now
  const pub = toPublicChannelProgress(job)
  const existing = one('SELECT client_request_id,fingerprint,created_at,cleanup_pending,cleanup_plan FROM channel_migrations WHERE id=?', job.jobId)
  run(
    `INSERT INTO channel_migrations(id,channel_id,client_request_id,fingerprint,state,progress,cleanup_pending,cleanup_plan,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET state=excluded.state, progress=excluded.progress, cleanup_pending=excluded.cleanup_pending, cleanup_plan=excluded.cleanup_plan, updated_at=excluded.updated_at`,
    job.jobId, job.entityId, meta.clientRequestId ?? job.clientRequestId ?? existing?.client_request_id ?? null,
    meta.fingerprint ?? job.fingerprint ?? existing?.fingerprint ?? null, job.status, JSON.stringify(pub),
    meta.cleanupPending !== undefined ? (meta.cleanupPending ? 1 : 0) : Number(existing?.cleanup_pending ?? 0),
    meta.cleanupPlan !== undefined ? JSON.stringify(meta.cleanupPlan) : (existing?.cleanup_plan ?? null),
    Number(existing?.created_at ?? job.startedAt), now,
  )
}
function rowToJobRecord(row: any, fallbackReqId?: string): ChannelJobRecord | undefined {
  if (!row) return undefined
  const parsed = JSON.parse(String(row.progress)) as StorageMigrationProgress
  const reqId = row.client_request_id ? String(row.client_request_id) : fallbackReqId
  return { ...parsed, ...(reqId ? { clientRequestId: reqId } : {}), ...(row.fingerprint ? { fingerprint: String(row.fingerprint) } : {}) }
}
export function pruneChannelMigrationsDisk(activeIds: ReadonlySet<string> = new Set(), maxRetained = MAX_RETAINED_JOBS): number {
  const rows = all('SELECT id, state, cleanup_pending FROM channel_migrations ORDER BY updated_at DESC, created_at DESC, rowid DESC')
  if (rows.length <= maxRetained) return 0
  const toDelete: string[] = []
  for (const row of rows.slice(maxRetained)) {
    const id = String(row.id), state = String(row.state)
    if (activeIds.has(id) || state === 'running' || Number(row.cleanup_pending ?? 0) !== 0) continue
    if (state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'interrupted') toDelete.push(id)
  }
  if (!toDelete.length) return 0
  transaction(() => { for (const id of toDelete) run('DELETE FROM channel_migrations WHERE id=? AND state<>? AND cleanup_pending=0', id, 'running') })
  return toDelete.length
}
const channelMigrationRunner = createMigrationJobRunner<ChannelJobRecord, ChannelPersistMeta>({
  save: persistChannelJob,
  load: (jobId) => rowToJobRecord(one('SELECT progress,client_request_id,fingerprint FROM channel_migrations WHERE id=?', jobId)),
  findByClientRequest: (_o, _k, reqId) => rowToJobRecord(one('SELECT progress,client_request_id,fingerprint FROM channel_migrations WHERE client_request_id=?', reqId), reqId),
  list: ({ entityId, limit }) => {
    const rows = entityId ? all('SELECT progress FROM channel_migrations WHERE channel_id=? ORDER BY updated_at DESC LIMIT ?', entityId, limit ?? 50) : all('SELECT progress FROM channel_migrations ORDER BY updated_at DESC LIMIT ?', limit ?? 50)
    const list: ChannelJobRecord[] = []
    for (const r of rows) { try { list.push(JSON.parse(String(r.progress)) as StorageMigrationProgress) } catch {} }
    return list
  },
  pruneDisk: pruneChannelMigrationsDisk, toPublic: toPublicChannelProgress,
}, { idPrefix: 'cmig_', stripIdDashes: false, maxRetainedJobs: MAX_RETAINED_JOBS, progressThrottleMs: PROGRESS_THROTTLE_MS })

function resolveStorageHostInfo(storage: ChannelStorage): { os: HostOs; remote?: RemoteTarget } {
  if (storage.kind !== 'remote' || !storage.hostId) return { os: undefined }
  try { const target = cloudHostTarget(storage.hostId, storage.directory); return { os: target.os, remote: target } }
  catch { return { os: listCloudHosts().find((h) => h.id === storage.hostId)?.os } }
}

function locationSummary(storage: ChannelStorage, osHint?: 'linux' | 'macos' | 'windows'): StorageLocationSummary {
  if (storage.kind === 'remote') {
    const host = storage.hostId ? listCloudHosts().find((h) => h.id === storage.hostId) : undefined
    return buildStorageLocationSummary({ kind: 'remote', hostId: storage.hostId, hostName: storage.hostName ?? host?.name, os: osHint ?? host?.os, directory: storage.directory, managed: storage.managed })
  }
  return buildStorageLocationSummary({ kind: 'local', directory: storage.directory, managed: storage.managed })
}

export function sameStorageLocation(a: ChannelStorage, b: ChannelStorage): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'remote') {
    const ai = resolveStorageHostInfo(a), bi = resolveStorageHostInfo(b)
    return sameRemoteHostIdentity({ hostId: a.hostId, remote: ai.remote }, { hostId: b.hostId, remote: bi.remote }) && isSameHostPath(a.directory, b.directory, ai.os ?? bi.os)
  }
  return isInside(a.directory, b.directory, { allowEqual: true, realpath: true }) && isInside(b.directory, a.directory, { allowEqual: true, realpath: true })
}

export function pathsOverlapSameHost(a: ChannelStorage, b: ChannelStorage): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'remote') {
    const ai = resolveStorageHostInfo(a), bi = resolveStorageHostInfo(b)
    return sameRemoteHostIdentity({ hostId: a.hostId, remote: ai.remote }, { hostId: b.hostId, remote: bi.remote }) && isHostPathOverlap(a.directory, b.directory, ai.os ?? bi.os)
  }
  return isInside(a.directory, b.directory, { allowEqual: true, realpath: true }) || isInside(b.directory, a.directory, { allowEqual: true, realpath: true })
}

export type ProtectedPathsSet = { local: Set<string>; remote: Array<{ hostId: string; remote?: RemoteTarget; os: HostOs; directory: string }> }

export function buildProtectedPaths(excludeChannelId: string): ProtectedPathsSet {
  const local = new Set<string>()
  const addLocal = (dir?: string) => {
    if (!dir) return
    try { local.add(fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir)) } catch { local.add(path.resolve(dir)) }
  }
  addLocal(APP_HOME); addLocal(mediaDirectory); addLocal(applicationRoot())
  const remote: ProtectedPathsSet['remote'] = []
  const hostCache = new Map<string, { os: HostOs; remote?: RemoteTarget }>()
  const addRemote = (hostId: string, dir: string) => {
    if (!hostId || !dir) return
    let info = hostCache.get(hostId)
    if (!info) { info = resolveStorageHostInfo({ kind: 'remote', hostId, directory: dir }); hostCache.set(hostId, info) }
    remote.push({ hostId, remote: info.remote, os: info.os, directory: dir })
  }
  for (const [cid, st] of listAllChannelStorage()) {
    if (cid === excludeChannelId) continue
    if (st.kind === 'remote' && st.hostId) addRemote(st.hostId, st.directory); else addLocal(st.directory)
  }
  try {
    for (const grp of chatGroupsReadOnly().groups) {
      if (grp.storage?.kind === 'remote' && grp.storage.hostId) addRemote(grp.storage.hostId, grp.storage.directory)
      else if (grp.storage?.kind === 'local' && grp.storage.directory) addLocal(grp.storage.directory)
    }
  } catch {}
  try {
    const store = readStoreReadOnly()
    addLocal(centralizedWorkspacesRoot(store))
    for (const card of store.sessions) {
      if (card.deleting || !card.cwd) continue
      if (card.hostId) addRemote(card.hostId, card.cwd); else addLocal(card.cwd)
    }
  } catch {}
  return { local, remote }
}

export function isProtectedPath(storage: ChannelStorage, protectedSet: ProtectedPathsSet): boolean {
  if (storage.kind === 'remote' && storage.hostId) {
    const info = resolveStorageHostInfo(storage), candidate = { hostId: storage.hostId, remote: info.remote }
    return protectedSet.remote.some((e) => sameRemoteHostIdentity(candidate, e) && isHostAncestorOrEqual(storage.directory, e.directory, info.os ?? e.os))
  }
  for (const p of protectedSet.local) if (isInside(storage.directory, p, { allowEqual: true, realpath: true })) return true
  return false
}

async function getFreeSpaceBytes(storage: ChannelStorage, parentDir: string, signal?: AbortSignal): Promise<number | undefined> {
  try {
    if (storage.kind === 'local') {
      let probe = fs.existsSync(storage.directory) ? storage.directory : parentDir
      while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe)
      const stat = fs.statfsSync(probe)
      return Number(stat.bavail) * Number(stat.bsize)
    }
    const hostId = storage.hostId!
    const target = cloudHostTarget(hostId, parentDir || cloudHostTarget(hostId).directory)
    const info = await withAbortSignal(signal, () => channelRemoteOp<{ freeBytes?: number }>(hostId, target, 'disk-free', { path: '.' }), [hostId])
    return typeof info?.freeBytes === 'number' ? info.freeBytes : undefined
  } catch (err) { if (signal?.aborted) throw err; return undefined }
}

async function cleanupStageDir(target: ChannelStorage, parentDir: string, stageName: string, stageDir: string): Promise<void> {
  if (target.kind === 'local') { await fs.promises.rm(stageDir, { recursive: true, force: true }).catch(() => {}); return }
  if (!target.hostId) return
  try { await channelRemoteOp(target.hostId, cloudHostTarget(target.hostId, parentDir), 'copy-remove', { path: stageName, allowManagedChannel: true }) } catch {}
}

function removeUnsharedLegacyMedia(channelId: string, files: Iterable<string>, warnings?: string[]): number {
  let bytes = 0
  for (const fileName of new Set(files)) {
    try {
      if (one('SELECT 1 FROM media m JOIN sources s ON s.id=m.source_id WHERE m.file=? AND s.channel_id<>? LIMIT 1', fileName, channelId)) continue
      const full = path.resolve(mediaDirectory, fileName)
      if (path.dirname(full) !== path.resolve(mediaDirectory) || !fs.existsSync(full)) continue
      const st = fs.lstatSync(full)
      if (st.isSymbolicLink() || st.isDirectory()) continue
      bytes += st.size; fs.rmSync(full, { force: true })
    } catch (error) { warnings?.push(`Failed removing legacy media ${fileName}: ${(error as Error).message}`) }
  }
  return bytes
}

async function cleanupOldSourceAfterCommit(opts: {
  channelId: string; from: ChannelStorage; fromLegacyLocal: boolean; items: MigrationItem[]
  legacyMediaToClean: string[]; protectedPaths: ProtectedPathsSet; reclaimedBlobBytes: number
}): Promise<{ reclaimedBytes: number; warning?: string }> {
  const { channelId, from, fromLegacyLocal, items, legacyMediaToClean, protectedPaths, reclaimedBlobBytes } = opts
  const warnings: string[] = []
  let reclaimedBytes = reclaimedBlobBytes + removeUnsharedLegacyMedia(channelId, legacyMediaToClean, warnings)
  if (isProtectedPath(from, protectedPaths)) {
    warnings.push(`Skipped removing protected source directory ${from.directory}`)
    return { reclaimedBytes, warning: warnings.join('; ') }
  }
  try {
    if (from.kind === 'local' && fs.existsSync(from.directory)) {
      if (fromLegacyLocal || from.managed !== false) {
        const walkSize = (dir: string): number => {
          let total = 0
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (e.isSymbolicLink()) continue
            const full = path.join(dir, e.name)
            if (e.isDirectory()) total += walkSize(full)
            else if (e.isFile()) try { total += fs.lstatSync(full).size } catch {}
          }
          return total
        }
        reclaimedBytes += walkSize(from.directory)
        fs.rmSync(from.directory, { recursive: true, force: true })
        if (fromLegacyLocal) fs.rmSync(path.join(APP_HOME, 'conversation-workspaces', 'channel', channelId), { recursive: true, force: true })
      } else {
        reclaimedBytes += (await deleteChannelAssetRelPaths(from, items.map((i) => i.destRel))).reclaimedBytes
        fs.rmSync(path.join(from.directory, CHANNEL_MANAGED_DIR), { recursive: true, force: true })
      }
    } else if (from.kind === 'remote' && from.hostId && channelRemoteTarget(from)) {
      reclaimedBytes += (await deleteChannelAssetRelPaths(from, [...items.map((i) => i.destRel), `${CHANNEL_MANAGED_DIR}/manifest.json`], { removeEmptyRoot: from.managed !== false })).reclaimedBytes
    }
  } catch (error) { warnings.push(`Old source cleanup partially failed: ${(error as Error).message}`) }
  return { reclaimedBytes, ...(warnings.length ? { warning: warnings.join('; ') } : {}) }
}

export async function migrateChannelStorage(args: ChannelMigrateInput): Promise<StorageMigrationPlan | (StorageMigrationProgress & { job: StorageMigrationProgress })> {
  requireAppAdministrator()
  const channelId = canonicalChannelId(String(args.id ?? '').trim()), row = one('SELECT * FROM channels WHERE id=?', channelId)
  if (!row) throw fail('Unknown news channel', 'CHANNEL_NOT_FOUND', 404)
  if (args.expectedRevision !== undefined && Number(args.expectedRevision) !== Number(row.revision)) throw fail('Channel changed; reload before migrating storage', 'REVISION_CONFLICT', 409)
  const channelName = String(row.name)
  const storageInput = normalizeChannelStorageInput({ hostId: args.hostId, storageDir: args.storageDir, directory: args.directory, folderName: args.folderName, mode: args.mode })
  const keepSource = args.keepSource === true, dryRun = args.dryRun === true, wait = args.wait !== false
  const fingerprint = hashMigrationFingerprint({ channelId, storageInput, keepSource, materializeCollectorAssets: args.materializeCollectorAssets ?? null })
  if (!dryRun && args.clientRequestId) {
    const idempotent = channelMigrationRunner.findIdempotent({
      owner: 'operator', entityKinds: ['channel'], clientRequestId: args.clientRequestId, fingerprint,
      conflictError: () => fail('clientRequestId was already used with different migration parameters', 'IDEMPOTENCY_CONFLICT', 409),
    })
    if (idempotent) { const pub = toPublicChannelProgress(wait && idempotent.promise ? await idempotent.promise : idempotent.job); return { ...pub, job: { ...pub } } }
  }
  if (!dryRun && channelMigrationRunner.isEntityActive(channelId)) throw fail('A storage migration is already running for this channel', 'MIGRATION_IN_PROGRESS', 409)
  const { storage: fromStorage, legacyLocal: fromLegacyLocal } = effectiveChannelStorage(channelId, channelName)
  const plan = await resolveChannelStoragePlan({ channelId, name: channelName, input: storageInput, checkRemoteExistence: !dryRun }), toStorage = plan.storage
  if (sameStorageLocation(fromStorage, toStorage)) throw fail('Target storage location is the same as the current channel storage', 'SOURCE_EQUALS_TARGET', 400)
  if (pathsOverlapSameHost(fromStorage, toStorage)) throw fail('Source and target storage directories cannot overlap on the same host', 'STORAGE_OVERLAP', 400)
  const globalArchive = channelStorageSettings()
  const materializeCollectorAssets = args.materializeCollectorAssets ?? Boolean(globalArchive && (toStorage.kind !== 'remote' || toStorage.hostId !== globalArchive.hostId))
  const fromSummary = locationSummary(fromStorage), toSummary = locationSummary(toStorage, plan.os)
  if (dryRun) {
    if (toStorage.kind === 'remote' && toStorage.hostId) { await pingRemote(cloudHostTarget(toStorage.hostId)); void flushPendingRemoteStageCleanups(toStorage.hostId).catch(() => {}) }
    if (fromStorage.kind === 'remote' && fromStorage.hostId) { await pingRemote(cloudHostTarget(fromStorage.hostId)); void flushPendingRemoteStageCleanups(fromStorage.hostId).catch(() => {}) }
    const scan = await scanChannelMigrationItems({ channelId, from: fromStorage, fromLegacyLocal, to: toStorage, materializeCollectorAssets })
    const estimatedBytes = scan.items.reduce((sum, item) => sum + item.bytes, 0), targetFreeBytes = await getFreeSpaceBytes(toStorage, plan.parentDirectory)
    const warning = targetFreeBytes !== undefined && estimatedBytes > 0 && targetFreeBytes < Math.ceil(estimatedBytes * 1.15)
      ? `Destination free space (${targetFreeBytes} bytes) is below recommended 1.15x headroom (${Math.ceil(estimatedBytes * 1.15)} bytes)` : undefined
    return {
      dryRun: true, entityKind: 'channel', entityId: channelId, entityName: channelName, from: fromSummary, to: toSummary,
      estimatedFiles: scan.items.length, estimatedBytes, postCount: scan.postCount, mediaCount: scan.mediaCount,
      ...(targetFreeBytes !== undefined ? { targetFreeBytes } : {}), ...(warning ? { warning } : {}),
    }
  }
  const ctrl = channelMigrationRunner.registerJob({
    entityKey: channelId, lockEntity: true,
    onAlreadyRunning: () => fail('A storage migration is already running for this channel', 'MIGRATION_IN_PROGRESS', 409),
    meta: { clientRequestId: args.clientRequestId, fingerprint },
    buildJob: (jobId, now) => ({
      jobId, owner: 'operator', entityKind: 'channel', entityId: channelId, entityName: channelName,
      stage: 'queued', status: 'running', from: fromSummary, to: toSummary,
      filesDone: 0, filesTotal: 0, bytesDone: 0, bytesTotal: 0, startedAt: now, updatedAt: now,
      ...(args.clientRequestId ? { clientRequestId: args.clientRequestId } : {}), fingerprint,
    }),
  })
  const { job } = ctrl, { jobId } = job, signal = ctrl.controller.signal
  const setStage = (stage: MigrationStage, status: MigrationStatus = 'running', meta?: ChannelPersistMeta) =>
    channelMigrationRunner.updateJob(jobId, { stage, status }, { forceEmit: true, persist: true, meta })
  const runMigration = async (): Promise<ChannelJobRecord> => {
    const stageName = `.aexus-channel-migrate-${jobId}`, stageDir = (toStorage.kind === 'remote' ? hostPathApi(plan.os) : path).join(plan.parentDirectory, stageName)
    let stageCreated = false, committed = false, releaseFence: (() => void) | undefined, stageRemoteTarget: RemoteTarget | undefined
    channelMigrationRunner.addCleanupHook(jobId, () => stopMigrationDeltaTracking(channelId))
    channelMigrationRunner.addCleanupHook(jobId, () => { if (releaseFence) { releaseFence(); releaseFence = undefined } })
    channelMigrationRunner.addCleanupHook(jobId, async () => { if (stageCreated && !committed) { stageCreated = false; await cleanupStageDir(toStorage, plan.parentDirectory, stageName, stageDir) } })
    try {
      setStage('preflight'); throwIfAborted(signal)
      if (toStorage.kind === 'remote' && toStorage.hostId) { await withAbortSignal(signal, () => pingRemote(cloudHostTarget(toStorage.hostId!)), [toStorage.hostId]); await flushPendingRemoteStageCleanups(toStorage.hostId) }
      if (fromStorage.kind === 'remote' && fromStorage.hostId && fromStorage.hostId !== toStorage.hostId) { await withAbortSignal(signal, () => pingRemote(cloudHostTarget(fromStorage.hostId!)), [fromStorage.hostId]); void flushPendingRemoteStageCleanups(fromStorage.hostId).catch(() => {}) }
      const protectedPaths = buildProtectedPaths(channelId)
      setStage('scanning')
      const scan = await scanChannelMigrationItems({ channelId, from: fromStorage, fromLegacyLocal, to: toStorage, materializeCollectorAssets, signal })
      const bytesTotal = scan.items.reduce((sum, item) => sum + item.bytes, 0)
      channelMigrationRunner.updateJob(jobId, { filesTotal: scan.items.length, bytesTotal }, { forceEmit: true, persist: true })
      const freeBytes = await getFreeSpaceBytes(toStorage, plan.parentDirectory, signal)
      if (freeBytes !== undefined && bytesTotal > 0 && freeBytes < Math.ceil(bytesTotal * 1.15)) {
        throw fail(`Insufficient disk space on target host: need ${Math.ceil(bytesTotal * 1.15)} bytes, available ${freeBytes} bytes`, 'INSUFFICIENT_SPACE', 507)
      }
      throwIfAborted(signal)
      if (toStorage.kind === 'local') {
        fs.mkdirSync(plan.parentDirectory, { recursive: true, mode: 0o700 })
        if (plan.mode === 'create' && fs.existsSync(toStorage.directory)) throw fail(`Target folder already exists: ${toStorage.directory}`, 'STORAGE_EXISTS', 409)
        if (plan.mode === 'bind' && (!fs.existsSync(toStorage.directory) || !fs.lstatSync(toStorage.directory).isDirectory())) throw fail(`Target bind folder does not exist: ${toStorage.directory}`, 'STORAGE_NOT_FOUND', 404)
        fs.mkdirSync(path.join(stageDir, CHANNEL_MANAGED_DIR), { recursive: true, mode: 0o700 })
        stageCreated = true
      } else {
        const hostId = toStorage.hostId!
        const hostDefault = cloudHostTarget(hostId)
        const hostPaths = hostPathApi(hostDefault.os)
        const relParent = hostPaths.relative(hostPaths.resolve(hostDefault.directory), hostPaths.resolve(plan.parentDirectory))
        if (relParent && relParent !== '.' && !relParent.startsWith('..') && !hostPaths.isAbsolute(relParent)) {
          await withAbortSignal(signal, () => channelRemoteOp(hostId, hostDefault, 'mkdir-parents', { path: relParent.split(hostPaths.sep).join('/') }), [hostId])
        } else if (!isSameHostPath(plan.parentDirectory, hostDefault.directory, hostDefault.os)) {
          await withAbortSignal(signal, () => channelRemoteOp(hostId, cloudHostTarget(hostId, plan.parentDirectory), 'directory', { path: '.', create: true }), [hostId])
        }
        const parentScope = cloudHostTarget(hostId, plan.parentDirectory)
        if (plan.mode === 'create') {
          const existsInfo = await withAbortSignal(signal, () => channelRemoteOp<{ exists?: boolean }>(hostId, parentScope, 'copy-info', { path: plan.relativePath }), [hostId])
          if (existsInfo?.exists) throw fail(`Remote target folder already exists: ${toStorage.directory}`, 'STORAGE_EXISTS', 409)
        } else {
          await withAbortSignal(signal, () => channelRemoteOp(hostId, cloudHostTarget(hostId, toStorage.directory), 'directory', { path: '.', create: false }), [hostId])
        }
        const stageInfo = await withAbortSignal(signal, () => channelRemoteOp<{ exists?: boolean }>(hostId, parentScope, 'copy-info', { path: stageName, allowManagedChannel: true }), [hostId])
        if (stageInfo?.exists) throw fail(`Remote staging folder already exists: ${stageDir}`, 'STORAGE_CONFLICT', 409)
        const createdStage = await withAbortSignal(signal, () => channelRemoteOp<{ fullPath?: string }>(hostId, parentScope, 'mkdir-parents', { path: stageName, allowManagedChannel: true }), [hostId])
        stageRemoteTarget = cloudHostTarget(hostId, createdStage.fullPath || stageDir)
        stageCreated = true
      }
      setStage('transferring', 'running', toStorage.kind === 'remote' && toStorage.hostId ? { cleanupPending: true, cleanupPlan: { kind: 'remote-stage', hostId: toStorage.hostId, parentDir: plan.parentDirectory, stageName } } : undefined)
      startMigrationDeltaTracking(channelId)
      const startedTransferAt = Date.now()
      const onProgress = (deltaFiles: number, deltaBytes: number, currentFile?: string) => {
        job.filesDone += deltaFiles; job.bytesDone += deltaBytes
        if (currentFile !== undefined) job.currentFile = currentFile
        const elapsedSec = Math.max(0.05, (Date.now() - startedTransferAt) / 1000)
        channelMigrationRunner.updateJob(jobId, { speedBytesPerSec: Math.round(job.bytesDone / elapsedSec) }, { persist: false })
      }
      const trackTask = <R>(task: Promise<R>) => channelMigrationRunner.trackTask(jobId, task)
      const verifiedFiles = await transferItemsToStage({ items: scan.items, target: toStorage, stageDir, stageRemoteTarget, signal, trackTask, onProgress })

      setStage('quiescing'); throwIfAborted(signal)
      releaseFence = await withAbortSignal(signal, () => acquireChannelWriteFence(channelId))
      const deltaItems: MigrationItem[] = []
      for (const delta of drainMigrationDeltas(channelId)) {
        if (delta.data && delta.relPath) {
          deltaItems.push({
            destRel: normalizeRelPath(delta.relPath), bytes: delta.data.length, sha256: delta.sha256 || sha256Buffer(delta.data),
            source: { kind: 'buffer', data: delta.data }, assetKind: delta.kind === 'file' ? 'workspace' : delta.kind,
            assetId: delta.assetId, mimeType: delta.mimeType, name: delta.name,
          })
        }
      }
      if (deltaItems.length) {
        job.filesTotal += deltaItems.length; job.bytesTotal += deltaItems.reduce((s, i) => s + i.bytes, 0)
        for (const [k, v] of await transferItemsToStage({ items: deltaItems, target: toStorage, stageDir, stageRemoteTarget, signal, trackTask, onProgress })) verifiedFiles.set(k, v)
      }
      stopMigrationDeltaTracking(channelId)

      setStage('verifying'); throwIfAborted(signal)
      if (preVerifyTestHook) await preVerifyTestHook({ jobId, channelId, stageDir, target: toStorage })
      throwIfAborted(signal)
      await verifyStageManifest({ target: toStorage, stageDir, stageRemoteTarget, expected: verifiedFiles, signal })

      const migratedAt = Date.now()
      const manifestEntries = [...verifiedFiles.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([p, meta]) => ({ path: p, bytes: meta.bytes, sha256: meta.sha256 }))
      const manifestBuf = Buffer.from(JSON.stringify({
        version: 1, channelId, name: channelName, migratedAt, from: fromSummary, to: toSummary,
        fileCount: manifestEntries.length, totalBytes: manifestEntries.reduce((s, e) => s + e.bytes, 0),
        entriesSha256: sha256Buffer(Buffer.from(JSON.stringify(manifestEntries), 'utf8')),
      }, null, 2) + '\n', 'utf8')
      throwIfAborted(signal)
      if (toStorage.kind === 'local') {
        const mPath = path.join(stageDir, CHANNEL_MANAGED_DIR, 'manifest.json')
        fs.mkdirSync(path.dirname(mPath), { recursive: true, mode: 0o700 }); fs.writeFileSync(mPath, manifestBuf, { mode: 0o600 })
      } else {
        await withAbortSignal(signal, () => channelRemoteOp(toStorage.hostId!, stageRemoteTarget!, 'channel-asset-put', { path: `${CHANNEL_MANAGED_DIR}/manifest.json`, data: manifestBuf.toString('base64'), sha256: sha256Buffer(manifestBuf) }), [toStorage.hostId])
      }

      throwIfAborted(signal); setStage('switching')
      const committedStorage: ChannelStorage = { ...toStorage, migratedAt, storageVersion: 1 }
      if (toStorage.kind === 'local') {
        promoteLocalStage(stageDir, committedStorage.directory, plan.mode)
      } else {
        const hostId = toStorage.hostId!, targetName = plan.mode === 'create' ? plan.relativePath : hostPathApi(plan.os).basename(committedStorage.directory)
        const promoted = await channelRemoteOp<{ path?: string }>(hostId, cloudHostTarget(hostId, plan.parentDirectory), 'channel-promote-stage', { stagePath: stageName, targetPath: targetName, mode: plan.mode, allowManagedChannel: true })
        if (promoted?.path) committedStorage.directory = promoted.path
      }
      stageCreated = false

      const allMigratedItems = [...scan.items, ...deltaItems], emptyBuf = Buffer.alloc(0)
      let reclaimedBlobBytes = 0
      transaction(() => {
        setChannelStorage(channelId, committedStorage)
        run('UPDATE channels SET revision=revision+1, updated_at=? WHERE id=?', migratedAt, channelId)
        for (const item of allMigratedItems) {
          const meta = verifiedFiles.get(item.destRel)
          if ((item.assetKind === 'media' && item.assetId) || item.assetKind === 'channel_avatar' || (item.assetKind === 'source_avatar' && item.assetId)) {
            const aid = item.assetKind === 'channel_avatar' ? channelId : item.assetId!
            setAssetLocation({ kind: item.assetKind, assetId: aid, channelId, storageRel: item.destRel, sha256: meta?.sha256 ?? item.sha256, bytes: meta?.bytes ?? item.bytes, mimeType: item.mimeType, name: item.name, updatedAt: migratedAt })
            if (item.assetKind === 'channel_avatar' && scan.channelAvatarHasBlob) { reclaimedBlobBytes += item.bytes; run('UPDATE channel_avatars SET data=? WHERE channel_id=?', emptyBuf, channelId) }
            else if (item.assetKind === 'source_avatar' && scan.sourceAvatarBlobIds.includes(aid)) { reclaimedBlobBytes += item.bytes; run('UPDATE source_avatars SET data=? WHERE source_id=?', emptyBuf, aid) }
          }
        }
        for (const mapping of scan.fileImportMappings) {
          const meta = verifiedFiles.get(mapping.destRel), nextPath = committedStorage.kind === 'local' ? path.join(committedStorage.directory, mapping.destRel) : mapping.destRel
          run('UPDATE channel_file_imports SET path=? WHERE post_id=? AND file_id=?', nextPath, mapping.postId, mapping.fileId)
          setAssetLocation({ kind: 'file_import', assetId: `${mapping.postId}:${mapping.fileId}`, channelId, storageRel: mapping.destRel, sha256: meta?.sha256 ?? mapping.sha256, bytes: meta?.bytes, updatedAt: migratedAt })
        }
        job.to = locationSummary(committedStorage, plan.os)
        job.stage = keepSource ? 'completed' : 'cleaning'; job.status = keepSource ? 'completed' : 'running'
        if (keepSource) job.completedAt = Date.now()
        persistChannelJob(job, { cleanupPending: !keepSource, cleanupPlan: keepSource ? null : { from: fromStorage, fromLegacyLocal, relPaths: scan.items.map((i) => i.destRel), legacyMediaToClean: scan.legacyMediaToClean } })
      })

      flushChannelMetadataNow(db())
      if (scan.sourceAvatarBlobIds.length) clearDiskSourceAvatarBlobs(scan.sourceAvatarBlobIds)
      committed = true; invalidateRemoteMemberDirsCache(channelId); releaseFence(); releaseFence = undefined
      if (!keepSource) {
        setStage('cleaning', 'running')
        try {
          const cleanup = await cleanupOldSourceAfterCommit({ channelId, from: fromStorage, fromLegacyLocal, items: scan.items, legacyMediaToClean: scan.legacyMediaToClean, protectedPaths, reclaimedBlobBytes })
          job.reclaimedSourceBytes = cleanup.reclaimedBytes
          if (cleanup.warning) job.warning = cleanup.warning
        } catch (cleanupErr) { job.warning = `Old source cleanup failed after commit: ${(cleanupErr as Error).message}` }
        if (reclaimedBlobBytes > 0) compactChannelDatabase(200)
      } else job.reclaimedSourceBytes = reclaimedBlobBytes

      const done = channelMigrationRunner.updateJob(jobId, { stage: 'completed', status: 'completed', currentFile: undefined, completedAt: Date.now() }, { forceEmit: true, persist: true, meta: { cleanupPending: false, cleanupPlan: null } })
      assetIndex.invalidate(); invalidateLibraryOverview(); changed('channels', { channelIds: [channelId] }); sharedFilesChanged('channel:' + channelId)
      return done
    } catch (error) {
      await channelMigrationRunner.drainTasksAndRollback(jobId); invalidateRemoteMemberDirsCache(channelId)
      if (!committed) {
        const isCancel = signal.aborted || (error as { code?: string })?.code === 'MIGRATION_CANCELLED'
        const settled = channelMigrationRunner.updateJob(jobId, { rolledBack: true, completedAt: Date.now(), stage: isCancel ? 'cancelled' : 'failed', status: isCancel ? 'cancelled' : 'failed', error: (error as Error).message }, { forceEmit: true, persist: true, meta: { cleanupPending: false, cleanupPlan: null } })
        if (wait) throw error
        return settled
      }
      return channelMigrationRunner.updateJob(jobId, { warning: job.warning ?? (error as Error).message, completedAt: Date.now(), stage: 'completed', status: 'completed' }, { forceEmit: true, persist: true, meta: { cleanupPending: false } })
    } finally { channelMigrationRunner.finishJob(jobId) }
  }

  const runPromise = runMigration()
  channelMigrationRunner.attachPromise(jobId, runPromise)
  if (!wait) { runPromise.catch(() => {}); const snapshot = toPublicChannelProgress(job); return { ...snapshot, job: { ...snapshot } } }
  const pub = toPublicChannelProgress(await runPromise)
  return { ...pub, job: { ...pub } }
}

function resolveChannelStatusLookup(args: { jobId?: string; id?: string; channelId?: string; entityId?: string }) {
  const lookupJobId = args.jobId?.trim() || (args.id?.startsWith('cmig_') ? args.id.trim() : undefined)
  const rawChannel = args.channelId?.trim() || args.entityId?.trim() || (args.id && !args.id.startsWith('cmig_') ? args.id.trim() : undefined)
  return { lookupJobId, lookupChannelId: rawChannel ? canonicalChannelId(rawChannel) : undefined }
}

const channelCancelOptions = (lookupJobId?: string, lookupChannelId?: string) => ({
  jobId: lookupJobId, entityKey: lookupChannelId, requireActive: true, expectedKinds: ['channel' as const],
  notFoundError: () => fail('No active channel migration found to cancel', 'MIGRATION_NOT_FOUND', 404),
  committingError: () => fail('Channel migration is already committing; wait for it to finish', 'MIGRATION_COMMITTING', 409),
  abortReason: () => fail('Channel migration cancelled', 'MIGRATION_CANCELLED', 499),
})

export function getChannelMigrationStatus(args: { jobId?: string; id?: string; channelId?: string; entityId?: string; cancel?: boolean } = {}): StorageMigrationProgress | { jobs: StorageMigrationProgress[] } {
  requireAppAdministrator()
  const { lookupJobId, lookupChannelId } = resolveChannelStatusLookup(args)
  if (args.cancel) return channelMigrationRunner.cancel(channelCancelOptions(lookupJobId, lookupChannelId))
  if (lookupJobId) {
    return toPublicChannelProgress(channelMigrationRunner.readJob(lookupJobId, {
      expectedKinds: ['channel'], notFoundError: () => fail('Unknown channel migration job', 'MIGRATION_NOT_FOUND', 404),
    }))
  }
  if (lookupChannelId) {
    const active = channelMigrationRunner.getActiveByEntity(lookupChannelId)
    if (active) return toPublicChannelProgress(active.job)
    const row = one('SELECT progress FROM channel_migrations WHERE channel_id=? ORDER BY updated_at DESC LIMIT 1', lookupChannelId)
    if (!row) throw fail('No migration history found for this channel', 'MIGRATION_NOT_FOUND', 404)
    return JSON.parse(String(row.progress)) as StorageMigrationProgress
  }
  return { jobs: channelMigrationRunner.listJobs({ owner: 'operator', isAdmin: true, entityKinds: ['channel'], limit: 50 }) }
}

export async function cancelChannelMigrationAndWait(args: { jobId?: string; id?: string; channelId?: string; entityId?: string }): Promise<StorageMigrationProgress> {
  requireAppAdministrator()
  const { lookupJobId, lookupChannelId } = resolveChannelStatusLookup(args)
  return channelMigrationRunner.cancelAndWait(channelCancelOptions(lookupJobId, lookupChannelId))
}

type RemoteStageCleanupPlan = { kind: 'remote-stage'; hostId: string; parentDir: string; stageName: string }
type SourceCleanupPlan = { from: ChannelStorage; fromLegacyLocal?: boolean; relPaths?: string[]; legacyMediaToClean?: string[] }
const MISSING_REMOTE_DIR_RE = /Target working directory does not exist|云端工作目录不存在：/i
const inFlightRemoteStageCleanups = new Map<string, Promise<boolean>>()

function parseRemoteStagePlan(raw: unknown): RemoteStageCleanupPlan | undefined {
  if (!raw) return undefined
  try {
    const p = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (p?.kind === 'remote-stage' && typeof p.hostId === 'string' && p.hostId && typeof p.parentDir === 'string' && p.parentDir && typeof p.stageName === 'string' && /^\.aexus-channel-migrate-[a-zA-Z0-9_-]+$/.test(p.stageName)) {
      return { kind: 'remote-stage', hostId: p.hostId, parentDir: p.parentDir, stageName: p.stageName }
    }
  } catch {}
  return undefined
}
function parseSourceCleanupPlan(raw: unknown): SourceCleanupPlan | undefined {
  if (!raw) return undefined
  try {
    const p = typeof raw === 'string' ? JSON.parse(raw) : raw, f = p?.kind !== 'remote-stage' ? p?.from : undefined
    if (f && (f.kind === 'local' || f.kind === 'remote') && typeof f.directory === 'string' && f.directory) {
      return {
        from: f as ChannelStorage, fromLegacyLocal: Boolean(p.fromLegacyLocal),
        ...(Array.isArray(p.relPaths) ? { relPaths: p.relPaths.filter((x: unknown): x is string => typeof x === 'string') } : {}),
        ...(Array.isArray(p.legacyMediaToClean) ? { legacyMediaToClean: p.legacyMediaToClean.filter((x: unknown): x is string => typeof x === 'string') } : {}),
      }
    }
  } catch {}
  return undefined
}
function canCleanCommittedSource(channelId: string, from: ChannelStorage): boolean {
  if (!channelId || !one('SELECT 1 FROM channels WHERE id=?', channelId)) return false
  const cur = effectiveChannelStorage(channelId).storage
  return !sameStorageLocation(cur, from) && !pathsOverlapSameHost(cur, from) && !isProtectedPath(from, buildProtectedPaths(channelId))
}

export async function flushPendingRemoteStageCleanups(filterHostId?: string): Promise<number> {
  let activeDb: ReturnType<typeof db>, rows: Array<Record<string, any>>
  try { activeDb = db(); rows = all('SELECT id, channel_id, state, cleanup_plan FROM channel_migrations WHERE cleanup_pending=1') } catch { return 0 }
  let cleaned = 0
  for (const row of rows) {
    if ((activeDb as { isOpen?: boolean }).isOpen === false) break
    const id = String(row.id), stagePlan = parseRemoteStagePlan(row.cleanup_plan)
    const srcPlan = !stagePlan && String(row.state) === 'completed' ? parseSourceCleanupPlan(row.cleanup_plan) : undefined
    const hostId = stagePlan?.hostId ?? (srcPlan?.from.kind === 'remote' ? srcPlan.from.hostId : undefined)
    if (!hostId || (filterHostId && hostId !== filterHostId)) continue
    const prior = inFlightRemoteStageCleanups.get(id)
    if (prior && (await prior)) continue
    if ((activeDb as { isOpen?: boolean }).isOpen === false) break
    const task = (async () => {
      try {
        let done = !listCloudHosts().some((h) => h.id === hostId)
        if (!done && stagePlan) {
          const parentTarget = cloudHostTarget(stagePlan.hostId, stagePlan.parentDir)
          try { await channelRemoteOp(stagePlan.hostId, parentTarget, 'copy-remove', { path: stagePlan.stageName, allowManagedChannel: true }, 10_000); done = true }
          catch (err) {
            const msg = String((err as Error)?.message ?? err)
            if (MISSING_REMOTE_DIR_RE.test(msg)) done = true
            else if (/Invalid transfer staging path/i.test(msg)) {
              const stageFull = hostPathApi(parentTarget.os).join(stagePlan.parentDir, stagePlan.stageName)
              try { await channelRemoteOp(stagePlan.hostId, cloudHostTarget(stagePlan.hostId, stageFull), 'remove-directory', { path: '.', allowRoot: true }, 10_000); done = true }
              catch (e2) { if (MISSING_REMOTE_DIR_RE.test(String((e2 as Error)?.message ?? e2))) done = true }
            }
          }
        } else if (!done && srcPlan) {
          if (!canCleanCommittedSource(String(row.channel_id ?? ''), srcPlan.from)) done = true
          else {
            try {
              if (srcPlan.relPaths) await deleteChannelAssetRelPaths(srcPlan.from, [...srcPlan.relPaths, `${CHANNEL_MANAGED_DIR}/manifest.json`], { removeEmptyRoot: srcPlan.from.managed !== false })
              else if (srcPlan.from.managed !== false) await channelRemoteOp(hostId, cloudHostTarget(hostId, srcPlan.from.directory), 'remove-directory', { path: '.', allowRoot: true, missingOk: true }, 10_000)
              else await deleteChannelAssetRelPaths(srcPlan.from, [`${CHANNEL_MANAGED_DIR}/manifest.json`], { removeEmptyRoot: false })
              done = true
            } catch (err) { if (MISSING_REMOTE_DIR_RE.test(String((err as Error)?.message ?? err))) done = true }
          }
        }
        if (done && (activeDb as { isOpen?: boolean }).isOpen !== false) {
          if (stagePlan) run('UPDATE channel_migrations SET cleanup_pending=0, cleanup_plan=NULL, updated_at=? WHERE id=? AND cleanup_pending=1', Date.now(), id)
          else run('UPDATE channel_migrations SET cleanup_pending=0, updated_at=? WHERE id=? AND cleanup_pending=1', Date.now(), id)
          flushChannelMetadataNow(activeDb)
        }
        return done
      } catch { return false } finally { inFlightRemoteStageCleanups.delete(id) }
    })()
    inFlightRemoteStageCleanups.set(id, task)
    if (await task) cleaned += 1
  }
  return cleaned
}

export function recoverInterruptedChannelMigrations(): { interrupted: number } {
  const running = all("SELECT id,channel_id,progress,cleanup_pending,cleanup_plan FROM channel_migrations WHERE state='running'")
  let interrupted = 0, recovered = 0
  const now = Date.now()
  for (const row of running) {
    const id = String(row.id), active = channelMigrationRunner.getControl(id)
    if (active && active.job.status === 'running') continue
    try {
      const progress = JSON.parse(String(row.progress)) as StorageMigrationProgress
      if (progress.stage === 'cleaning' || progress.stage === 'completed') {
        delete progress.currentFile
        Object.assign(progress, { stage: 'completed', status: 'completed', updatedAt: now, completedAt: progress.completedAt ?? now, rolledBack: false })
        const cid = String(row.channel_id || progress.entityId || ''), srcPlan = parseSourceCleanupPlan(row.cleanup_plan)
        let pendingRemote = false
        if (srcPlan && canCleanCommittedSource(cid, srcPlan.from)) {
          if (srcPlan.legacyMediaToClean?.length) removeUnsharedLegacyMedia(cid, srcPlan.legacyMediaToClean)
          if (srcPlan.from.kind === 'local') {
            try {
              if (srcPlan.fromLegacyLocal || srcPlan.from.managed !== false) {
                fs.rmSync(srcPlan.from.directory, { recursive: true, force: true })
                if (srcPlan.fromLegacyLocal) fs.rmSync(path.join(APP_HOME, 'conversation-workspaces', 'channel', cid), { recursive: true, force: true })
              } else if (fs.existsSync(srcPlan.from.directory)) {
                for (const rel of srcPlan.relPaths ?? []) { const fp = path.resolve(srcPlan.from.directory, rel); if (isInside(srcPlan.from.directory, fp, { realpath: true }) && fs.existsSync(fp) && fs.lstatSync(fp).isFile()) fs.rmSync(fp, { force: true }) }
                fs.rmSync(path.join(srcPlan.from.directory, CHANNEL_MANAGED_DIR), { recursive: true, force: true })
              }
            } catch {}
          } else if (srcPlan.from.kind === 'remote' && srcPlan.from.hostId) pendingRemote = Number(row.cleanup_pending ?? 1) !== 0
        }
        run("UPDATE channel_migrations SET state='completed', progress=?, cleanup_pending=?, cleanup_plan=?, updated_at=? WHERE id=?", JSON.stringify(progress), pendingRemote ? 1 : 0, row.cleanup_plan ?? null, now, id)
        recovered += 1; continue
      }
      Object.assign(progress, { stage: 'interrupted', status: 'interrupted', updatedAt: now, completedAt: now, error: progress.error ?? 'Core restarted while channel migration was in progress; original storage remains intact', rolledBack: true })
      if (progress.to.kind === 'remote' && progress.to.hostId && progress.to.directory) {
        const os = progress.to.os ?? listCloudHosts().find((h) => h.id === progress.to.hostId)?.os
        const stagePlan: RemoteStageCleanupPlan = parseRemoteStagePlan(row.cleanup_plan) ?? { kind: 'remote-stage', hostId: progress.to.hostId, parentDir: hostPathApi(os).dirname(resolveHostPath(progress.to.directory, os)), stageName: `.aexus-channel-migrate-${id}` }
        run("UPDATE channel_migrations SET state='interrupted', progress=?, cleanup_pending=1, cleanup_plan=?, updated_at=? WHERE id=?", JSON.stringify(progress), JSON.stringify(stagePlan), now, id)
      } else {
        run("UPDATE channel_migrations SET state='interrupted', progress=?, cleanup_pending=0, cleanup_plan=NULL, updated_at=? WHERE id=?", JSON.stringify(progress), now, id)
        if (progress.to.kind === 'local' && progress.to.directory) fs.rmSync(path.join(path.dirname(progress.to.directory), `.aexus-channel-migrate-${id}`), { recursive: true, force: true })
      }
      interrupted += 1
    } catch {}
  }
  if (interrupted > 0 || recovered > 0) flushChannelMetadataNow(db())
  if (all('SELECT state, cleanup_plan FROM channel_migrations WHERE cleanup_pending=1').some((r) => Boolean(parseRemoteStagePlan(r.cleanup_plan) || (String(r.state) === 'completed' && parseSourceCleanupPlan(r.cleanup_plan)?.from.kind === 'remote')))) {
    setImmediate(() => { void flushPendingRemoteStageCleanups().catch(() => {}) }).unref?.()
  }
  return { interrupted }
}
