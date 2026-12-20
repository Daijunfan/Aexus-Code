import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { EmployeeHostInfo } from '../../../shared/employee-host'
import { ENGINE_DEFINITIONS } from '../../../shared/engines'
import { rolePolicy } from '../../../shared/roles'
import type { StoredSession } from '../../../shared/types'
import { interfaceLanguage, translate as t, useI18n } from '../i18n'
import { EmployeePortrait } from './EmployeePortrait'
import { EngineMark } from './EngineMark'
import { Icon } from './Icon'
import { MessageWorkspace } from './MessageWorkspace'
import { StorageHostBadge } from './StorageHostBadge'
import '../styles/runtime-settings.css'

export type RuntimeSettingRow = {
  id: string
  label: string
  hint?: string
  icon: string
  iconTone?: 'accent' | 'remote' | 'neutral'
  /** Allow wider right-side control (e.g. model selector) so names don't truncate. */
  growControl?: boolean
  /** Stack body beneath the header line (e.g. workspace path bar). */
  stacked?: boolean
  /** Optional `data-control` hook when the stacked container itself represents a control. */
  dataControl?: string
  control: ReactNode
  body?: ReactNode
}

export type RuntimeSettingGroup = {
  id: string
  label: string
  meta?: ReactNode
  rows: readonly (RuntimeSettingRow | false | null | undefined)[]
  note?: ReactNode
}

export type CopyPathButtonProps = {
  value: string
  className?: string
}

/** One-click clipboard copy button for workspace paths with transient check feedback. */
export function CopyPathButton({ value, className = '' }: CopyPathButtonProps) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(timerRef.current), [])

  const copy = async () => {
    if (!value) return
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard API may be unavailable in restricted contexts; path remains selectable via user-select:all.
    }
  }

  const label = copied ? (isZh ? '已复制路径' : 'Path copied') : isZh ? '复制路径' : 'Copy path'
  return (
    <button
      type="button"
      className={`runtime-path-copy${copied ? ' is-copied' : ''}${className ? ' ' + className : ''}`}
      aria-label={label}
      title={label}
      onClick={() => void copy()}
    >
      <Icon name={copied ? 'check' : 'copy'} />
    </button>
  )
}

export type MessageSessionSettingsProps = {
  open: boolean
  title: string
  employee: StoredSession
  hostInfo: EmployeeHostInfo
  statusState: 'ready' | 'working' | 'offline'
  statusLabel: string
  groups: readonly (RuntimeSettingGroup | false | null | undefined)[]
  onClose: () => void
}

/**
 * High-density, declarative grouped inspector for 1:1 Bot conversation settings.
 * Surfaces execution host (Local vs Cloud Host name), engine, status, runtime options,
 * workspace path + migration, and private storage above the fold without card bloat.
 */
export function MessageSessionSettings({
  open,
  title,
  employee,
  hostInfo,
  statusState,
  statusLabel,
  groups,
  onClose,
}: MessageSessionSettingsProps) {
  useI18n()
  if (!open) return null

  const isZh = interfaceLanguage() === 'zh-CN'
  const engineDef = ENGINE_DEFINITIONS[employee.engine]
  const roleLabel = t(rolePolicy(employee.managementRole).label)
  const runtimeModeLabel = hostInfo.isCloud
    ? hostInfo.executionKind === 'worker'
      ? 'SSH Tunnel'
      : isZh
        ? '云端原生'
        : 'Cloud native'
    : isZh
      ? '本机运行'
      : 'Local runtime'
  const osLabel = hostInfo.isCloud && hostInfo.os ? hostInfo.os.toUpperCase() : undefined
  const visibleGroups = groups
    .filter((g): g is RuntimeSettingGroup => Boolean(g))
    .map((group) => ({
      ...group,
      activeRows: group.rows.filter((r): r is RuntimeSettingRow => Boolean(r)),
    }))
    .filter((group) => group.activeRows.length > 0 || Boolean(group.note))

  const headerBadge = (
    <StorageHostBadge
      location={hostInfo.location}
      hostId={hostInfo.hostId}
      hostName={hostInfo.hostName}
      hostAddress={hostInfo.hostAddress}
      os={hostInfo.os}
      distribution={hostInfo.distribution}
      executionKind={hostInfo.executionKind}
      path={hostInfo.directory || undefined}
      size="sm"
      showMode={hostInfo.isCloud}
    />
  )

  return (
    <MessageWorkspace
      className="message-runtime-settings"
      size="md"
      title={t('Conversation settings')}
      subtitle={`${title} · ${roleLabel}`}
      icon={<EmployeePortrait employeeId={employee.id} avatar={employee.avatar} color={employee.color} />}
      actions={headerBadge}
      onClose={onClose}
      closeLabel={t('Close conversation settings')}
    >
      <div
        className={`runtime-summary-strip${hostInfo.isCloud ? ' is-remote' : ' is-local'}`}
        data-runtime-summary="true"
        data-storage-location={hostInfo.location}
      >
        <span className="runtime-summary-meta">
          <span className="runtime-summary-chip">
            <EngineMark engine={employee.engine} size={13} />
            <span>{engineDef.label}</span>
          </span>
          <span className="runtime-summary-sep" aria-hidden="true">
            ·
          </span>
          <span className="runtime-summary-chip is-muted">
            <Icon name={hostInfo.isCloud ? 'server' : 'device-desktop'} />
            <span>
              {hostInfo.isCloud && hostInfo.hostName
                ? `${hostInfo.hostName} · ${runtimeModeLabel}`
                : runtimeModeLabel}
              {osLabel ? ` (${osLabel})` : ''}
            </span>
          </span>
        </span>
        <span className="runtime-summary-status" data-state={statusState}>
          <i aria-hidden="true" />
          <span>{statusLabel}</span>
        </span>
      </div>

      <div className="runtime-sections">
        {visibleGroups.map((group) => (
          <section className="runtime-group" key={group.id} data-runtime-group={group.id}>
            <header className="runtime-group-label">
              <span>{group.label}</span>
              {group.meta}
            </header>
            <div className="runtime-group-card">
              {group.activeRows.map((row) =>
                row.stacked ? (
                  <div
                    className="runtime-row is-stacked"
                    key={row.id}
                    data-runtime-row={row.id}
                    data-control={row.dataControl}
                  >
                    <div className="runtime-row-head">
                      <span className="runtime-row-label">
                        <span className={`runtime-row-icon${row.iconTone && row.iconTone !== 'accent' ? ' is-' + row.iconTone : ''}`}>
                          <Icon name={row.icon} />
                        </span>
                        <span className="runtime-row-text">
                          <strong>{row.label}</strong>
                          {row.hint && <small>{row.hint}</small>}
                        </span>
                      </span>
                      <div className="runtime-row-control">{row.control}</div>
                    </div>
                    {row.body}
                  </div>
                ) : (
                  <div className="runtime-row" key={row.id} data-runtime-row={row.id}>
                    <span className="runtime-row-label">
                      <span className={`runtime-row-icon${row.iconTone && row.iconTone !== 'accent' ? ' is-' + row.iconTone : ''}`}>
                        <Icon name={row.icon} />
                      </span>
                      <span className="runtime-row-text">
                        <strong>{row.label}</strong>
                        {row.hint && <small>{row.hint}</small>}
                      </span>
                    </span>
                    <div className={`runtime-row-control${row.growControl ? ' is-grow' : ''}`}>{row.control}</div>
                  </div>
                ),
              )}
              {group.note && <div className="runtime-note-inline">{group.note}</div>}
            </div>
          </section>
        ))}
      </div>
    </MessageWorkspace>
  )
}
