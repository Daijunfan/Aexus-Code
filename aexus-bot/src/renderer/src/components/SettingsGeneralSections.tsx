import type { RefObject } from 'react'
import type { Preferences, PreferencesPatch, ShellTheme } from '../../../shared/preferences'
import type { CloudHost } from '../../../shared/remote'
import type { StoredSession } from '../../../shared/types'
import { translate as uiText } from '../i18n'
import { Icon } from './Icon'
import { SettingsAppearanceSection } from './settings/SettingsAppearanceSection'
import { SettingsHostsSection } from './settings/SettingsHostsSection'
import {
  EMPLOYEE_DEFAULTS,
  SettingsEmployeeDefaultsSection,
  SettingsLicenseSection,
  type EmployeeDefaults,
} from './settings/SettingsLicenseEmployeeSection'

export { EMPLOYEE_DEFAULTS, type EmployeeDefaults }
export type SettingsSectionId = 'appearance' | 'shared' | 'employee' | 'engines' | 'hosts' | 'license'

export function SettingsGeneralSections({
  language,
  activeSection,
  draft,
  employeePending,
  employeeSaving,
  employeeError,
  employeeSaved,
  enginesVisited,
  hostsVisited,
  cloudHosts,
  hostsLoading,
  activeEmployees,
  licenseText,
  bodyRef,
  employeeSectionRef,
  enginesSectionRef,
  hostsSectionRef,
  licenseSectionRef,
  onJumpToSection,
  onResetView,
  onResetShared,
  onSelectShellTheme,
  onAutoUpdate,
  onChangeEmployee,
  onDiscardEmployee,
  onSaveEmployee,
  onSetEnginesVisited,
  onSetHostsVisited,
  onOpenAddHost,
  onOpenHostAccess,
  onEditHost,
  onLoadCloudHosts,
  onBrowseHostInLibrary,
  onLoadLicense,
}: {
  language: string
  activeSection: SettingsSectionId
  draft: Preferences
  employeePending: boolean
  employeeSaving: boolean
  employeeError: string
  employeeSaved: boolean
  enginesVisited: boolean
  hostsVisited: boolean
  cloudHosts: CloudHost[]
  hostsLoading: boolean
  activeEmployees: StoredSession[]
  licenseText: string | null
  bodyRef: RefObject<HTMLDivElement | null>
  employeeSectionRef: RefObject<HTMLDetailsElement | null>
  enginesSectionRef: RefObject<HTMLDetailsElement | null>
  hostsSectionRef: RefObject<HTMLDetailsElement | null>
  licenseSectionRef: RefObject<HTMLDetailsElement | null>
  onJumpToSection: (sectionId: SettingsSectionId) => void
  onResetView: () => void
  onResetShared: () => void
  onSelectShellTheme: (theme: ShellTheme) => void
  onAutoUpdate: (patch: PreferencesPatch, debounceMs?: number) => void
  onChangeEmployee: (patch: Partial<EmployeeDefaults>) => void
  onDiscardEmployee: () => void
  onSaveEmployee: () => Promise<void>
  onSetEnginesVisited: (visited: boolean) => void
  onSetHostsVisited: (visited: boolean) => void
  onOpenAddHost: () => void
  onOpenHostAccess: (hostId?: string) => void
  onEditHost: (host: CloudHost) => void
  onLoadCloudHosts: () => Promise<void>
  onBrowseHostInLibrary: (hostId: string) => void
  onLoadLicense: () => void
}) {
  return (
    <div
      id="settings-general-panel"
      className="settings-workbench"
      role="tabpanel"
      aria-labelledby="settings-tab-general"
    >
      <aside className="settings-nav-rail" aria-label={uiText('Settings sections')}>
        <div className="settings-nav-group">
          <div className="settings-nav-group-title">{uiText('Appearance')}</div>
          <button
            type="button"
            className={`settings-nav-item${activeSection === 'appearance' ? ' is-active' : ''}`}
            data-settings-nav="appearance"
            onClick={() => onJumpToSection('appearance')}
          >
            <Icon name="color-mode" />
            <span>{language === 'zh-CN' ? '外观主题' : 'Appearance'}</span>
          </button>
        </div>

        <div className="settings-nav-group">
          <div className="settings-nav-group-title">{uiText('General')}</div>
          <button
            type="button"
            className={`settings-nav-item${activeSection === 'shared' ? ' is-active' : ''}`}
            data-settings-nav="shared"
            onClick={() => onJumpToSection('shared')}
          >
            <Icon name="sliders" />
            <span>{uiText('Shared settings')}</span>
          </button>
        </div>

        <div className="settings-nav-group">
          <div className="settings-nav-group-title">{uiText('System & compute')}</div>
          <button
            type="button"
            className={`settings-nav-item${activeSection === 'employee' ? ' is-active' : ''}`}
            data-settings-nav="employee"
            onClick={() => onJumpToSection('employee')}
          >
            <Icon name="folder-opened" />
            <span>{uiText('Employee defaults')}</span>
            {employeePending && <i className="settings-nav-dot" aria-hidden="true" />}
          </button>
          <button
            type="button"
            className={`settings-nav-item${activeSection === 'engines' ? ' is-active' : ''}`}
            data-settings-nav="engines"
            onClick={() => onJumpToSection('engines')}
          >
            <Icon name="terminal" />
            <span>{uiText('Coding agent engines')}</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item${activeSection === 'hosts' ? ' is-active' : ''}`}
            data-settings-nav="hosts"
            onClick={() => onJumpToSection('hosts')}
          >
            <Icon name="server" />
            <span>{uiText('Cloud Hosts')}</span>
            {cloudHosts.length > 0 && <small className="settings-nav-pill">{cloudHosts.length}</small>}
          </button>
        </div>

        <div className="settings-nav-group">
          <div className="settings-nav-group-title">{uiText('About')}</div>
          <button
            type="button"
            className={`settings-nav-item${activeSection === 'license' ? ' is-active' : ''}`}
            data-settings-nav="license"
            onClick={() => onJumpToSection('license')}
          >
            <Icon name="book" />
            <span>{uiText('Open-source license')}</span>
          </button>
        </div>
      </aside>

      <div ref={bodyRef} className="settings-scroll-body">
        <div className="settings-stage-inner">
          <SettingsAppearanceSection
            language={language}
            draft={draft}
            onResetView={onResetView}
            onResetShared={onResetShared}
            onSelectShellTheme={onSelectShellTheme}
            onAutoUpdate={onAutoUpdate}
          />
          <SettingsEmployeeDefaultsSection
            draft={draft}
            employeePending={employeePending}
            employeeSaving={employeeSaving}
            employeeError={employeeError}
            employeeSaved={employeeSaved}
            employeeSectionRef={employeeSectionRef}
            onChangeEmployee={onChangeEmployee}
            onDiscardEmployee={onDiscardEmployee}
            onSaveEmployee={onSaveEmployee}
          />
          <SettingsHostsSection
            language={language}
            enginesVisited={enginesVisited}
            hostsVisited={hostsVisited}
            cloudHosts={cloudHosts}
            hostsLoading={hostsLoading}
            activeEmployees={activeEmployees}
            enginesSectionRef={enginesSectionRef}
            hostsSectionRef={hostsSectionRef}
            onSetEnginesVisited={onSetEnginesVisited}
            onSetHostsVisited={onSetHostsVisited}
            onOpenAddHost={onOpenAddHost}
            onOpenHostAccess={onOpenHostAccess}
            onEditHost={onEditHost}
            onLoadCloudHosts={onLoadCloudHosts}
            onBrowseHostInLibrary={onBrowseHostInLibrary}
          />
          <SettingsLicenseSection
            licenseText={licenseText}
            licenseSectionRef={licenseSectionRef}
            onLoadLicense={onLoadLicense}
          />
        </div>
      </div>
    </div>
  )
}
