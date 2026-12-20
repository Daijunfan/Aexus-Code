import type {
  MigrationEntityKind,
  MigrationStage,
  StorageMigrationProgress,
} from '../../../../shared/storage-migration'
import { emitAmbientFeedback } from '../../chat/ambientFeedback'
import { translate as uiText } from '../../i18n'
import { reportHubActivities, type HubLiveActivity } from '../../navigation/hubActivityStore'

export const OPEN_STORAGE_MIGRATION_EVENT = 'aexus:open-storage-migration'
export const CHANNEL_MEDIA_INVALIDATE_EVENT = 'aexus:channel-media-invalidate'

const MIGRATION_HUB_SOURCE = 'storage-migrations'
export const MAX_TRACKED_JOBS = 100

// --- Module-level live migration tracker (survives modal close / "Run in background") ---
const trackedJobs = new Map<string, StorageMigrationProgress>()
const notifiedTerminalJobs = new Set<string>()
const jobListeners = new Set<() => void>()

function pruneTrackedMigrationJobs(): void {
  if (trackedJobs.size > MAX_TRACKED_JOBS) {
    let excess = trackedJobs.size - MAX_TRACKED_JOBS
    for (const [id, job] of trackedJobs.entries()) {
      if (excess <= 0) break
      if (job.status !== 'running') {
        trackedJobs.delete(id)
        excess--
      }
    }
  }
  while (notifiedTerminalJobs.size > MAX_TRACKED_JOBS) {
    const oldest = notifiedTerminalJobs.values().next().value
    if (oldest === undefined) break
    notifiedTerminalJobs.delete(oldest)
  }
}

export function getTrackedMigrationJobCount(): number {
  return trackedJobs.size
}

export function getNotifiedTerminalJobCount(): number {
  return notifiedTerminalJobs.size
}

export function clearTrackedMigrationJobsForTest(): void {
  trackedJobs.clear()
  notifiedTerminalJobs.clear()
  syncHubActivities()
  notifyJobListeners()
}

export function getTrackedMigrationJob(jobId: string): StorageMigrationProgress | undefined {
  return trackedJobs.get(jobId)
}

export function hasTrackedMigrationJob(jobId: string): boolean {
  return trackedJobs.has(jobId)
}

export function subscribeMigrationJobs(listener: () => void): () => void {
  jobListeners.add(listener)
  return () => {
    jobListeners.delete(listener)
  }
}

function notifyJobListeners() {
  for (const listener of jobListeners) listener()
}

function migrationDomain(kind: MigrationEntityKind): 'bots' | 'news' {
  return kind === 'channel' || kind === 'bot-channel' ? 'news' : 'bots'
}

export function migrationStageLabel(stage: MigrationStage): string {
  switch (stage) {
    case 'queued':
    case 'preflight':
    case 'quiescing':
      return uiText('Checking target host & permissions')
    case 'scanning':
      return uiText('Scanning files & media')
    case 'transferring':
      return uiText('Transferring files')
    case 'verifying':
      return uiText('Verifying checksums')
    case 'switching':
    case 'cleaning':
      return uiText('Switching storage pointer')
    case 'completed':
      return uiText('Migration complete')
    case 'cancelled':
      return uiText('Migration cancelled')
    case 'failed':
    case 'interrupted':
      return uiText('Migration failed')
  }
}

export function computeProgressPercent(job: StorageMigrationProgress): number | null {
  if (job.stage === 'completed') return 100
  if (job.bytesTotal > 0) {
    return Math.max(0, Math.min(99, Math.round((job.bytesDone / job.bytesTotal) * 100)))
  }
  if (job.filesTotal > 0) {
    return Math.max(0, Math.min(99, Math.round((job.filesDone / job.filesTotal) * 100)))
  }
  return null
}

function syncHubActivities() {
  const active: HubLiveActivity[] = []
  for (const job of trackedJobs.values()) {
    if (job.status !== 'running') continue
    const pct = computeProgressPercent(job)
    const stageText = migrationStageLabel(job.stage)
    active.push({
      id: `migration:${job.jobId}`,
      domain: migrationDomain(job.entityKind),
      title: uiText('Migrating {0}', [job.entityName]),
      subtitle: pct !== null ? `${pct}% · ${stageText}` : stageText,
      status: 'running',
      updatedAt: job.updatedAt || Date.now(),
    })
  }
  reportHubActivities(MIGRATION_HUB_SOURCE, active)
}

export function recordMigrationProgress(progress: StorageMigrationProgress, emitToast = true) {
  if (!progress?.jobId) return
  trackedJobs.delete(progress.jobId)
  trackedJobs.set(progress.jobId, progress)
  pruneTrackedMigrationJobs()
  syncHubActivities()
  notifyJobListeners()

  if (progress.status !== 'running' && !notifiedTerminalJobs.has(progress.jobId)) {
    notifiedTerminalJobs.add(progress.jobId)
    pruneTrackedMigrationJobs()
    if (progress.status === 'completed') {
      if (progress.entityKind === 'channel' || progress.entityKind === 'bot-channel') {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent(CHANNEL_MEDIA_INVALIDATE_EVENT, {
              detail: { entityKind: progress.entityKind, entityId: progress.entityId },
            }),
          )
        }
      }
      if (emitToast) {
        emitAmbientFeedback({
          source: 'conversation',
          tone: 'success',
          icon: 'pass-filled',
          label: uiText('Migrated {0} to {1}', [
            progress.entityName,
            progress.to.kind === 'remote'
              ? progress.to.hostName || progress.to.hostId || uiText('Cloud host')
              : uiText('This device'),
          ]),
          durationMs: 4800,
        })
      }
    } else if (emitToast && (progress.status === 'failed' || progress.status === 'interrupted')) {
      emitAmbientFeedback({
        source: 'error',
        tone: 'error',
        icon: 'warning',
        label: uiText('Migration failed for {0}', [progress.entityName]),
        durationMs: 6000,
      })
    }
  }
}

export function getActiveMigrationForEntity(
  entityKind: MigrationEntityKind,
  entityId: string,
): StorageMigrationProgress | undefined {
  let latest: StorageMigrationProgress | undefined
  for (const job of trackedJobs.values()) {
    if (job.entityKind === entityKind && job.entityId === entityId && job.status === 'running') {
      if (!latest || job.updatedAt > latest.updatedAt) latest = job
    }
  }
  return latest
}

export function openBackgroundMigrationModal(jobId: string) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_STORAGE_MIGRATION_EVENT, { detail: { jobId } }))
  }
}

export function commandNamesFor(entityKind: MigrationEntityKind): { migrate: string; status: string } {
  if (entityKind === 'employee') return { migrate: 'card.migrate', status: 'card.migrate-status' }
  if (entityKind === 'channel') return { migrate: 'channel.migrate', status: 'channel.migrate-status' }
  return { migrate: 'chat.migrate', status: 'chat.migrate-status' }
}

const normalizeMigratePath = (value?: string) => (value ?? '').trim().replace(/[\\/]+$/, '')

export function buildStorageMigratePayload({
  entityKind,
  entityId,
  target,
  hosts,
  keepSource,
  preserveContext,
  expectedRevision,
  opts,
}: {
  entityKind: MigrationEntityKind
  entityId: string
  target: {
    location: 'local' | 'remote'
    hostId?: string
    directory?: string
    folderMode: 'auto' | 'custom' | 'bind'
    folderName?: string
    executionKind?: 'worker' | 'cloud-native-worker'
  }
  hosts: readonly { id: string; defaultDirectory?: string }[]
  keepSource: boolean
  preserveContext: boolean
  expectedRevision?: number
  opts: { dryRun?: boolean; wait?: boolean; clientRequestId?: string }
}) {
  const targetHostId = target.location === 'remote' ? (target.hostId ?? '') : null
  const selectedTargetHost =
    target.location === 'remote' && target.hostId ? hosts.find((h) => h.id === target.hostId) : undefined
  const omitDefaultRemoteDir =
    target.location === 'remote' &&
    target.folderMode !== 'bind' &&
    Boolean(selectedTargetHost?.defaultDirectory) &&
    normalizeMigratePath(target.directory) === normalizeMigratePath(selectedTargetHost?.defaultDirectory)
  const effectiveTargetDir = omitDefaultRemoteDir ? undefined : target.directory?.trim() || undefined
  const customFolder = target.folderMode === 'custom' ? (target.folderName ?? '').trim() : undefined
  if (entityKind === 'employee') {
    const execKind = target.location === 'remote' ? (target.executionKind ?? 'cloud-native-worker') : 'worker'
    return {
      id: entityId,
      hostId: targetHostId,
      kind: execKind,
      directoryMode: target.folderMode === 'bind' ? 'bind' : 'default',
      ...(target.location === 'remote' && effectiveTargetDir ? { remoteDir: effectiveTargetDir } : {}),
      ...(target.location === 'local' && target.folderMode === 'bind' && target.directory?.trim()
        ? { cwd: target.directory.trim() }
        : {}),
      ...(customFolder ? { folderName: customFolder } : {}),
      keepSource,
      preserveContext,
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.wait !== undefined ? { wait: opts.wait } : {}),
      ...(opts.clientRequestId ? { clientRequestId: opts.clientRequestId } : {}),
    }
  }
  if (entityKind === 'channel') {
    return {
      id: entityId,
      hostId: targetHostId,
      mode: target.folderMode === 'bind' ? 'bind' : 'create',
      ...(effectiveTargetDir ? { directory: effectiveTargetDir } : {}),
      ...(customFolder ? { folderName: customFolder } : {}),
      keepSource,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.wait !== undefined ? { wait: opts.wait } : {}),
      ...(opts.clientRequestId ? { clientRequestId: opts.clientRequestId } : {}),
    }
  }
  return {
    id: entityId,
    hostId: targetHostId,
    mode: target.folderMode === 'bind' ? 'bind' : 'create',
    ...(effectiveTargetDir ? { storageDir: effectiveTargetDir } : {}),
    ...(customFolder ? { folderName: customFolder } : {}),
    keepSource,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    ...(opts.dryRun ? { dryRun: true } : {}),
    ...(opts.wait !== undefined ? { wait: opts.wait } : {}),
    ...(opts.clientRequestId ? { clientRequestId: opts.clientRequestId } : {}),
  }
}
