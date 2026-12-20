import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { APP_HOME } from '../shared/core-paths'
import type { RemoteTarget } from '../shared/remote'
import type {
  MigrationEntityKind,
  MigrationStage,
  StorageLocationSummary,
  StorageMigrationPlan,
  StorageMigrationProgress,
} from '../shared/storage-migration'
import { employeeSettings } from '../shared/types'
import { atomicJson, readJson } from './atomic-file'
import { listAllChannelStorage } from './channel-storage'
import { catalogReadOnly as chatGroupsReadOnly } from './chat-group-store'
import { cloudHostTarget } from './cloud-hosts'
import { isInside } from './fs/path-guard'
import {
  MAX_RETAINED_JOBS,
  buildStorageLocationSummary,
  createMigrationJobRunner,
  hashMigrationFingerprint,
  hostPathApi,
  isHostAncestorOrEqual,
  migrationLocation,
  normalizeHostPath,
  resolveHostPath,
  sameRemoteHostIdentity,
  writeMigrationBackup,
} from './migration-job'
import { applicationRoot } from './resources'
import { copyViaTunnelChunks } from './storage-migration-chunks'
import {
  copyLocalToLocal,
  createInitialLocalPromotionState,
  isExcludedMigrationEntry,
  isSafeInternalSymlink,
  probeLocalMigrationTarget,
  promoteLocalStageIntoTarget,
  rollbackLocalPromotedStage,
  scanLocalMigrationSource,
  type LocalPromotionState,
  type MigrationEndpoint,
  type MigrationProgressCallback,
  type MigrationScanResult,
  type MigrationTargetProbe,
  type PersistedMigrationJob,
  type StagedMigrationTransfer,
} from './storage-migration-local'
import {
  copyViaSshTarStream,
  isMigrationStreamAvailable,
  probeRemoteMigrationTarget,
  removeRemotePromotedEntries,
  runMigrationStreamJson,
} from './storage-migration-stream'
import { readStoreReadOnly } from './store'
import { closeRemote, remoteFiles, tunnelConfig } from './tunnel'
import { centralizedWorkspacesRoot, invalidateWorkspacePathCache } from './workspaces'

export {
  buildStorageLocationSummary,
  copyLocalToLocal,
  copyViaSshTarStream,
  copyViaTunnelChunks,
  createInitialLocalPromotionState,
  hashMigrationFingerprint,
  isExcludedMigrationEntry,
  isMigrationStreamAvailable,
  isSafeInternalSymlink,
  migrationLocation,
  promoteLocalStageIntoTarget,
  removeRemotePromotedEntries,
  rollbackLocalPromotedStage,
  runMigrationStreamJson,
  writeMigrationBackup,
  type LocalPromotionState,
  type MigrationEndpoint,
  type MigrationProgressCallback,
  type MigrationScanResult,
  type MigrationStage,
  type MigrationTargetProbe,
  type PersistedMigrationJob,
  type StagedMigrationTransfer,
}

const MIGRATIONS_DIR = path.join(APP_HOME, 'migrations')

function jobFile(jobId: string): string {
  if (!/^mig_[a-zA-Z0-9_-]{8,80}$/.test(jobId)) throw Error('Invalid migration job ID')
  return path.join(MIGRATIONS_DIR, `${jobId}.json`)
}

export function toPublicProgress(job: PersistedMigrationJob): StorageMigrationProgress {
  const { owner: _o, clientRequestId: _r, fingerprint: _f, keepSource: _k, leftoverSourcePath: _l, ...pub } = job
  return pub
}

function readPersistedDiskJobs(): PersistedMigrationJob[] {
  try {
    if (!fs.existsSync(MIGRATIONS_DIR)) return []
    const list: PersistedMigrationJob[] = []
    for (const name of fs.readdirSync(MIGRATIONS_DIR)) {
      if (!name.startsWith('mig_') || !name.endsWith('.json')) continue
      try {
        list.push(JSON.parse(fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8')) as PersistedMigrationJob)
      } catch {}
    }
    return list
  } catch {
    return []
  }
}

const coreMigrationRunner = createMigrationJobRunner<PersistedMigrationJob>(
  {
    save: (job) => {
      fs.mkdirSync(MIGRATIONS_DIR, { recursive: true, mode: 0o700 })
      atomicJson(jobFile(job.jobId), job, true, 'background')
    },
    load: (jobId) => readJson<PersistedMigrationJob | undefined>(jobFile(jobId), () => undefined),
    findByClientRequest: (owner, entityKinds, clientRequestId) =>
      readPersistedDiskJobs().find(
        (j) => j.owner === owner && entityKinds.includes(j.entityKind) && j.clientRequestId === clientRequestId,
      ),
    list: () => readPersistedDiskJobs(),
    pruneDisk: (activeIds, maxRetained) => {
      try {
        if (!fs.existsSync(MIGRATIONS_DIR)) return
        const files = fs
          .readdirSync(MIGRATIONS_DIR)
          .filter((name) => name.startsWith('mig_') && name.endsWith('.json'))
          .map((name) => {
            const full = path.join(MIGRATIONS_DIR, name)
            return { id: name.slice(0, -5), full, mtimeMs: fs.statSync(full).mtimeMs }
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
        for (const item of files.slice(maxRetained)) {
          if (!activeIds.has(item.id)) fs.rmSync(item.full, { force: true })
        }
      } catch {}
    },
    toPublic: toPublicProgress,
  },
  { idPrefix: 'mig_', stripIdDashes: true, maxRetainedJobs: MAX_RETAINED_JOBS },
)

export function recoverInterruptedMigrations(): void {
  try {
    if (!fs.existsSync(MIGRATIONS_DIR)) return
    for (const name of fs.readdirSync(MIGRATIONS_DIR)) {
      if (!name.startsWith('mig_') || !name.endsWith('.json')) continue
      const full = path.join(MIGRATIONS_DIR, name)
      try {
        const job = JSON.parse(fs.readFileSync(full, 'utf8')) as PersistedMigrationJob
        if (job?.status === 'running') {
          const now = Date.now()
          Object.assign(job, {
            status: 'interrupted',
            stage: 'interrupted',
            error: 'Core stopped during migration; original storage remains untouched.',
            updatedAt: now,
            completedAt: now,
          })
          atomicJson(full, job, true, 'background')
        }
      } catch {}
    }
  } catch {}
}

const asKinds = (k?: MigrationEntityKind | readonly MigrationEntityKind[]) =>
  k === undefined ? undefined : Array.isArray(k) ? k : [k as MigrationEntityKind]

export const acquireEntityMigrationLock = (entityKind: MigrationEntityKind, entityId: string, jobId: string) =>
  coreMigrationRunner.acquireEntityLock(`${entityKind}:${entityId}`, jobId)
export const isEntityMigrating = (entityKind: MigrationEntityKind, entityId: string) =>
  coreMigrationRunner.isEntityActive(`${entityKind}:${entityId}`)

export function assertGroupNotMigrating(id: string): void {
  if (isEntityMigrating('group', id) || isEntityMigrating('bot-channel', id)) {
    throw Error('Group storage migration is in progress; retry shortly')
  }
}

export function findMigrationByClientRequest(
  owner: string,
  entityKind: MigrationEntityKind | readonly MigrationEntityKind[],
  clientRequestId: string,
  fingerprint?: string,
): PersistedMigrationJob | undefined {
  const kinds = asKinds(entityKind)!
  if (fingerprint !== undefined) {
    return coreMigrationRunner.findIdempotent({ owner, entityKinds: kinds, clientRequestId, fingerprint })?.job
  }
  for (const ctrl of coreMigrationRunner.jobsById.values()) {
    if (ctrl.job.owner === owner && kinds.includes(ctrl.job.entityKind) && ctrl.job.clientRequestId === clientRequestId) {
      return ctrl.job
    }
  }
  return readPersistedDiskJobs().find(
    (j) => j.owner === owner && kinds.includes(j.entityKind) && j.clientRequestId === clientRequestId,
  )
}

export function createMigrationJob(params: {
  owner: string
  entityKind: MigrationEntityKind
  entityId: string
  entityName: string
  from: StorageLocationSummary
  to: StorageLocationSummary
  keepSource?: boolean
  clientRequestId?: string
  fingerprint?: string
}): { job: PersistedMigrationJob; controller: AbortController } {
  const ctrl = coreMigrationRunner.registerJob({
    entityKey: `${params.entityKind}:${params.entityId}`,
    buildJob: (jobId, now) => ({
      jobId,
      owner: params.owner,
      entityKind: params.entityKind,
      entityId: params.entityId,
      entityName: params.entityName,
      stage: 'queued',
      status: 'running',
      from: params.from,
      to: params.to,
      filesDone: 0,
      filesTotal: 0,
      bytesDone: 0,
      bytesTotal: 0,
      startedAt: now,
      updatedAt: now,
      ...(params.keepSource !== undefined ? { keepSource: params.keepSource } : {}),
      ...(params.clientRequestId ? { clientRequestId: params.clientRequestId } : {}),
      ...(params.fingerprint ? { fingerprint: params.fingerprint } : {}),
    }),
  })
  return { job: ctrl.job, controller: ctrl.controller }
}

export const attachMigrationPromise = (jobId: string, promise: Promise<PersistedMigrationJob>) =>
  coreMigrationRunner.attachPromise(jobId, promise)
export const awaitMigrationJob = (jobId: string) => coreMigrationRunner.awaitJob(jobId)
export const finishMigrationControl = (jobId: string) => coreMigrationRunner.finishJob(jobId, true)
export const updateMigrationJob = (jobId: string, patch: Partial<PersistedMigrationJob>, forceEmit = false) =>
  coreMigrationRunner.updateJob(jobId, patch, { forceEmit })
export const readMigrationJob = (
  jobId: string,
  owner: string,
  isAdmin: boolean,
  expectedKind?: MigrationEntityKind | MigrationEntityKind[],
) => coreMigrationRunner.readJob(jobId, { owner, isAdmin, expectedKinds: asKinds(expectedKind) })
export const listMigrationJobsForEntity = (
  owner: string,
  isAdmin: boolean,
  entityKind: MigrationEntityKind | MigrationEntityKind[],
  entityId?: string,
) => coreMigrationRunner.listJobs({ owner, isAdmin, entityKinds: asKinds(entityKind)!, entityId })
export const cancelMigrationJob = (
  jobId: string,
  owner: string,
  isAdmin: boolean,
  expectedKind?: MigrationEntityKind | MigrationEntityKind[],
) => coreMigrationRunner.cancel({ jobId, owner, isAdmin, expectedKinds: asKinds(expectedKind) })
export const cancelMigrationJobAndWait = (
  jobId: string,
  owner: string,
  isAdmin: boolean,
  expectedKind?: MigrationEntityKind | MigrationEntityKind[],
) => coreMigrationRunner.cancelAndWait({ jobId, owner, isAdmin, expectedKinds: asKinds(expectedKind) })

export function handleEntityMigrationStatus(
  args: { jobId?: string; id?: string; entityId?: string; cancel?: boolean },
  ownerKey: string,
  isAdmin: boolean,
  expectedKind: MigrationEntityKind | MigrationEntityKind[],
): StorageMigrationProgress | { jobs: StorageMigrationProgress[] } {
  const jobId = args.jobId ?? args.id
  if (!jobId) return { jobs: listMigrationJobsForEntity(ownerKey, isAdmin, expectedKind, args.entityId) }
  if (args.cancel) return cancelMigrationJob(jobId, ownerKey, isAdmin, expectedKind)
  return toPublicProgress(readMigrationJob(jobId, ownerKey, isAdmin, expectedKind))
}

export function buildDryRunMigrationPlan(params: {
  entityKind: MigrationEntityKind
  entityId: string
  entityName: string
  from: StorageLocationSummary
  to: StorageLocationSummary
  scan: MigrationScanResult
  probe: MigrationTargetProbe
  label?: string
}): StorageMigrationPlan {
  const warning =
    params.probe.freeBytes !== undefined && params.scan.bytes > 0 && params.probe.freeBytes < params.scan.bytes * 1.1
      ? `Target host free space (${params.probe.freeBytes} bytes) may be insufficient${params.label ? ` for ${params.label}` : ''} (${params.scan.bytes} bytes)`
      : undefined
  return {
    dryRun: true,
    entityKind: params.entityKind,
    entityId: params.entityId,
    entityName: params.entityName,
    from: params.from,
    to: params.to,
    estimatedFiles: params.scan.files,
    estimatedBytes: params.scan.bytes,
    ...(params.probe.freeBytes !== undefined ? { targetFreeBytes: params.probe.freeBytes } : {}),
    ...(warning ? { warning } : {}),
  }
}

export async function runPostCommitSourceCleanup(params: {
  jobId: string
  toSummary: StorageLocationSummary
  finalDirectory: string
  sourceEndpoint: MigrationEndpoint
  protectedPaths: string[]
  expectedBytes: number
  afterRemove?: () => void
}): Promise<{ reclaimedSourceBytes: number; warning?: string; leftoverSourcePath?: string }> {
  updateMigrationJob(
    params.jobId,
    { stage: 'cleaning', to: { ...params.toSummary, directory: params.finalDirectory } },
    true,
  )
  try {
    const cleaned = await cleanupMigrationSource(params.sourceEndpoint, params.protectedPaths)
    params.afterRemove?.()
    return { reclaimedSourceBytes: cleaned.removed ? params.expectedBytes : 0 }
  } catch (err) {
    return {
      reclaimedSourceBytes: 0,
      warning: `Migration committed, but old folder cleanup failed (${params.sourceEndpoint.directory}): ${(err as Error).message}`,
      leftoverSourcePath: params.sourceEndpoint.directory,
    }
  }
}

export const buildLocalMigrationEndpoint = (directory: string): MigrationEndpoint => ({
  kind: 'local',
  directory,
  parentDirectory: path.dirname(directory),
  folderName: path.basename(directory),
})

export function buildRemoteMigrationEndpoint(
  hostId: string,
  hostName: string | undefined,
  baseRemote: RemoteTarget,
  directory: string,
  parentOverride?: RemoteTarget,
): MigrationEndpoint {
  const paths = hostPathApi(baseRemote.os)
  const dir = resolveHostPath(directory, baseRemote.os)
  const parentDir = parentOverride ? resolveHostPath(parentOverride.directory, baseRemote.os) : paths.dirname(dir)
  return {
    kind: 'remote',
    directory: dir,
    parentDirectory: parentDir,
    folderName: paths.basename(dir),
    hostId,
    hostName,
    remote: { ...baseRemote, directory: dir },
    parentRemote: parentOverride ?? { ...baseRemote, directory: parentDir },
  }
}

export function validateTargetProbeForMode(
  probe: MigrationTargetProbe,
  mode: 'create' | 'bind',
  modeHint = 'mode="bind"',
): void {
  if (mode === 'create' && probe.exists) {
    throw Error(`Target folder already exists; choose a different folderName or ${modeHint}`)
  }
  if (mode === 'bind' && (!probe.exists || !probe.isDir || probe.symlink)) {
    throw Error('Target existing folder does not exist or is not a physical directory')
  }
}

export async function scanMigrationSource(
  endpoint: MigrationEndpoint,
  opts: { preserveTrash?: boolean; strictLinks?: boolean; signal?: AbortSignal } = {},
): Promise<MigrationScanResult> {
  const preserveTrash = opts.preserveTrash === true
  const strictLinks = opts.strictLinks === true
  if (endpoint.kind === 'local') {
    return scanLocalMigrationSource(endpoint.directory, { preserveTrash, strictLinks, signal: opts.signal })
  }
  if (isMigrationStreamAvailable()) {
    return runMigrationStreamJson(
      'remote-scan',
      {
        target: tunnelConfig(endpoint.remote!),
        worker: { directory: endpoint.directory, preserveTrash, strictLinks },
      },
      60_000,
      opts.signal,
    )
  }
  const connId = `mig-scan-${randomUUID()}`
  try {
    const info = await remoteFiles(connId, endpoint.remote!, 'copy-info', { path: '.' })
    if (!info?.exists) return { exists: false, isDir: false, files: 0, bytes: 0, symlinks: 0, dirs: 0 }
    if (info.symlink || !info.directory) throw Error(`Source path is not a physical directory: ${endpoint.directory}`)
    let files = 0,
      bytes = 0,
      symlinks = 0,
      dirs = 0
    const walk = async (rel: string) => {
      opts.signal?.throwIfAborted()
      const listing = await remoteFiles(connId, endpoint.remote!, 'list', { path: rel, hidden: true })
      for (const entry of listing.entries ?? []) {
        const relPath = String(entry.path || entry.name).replaceAll('\\', '/')
        const relParts = relPath.split('/').filter(Boolean)
        if (isExcludedMigrationEntry(relParts, preserveTrash)) continue
        if (entry.symlink) {
          if (strictLinks) throw Error('Shared files cannot contain symbolic links: ' + relPath)
          symlinks++
        } else if (entry.directory) {
          dirs++
          await walk(relPath)
        } else {
          files++
          bytes += Number(entry.bytes || 0)
        }
      }
    }
    await walk('.')
    return { exists: true, isDir: true, files, bytes, symlinks, dirs }
  } finally {
    closeRemote(connId)
  }
}

export async function probeMigrationTarget(
  endpoint: MigrationEndpoint,
  signal?: AbortSignal,
): Promise<MigrationTargetProbe> {
  if (endpoint.kind === 'local') return probeLocalMigrationTarget(endpoint.directory)
  return probeRemoteMigrationTarget(endpoint, signal)
}

export async function transferMigrationDirectory(params: {
  jobId: string
  source: MigrationEndpoint
  target: MigrationEndpoint
  mode: 'create' | 'bind'
  preserveTrash?: boolean
  strictLinks?: boolean
  signal?: AbortSignal
  onProgress?: MigrationProgressCallback
}): Promise<StagedMigrationTransfer> {
  const full = { ...params, preserveTrash: params.preserveTrash === true, strictLinks: params.strictLinks === true }
  if (params.source.kind === 'local' && params.target.kind === 'local') return copyLocalToLocal(full)
  return isMigrationStreamAvailable() ? copyViaSshTarStream(full) : copyViaTunnelChunks(full)
}

function safeCloudHostTarget(hostId: string): RemoteTarget | undefined {
  try {
    return cloudHostTarget(hostId)
  } catch {
    return undefined
  }
}

export function collectDynamicProtectedPaths(endpoint: MigrationEndpoint, explicit: string[]): string[] {
  const combined = new Set<string>(explicit.filter(Boolean))
  const isLocal = endpoint.kind === 'local'
  try {
    const store = readStoreReadOnly()
    if (isLocal) combined.add(centralizedWorkspacesRoot(store))
    for (const card of store.sessions) {
      if (card.deleting || !card.cwd) continue
      const cfg = employeeSettings(store, card)
      if (isLocal && cfg.mode !== 'cloud') combined.add(card.cwd)
      else if (!isLocal && cfg.mode === 'cloud') {
        const remote = cfg.remote ?? (cfg.hostId ? safeCloudHostTarget(cfg.hostId) : undefined)
        if (sameRemoteHostIdentity({ hostId: cfg.hostId, remote }, endpoint)) combined.add(card.cwd)
      }
    }
  } catch {}
  try {
    for (const grp of chatGroupsReadOnly().groups) {
      const st = grp.storage
      if (!st?.directory) continue
      if (isLocal && st.kind === 'local') combined.add(st.directory)
      else if (
        !isLocal &&
        st.kind === 'remote' &&
        st.hostId &&
        sameRemoteHostIdentity({ hostId: st.hostId, remote: safeCloudHostTarget(st.hostId) }, endpoint)
      ) {
        combined.add(st.directory)
      }
    }
  } catch {}
  try {
    for (const [, st] of listAllChannelStorage()) {
      if (!st.directory) continue
      if (isLocal && st.kind === 'local') combined.add(st.directory)
      else if (
        !isLocal &&
        st.kind === 'remote' &&
        st.hostId &&
        sameRemoteHostIdentity({ hostId: st.hostId, remote: safeCloudHostTarget(st.hostId) }, endpoint)
      ) {
        combined.add(st.directory)
      }
    }
  } catch {}
  return [...combined]
}

export async function cleanupMigrationSource(
  endpoint: MigrationEndpoint,
  protectedPaths: string[],
): Promise<{ removed: boolean; path: string }> {
  const allProtected = collectDynamicProtectedPaths(endpoint, protectedPaths)
  if (endpoint.kind === 'local') {
    const dir = endpoint.directory
    if (!fs.existsSync(dir)) return { removed: false, path: dir }
    const stat = fs.lstatSync(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw Error('Old source directory is not a physical folder; skipped cleanup')
    }
    const resolved = fs.realpathSync(dir)
    const guards = [homedir(), APP_HOME, applicationRoot(), ...allProtected]
    if (
      resolved === path.parse(resolved).root ||
      guards.some((g) => isInside(resolved, g, { allowEqual: true, realpath: true }))
    ) {
      throw Error('Old source directory is still protected by another workspace or system root; skipped cleanup')
    }
    fs.rmSync(resolved, { recursive: true, force: true })
    invalidateWorkspacePathCache(resolved)
    invalidateWorkspacePathCache(dir)
    return { removed: true, path: resolved }
  }
  const hostOs = endpoint.remote?.os ?? endpoint.parentRemote?.os
  const resolvedRemoteDir = resolveHostPath(endpoint.directory, hostOs)
  const remoteRoot = hostPathApi(hostOs).parse(resolvedRemoteDir).root
  if (
    normalizeHostPath(resolvedRemoteDir, hostOs) === normalizeHostPath(remoteRoot, hostOs) ||
    allProtected.some((g) => isHostAncestorOrEqual(resolvedRemoteDir, g, hostOs))
  ) {
    throw Error('Old source directory is still protected by another workspace or system root; skipped cleanup')
  }
  if (isMigrationStreamAvailable()) {
    return runMigrationStreamJson(
      'remote-cleanup',
      {
        target: tunnelConfig(endpoint.parentRemote ?? endpoint.remote!),
        worker: { directory: endpoint.directory, protectedPaths: allProtected },
      },
      60_000,
    )
  }
  const connId = `mig-clean-${randomUUID()}`
  try {
    const parentTarget = endpoint.parentRemote ?? endpoint.remote!
    const rel = endpoint.parentRemote ? endpoint.folderName : '.'
    const allowRoot = !endpoint.parentRemote
    const res = await remoteFiles(connId, parentTarget, 'remove-directory', {
      path: rel,
      protectedPaths: allProtected,
      allowRoot,
    })
    return { removed: Boolean(res?.removed), path: String(res?.path || endpoint.directory) }
  } finally {
    closeRemote(connId)
  }
}
