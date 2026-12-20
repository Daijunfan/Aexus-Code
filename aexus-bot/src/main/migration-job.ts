import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { APP_HOME } from '../shared/core-paths'
import type { RemoteTarget } from '../shared/remote'
import {
  STORAGE_MIGRATION_EVENT,
  type MigrationEntityKind,
  type StorageLocationSummary,
  type StorageMigrationProgress,
} from '../shared/storage-migration'
import { atomicJson } from './atomic-file'
import { emitCoreEvent } from './core-events'
import { canonicalizePath, isInside } from './fs/path-guard'

export const MAX_RETAINED_JOBS = 100
export const PROGRESS_THROTTLE_MS = 120

export type HostOs = 'linux' | 'macos' | 'windows' | undefined

export type HostLocationLike = {
  kind: 'local' | 'remote'
  directory: string
  hostId?: string
  remote?: RemoteTarget | null
  os?: HostOs
}

export function hashMigrationFingerprint(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export function hostPathApi(os?: HostOs): typeof path.posix | typeof path.win32 {
  return os === 'windows' ? path.win32 : path.posix
}

export function resolveHostPath(raw: string, os?: HostOs): string {
  if (os === 'windows') {
    const slashed = raw.trim().replaceAll('/', '\\')
    const resolved = path.win32.isAbsolute(slashed) ? path.win32.normalize(slashed) : path.win32.resolve(slashed)
    const root = path.win32.parse(resolved).root
    return resolved.length > root.length ? resolved.replace(/\\+$/, '') : resolved
  }
  return path.posix.resolve(raw.trim())
}

export function normalizeHostPath(raw: string, os?: HostOs): string {
  const resolved = resolveHostPath(raw, os)
  return os === 'windows' ? resolved.toLowerCase() : resolved
}

export function isSameHostPath(a: string, b: string, os?: HostOs): boolean {
  return normalizeHostPath(a, os) === normalizeHostPath(b, os)
}

export function isHostAncestorOrEqual(ancestor: string, descendant: string, os?: HostOs): boolean {
  const na = normalizeHostPath(ancestor, os)
  const nd = normalizeHostPath(descendant, os)
  if (na === nd) return true
  const api = hostPathApi(os)
  const rel = api.relative(na, nd)
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + api.sep) && !api.isAbsolute(rel)
}

export function isHostPathOverlap(a: string, b: string, os?: HostOs): boolean {
  return isHostAncestorOrEqual(a, b, os) || isHostAncestorOrEqual(b, a, os)
}

export function sameRemoteHostIdentity(
  a?: { hostId?: string; remote?: RemoteTarget | null },
  b?: { hostId?: string; remote?: RemoteTarget | null },
): boolean {
  if (!a || !b) return false
  if (a.hostId && b.hostId && a.hostId === b.hostId) return true
  if (a.remote?.host && b.remote?.host) {
    return (
      a.remote.host.trim().toLowerCase() === b.remote.host.trim().toLowerCase() &&
      (a.remote.port ?? 22) === (b.remote.port ?? 22)
    )
  }
  return false
}

export function migrationLocation(a: HostLocationLike, b: HostLocationLike): 'same' | 'nested' | 'separate' {
  if (a.kind !== b.kind) return 'separate'
  if (a.kind === 'remote') {
    if (!sameRemoteHostIdentity(a, b)) return 'separate'
    const os = a.remote?.os ?? b.remote?.os ?? a.os ?? b.os
    if (isSameHostPath(a.directory, b.directory, os)) return 'same'
    return isHostPathOverlap(a.directory, b.directory, os) ? 'nested' : 'separate'
  }
  const aInB = isInside(b.directory, a.directory, { allowEqual: true, realpath: true })
  const bInA = isInside(a.directory, b.directory, { allowEqual: true, realpath: true })
  if (aInB && bInA) return 'same'
  return aInB || bInA ? 'nested' : 'separate'
}

function walkNoEscapingSymlinks(canonicalRoot: string, segments: string[], errorMessage: string): void {
  let cursor = canonicalRoot
  for (const seg of segments) {
    const next = path.join(cursor, seg)
    let st: fs.Stats | undefined
    try {
      st = fs.lstatSync(next)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break
      throw err
    }
    if (st.isSymbolicLink()) {
      if (!fs.existsSync(next)) throw new Error(errorMessage)
      const targetReal = fs.realpathSync(next)
      if (!isInside(canonicalRoot, targetReal, { realpath: true })) throw new Error(errorMessage)
      cursor = targetReal
    } else {
      cursor = next
    }
  }
}

export function assertConfinedLocalPath(root: string, candidateInput: string, errorMessage: string): string {
  if (!candidateInput || candidateInput.includes('\0')) throw new Error(errorMessage)
  const canonicalRoot = canonicalizePath(root)
  const resolvedCandidate = path.resolve(root, candidateInput)
  if (!isInside(canonicalRoot, resolvedCandidate, { realpath: true })) throw new Error(errorMessage)

  const segments: string[] = []
  let cursor = resolvedCandidate
  let matchedCanonicalRoot = false
  while (true) {
    if (canonicalizePath(cursor) === canonicalRoot) {
      matchedCanonicalRoot = true
      break
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    segments.unshift(path.basename(cursor))
    cursor = parent
  }

  let walkSegments = segments
  if (!matchedCanonicalRoot || walkSegments.length === 0) {
    const canonicalCandidate = canonicalizePath(resolvedCandidate)
    const rel = path.relative(canonicalRoot, canonicalCandidate)
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(errorMessage)
    }
    walkSegments = rel.split(path.sep).filter(Boolean)
  }
  if (walkSegments.length === 0 || walkSegments.some((seg) => seg === '..')) {
    throw new Error(errorMessage)
  }
  walkNoEscapingSymlinks(canonicalRoot, walkSegments, errorMessage)
  return canonicalizePath(resolvedCandidate)
}

export function buildStorageLocationSummary(params: {
  kind: 'local' | 'remote'
  directory: string
  hostId?: string
  hostName?: string
  os?: 'linux' | 'macos' | 'windows'
  executionKind?: 'worker' | 'cloud-native-worker'
  managed?: boolean
}): StorageLocationSummary {
  return {
    kind: params.kind,
    directory: params.directory,
    ...(params.hostId ? { hostId: params.hostId } : {}),
    ...(params.hostName ? { hostName: params.hostName } : {}),
    ...(params.os ? { os: params.os } : {}),
    ...(params.executionKind ? { executionKind: params.executionKind } : {}),
    ...(params.managed !== undefined ? { managed: params.managed } : {}),
  }
}

export function writeMigrationBackup(jobId: string, snapshot: Record<string, unknown>): string {
  const dir = path.join(APP_HOME, 'backups')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, `migration-${jobId}.json`)
  atomicJson(file, snapshot, true, 'background')
  return file
}

export type ManagedJobRecord = StorageMigrationProgress & {
  fingerprint?: string
  clientRequestId?: string
  owner?: string
}

export type ManagedJobControl<TJob extends ManagedJobRecord> = {
  job: TJob
  entityKey: string
  callerKey?: string
  controller: AbortController
  cancelling: boolean
  cleanupHooks: Array<() => Promise<void> | void>
  inFlightTasks: Set<Promise<unknown>>
  promise?: Promise<TJob>
  lastEmitAt: number
}

export type MigrationJobPersistence<TJob extends ManagedJobRecord, TMeta = Record<string, unknown>> = {
  save: (job: TJob, meta?: TMeta) => void
  load?: (jobId: string) => TJob | undefined
  findByClientRequest?: (owner: string, entityKinds: readonly MigrationEntityKind[], clientRequestId: string) => TJob | undefined
  list?: (filter: { owner: string; isAdmin: boolean; entityKinds: readonly MigrationEntityKind[]; entityId?: string; limit?: number }) => TJob[]
  pruneDisk?: (activeIds: ReadonlySet<string>, maxRetained: number) => void
  toPublic: (job: TJob) => StorageMigrationProgress
}

export type MigrationJobRunner<TJob extends ManagedJobRecord, TMeta = Record<string, unknown>> = ReturnType<
  typeof createMigrationJobRunner<TJob, TMeta>
>

export function createMigrationJobRunner<TJob extends ManagedJobRecord, TMeta = Record<string, unknown>>(
  persistence: MigrationJobPersistence<TJob, TMeta>,
  options: { idPrefix?: string; stripIdDashes?: boolean; maxRetainedJobs?: number; progressThrottleMs?: number } = {},
) {
  const idPrefix = options.idPrefix ?? 'mig_'
  const stripDashes = options.stripIdDashes ?? true
  const maxRetained = options.maxRetainedJobs ?? MAX_RETAINED_JOBS
  const throttleMs = options.progressThrottleMs ?? PROGRESS_THROTTLE_MS

  const jobsById = new Map<string, ManagedJobControl<TJob>>()
  const activeByEntity = new Map<string, string>()
  const idempotencyByCallerKey = new Map<string, string>()

  const makeJobId = () => idPrefix + (stripDashes ? randomUUID().replaceAll('-', '') : randomUUID())

  const pruneMemoryAndDisk = () => {
    if (jobsById.size > maxRetained) {
      for (const [id, ctrl] of jobsById) {
        if (jobsById.size <= maxRetained) break
        if (ctrl.job.status !== 'running' && !ctrl.cancelling) {
          jobsById.delete(id)
          if (ctrl.callerKey && idempotencyByCallerKey.get(ctrl.callerKey) === id) idempotencyByCallerKey.delete(ctrl.callerKey)
        }
      }
    }
    const activeIds = new Set<string>()
    for (const [id, ctrl] of jobsById) {
      if (ctrl.job.status === 'running' || ctrl.cancelling) activeIds.add(id)
    }
    persistence.pruneDisk?.(activeIds, maxRetained)
  }

  const acquireEntityLock = (entityKey: string, jobId: string, onConflict?: (key: string) => Error): (() => void) => {
    const existing = activeByEntity.get(entityKey)
    if (existing && existing !== jobId) {
      throw onConflict ? onConflict(entityKey) : new Error(`A storage migration is already running for ${entityKey}`)
    }
    activeByEntity.set(entityKey, jobId)
    return () => {
      if (activeByEntity.get(entityKey) === jobId) activeByEntity.delete(entityKey)
    }
  }

  const isEntityActive = (entityKey: string) => activeByEntity.has(entityKey)
  const getActiveByEntity = (entityKey: string) => {
    const id = activeByEntity.get(entityKey)
    return id ? jobsById.get(id) : undefined
  }
  const getControl = (jobId: string) => jobsById.get(jobId)

  const findIdempotent = (params: {
    owner: string
    entityKinds: readonly MigrationEntityKind[]
    clientRequestId: string
    fingerprint: string
    conflictError?: () => Error
  }): { job: TJob; promise?: Promise<TJob> } | undefined => {
    let ctrl: ManagedJobControl<TJob> | undefined
    for (const kind of params.entityKinds) {
      const memId = idempotencyByCallerKey.get(`${params.owner}\0${kind}\0${params.clientRequestId}`)
      if (memId) {
        ctrl = jobsById.get(memId)
        if (ctrl) break
      }
    }
    let found = ctrl?.job
    if (!found) {
      for (const entry of jobsById.values()) {
        if ((entry.job.owner ?? '') === params.owner && params.entityKinds.includes(entry.job.entityKind) && entry.job.clientRequestId === params.clientRequestId) {
          found = entry.job
          ctrl = entry
          break
        }
      }
    }
    if (!found) {
      found = persistence.findByClientRequest?.(params.owner, params.entityKinds, params.clientRequestId)
      if (found) ctrl = jobsById.get(found.jobId)
    }
    if (!found) return undefined
    if (found.fingerprint && found.fingerprint !== params.fingerprint) {
      throw params.conflictError?.() ?? new Error('clientRequestId already used with different migration parameters')
    }
    return { job: found, promise: ctrl?.promise }
  }

  const registerJob = (params: {
    jobId?: string
    entityKey: string
    buildJob: (jobId: string, now: number) => TJob
    meta?: TMeta
    lockEntity?: boolean
    onAlreadyRunning?: (entityKey: string) => Error
  }): ManagedJobControl<TJob> => {
    const now = Date.now()
    const jobId = params.jobId ?? makeJobId()
    if (params.lockEntity) acquireEntityLock(params.entityKey, jobId, params.onAlreadyRunning)
    const job = params.buildJob(jobId, now)
    const callerKey = job.clientRequestId !== undefined ? `${job.owner ?? ''}\0${job.entityKind}\0${job.clientRequestId}` : undefined
    const ctrl: ManagedJobControl<TJob> = {
      job,
      entityKey: params.entityKey,
      callerKey,
      controller: new AbortController(),
      cancelling: false,
      cleanupHooks: [],
      inFlightTasks: new Set(),
      lastEmitAt: now,
    }
    jobsById.set(jobId, ctrl)
    if (callerKey) idempotencyByCallerKey.set(callerKey, jobId)
    persistence.save(job, params.meta)
    pruneMemoryAndDisk()
    emitCoreEvent({ channel: STORAGE_MIGRATION_EVENT, payload: persistence.toPublic(job) })
    return ctrl
  }

  const attachPromise = (jobId: string, promise: Promise<TJob>) => {
    const ctrl = jobsById.get(jobId)
    if (ctrl) ctrl.promise = promise
  }
  const awaitJob = (jobId: string) => jobsById.get(jobId)?.promise
  const addCleanupHook = (jobId: string, hook: () => Promise<void> | void) => {
    jobsById.get(jobId)?.cleanupHooks.push(hook)
  }
  const trackTask = <R>(jobId: string, task: Promise<R>): Promise<R> => {
    const ctrl = jobsById.get(jobId)
    if (!ctrl) return task
    ctrl.inFlightTasks.add(task)
    void task.finally(() => ctrl.inFlightTasks.delete(task)).catch(() => {})
    return task
  }
  const drainTasksAndRollback = async (jobId: string) => {
    const ctrl = jobsById.get(jobId)
    if (!ctrl) return
    if (ctrl.inFlightTasks.size > 0) await Promise.allSettled([...ctrl.inFlightTasks])
    for (const hook of ctrl.cleanupHooks.splice(0, ctrl.cleanupHooks.length).reverse()) {
      try { await hook() } catch { /* best-effort rollback */ }
    }
  }

  const updateJob = (jobId: string, patch: Partial<TJob>, opts: { forceEmit?: boolean; persist?: boolean; meta?: TMeta } = {}): TJob => {
    const ctrl = jobsById.get(jobId)
    const job = ctrl?.job ?? persistence.load?.(jobId)
    if (!job) throw new Error('Unknown migration job')
    const prevStage = job.stage
    const prevStatus = job.status
    const now = Date.now()
    Object.assign(job, patch, { updatedAt: now })
    if (job.status !== 'running' && !job.completedAt) job.completedAt = now
    const due = job.stage !== prevStage || job.status !== prevStatus || opts.forceEmit === true || !ctrl || now - ctrl.lastEmitAt >= throttleMs
    if (opts.persist === true || (opts.persist !== false && due)) persistence.save(job, opts.meta)
    if (due) {
      emitCoreEvent({ channel: STORAGE_MIGRATION_EVENT, payload: persistence.toPublic(job) })
      if (ctrl) ctrl.lastEmitAt = now
    }
    return job
  }

  const readJob = (
    jobId: string,
    opts: { owner?: string; isAdmin?: boolean; expectedKinds?: readonly MigrationEntityKind[]; notFoundError?: () => Error } = {},
  ): TJob => {
    const job = jobsById.get(jobId)?.job ?? persistence.load?.(jobId)
    if (!job) throw opts.notFoundError?.() ?? new Error('Unknown migration job')
    if (opts.isAdmin === false && opts.owner !== undefined && job.owner !== opts.owner) throw new Error('Unknown migration job for this caller')
    if (opts.expectedKinds && !opts.expectedKinds.includes(job.entityKind)) throw new Error('Migration job belongs to another resource type')
    return job
  }

  const listJobs = (filter: { owner: string; isAdmin: boolean; entityKinds: readonly MigrationEntityKind[]; entityId?: string; limit?: number }): StorageMigrationProgress[] => {
    const byId = new Map<string, TJob>()
    for (const ctrl of jobsById.values()) byId.set(ctrl.job.jobId, ctrl.job)
    for (const saved of persistence.list?.(filter) ?? []) {
      if (!byId.has(saved.jobId)) byId.set(saved.jobId, saved)
    }
    return [...byId.values()]
      .filter((j) => filter.entityKinds.includes(j.entityKind))
      .filter((j) => filter.isAdmin || !j.owner || j.owner === filter.owner)
      .filter((j) => !filter.entityId || j.entityId === filter.entityId)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, filter.limit ?? 50)
      .map((j) => persistence.toPublic(j))
  }

  const cancel = (lookup: {
    jobId?: string
    entityKey?: string
    owner?: string
    isAdmin?: boolean
    expectedKinds?: readonly MigrationEntityKind[]
    requireActive?: boolean
    notFoundError?: () => Error
    committingError?: () => Error
    abortReason?: () => Error
  }): StorageMigrationProgress => {
    const ctrl = lookup.jobId ? jobsById.get(lookup.jobId) : lookup.entityKey ? getActiveByEntity(lookup.entityKey) : undefined
    if (!ctrl && lookup.requireActive) throw lookup.notFoundError?.() ?? new Error('No active migration found to cancel')
    const job = ctrl?.job ?? (lookup.jobId ? readJob(lookup.jobId, lookup) : undefined)
    if (!job) throw lookup.notFoundError?.() ?? new Error('Unknown migration job')
    if (lookup.isAdmin === false && lookup.owner !== undefined && job.owner !== lookup.owner) throw new Error('Unknown migration job for this caller')
    if (lookup.expectedKinds && !lookup.expectedKinds.includes(job.entityKind)) throw new Error('Migration job belongs to another resource type')
    if (ctrl && job.status === 'running') {
      if (job.stage === 'switching' || job.stage === 'cleaning') {
        throw lookup.committingError?.() ?? new Error('Migration is already committing; wait for it to finish')
      }
      ctrl.cancelling = true
      if (!ctrl.controller.signal.aborted) {
        ctrl.controller.abort(lookup.abortReason?.() ?? new Error('Migration cancelled by caller'))
      }
    }
    return persistence.toPublic(job)
  }

  const cancelAndWait = async (lookup: Parameters<typeof cancel>[0]): Promise<StorageMigrationProgress> => {
    const initial = cancel(lookup)
    const ctrl = jobsById.get(initial.jobId)
    if (!ctrl?.promise) return initial
    try {
      return persistence.toPublic(await ctrl.promise)
    } catch {
      return persistence.toPublic(ctrl.job)
    }
  }

  const finishJob = (jobId: string, evictFromActiveMap = false) => {
    const ctrl = jobsById.get(jobId)
    if (!ctrl) return
    ctrl.cancelling = false
    ctrl.cleanupHooks.length = 0
    ctrl.inFlightTasks.clear()
    if (activeByEntity.get(ctrl.entityKey) === jobId) activeByEntity.delete(ctrl.entityKey)
    if (evictFromActiveMap) jobsById.delete(jobId)
    else pruneMemoryAndDisk()
  }

  return {
    jobsById,
    acquireEntityLock,
    isEntityActive,
    getActiveByEntity,
    getControl,
    findIdempotent,
    registerJob,
    attachPromise,
    awaitJob,
    addCleanupHook,
    trackTask,
    drainTasksAndRollback,
    updateJob,
    readJob,
    listJobs,
    cancel,
    cancelAndWait,
    finishJob,
  }
}
