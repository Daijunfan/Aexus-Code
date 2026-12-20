import type { RefObject } from 'react'
import { DEFAULT_PREFERENCES, type Preferences } from '../../../../shared/preferences'
import { translate as uiText } from '../../i18n'
import { AppSelect } from '../AppSelect'
import { Icon } from '../Icon'

export type EmployeeDefaults = Pick<Preferences, 'defaultPermissionMode' | 'employeeWorkspacesRoot'>

export const EMPLOYEE_DEFAULTS: EmployeeDefaults = {
  defaultPermissionMode: DEFAULT_PREFERENCES.defaultPermissionMode,
  employeeWorkspacesRoot: DEFAULT_PREFERENCES.employeeWorkspacesRoot,
}

export function SettingsEmployeeDefaultsSection({
  draft,
  employeePending,
  employeeSaving,
  employeeError,
  employeeSaved,
  employeeSectionRef,
  onChangeEmployee,
  onDiscardEmployee,
  onSaveEmployee,
}: {
  draft: Preferences
  employeePending: boolean
  employeeSaving: boolean
  employeeError: string
  employeeSaved: boolean
  employeeSectionRef: RefObject<HTMLDetailsElement | null>
  onChangeEmployee: (patch: Partial<EmployeeDefaults>) => void
  onDiscardEmployee: () => void
  onSaveEmployee: () => Promise<void>
}) {
  return (
    <details
      id="settings-employee"
      ref={employeeSectionRef}
      className="settings-disclosure settings-employee-defaults settings-card"
    >
      <summary>
        <span className="settings-card-icon" aria-hidden="true">
          <Icon name="folder-opened" />
        </span>
        <span className="settings-disclosure-copy">
          <strong>{uiText('Employee defaults')}</strong>
          <small>{uiText('Workspace root & default permissions for new employees')}</small>
        </span>
        {employeePending && <span className="settings-pending-pill">{uiText('Not applied')}</span>}
        <span className="settings-disclosure-chevron" aria-hidden="true">
          <Icon name="chevron-down" />
        </span>
      </summary>
      <div className="settings-disclosure-body">
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void onSaveEmployee()
          }}
        >
          <fieldset disabled={employeeSaving}>
            <div className="settings-form-grid">
              <label className="settings-field-block">
                <span>{uiText('Unified workspaces folder')}</span>
                <input
                  type="text"
                  aria-label={uiText('Unified workspaces folder')}
                  value={draft.employeeWorkspacesRoot}
                  placeholder="~/Aexus-bot-workspaces"
                  onChange={(event) => onChangeEmployee({ employeeWorkspacesRoot: event.target.value })}
                />
                <small>
                  {uiText(
                    'Leave empty to store all new local employee workspaces under ~/Aexus-bot-workspaces/<employee-name>.',
                  )}
                </small>
              </label>
              <label className="settings-field-block">
                <span>{uiText('Default permissions')}</span>
                <AppSelect
                  aria-label={uiText('Default permissions')}
                  value={draft.defaultPermissionMode}
                  onChange={(event) =>
                    onChangeEmployee({
                      defaultPermissionMode: event.target.value as Preferences['defaultPermissionMode'],
                    })
                  }
                >
                  <option value="default">{uiText('Ask · Approve when needed')}</option>
                  <option value="acceptEdits">{uiText('Workspace write · Allow workspace edits')}</option>
                  <option value="bypassPermissions">
                    {uiText('Full access · Trust the engine’s system account')}
                  </option>
                </AppSelect>
                <small>
                  {uiText(
                    'Full access keeps all capabilities but does not provide operating-system isolation. Existing employee permissions are not raised automatically.',
                  )}
                </small>
              </label>
            </div>
            <p className="settings-help">
              {uiText('Employee defaults require Apply. They affect newly created employees.')}{' '}
              {uiText('Model defaults come from the native Coding Agent configuration.')}
            </p>
            {employeeError && (
              <p className="settings-employee-error" role="alert">
                {uiText(employeeError)}
              </p>
            )}
            <div className="settings-employee-actions">
              <button
                type="button"
                className="settings-ghost-btn settings-reset"
                onClick={() => onChangeEmployee(EMPLOYEE_DEFAULTS)}
              >
                {uiText('Restore employee defaults')}
              </button>
              <div className="settings-employee-actions-right">
                {employeeSaved && !employeePending && (
                  <small className="settings-employee-saved" role="status">
                    <Icon name="check" />
                    {uiText('Employee defaults saved')}
                  </small>
                )}
                {employeePending && (
                  <button type="button" className="settings-secondary-btn" onClick={onDiscardEmployee}>
                    {uiText('Discard changes')}
                  </button>
                )}
                <button
                  type="submit"
                  className="btn primary settings-primary-btn"
                  disabled={employeeSaving || !employeePending}
                >
                  {uiText(employeeSaving ? 'Saving…' : 'Apply employee defaults')}
                </button>
              </div>
            </div>
          </fieldset>
        </form>
      </div>
    </details>
  )
}

export function SettingsLicenseSection({
  licenseText,
  licenseSectionRef,
  onLoadLicense,
}: {
  licenseText: string | null
  licenseSectionRef: RefObject<HTMLDetailsElement | null>
  onLoadLicense: () => void
}) {
  return (
    <details
      id="settings-license"
      ref={licenseSectionRef}
      className="settings-disclosure settings-license settings-card"
    >
      <summary>
        <span className="settings-card-icon" aria-hidden="true">
          <Icon name="book" />
        </span>
        <span className="settings-disclosure-copy">
          <strong>{uiText('Open-source license')}</strong>
          <small>{uiText('GNU GPL v3 · Third-party runtimes & asset notices')}</small>
        </span>
        <span className="settings-disclosure-chevron" aria-hidden="true">
          <Icon name="chevron-down" />
        </span>
      </summary>
      <div className="settings-disclosure-body">
        <p className="settings-help">
          {uiText(
            'Aexus Bot is distributed under GNU GPL v3, with modification and redistribution permitted under its terms and no warranty. Character assets and third-party components retain their own notices. Coding agent runtimes are installed separately under their own licenses.',
          )}
        </p>
        <details
          className="settings-license-raw"
          onToggle={(event) => {
            if (event.currentTarget.open) onLoadLicense()
          }}
        >
          <summary>{uiText('Read GNU GPL v3')}</summary>
          <pre>{licenseText ?? uiText('Loading…')}</pre>
        </details>
      </div>
    </details>
  )
}
