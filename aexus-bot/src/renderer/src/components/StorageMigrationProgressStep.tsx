import { memo } from 'react'
import { attachmentSize } from '../../../shared/message-attachments'
import type { MigrationStage, StorageMigrationProgress } from '../../../shared/storage-migration'
import { translate as uiText } from '../i18n'
import { Icon } from './Icon'
import { StorageHostBadge } from './StorageHostBadge'

export const MIGRATION_STEPPER_STAGES = [
  { id: 'preflight', label: 'Checking target host & permissions', matches: ['queued', 'preflight', 'quiescing'] },
  { id: 'scanning', label: 'Scanning files & media', matches: ['scanning'] },
  { id: 'transferring', label: 'Transferring files', matches: ['transferring'] },
  { id: 'verifying', label: 'Verifying checksums', matches: ['verifying'] },
  { id: 'switching', label: 'Switching storage pointer', matches: ['switching', 'cleaning', 'completed'] },
] as const

export function stepperIndexForStage(stage: MigrationStage): number {
  const idx = MIGRATION_STEPPER_STAGES.findIndex((s) => (s.matches as readonly string[]).includes(stage))
  return idx >= 0 ? idx : 0
}

export function formatMigrationDuration(startedAt: number, finishedAt?: number): string {
  const sec = Math.max(0, Math.round(((finishedAt ?? Date.now()) - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return `${min}m ${rem}s`
}

export const StorageMigrationProgressStep = memo(function StorageMigrationProgressStep({
  job,
  progressPct,
  currentStepIdx,
  stageLabel,
  confirmCancel,
  cancelling,
  submitError,
  onSetConfirmCancel,
  onCancelMigration,
}: {
  job: StorageMigrationProgress
  progressPct: number | null
  currentStepIdx: number
  stageLabel: string
  confirmCancel: boolean
  cancelling: boolean
  submitError: string
  onSetConfirmCancel: (open: boolean) => void
  onCancelMigration: () => void
}) {
  return (
    <>
      <div className="storage-migration-route" aria-label={uiText('Migration route')}>
        <div className="storage-migration-endpoint">
          <small>{uiText('Current storage')}</small>
          <StorageHostBadge
            location={job.from.kind}
            hostName={job.from.hostName}
            hostId={job.from.hostId}
            os={job.from.os}
            executionKind={job.from.executionKind}
            path={job.from.directory}
            compact
          />
          <code title={job.from.directory}>{job.from.directory}</code>
        </div>
        <span
          className={`storage-migration-arrow${job.status === 'running' ? ' is-active' : ''}`}
          aria-hidden="true"
        >
          <Icon name="arrow-right" />
        </span>
        <div className="storage-migration-endpoint">
          <small>{uiText('Target storage')}</small>
          <StorageHostBadge
            location={job.to.kind}
            hostName={job.to.hostName}
            hostId={job.to.hostId}
            os={job.to.os}
            executionKind={job.to.executionKind}
            path={job.to.directory}
            compact
          />
          <code title={job.to.directory}>{job.to.directory}</code>
        </div>
      </div>

      {job.status === 'running' && (
        <>
          <div className="storage-migration-progress-card" role="status" aria-live="polite">
            <div className="storage-migration-progress-head">
              <strong>{stageLabel}</strong>
              <span className="storage-migration-percent">
                {progressPct !== null ? `${progressPct}%` : uiText('Working…')}
              </span>
            </div>
            <div
              className="storage-migration-bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPct ?? undefined}
              aria-label={stageLabel}
            >
              <div
                className={`storage-migration-bar-fill${progressPct === null ? ' is-indeterminate' : ''}`}
                style={progressPct !== null ? { width: `${progressPct}%` } : undefined}
              />
            </div>
            <div className="storage-migration-metrics">
              <span>
                {uiText('{0} / {1} files · {2} / {3}', [
                  job.filesDone,
                  job.filesTotal,
                  attachmentSize(job.bytesDone),
                  attachmentSize(job.bytesTotal),
                ])}
              </span>
              <span>
                {job.speedBytesPerSec && job.speedBytesPerSec > 0
                  ? `${attachmentSize(job.speedBytesPerSec)}/s · ${formatMigrationDuration(job.startedAt)}`
                  : formatMigrationDuration(job.startedAt)}
              </span>
            </div>
            {job.currentFile && (
              <p className="storage-migration-current-file" title={job.currentFile}>
                {job.currentFile}
              </p>
            )}
          </div>

          <ol className="storage-migration-stepper" aria-label={uiText('Migration stages')}>
            {MIGRATION_STEPPER_STAGES.map((step, index) => {
              const state = index < currentStepIdx ? 'done' : index === currentStepIdx ? 'active' : 'pending'
              return (
                <li key={step.id} className="storage-migration-step" data-state={state}>
                  <Icon
                    name={state === 'done' ? 'pass-filled' : state === 'active' ? 'loading' : 'circle-outline'}
                  />
                  <span>{uiText(step.label)}</span>
                </li>
              )
            })}
          </ol>

          {confirmCancel && (
            <div className="storage-migration-confirm-cancel" role="alert">
              <p>{uiText('Cancel this migration? Target staging files will be rolled back safely.')}</p>
              <div>
                <button type="button" disabled={cancelling} onClick={() => onSetConfirmCancel(false)}>
                  {uiText('Keep migrating')}
                </button>
                <button type="button" className="danger" disabled={cancelling} onClick={onCancelMigration}>
                  {uiText(cancelling ? 'Cancelling…' : 'Confirm cancel')}
                </button>
              </div>
            </div>
          )}

          {submitError && (
            <p className="storage-picker-note is-error" role="alert">
              <Icon name="warning" />
              <span>{uiText(submitError)}</span>
            </p>
          )}
        </>
      )}

      {job.status === 'completed' && (
        <div className="storage-migration-result is-success" role="status">
          <div className="storage-migration-result-head">
            <Icon name="pass-filled" />
            <strong>{uiText('Migration complete')}</strong>
          </div>
          <p>
            {uiText('{0} files · {1} transferred in {2}.', [
              job.filesTotal || job.filesDone,
              attachmentSize(job.bytesTotal || job.bytesDone),
              formatMigrationDuration(job.startedAt, job.completedAt),
            ])}
            {typeof job.reclaimedSourceBytes === 'number' && job.reclaimedSourceBytes > 0
              ? ' ' + uiText('Freed {0} from old storage.', [attachmentSize(job.reclaimedSourceBytes)])
              : ''}
          </p>
          <code className="storage-summary-path" title={job.to.directory}>
            {job.to.directory}
          </code>
          {job.warning && (
            <p className="storage-picker-note is-warning">
              <Icon name="warning" />
              <span>{uiText(job.warning)}</span>
            </p>
          )}
        </div>
      )}

      {['failed', 'cancelled', 'interrupted'].includes(job.status) && (
        <div className="storage-migration-result is-error" role="alert">
          <div className="storage-migration-result-head">
            <Icon name="warning" />
            <strong>{uiText(job.status === 'cancelled' ? 'Migration cancelled' : 'Migration failed')}</strong>
          </div>
          {job.error && <p>{uiText(job.error)}</p>}
          {job.rolledBack !== false && (
            <span className="storage-migration-rollback-pill">
              <Icon name="shield" />
              <span>
                {uiText('Rolled back safely — original data on {0} is untouched.', [
                  job.from.kind === 'remote'
                    ? job.from.hostName || job.from.hostId || uiText('Cloud host')
                    : uiText('This device'),
                ])}
              </span>
            </span>
          )}
        </div>
      )}
    </>
  )
})
