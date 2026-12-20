import { memo } from 'react'
import type {
  MigrationEntityKind,
  StorageLocationSummary,
  StorageMigrationPlan,
} from '../../../shared/storage-migration'
import type { StoredSession } from '../../../shared/types'
import { api } from '../api'
import { translate as uiText } from '../i18n'
import { Icon } from './Icon'
import { StorageHostBadge } from './StorageHostBadge'
import {
  StorageLocationPicker,
  type StorageLocationValidation,
  type StorageLocationValue,
} from './StorageLocationPicker'

export const StorageMigrationPlanStep = memo(function StorageMigrationPlanStep({
  entityKind,
  entityId,
  entityName,
  employee,
  resolvedCurrent,
  footprintLabel,
  planLoading,
  noCloudHosts,
  target,
  submitting,
  preserveContext,
  keepSource,
  isHeavy,
  plan,
  busyReason,
  sameAsCurrent,
  validation,
  planError,
  submitError,
  onSetTarget,
  onSetValidation,
  onSetPreserveContext,
  onSetKeepSource,
  onClearSubmitError,
  onClose,
}: {
  entityKind: MigrationEntityKind
  entityId: string
  entityName: string
  employee?: StoredSession
  resolvedCurrent: StorageLocationSummary
  footprintLabel?: string
  planLoading: boolean
  noCloudHosts: boolean
  target: StorageLocationValue
  submitting: boolean
  preserveContext: boolean
  keepSource: boolean
  isHeavy: boolean
  plan: StorageMigrationPlan | null
  busyReason?: string
  sameAsCurrent: boolean
  validation: StorageLocationValidation
  planError: string
  submitError: string
  onSetTarget: (updater: StorageLocationValue | ((prev: StorageLocationValue) => StorageLocationValue)) => void
  onSetValidation: (validation: StorageLocationValidation) => void
  onSetPreserveContext: (checked: boolean) => void
  onSetKeepSource: (checked: boolean) => void
  onClearSubmitError: () => void
  onClose: () => void
}) {
  return (
    <>
      <section className="storage-migration-source" aria-label={uiText('Current storage')}>
        <div className="storage-migration-source-head">
          <span className="storage-migration-eyebrow">{uiText('Current storage')}</span>
          {footprintLabel && (
            <span className="storage-migration-stats" data-migration-footprint="true">
              <Icon name={planLoading ? 'loading' : 'package'} />
              <span>{footprintLabel}</span>
            </span>
          )}
        </div>
        <div className="storage-migration-source-row">
          <strong>{entityName}</strong>
          <StorageHostBadge
            location={resolvedCurrent.kind}
            hostName={resolvedCurrent.hostName}
            hostId={resolvedCurrent.hostId}
            os={resolvedCurrent.os}
            executionKind={resolvedCurrent.executionKind}
            path={resolvedCurrent.directory}
          />
        </div>
        {resolvedCurrent.directory && (
          <code className="storage-summary-path" title={resolvedCurrent.directory}>
            {resolvedCurrent.directory}
          </code>
        )}
      </section>

      {noCloudHosts ? (
        <section className="storage-summary-card storage-migration-empty-hosts" aria-label={uiText('Target storage')}>
          <div className="directory-mode-options" role="group" aria-label={uiText('Target storage')}>
            <button
              type="button"
              aria-pressed={false}
              onClick={() => {
                onSetTarget((prev) => ({ ...prev, location: 'local', hostId: undefined, directory: undefined }))
                onClearSubmitError()
              }}
            >
              <Icon name="device-desktop" />
              {uiText('This device')}
            </button>
            <button type="button" aria-pressed={true} className="selected">
              <Icon name="server" />
              {uiText('Cloud host')}
            </button>
          </div>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              gap: 8,
              padding: '8px 4px 4px',
            }}
          >
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
              <Icon name="server" />
              {uiText('No cloud hosts configured yet')}
            </strong>
            <p style={{ margin: 0, fontSize: 12, color: 'var(--fg-dim)', lineHeight: 1.55 }}>
              {uiText(
                'Add a cloud host in Library to migrate workspaces to a remote server, or switch target storage to this device.',
              )}
            </p>
            <button
              type="button"
              className="btn primary"
              style={{ marginTop: 4 }}
              onClick={() => {
                onClose()
                void api.call('view.open', { kind: 'settings', settings: 'library', librarySection: 'hosts' })
              }}
            >
              <Icon name="add" />
              <span>{uiText('Add Cloud Host')}</span>
            </button>
          </div>
        </section>
      ) : (
        <StorageLocationPicker
          entityKind={entityKind}
          entityId={entityId}
          entityName={entityName}
          value={target}
          onChange={(next) => {
            onSetTarget(next)
            onClearSubmitError()
          }}
          engine={employee?.engine}
          managementRole={employee?.managementRole}
          disabled={submitting}
          onValidationChange={onSetValidation}
        />
      )}

      <div className="storage-migration-options">
        {entityKind === 'employee' && (
          <label className="storage-migration-checkbox">
            <input
              type="checkbox"
              checked={preserveContext}
              disabled={submitting}
              onChange={(event) => onSetPreserveContext(event.target.checked)}
            />
            <span>
              <strong>{uiText('Carry over conversation memory (Portable Context)')}</strong>
              <small>
                {uiText('Packages recent conversation context for seamless Turn-1 handoff on the target host.')}
              </small>
            </span>
          </label>
        )}
        <label className="storage-migration-checkbox">
          <input
            type="checkbox"
            checked={keepSource}
            disabled={submitting}
            onChange={(event) => onSetKeepSource(event.target.checked)}
          />
          <span>
            <strong>{uiText('Keep a backup copy in the old folder')}</strong>
            <small>
              {uiText(
                'When unchecked, verified old files are reclaimed automatically after the atomic switch completes.',
              )}
            </small>
          </span>
        </label>
      </div>

      <div className={`storage-migration-notice${isHeavy ? ' is-heavy' : ''}`} role="note">
        {isHeavy && (
          <div className="storage-migration-notice-row is-warn">
            <Icon name="clock" />
            <div>
              <strong>{uiText('Migration notice')}</strong>
              <p>
                {uiText(
                  'Large cross-host migrations may take several minutes. Keep Aexus Bot running until the transfer finishes.',
                )}
              </p>
            </div>
          </div>
        )}
        <div className="storage-migration-notice-row is-safe">
          <Icon name="shield" />
          <div>
            <strong>{uiText('Safe atomic switch')}</strong>
            <p>
              {uiText(
                'Preserves ID, schedules, memberships and history. Atomic switch with automatic rollback on failure.',
              )}
            </p>
          </div>
        </div>
        {plan?.warning && (
          <div className="storage-migration-notice-row is-warn">
            <Icon name="warning" />
            <div>
              <p>{uiText(plan.warning)}</p>
            </div>
          </div>
        )}
      </div>

      {busyReason && (
        <p className="storage-picker-note is-warning" role="alert">
          <Icon name="warning" />
          <span>{uiText(busyReason)}</span>
        </p>
      )}
      {sameAsCurrent && validation.valid && (
        <p className="storage-picker-note is-warning" role="status">
          <Icon name="info" />
          <span>{uiText('Target host and folder are identical to current storage.')}</span>
        </p>
      )}
      {!noCloudHosts && (planError || submitError) && (
        <p className="storage-picker-note is-error" role="alert">
          <Icon name="warning" />
          <span>{uiText(submitError || planError)}</span>
        </p>
      )}
    </>
  )
})
