import { ENGINE_DEFINITIONS } from '../../../shared/engines'
import type { CloudHost } from '../../../shared/remote'
import { managementRoles, type ManagementRole } from '../../../shared/roles'
import {
  employeeReady,
  ENGINES,
  type EmployeeKind,
  type Engine,
  type StoredSession,
} from '../../../shared/types'
import { api } from '../api'
import { AppSelect } from '../components/AppSelect'
import { EngineMark } from '../components/EngineMark'
import { Icon } from '../components/Icon'
import { ModelSelect } from '../components/ModelSelect'
import { StorageHostBadge } from '../components/StorageHostBadge'
import { translate as uiText } from '../i18n'
import { EmployeeFolderPicker } from './EmployeeFolderPicker'
import { RemoteConnectionFields } from './RemoteConnectionFields'

export type EmployeeFields = Partial<StoredSession> & {
  title: string
  engine: Engine
  directoryMode?: 'default' | 'bind'
  folderName?: string
  hostId?: string
  remoteDir?: string
}

export function formatDisplayPath(raw: string): string {
  if (!raw) return ''
  const trimmed = raw.trim()
  if (trimmed.length <= 52 && !trimmed.startsWith('/private/var/folders/')) return trimmed
  const parts = trimmed.split('/').filter(Boolean)
  if (parts.length <= 3) return trimmed
  if (trimmed.startsWith('/private/var/folders/')) {
    return `…/${parts.slice(-2).join('/')}`
  }
  return `/${parts[0]}/…/${parts.slice(-2).join('/')}`
}

export function OfficeEmployeeCreateFields({
  employee,
  fields,
  saving,
  cloudSelected,
  directoryMode,
  defaultFolderPlaceholder,
  suggested,
  unifiedRoot,
  pickerOpen,
  selectedHost,
  onPatch,
  onSetWorkspaceLocation,
  onSetDirectoryMode,
  onSetPickerOpen,
  onSetError,
  onChooseLocalFolder,
  onConfigure,
  onMigrate,
  onClone,
  onOpenMigrateModal,
  engineWorkspaceError,
}: {
  employee?: StoredSession
  fields: EmployeeFields
  saving: boolean
  cloudSelected: boolean
  directoryMode: 'default' | 'bind'
  defaultFolderPlaceholder: string
  suggested: string
  unifiedRoot: string
  pickerOpen: boolean
  selectedHost?: CloudHost
  onPatch: (next: Partial<EmployeeFields>) => void
  onSetWorkspaceLocation: (loc: 'local' | 'cloud') => void
  onSetDirectoryMode: (mode: 'default' | 'bind') => void
  onSetPickerOpen: (open: boolean) => void
  onSetError: (err: string) => void
  onChooseLocalFolder: () => Promise<void>
  onConfigure?: () => void
  onMigrate?: () => void
  onClone?: () => void
  onOpenMigrateModal: () => void
  engineWorkspaceError: (engine: Engine) => string
}) {
  return (
    <>
      {!employee ? (
        <div className="form-row">
          <label>
            {uiText('Role')}
            <AppSelect
              name="managementRole"
              value={fields.managementRole ?? 'employee'}
              onChange={(event) => {
                const managementRole = event.target.value as ManagementRole
                onPatch({ managementRole })
              }}
            >
              {managementRoles().map((role) => (
                <option
                  key={role.value}
                  value={role.value}
                  disabled={role.requiresLocal && (cloudSelected || fields.kind === 'cloud-native-worker')}
                >
                  {uiText(role.label)}
                </option>
              ))}
            </AppSelect>
          </label>
          <label>
            {uiText('Execution location')}
            <AppSelect
              name="kind"
              value={fields.kind ?? 'worker'}
              onChange={(e) => {
                const kind = e.target.value as EmployeeKind
                if (kind === 'cloud-native-worker') onSetWorkspaceLocation('cloud')
                onPatch({
                  kind,
                  model: undefined,
                  cwd: '',
                  ...(kind === 'cloud-native-worker' && fields.managementRole === 'secretary'
                    ? { managementRole: 'employee' }
                    : {}),
                })
                onSetDirectoryMode('default')
              }}
            >
              <option value="worker">{uiText('Local engine')}</option>
              <option value="cloud-native-worker">{uiText('Cloud engine')}</option>
            </AppSelect>
          </label>
        </div>
      ) : null}

      <section className="creation-section creation-engine">
        <h3>
          {uiText('Coding engine')}
          <button
            type="button"
            className="creation-engine-settings"
            aria-label={uiText('Configure engines')}
            title={uiText('Configure engines')}
            onClick={() => (onConfigure ? onConfigure() : void api.call('view.open', { kind: 'settings' }))}
          >
            <Icon name="settings-gear" />
          </button>
        </h3>
        {employee ? (
          <div className="employee-engine-fixed">
            <EngineMark engine={employee.engine} size={22} />
            <span>
              {ENGINE_DEFINITIONS[employee.engine].label}
              <small>
                {uiText('The engine is fixed at creation. To change it, delete the employee and create a new one.')}
              </small>
            </span>
          </div>
        ) : (
          <div className="engine-choices" role="group" aria-label={uiText('Coding engine')}>
            {ENGINES.map(({ value: engine }) => (
              <button
                type="button"
                key={engine}
                aria-label={ENGINE_DEFINITIONS[engine].label}
                data-engine={engine}
                aria-pressed={engine === fields.engine}
                disabled={!!engineWorkspaceError(engine)}
                title={engineWorkspaceError(engine) || undefined}
                className={engine === fields.engine ? 'selected' : ''}
                onClick={() =>
                  onPatch({
                    engine,
                    model: undefined,
                    thinking: false,
                    effort: undefined,
                    planMode: ENGINE_DEFINITIONS[engine].capabilities.plan ? fields.planMode : false,
                    fastMode: false,
                  })
                }
              >
                <EngineMark engine={engine} size={22} />
                <span>{ENGINE_DEFINITIONS[engine].label}</span>
              </button>
            ))}
          </div>
        )}
        {!employee && (
          <ModelSelect
            engine={fields.engine}
            kind={fields.kind}
            hostId={fields.kind === 'cloud-native-worker' ? fields.hostId : undefined}
            value={fields.model}
            onChange={(model) => onPatch({ model: model || undefined })}
          />
        )}
      </section>

      <section className="creation-section creation-workspace">
        <h3>
          <Icon name={cloudSelected ? 'server' : 'folder-opened'} />
          {uiText('Employee workspace')}
        </h3>
        {employee ? (
          <div className="workspace-contract">
            <div className="storage-summary-head">
              <StorageHostBadge
                location={cloudSelected ? 'remote' : 'local'}
                hostId={employee.hostId}
                hostName={selectedHost?.name ?? employee.nativeOrigin?.host ?? employee.remote?.host}
                os={selectedHost?.os ?? employee.nativeOrigin?.os}
                distribution={selectedHost?.distribution}
                executionKind={employee.kind ?? 'worker'}
                path={employee.cwd}
              />
              <div className="storage-summary-actions">
                <button
                  type="button"
                  className="storage-migrate-trigger"
                  data-employee-form-migrate="true"
                  disabled={saving || !employeeReady(employee)}
                  onClick={() => (onMigrate ? onMigrate() : onOpenMigrateModal())}
                >
                  <Icon name="arrow-swap" />
                  <span>{uiText('Migrate workspace…')}</span>
                </button>
                <button
                  type="button"
                  className="storage-migrate-trigger"
                  data-employee-form-clone="true"
                  disabled={saving || !employeeReady(employee)}
                  onClick={() =>
                    onClone ? onClone() : void api.call('view.open', { kind: 'clone', employee: employee.id })
                  }
                >
                  <Icon name="git-branch" />
                  <span>{uiText('Clone employee…')}</span>
                </button>
              </div>
            </div>
            <label style={{ marginTop: 8, marginBottom: 0 }}>
              {uiText('Current storage')}
              <code className="default-employee-path">{employee.cwd}</code>
            </label>
          </div>
        ) : (
          <div className="workspace-contract">
            <div className="directory-mode-options" role="group" aria-label={uiText('Workspace location')}>
              <button
                type="button"
                data-workspace-location="local"
                aria-pressed={!cloudSelected}
                disabled={fields.kind === 'cloud-native-worker'}
                className={!cloudSelected ? 'selected' : ''}
                onClick={() => {
                  onSetWorkspaceLocation('local')
                  onPatch({ hostId: undefined, remoteDir: undefined, cwd: '' })
                  onSetError('')
                }}
              >
                <Icon name="device-desktop" />
                {uiText('Local unified folder')}
              </button>
              <button
                type="button"
                data-workspace-location="cloud"
                aria-pressed={cloudSelected}
                className={cloudSelected ? 'selected' : ''}
                onClick={() => {
                  onSetWorkspaceLocation('cloud')
                  onPatch({ cwd: '' })
                  if (fields.managementRole === 'secretary') onPatch({ managementRole: 'employee' })
                  onSetError('')
                }}
              >
                <Icon name="server" />
                {uiText('Cloud host')}
              </button>
            </div>

            {!cloudSelected && unifiedRoot && (
              <div className="workspace-unified-root" title={unifiedRoot}>
                <small>{uiText('Unified workspaces root')}</small>
                <code title={unifiedRoot}>{formatDisplayPath(unifiedRoot)}</code>
              </div>
            )}

            {cloudSelected && (
              <RemoteConnectionFields
                directoryLabel={directoryMode === 'default' ? 'Remote parent folder' : 'Remote working folder'}
                value={{ mode: 'cloud', hostId: fields.hostId, directory: fields.remoteDir }}
                onChange={(next) => {
                  onPatch({
                    hostId: next.hostId,
                    remoteDir: next.directory,
                    ...(directoryMode === 'bind' ? { cwd: next.directory } : {}),
                  })
                  onSetError('')
                }}
              />
            )}

            <div className="directory-mode-options" role="group" aria-label={uiText('Employee directory mode')}>
              {(['default', 'bind'] as const).map((mode) => (
                <button
                  type="button"
                  key={mode}
                  data-directory-mode={mode}
                  aria-pressed={directoryMode === mode}
                  className={directoryMode === mode ? 'selected' : ''}
                  onClick={() => {
                    onSetDirectoryMode(mode)
                    onSetPickerOpen(mode === 'bind' && cloudSelected)
                    if (mode === 'bind') {
                      onPatch({ cwd: cloudSelected ? fields.remoteDir ?? '' : '' })
                      if (!cloudSelected) void onChooseLocalFolder()
                    }
                    onSetError('')
                  }}
                >
                  {mode === 'default'
                    ? uiText(cloudSelected ? 'Create employee subfolder' : 'Create automatically')
                    : uiText('Bind an existing folder')}
                </button>
              ))}
            </div>

            {directoryMode === 'default' ? (
              <>
                <label>
                  {uiText('Folder name (optional)')}
                  <input
                    name="folderName"
                    value={fields.folderName ?? ''}
                    placeholder={defaultFolderPlaceholder}
                    onChange={(e) => onPatch({ folderName: e.target.value })}
                  />
                </label>
                <label>
                  {uiText('Default working directory')}
                  <code
                    className="default-employee-path"
                    data-default-cwd
                    title={
                      suggested ||
                      (unifiedRoot
                        ? `${unifiedRoot}/${fields.folderName?.trim() || defaultFolderPlaceholder}`
                        : undefined)
                    }
                  >
                    {formatDisplayPath(
                      suggested ||
                        (unifiedRoot
                          ? `${unifiedRoot}/${fields.folderName?.trim() || defaultFolderPlaceholder}`
                          : ''),
                    ) || uiText('Choose a cloud host first')}
                  </code>
                </label>
              </>
            ) : (
              <>
                <label>
                  {uiText('Folder')}
                  <div className="folder-input">
                    <input
                      name="cwd"
                      required
                      readOnly={!cloudSelected}
                      value={fields.cwd ?? ''}
                      placeholder={uiText('Choose an existing folder')}
                      onChange={(e) => onPatch({ cwd: e.target.value })}
                    />
                    <button type="button" onClick={() => (cloudSelected ? onSetPickerOpen(true) : void onChooseLocalFolder())}>
                      {uiText('Browse')}
                    </button>
                  </div>
                </label>
                {pickerOpen && cloudSelected && fields.hostId && (
                  <EmployeeFolderPicker
                    hostId={fields.hostId}
                    initialPath={fields.remoteDir || selectedHost?.defaultDirectory}
                    windows={selectedHost?.os === 'windows'}
                    selected={fields.cwd ?? ''}
                    onSelect={(cwd) => {
                      onPatch({ cwd, remoteDir: cwd })
                      onSetError('')
                    }}
                    onClose={() => onSetPickerOpen(false)}
                  />
                )}
              </>
            )}
          </div>
        )}
      </section>
    </>
  )
}
