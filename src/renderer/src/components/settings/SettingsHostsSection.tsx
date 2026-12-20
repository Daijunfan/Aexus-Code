import type { RefObject } from 'react'
import { resolveEmployeeHost } from '../../../../shared/employee-host'
import type { CloudHost } from '../../../../shared/remote'
import type { StoredSession } from '../../../../shared/types'
import { translate as uiText } from '../../i18n'
import { EngineSettings } from '../EngineSettings'
import { Icon } from '../Icon'

export function SettingsHostsSection({
  language,
  enginesVisited,
  hostsVisited,
  cloudHosts,
  hostsLoading,
  activeEmployees,
  enginesSectionRef,
  hostsSectionRef,
  onSetEnginesVisited,
  onSetHostsVisited,
  onOpenAddHost,
  onOpenHostAccess,
  onEditHost,
  onLoadCloudHosts,
  onBrowseHostInLibrary,
}: {
  language: string
  enginesVisited: boolean
  hostsVisited: boolean
  cloudHosts: CloudHost[]
  hostsLoading: boolean
  activeEmployees: StoredSession[]
  enginesSectionRef: RefObject<HTMLDetailsElement | null>
  hostsSectionRef: RefObject<HTMLDetailsElement | null>
  onSetEnginesVisited: (visited: boolean) => void
  onSetHostsVisited: (visited: boolean) => void
  onOpenAddHost: () => void
  onOpenHostAccess: (hostId?: string) => void
  onEditHost: (host: CloudHost) => void
  onLoadCloudHosts: () => Promise<void>
  onBrowseHostInLibrary: (hostId: string) => void
}) {
  const localCount = activeEmployees.filter((c) => !resolveEmployeeHost(c, cloudHosts).isCloud).length
  const countByHostId = new Map<string, number>()
  for (const c of activeEmployees) {
    const info = resolveEmployeeHost(c, cloudHosts)
    if (info.isCloud && info.hostId) {
      countByHostId.set(info.hostId, (countByHostId.get(info.hostId) ?? 0) + 1)
    }
  }
  const isZhHosts = language === 'zh-CN'

  return (
    <>
      <details
        id="settings-engines"
        ref={enginesSectionRef}
        className="settings-disclosure settings-engines settings-card"
        onToggle={(event) => {
          if (event.currentTarget.open) onSetEnginesVisited(true)
        }}
      >
        <summary>
          <span className="settings-card-icon" aria-hidden="true">
            <Icon name="terminal" />
          </span>
          <span className="settings-disclosure-copy">
            <strong>{uiText('Coding agent engines')}</strong>
            <small>{uiText('Local CLI runtime health, authentication & providers')}</small>
          </span>
          <span className="settings-disclosure-chevron" aria-hidden="true">
            <Icon name="chevron-down" />
          </span>
        </summary>
        <div className="settings-disclosure-body">{enginesVisited && <EngineSettings />}</div>
      </details>

      <details
        id="settings-hosts"
        ref={hostsSectionRef}
        className="settings-disclosure settings-cloud-hosts settings-card"
        data-settings-cloud-hosts="true"
        onToggle={(event) => {
          if (event.currentTarget.open) onSetHostsVisited(true)
        }}
      >
        <summary>
          <span className="settings-card-icon" aria-hidden="true">
            <Icon name="server" />
          </span>
          <span className="settings-disclosure-copy">
            <strong>{uiText('Compute & Cloud Hosts')}</strong>
            <small>{uiText('Remote SSH/SFTP compute nodes & employee access')}</small>
          </span>
          {cloudHosts.length > 0 && <span className="settings-count-pill">{cloudHosts.length}</span>}
          <span className="settings-disclosure-chevron" aria-hidden="true">
            <Icon name="chevron-down" />
          </span>
        </summary>
        <div className="settings-disclosure-body">
          {hostsVisited && (
            <div className="settings-cloud-hosts-body">
              <p className="settings-help">
                {uiText(
                  'Manage remote SSH/SFTP compute hosts and agent permissions here. Remote bot workspace output folders remain browsable under Library → Workspaces.',
                )}
              </p>
              <div className="settings-hosts-toolbar">
                <button
                  type="button"
                  className="btn primary settings-primary-btn"
                  data-settings-add-host="true"
                  onClick={onOpenAddHost}
                >
                  <Icon name="add" />
                  <span>{uiText('Add Cloud Host')}</span>
                </button>
                <button
                  type="button"
                  className="settings-secondary-btn"
                  data-settings-host-access="true"
                  onClick={() => onOpenHostAccess()}
                >
                  <Icon name="shield" />
                  <span>{uiText('Host Permissions')}</span>
                </button>
                <button
                  type="button"
                  className="settings-secondary-btn"
                  disabled={hostsLoading}
                  onClick={() => void onLoadCloudHosts()}
                >
                  <Icon name="refresh" />
                  <span>{uiText(hostsLoading ? 'Refreshing…' : 'Refresh')}</span>
                </button>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                <span className="settings-host-emp-count">
                  <Icon name="device-desktop" />
                  <span>
                    {isZhHosts
                      ? `本机 · ${localCount} 名员工`
                      : `Local · ${localCount} ${localCount === 1 ? 'employee' : 'employees'}`}
                  </span>
                </span>
                <span
                  className={`settings-host-emp-count${activeEmployees.length - localCount > 0 ? ' has-workers' : ''}`}
                >
                  <Icon name="server" />
                  <span>
                    {isZhHosts
                      ? `云端 · ${activeEmployees.length - localCount} 名员工`
                      : `Cloud · ${activeEmployees.length - localCount} ${activeEmployees.length - localCount === 1 ? 'employee' : 'employees'}`}
                  </span>
                </span>
              </div>
              {hostsLoading && cloudHosts.length === 0 ? (
                <div className="settings-hosts-empty">{uiText('Loading cloud hosts…')}</div>
              ) : cloudHosts.length === 0 ? (
                <div className="settings-hosts-empty">
                  <Icon name="server" />
                  <span>{uiText('No cloud hosts configured yet.')}</span>
                </div>
              ) : (
                <ul className="settings-cloud-hosts-list">
                  {cloudHosts.map((host) => {
                    const empCount = countByHostId.get(host.id) ?? 0
                    return (
                      <li key={host.id} className="settings-cloud-host-row" data-settings-host-id={host.id}>
                        <span
                          className={`settings-host-dot${host.status?.connected ? ' is-connected' : ''}`}
                          aria-hidden="true"
                        />
                        <div className="settings-host-meta">
                          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            <span>{host.name}</span>
                            <span className={`settings-host-emp-count${empCount > 0 ? ' has-workers' : ''}`}>
                              {isZhHosts
                                ? `${empCount} 名员工`
                                : `${empCount} ${empCount === 1 ? 'employee' : 'employees'}`}
                            </span>
                          </strong>
                          <small>
                            {host.host}
                            {host.port && host.port !== 22 ? `:${host.port}` : ''} · {host.os}
                            {host.status?.connected ? ` · ${uiText('Connected')}` : ''}
                          </small>
                        </div>
                        <div className="settings-cloud-host-actions">
                          <button
                            type="button"
                            className="settings-secondary-btn"
                            data-browse-host-library={host.id}
                            onClick={() => onBrowseHostInLibrary(host.id)}
                          >
                            <Icon name="folder-opened" />
                            <span>{isZhHosts ? '资源库浏览' : 'Browse in Library'}</span>
                          </button>
                          <button
                            type="button"
                            className="settings-secondary-btn"
                            onClick={() => onOpenHostAccess(host.id)}
                          >
                            {uiText('Permissions')}
                          </button>
                          <button
                            type="button"
                            className="settings-secondary-btn"
                            onClick={() => onEditHost(host)}
                          >
                            {uiText('Configure')}
                          </button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      </details>
    </>
  )
}
