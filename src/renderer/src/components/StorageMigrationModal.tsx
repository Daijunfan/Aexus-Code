import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChannelStorageInfo } from '../../../shared/channels'
import { attachmentSize } from '../../../shared/message-attachments'
import type { CloudHost } from '../../../shared/remote'
import {
  STORAGE_MIGRATION_EVENT,
  type MigrationEntityKind,
  type StorageLocationSummary,
  type StorageMigrationPlan,
  type StorageMigrationProgress,
} from '../../../shared/storage-migration'
import type { StoredSession } from '../../../shared/types'
import { api } from '../api'
import { translate as uiText, useI18n } from '../i18n'
import '../styles/storage-migration.css'
import { Icon } from './Icon'
import { MessageWorkspace } from './MessageWorkspace'
import type { StorageLocationValidation, StorageLocationValue } from './StorageLocationPicker'
import { StorageMigrationPlanStep } from './StorageMigrationPlanStep'
import { stepperIndexForStage, StorageMigrationProgressStep } from './StorageMigrationProgressStep'
import {
  buildStorageMigratePayload,
  CHANNEL_MEDIA_INVALIDATE_EVENT,
  clearTrackedMigrationJobsForTest,
  commandNamesFor,
  computeProgressPercent,
  getActiveMigrationForEntity,
  getNotifiedTerminalJobCount,
  getTrackedMigrationJob,
  getTrackedMigrationJobCount,
  hasTrackedMigrationJob,
  MAX_TRACKED_JOBS,
  migrationStageLabel,
  OPEN_STORAGE_MIGRATION_EVENT,
  openBackgroundMigrationModal,
  recordMigrationProgress,
  subscribeMigrationJobs,
} from './storage/storageMigrationTracker'
import { useBeforeUnloadGuard } from './useBeforeUnloadGuard'
import { useCatalog } from './useCatalog'

export {
  CHANNEL_MEDIA_INVALIDATE_EVENT,
  clearTrackedMigrationJobsForTest,
  getActiveMigrationForEntity,
  getNotifiedTerminalJobCount,
  getTrackedMigrationJobCount,
  MAX_TRACKED_JOBS,
  migrationStageLabel,
  OPEN_STORAGE_MIGRATION_EVENT,
  openBackgroundMigrationModal,
  recordMigrationProgress,
}

const LARGE_MIGRATION_BYTES = 100 * 1024 * 1024 // 100 MiB
const LARGE_MIGRATION_FILES = 500
const normalizePath = (value?: string) => (value ?? '').trim().replace(/[\\/]+$/, '')

export type StorageMigrationModalProps = {
  entityKind: MigrationEntityKind
  entityId: string
  entityName: string
  current: StorageLocationSummary
  employee?: StoredSession
  expectedRevision?: number
  busyReason?: string
  initialJobId?: string
  onClose: () => void
  onMigrated?: (progress: StorageMigrationProgress) => void
}

export function StorageMigrationModal({
  entityKind,
  entityId,
  entityName,
  current,
  employee,
  expectedRevision,
  busyReason,
  initialJobId,
  onClose,
  onMigrated,
}: StorageMigrationModalProps) {
  const { language } = useI18n()
  const { value: hosts, ready: hostsReady } = useCatalog<CloudHost>(
    'host.list',
    true,
    (event) => event.channel === 'store:changed' || event.channel === 'hosts:changed',
  )

  const existingRunning = initialJobId
    ? getTrackedMigrationJob(initialJobId)
    : getActiveMigrationForEntity(entityKind, entityId)

  const [job, setJob] = useState<StorageMigrationProgress | null>(existingRunning ?? null)
  const [resolvedCurrent, setResolvedCurrent] = useState<StorageLocationSummary>(current)
  const [channelInfoStats, setChannelInfoStats] = useState<{
    postCount?: number
    mediaCount?: number
    fileCount?: number
    totalBytes?: number
  } | null>(null)

  const [target, setTarget] = useState<StorageLocationValue>(() => {
    const isSecretary = entityKind === 'employee' && employee?.managementRole === 'secretary'
    const preferRemote = current.kind === 'local' && !isSecretary
    return {
      location: preferRemote ? 'remote' : 'local',
      hostId: undefined,
      directory: undefined,
      folderMode: 'auto',
      folderName: '',
      executionKind:
        entityKind === 'employee'
          ? employee?.engine === 'codex' || employee?.engine === 'claude'
            ? 'cloud-native-worker'
            : 'worker'
          : undefined,
    }
  })

  const [validation, setValidation] = useState<StorageLocationValidation>({
    valid: false,
    previewPath: '',
    slug: '',
    error: '',
    engineCheckState: 'ready',
    engineCheckMessage: '',
  })
  const [keepSource, setKeepSource] = useState(false)
  const [preserveContext, setPreserveContext] = useState(true)
  const [plan, setPlan] = useState<StorageMigrationPlan | null>(null)
  const [planLoading, setPlanLoading] = useState(false)
  const [planError, setPlanError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  const requestIdRef = useRef({ signature: '', id: crypto.randomUUID() })
  const notifiedCompletedRef = useRef(false)
  const onMigratedRef = useRef(onMigrated)
  onMigratedRef.current = onMigrated

  useEffect(() => {
    const matchedHost = current.hostId ? hosts.find((h) => h.id === current.hostId) : undefined
    setResolvedCurrent((prev) => ({
      ...prev,
      ...current,
      directory: current.directory || prev.directory,
      hostName: current.hostName || matchedHost?.name || prev.hostName,
      os: current.os || matchedHost?.os || prev.os,
    }))
  }, [current, hosts])

  useEffect(() => {
    if (job) return
    let alive = true
    if (entityKind === 'channel') {
      void api
        .call<ChannelStorageInfo>('channel.storage-info', { id: entityId })
        .then((info) => {
          if (!alive || !info) return
          if (info.storage) {
            setResolvedCurrent((prev) => ({
              ...prev,
              kind: info.storage.kind,
              hostId: info.storage.hostId,
              hostName: info.storage.hostName || prev.hostName,
              directory: info.storage.directory || prev.directory,
              managed: info.storage.managed ?? prev.managed,
            }))
          }
          if (info.activeMigration && info.activeMigration.status === 'running') {
            recordMigrationProgress(info.activeMigration)
            setJob(info.activeMigration)
          }
          const totalBytes =
            (info.workspaceBytes ?? 0) +
            (info.mediaBytes ?? 0) +
            (info.documentBytes ?? 0) +
            (info.legacyLocalBytes ?? 0)
          const fileCount = (info.workspaceFiles ?? 0) + (info.documentCount ?? 0) + (info.avatarCount ?? 0)
          setChannelInfoStats({ mediaCount: info.mediaCount, fileCount, totalBytes })
        })
        .catch(() => {})
    } else if ((entityKind === 'group' || entityKind === 'bot-channel') && !current.directory) {
      void api
        .call<{ root?: string; storage?: { kind: 'local' | 'remote'; hostId?: string; hostName?: string; directory: string } }>(
          'conversation.workspace',
          { conversation: `group:${entityId}` },
        )
        .then((ws) => {
          if (!alive || !ws) return
          setResolvedCurrent((prev) => ({
            ...prev,
            kind: ws.storage?.kind ?? prev.kind,
            hostId: ws.storage?.hostId ?? prev.hostId,
            hostName: ws.storage?.hostName ?? prev.hostName,
            directory: ws.storage?.directory ?? ws.root ?? prev.directory,
          }))
        })
        .catch(() => {})
    }
    return () => {
      alive = false
    }
  }, [entityKind, entityId, current.directory, Boolean(job)])

  const buildMigratePayload = useCallback(
    (opts: { dryRun?: boolean; wait?: boolean; clientRequestId?: string }) =>
      buildStorageMigratePayload({
        entityKind,
        entityId,
        target,
        hosts,
        keepSource,
        preserveContext,
        expectedRevision,
        opts,
      }),
    [entityKind, entityId, target, hosts, keepSource, preserveContext, expectedRevision],
  )

  const sameAsCurrent = useMemo(() => {
    const sameHost =
      target.location === resolvedCurrent.kind &&
      (target.location === 'local' || (target.hostId ?? '') === (resolvedCurrent.hostId ?? ''))
    const sameExec =
      entityKind !== 'employee' ||
      target.location === 'local' ||
      (target.executionKind ?? 'cloud-native-worker') === (resolvedCurrent.executionKind ?? 'worker')
    const sameDir =
      Boolean(validation.previewPath) &&
      Boolean(resolvedCurrent.directory) &&
      normalizePath(validation.previewPath) === normalizePath(resolvedCurrent.directory)
    return sameHost && sameExec && sameDir
  }, [target.location, target.hostId, target.executionKind, resolvedCurrent, entityKind, validation.previewPath])

  useEffect(() => {
    if (job) return
    if (!validation.valid || sameAsCurrent) {
      setPlan(null)
      setPlanError('')
      setPlanLoading(false)
      return
    }
    let alive = true
    setPlanLoading(true)
    setPlanError('')
    const timer = setTimeout(() => {
      const { migrate } = commandNamesFor(entityKind)
      void api
        .call<StorageMigrationPlan>(migrate, buildMigratePayload({ dryRun: true }))
        .then((nextPlan) => {
          if (!alive) return
          if (nextPlan && typeof nextPlan === 'object') {
            setPlan(nextPlan)
            if (nextPlan.from?.directory) {
              setResolvedCurrent((prev) => ({ ...prev, ...nextPlan.from }))
            }
          }
          setPlanError('')
        })
        .catch((cause) => {
          if (!alive) return
          setPlan(null)
          setPlanError((cause as Error).message)
        })
        .finally(() => {
          if (alive) setPlanLoading(false)
        })
    }, 260)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [job, validation.valid, sameAsCurrent, entityKind, buildMigratePayload])

  useEffect(() => {
    if (!job?.jobId) return
    const activeJobId = job.jobId
    const offStore = subscribeMigrationJobs(() => {
      const latest = getTrackedMigrationJob(activeJobId)
      if (latest) setJob(latest)
    })

    const { status: statusCmd } = commandNamesFor(job.entityKind)
    const pollOnce = () => {
      void api
        .call<StorageMigrationProgress | { job?: StorageMigrationProgress }>(statusCmd, { jobId: activeJobId })
        .then((res) => {
          const next = res && 'job' in res && res.job ? res.job : (res as StorageMigrationProgress | undefined)
          if (next?.jobId) recordMigrationProgress(next, false)
        })
        .catch(() => {})
    }

    const off = api.onEvent((event) => {
      if (event.channel === STORAGE_MIGRATION_EVENT && event.payload?.jobId === activeJobId) {
        recordMigrationProgress(event.payload as StorageMigrationProgress, false)
      } else if (event.channel === 'client:connected') {
        pollOnce()
      }
    })

    let pollTimer: ReturnType<typeof setInterval> | undefined
    if (job.status === 'running') {
      pollTimer = setInterval(pollOnce, 1500)
    }
    return () => {
      offStore()
      off()
      if (pollTimer) clearInterval(pollTimer)
    }
  }, [job?.jobId, job?.entityKind, job?.status])

  useEffect(() => {
    if (job?.status === 'completed' && !notifiedCompletedRef.current) {
      notifiedCompletedRef.current = true
      onMigratedRef.current?.(job)
    }
  }, [job])

  const isRunning = job?.status === 'running'
  useBeforeUnloadGuard(() => isRunning || submitting)

  const startMigration = async () => {
    if (submitting || isRunning || !validation.valid || sameAsCurrent || busyReason) return
    setSubmitting(true)
    setSubmitError('')
    notifiedCompletedRef.current = false
    try {
      const { migrate } = commandNamesFor(entityKind)
      const basePayload = buildMigratePayload({ wait: false })
      const signature = JSON.stringify(basePayload)
      if (requestIdRef.current.signature !== signature) {
        requestIdRef.current = { signature, id: crypto.randomUUID() }
      }
      const res = await api.call<StorageMigrationProgress | { job: StorageMigrationProgress }>(migrate, {
        ...basePayload,
        clientRequestId: requestIdRef.current.id,
      })
      const started = res && 'job' in res && res.job ? res.job : (res as StorageMigrationProgress)
      if (started?.jobId) {
        recordMigrationProgress(started, false)
        setJob(started)
      }
    } catch (cause) {
      setSubmitError((cause as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  const cancelMigration = async () => {
    if (!job || cancelling) return
    setCancelling(true)
    setSubmitError('')
    try {
      const { status: statusCmd } = commandNamesFor(job.entityKind)
      const res = await api.call<StorageMigrationProgress | { job?: StorageMigrationProgress }>(statusCmd, {
        jobId: job.jobId,
        cancel: true,
      })
      const updated = res && 'job' in res && res.job ? res.job : (res as StorageMigrationProgress | undefined)
      if (updated?.jobId) {
        recordMigrationProgress(updated, false)
        setJob(updated)
      }
      setConfirmCancel(false)
    } catch (cause) {
      setSubmitError((cause as Error).message)
    } finally {
      setCancelling(false)
    }
  }

  const modalTitle = uiText(
    entityKind === 'employee' ? 'Migrate employee' : entityKind === 'group' ? 'Migrate group' : 'Migrate channel',
  )

  const estimatedBytes = plan?.estimatedBytes ?? channelInfoStats?.totalBytes
  const estimatedFiles = plan?.estimatedFiles ?? channelInfoStats?.fileCount
  const postCount = plan?.postCount ?? channelInfoStats?.postCount
  const mediaCount = plan?.mediaCount ?? channelInfoStats?.mediaCount
  const isCrossHost =
    target.location !== resolvedCurrent.kind || (target.hostId ?? '') !== (resolvedCurrent.hostId ?? '')
  const isHeavy =
    isCrossHost || (estimatedBytes ?? 0) >= LARGE_MIGRATION_BYTES || (estimatedFiles ?? 0) >= LARGE_MIGRATION_FILES

  const footprintLabel = useMemo(() => {
    if (planLoading) return uiText('Calculating storage size…')
    if (entityKind === 'channel' && (postCount !== undefined || mediaCount !== undefined)) {
      return uiText('{0} posts · {1} media · {2}', [
        postCount ?? 0,
        mediaCount ?? 0,
        attachmentSize(estimatedBytes ?? 0),
      ])
    }
    if (estimatedFiles !== undefined || estimatedBytes !== undefined) {
      return uiText('{0} files · {1}', [estimatedFiles ?? 0, attachmentSize(estimatedBytes ?? 0)])
    }
    return undefined
  }, [planLoading, entityKind, postCount, mediaCount, estimatedFiles, estimatedBytes, language])

  const noCloudHosts = hostsReady && hosts.length === 0 && target.location === 'remote'
  const progressPct = job ? computeProgressPercent(job) : null
  const currentStepIdx = job ? stepperIndexForStage(job.stage) : 0
  const startDisabled =
    submitting || noCloudHosts || !validation.valid || sameAsCurrent || Boolean(busyReason) || Boolean(planError)

  const footer = !job ? (
    <div className="storage-migration-footer-actions">
      <button type="button" disabled={submitting} onClick={onClose}>
        {uiText('Cancel')}
      </button>
      <button
        type="button"
        className="primary"
        data-storage-migration-start="true"
        disabled={startDisabled}
        onClick={() => void startMigration()}
      >
        <Icon name={submitting ? 'loading' : 'arrow-swap'} />
        <span>{uiText(submitting ? 'Migrating…' : 'Start migration')}</span>
      </button>
    </div>
  ) : job.status === 'running' ? (
    <div className="storage-migration-footer-actions">
      <button
        type="button"
        className="storage-migration-footer-spacer"
        data-storage-migration-background="true"
        onClick={onClose}
      >
        <Icon name="arrow-up-right" />
        <span>{uiText('Run in background')}</span>
      </button>
      <button
        type="button"
        className="danger"
        disabled={cancelling || confirmCancel}
        onClick={() => setConfirmCancel(true)}
      >
        {uiText('Cancel migration')}
      </button>
    </div>
  ) : job.status === 'completed' ? (
    <div className="storage-migration-footer-actions">
      <button type="button" className="primary" onClick={onClose}>
        {uiText('Done')}
      </button>
    </div>
  ) : (
    <div className="storage-migration-footer-actions">
      <button type="button" onClick={onClose}>
        {uiText('Close')}
      </button>
      <button
        type="button"
        className="primary"
        onClick={() => {
          setJob(null)
          setSubmitError('')
          setConfirmCancel(false)
        }}
      >
        <Icon name="refresh" />
        <span>{uiText('Retry migration')}</span>
      </button>
    </div>
  )

  return (
    <MessageWorkspace
      className="storage-migration-modal"
      size="md"
      title={modalTitle}
      subtitle={entityName}
      icon="arrow-swap"
      label={modalTitle}
      closeLabel={uiText('Close')}
      busy={isRunning || submitting}
      onClose={onClose}
      footer={footer}
    >
      <div className="storage-migration-body" data-migration-phase={job ? job.status : 'configure'}>
        {!job ? (
          <StorageMigrationPlanStep
            entityKind={entityKind}
            entityId={entityId}
            entityName={entityName}
            employee={employee}
            resolvedCurrent={resolvedCurrent}
            footprintLabel={footprintLabel}
            planLoading={planLoading}
            noCloudHosts={noCloudHosts}
            target={target}
            submitting={submitting}
            preserveContext={preserveContext}
            keepSource={keepSource}
            isHeavy={isHeavy}
            plan={plan}
            busyReason={busyReason}
            sameAsCurrent={sameAsCurrent}
            validation={validation}
            planError={planError}
            submitError={submitError}
            onSetTarget={setTarget}
            onSetValidation={setValidation}
            onSetPreserveContext={setPreserveContext}
            onSetKeepSource={setKeepSource}
            onClearSubmitError={() => setSubmitError('')}
            onClose={onClose}
          />
        ) : (
          <StorageMigrationProgressStep
            job={job}
            progressPct={progressPct}
            currentStepIdx={currentStepIdx}
            stageLabel={migrationStageLabel(job.stage)}
            confirmCancel={confirmCancel}
            cancelling={cancelling}
            submitError={submitError}
            onSetConfirmCancel={setConfirmCancel}
            onCancelMigration={() => void cancelMigration()}
          />
        )}
      </div>
    </MessageWorkspace>
  )
}

export function GlobalStorageMigrationMonitor({ onMigrated }: { onMigrated?: () => void }) {
  const [reopenedJobId, setReopenedJobId] = useState<string | null>(null)
  const onMigratedRef = useRef(onMigrated)
  onMigratedRef.current = onMigrated

  useEffect(() => {
    const off = api.onEvent((event) => {
      if (event.channel !== STORAGE_MIGRATION_EVENT || !event.payload?.jobId) return
      const payload = event.payload as StorageMigrationProgress
      const prevStatus = getTrackedMigrationJob(payload.jobId)?.status
      recordMigrationProgress(payload, true)
      if (payload.status === 'completed' && prevStatus !== 'completed') {
        onMigratedRef.current?.()
      }
    })
    const onOpenRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ jobId?: string }>).detail
      if (detail?.jobId && hasTrackedMigrationJob(detail.jobId)) {
        setReopenedJobId(detail.jobId)
      }
    }
    window.addEventListener(OPEN_STORAGE_MIGRATION_EVENT, onOpenRequest)
    return () => {
      off()
      window.removeEventListener(OPEN_STORAGE_MIGRATION_EVENT, onOpenRequest)
    }
  }, [])

  const reopenedJob = reopenedJobId ? getTrackedMigrationJob(reopenedJobId) : undefined
  if (!reopenedJob) return null

  return (
    <StorageMigrationModal
      entityKind={reopenedJob.entityKind}
      entityId={reopenedJob.entityId}
      entityName={reopenedJob.entityName}
      current={reopenedJob.from}
      initialJobId={reopenedJob.jobId}
      onClose={() => setReopenedJobId(null)}
      onMigrated={() => onMigratedRef.current?.()}
    />
  )
}
