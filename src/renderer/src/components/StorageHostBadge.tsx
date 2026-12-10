import { memo, type ReactNode } from 'react'
import {
  formatHostLabel,
  isOpaqueHostId,
  resolveEmployeeHost,
  resolveStorageHost,
  type CloudHostLookup,
  type EmployeeHostLike,
  type StorageHostLike,
} from '../../../shared/employee-host'
import type { CloudHost } from '../../../shared/remote'
import type { EmployeeKind } from '../../../shared/types'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { TeamOSIcon } from '../office/TeamOSIcon'
import { Icon } from './Icon'
import '../styles/storage-migration.css'

export type StorageHostBadgeSize = 'xs' | 'sm' | 'md'

export type StorageHostBadgeProps = {
  location: 'local' | 'remote'
  hostName?: string
  hostId?: string
  hostAddress?: string
  os?: CloudHost['os']
  distribution?: string
  executionKind?: EmployeeKind
  path?: string
  compact?: boolean
  size?: StorageHostBadgeSize
  /** Explicitly show/hide the secondary `· Cloud` / `· 云端` qualifier suffix on remote pills. */
  showMode?: boolean
  className?: string
}

/** Compact, theme-aware pill displaying whether storage or execution lives on Local device or a Cloud Host. */
export const StorageHostBadge = memo(function StorageHostBadge({
  location,
  hostName,
  hostId,
  hostAddress,
  os,
  distribution,
  executionKind,
  path,
  compact = false,
  size,
  showMode,
  className = '',
}: StorageHostBadgeProps) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const remote = location === 'remote'
  const resolvedSize: StorageHostBadgeSize = size ?? (compact ? 'sm' : 'md')
  const localLabel = isZh ? '本机' : 'Local'
  const localTitle = isZh ? '本机（This device）' : 'Local (This device)'
  const cloudLabel = isZh ? '云端' : 'Cloud'
  const friendlyName =
    hostName?.trim() || (hostId && !isOpaqueHostId(hostId) ? hostId.trim() : undefined)
  const label = remote ? friendlyName || cloudLabel : localLabel
  const shouldShowMode =
    remote &&
    Boolean(friendlyName) &&
    (showMode ?? (!compact && resolvedSize === 'md' && Boolean(executionKind)))
  const executionHint = remote
    ? executionKind === 'worker'
      ? isZh
        ? 'SSH Tunnel'
        : 'SSH Tunnel'
      : executionKind === 'cloud-native-worker'
        ? isZh
          ? '云端原生'
          : 'Cloud native'
        : undefined
    : undefined
  const titleParts = [
    remote ? cloudLabel : localTitle,
    remote ? friendlyName : undefined,
    remote && hostAddress && hostAddress !== friendlyName ? hostAddress : undefined,
    executionHint,
    os ? os.toUpperCase() : undefined,
    path,
  ].filter(Boolean)

  const classes = [
    'storage-host-badge',
    remote ? 'is-remote' : 'is-local',
    compact || resolvedSize === 'sm' ? 'is-compact' : '',
    resolvedSize === 'xs' ? 'is-xs' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <span
      className={classes}
      data-storage-location={location}
      data-host-id={hostId}
      data-host-name={remote ? friendlyName : 'local'}
      title={titleParts.join(' · ')}
    >
      {remote && os ? (
        <TeamOSIcon os={os} distribution={distribution} />
      ) : (
        <Icon name={remote ? 'server' : 'device-desktop'} />
      )}
      <span className="storage-host-badge-label">{label}</span>
      {shouldShowMode && <em className="storage-host-badge-mode">· {cloudLabel}</em>}
    </span>
  )
})

export type EmployeeHostBadgeProps = {
  employee: EmployeeHostLike
  hosts?: CloudHostLookup
  fallbackHostName?: string | null
  compact?: boolean
  size?: StorageHostBadgeSize
  showMode?: boolean
  className?: string
}

/** Single-source-of-truth host pill for any employee (`StoredSession`). */
export const EmployeeHostBadge = memo(function EmployeeHostBadge({
  employee,
  hosts,
  fallbackHostName,
  compact,
  size,
  showMode,
  className,
}: EmployeeHostBadgeProps) {
  const info = resolveEmployeeHost(employee, hosts, fallbackHostName)
  return (
    <StorageHostBadge
      location={info.location}
      hostId={info.hostId}
      hostName={info.hostName}
      hostAddress={info.hostAddress}
      os={info.os}
      distribution={info.distribution}
      executionKind={info.executionKind}
      path={info.directory || undefined}
      compact={compact}
      size={size}
      showMode={showMode}
      className={className}
    />
  )
})

export type ConversationStorageBadgeProps = {
  storage?: StorageHostLike | null
  hosts?: CloudHostLookup
  fallbackDirectory?: string
  compact?: boolean
  size?: StorageHostBadgeSize
  showMode?: boolean
  className?: string
}

/** Single-source-of-truth host pill for group/channel shared storage. */
export const ConversationStorageBadge = memo(function ConversationStorageBadge({
  storage,
  hosts,
  fallbackDirectory,
  compact,
  size,
  showMode,
  className,
}: ConversationStorageBadgeProps) {
  const info = resolveStorageHost(storage, hosts, fallbackDirectory)
  return (
    <StorageHostBadge
      location={info.location}
      hostId={info.hostId}
      hostName={info.hostName}
      hostAddress={info.hostAddress}
      os={info.os}
      distribution={info.distribution}
      path={info.directory || undefined}
      compact={compact}
      size={size}
      showMode={showMode}
      className={className}
    />
  )
})

export { formatHostLabel }

export type StorageSummaryCardProps = {
  title?: string
  location: 'local' | 'remote'
  hostName?: string
  hostId?: string
  os?: CloudHost['os']
  distribution?: string
  executionKind?: EmployeeKind
  directory?: string
  meta?: ReactNode
  canMigrate?: boolean
  migrateDisabled?: boolean
  migrateDisabledReason?: string
  migrateLabel?: string
  onMigrate?: () => void
  className?: string
}

/** Unified read-only storage card with host pill, normalized path, footprint summary, and Migrate CTA. */
export const StorageSummaryCard = memo(function StorageSummaryCard({
  title,
  location,
  hostName,
  hostId,
  os,
  distribution,
  executionKind,
  directory,
  meta,
  canMigrate = true,
  migrateDisabled = false,
  migrateDisabledReason,
  migrateLabel,
  onMigrate,
  className = '',
}: StorageSummaryCardProps) {
  useI18n()
  return (
    <div className={`storage-summary-card${className ? ' ' + className : ''}`} data-storage-summary-card="true">
      <div className="storage-summary-head">
        <span className="storage-summary-title">
          <Icon name={location === 'remote' ? 'server' : 'folder-opened'} />
          <span>{title ?? uiText('Storage location')}</span>
        </span>
        <StorageHostBadge
          location={location}
          hostId={hostId}
          hostName={hostName}
          os={os}
          distribution={distribution}
          executionKind={executionKind}
          path={directory}
        />
      </div>
      {directory && (
        <code className="storage-summary-path" title={directory}>
          {directory}
        </code>
      )}
      {(meta || (canMigrate && onMigrate)) && (
        <div className="storage-summary-foot">
          <span className="storage-summary-meta">{meta}</span>
          {canMigrate && onMigrate && (
            <button
              type="button"
              className="storage-migrate-trigger"
              data-storage-migrate-trigger="true"
              disabled={migrateDisabled}
              title={
                migrateDisabled && migrateDisabledReason
                  ? migrateDisabledReason
                  : migrateLabel ?? uiText('Migrate storage…')
              }
              onClick={onMigrate}
            >
              <Icon name="arrow-swap" />
              <span>{migrateLabel ?? uiText('Migrate storage…')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
})
