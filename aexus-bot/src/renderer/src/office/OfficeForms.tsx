import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { employeeFolderSlug } from '../../../shared/directory-names'
import { assertEngineWorkspace } from '../../../shared/engines'
import { DEFAULT_AVATAR } from '../../../shared/office'
import type { CloudHost } from '../../../shared/remote'
import type { Engine, StoredSession } from '../../../shared/types'
import { api } from '../api'
import {
  hasVisibleFloatingMenu,
  hasVisibleModalDialog,
  isSurfaceNodeActive,
} from '../chat/useMessageSurfaceVisible'
import { EngineMark } from '../components/EngineMark'
import { useCatalog } from '../components/useCatalog'
import { translate as uiText, useI18n } from '../i18n'
import {
  resolveScopedPortalContainer,
  resolveScopedRoot,
  useHostRuntime,
} from '../runtime/hostContext'
import '../styles/creation-forms.css'
import '../styles/storage-migration.css'
import { OfficeAdvancedSection } from './OfficeAdvancedSection'
import { OfficeEmployeeCreateFields, type EmployeeFields } from './OfficeEmployeeCreateFields'
import { activeDialog, isEmbeddedKeyInScope } from './useDialogFocus'

export type { EmployeeFields }

const StorageMigrationModal = lazy(() =>
  import('../components/StorageMigrationModal').then((m) => ({ default: m.StorageMigrationModal })),
)

export function EmployeeForm({
  employee,
  template,
  onSave,
  onBound,
  appearanceInitiallyOpen: _appearanceInitiallyOpen = false,
  onDirtyChange,
  onSavingChange,
  onConfigure,
  onCancel,
  onMigrate,
  onClone,
  inert = false,
}: {
  inert?: boolean
  onCancel?: () => void
  onConfigure?: () => void
  onMigrate?: () => void
  onClone?: () => void
  appearanceInitiallyOpen?: boolean
  onDirtyChange?: (dirty: boolean) => void
  onSavingChange?: (saving: boolean) => void
  employee?: StoredSession
  template?: Partial<StoredSession>
  onSave: (fields: EmployeeFields) => Promise<boolean>
  onBound?: (card: StoredSession) => Promise<void> | void
}) {
  const { language } = useI18n()
  const host = useHostRuntime()
  const formRef = useRef<HTMLFormElement>(null)

  const [fields, setFields] = useState<EmployeeFields>({
    title: '',
    engine: template?.engine ?? 'codex',
    kind: 'worker',
    workspaceMode: 'local',
    avatar: template?.avatar ?? DEFAULT_AVATAR,
    accessory: template?.accessory ?? 'none',
    color: template?.color,
    role: template?.role ?? '',
    model: template?.model,
    effort: template?.effort,
    permissionMode: template?.permissionMode ?? 'bypassPermissions',
    thinking: template?.thinking,
    planMode: template?.planMode,
    fastMode: template?.fastMode,
    managementRole: 'employee',
    ...employee,
  })
  const [saving, setSaving] = useState(false)
  const editBaseline = useRef(fields)

  useEffect(() => {
    onSavingChange?.(saving)
    return () => onSavingChange?.(false)
  }, [saving, onSavingChange])

  const [workspaceLocation, setWorkspaceLocation] = useState<'local' | 'cloud'>(
    employee?.workspaceMode === 'cloud' || employee?.hostId || employee?.kind === 'cloud-native-worker'
      ? 'cloud'
      : 'local',
  )
  const cloudSelected = fields.kind === 'cloud-native-worker' || workspaceLocation === 'cloud'
  const [directoryMode, setDirectoryMode] = useState<'default' | 'bind'>(employee?.directoryMode ?? 'default')
  const [suggested, setSuggested] = useState('')
  const [unifiedRoot, setUnifiedRoot] = useState('')
  const [error, setError] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [engineCheck, setEngineCheck] = useState<{ state: 'idle' | 'checking' | 'ready' | 'error'; message: string }>({
    state: 'idle',
    message: '',
  })
  const [migrateOpen, setMigrateOpen] = useState(false)
  const creationTouched = useRef(false)
  const submitActive = useRef(false)

  const { value: hosts } = useCatalog<CloudHost>(
    'host.list',
    cloudSelected || Boolean(employee?.hostId),
    (e) => e.channel === 'store:changed' || e.channel === 'hosts:changed',
  )
  const selectedHost = hosts.find((host) => host.id === (employee ? employee.hostId : fields.hostId))

  // The next Escape must see the current edit before it can dismiss the dialog.
  useLayoutEffect(() => {
    onDirtyChange?.(
      employee
        ? (['title', 'avatar', 'color', 'accessory', 'role'] as const).some(
            (key) => fields[key] !== editBaseline.current[key],
          )
        : creationTouched.current || !!fields.title.trim(),
    )
  }, [fields, workspaceLocation, directoryMode, employee, onDirtyChange])

  const report = (cause: unknown) =>
    setError(String((cause as Error).message || cause).replace(/^Error invoking remote method '[^']+': Error: /, ''))

  useEffect(() => {
    if (employee) return
    let active = true
    void api
      .call<{ workspacesRoot?: string }>('status')
      .then((info) => {
        if (active && info.workspacesRoot) setUnifiedRoot(info.workspacesRoot)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [employee])

  useEffect(() => {
    if (employee) return
    if (cloudSelected && !fields.hostId) {
      setSuggested('')
      return
    }
    let active = true
    void api
      .call<{ path: string }>('workspace.suggest', {
        title: fields.title.trim() || 'employee',
        entityKind: 'employee',
        ...(fields.folderName?.trim() ? { folderName: fields.folderName.trim() } : {}),
        ...(cloudSelected && fields.hostId
          ? {
              hostId: fields.hostId,
              ...(fields.remoteDir?.trim() ? { remoteDir: fields.remoteDir.trim() } : {}),
            }
          : {}),
        directoryMode,
        ...(directoryMode === 'bind' && fields.cwd?.trim() ? { path: fields.cwd.trim() } : {}),
      })
      .then((result) => {
        if (active) setSuggested(result.path)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [employee, cloudSelected, fields.hostId, fields.remoteDir, fields.title, fields.folderName, fields.cwd, directoryMode])

  useEffect(() => {
    setPickerOpen(false)
  }, [fields.hostId, workspaceLocation])

  useEffect(() => {
    if (!onCancel || inert || saving || pickerOpen || migrateOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return
      }
      if (host.visible === false) return
      const formEl = formRef.current
      if (!isSurfaceNodeActive(formEl)) return
      const scopeRoot = host.rootElement ?? resolveScopedRoot(formEl)
      const portalRoot =
        host.portalContainer ?? resolveScopedPortalContainer(formEl ?? scopeRoot)
      const hostDialog = formEl?.closest<HTMLElement>('[aria-modal="true"]') ?? null
      const allowBody = Boolean(hostDialog && activeDialog(formEl) === hostDialog)
      if (!isEmbeddedKeyInScope(event, scopeRoot, portalRoot, allowBody)) return
      if (hasVisibleModalDialog(hostDialog, formEl) || hasVisibleFloatingMenu(formEl)) return
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    onCancel,
    inert,
    saving,
    pickerOpen,
    migrateOpen,
    host.visible,
    host.rootElement,
    host.portalContainer,
  ])

  useEffect(() => {
    if (fields.kind !== 'cloud-native-worker' || (employee && fields.engine === employee.engine)) {
      setEngineCheck({ state: 'ready', message: '' })
      return
    }
    if (!fields.hostId) {
      setEngineCheck({ state: 'error', message: uiText('Choose a cloud host first') })
      return
    }
    try {
      assertEngineWorkspace(fields.engine, 'cloud', fields.kind)
    } catch (cause) {
      setEngineCheck({ state: 'error', message: (cause as Error).message })
      return
    }
    let active = true
    setEngineCheck({ state: 'checking', message: uiText('Checking cloud Coding Agent…') })
    void api
      .call<{ version: string; authentication: string }>('engine.remote-check', {
        hostId: fields.hostId,
        ...(fields.remoteDir?.trim() ? { directory: fields.remoteDir.trim() } : {}),
        engine: fields.engine,
      })
      .then((result) => {
        if (!active) return
        const authLabel =
          result.authentication === 'configured'
            ? uiText('Authenticated')
            : result.authentication === 'not-signed-in'
              ? uiText('Not signed in')
              : result.authentication === 'unknown'
                ? uiText('Unknown')
                : uiText(result.authentication)
        setEngineCheck({ state: 'ready', message: `${result.version} · ${uiText('Auth')} ${authLabel}` })
      })
      .catch((cause) => {
        if (active) setEngineCheck({ state: 'error', message: (cause as Error).message })
      })
    return () => {
      active = false
    }
  }, [fields.kind, fields.hostId, fields.remoteDir, fields.engine, employee?.engine, language])

  const patch = (next: Partial<EmployeeFields>) => {
    creationTouched.current = true
    setFields((prev) => ({ ...prev, ...next }))
  }

  const engineWorkspaceError = (engine: Engine) => {
    try {
      assertEngineWorkspace(
        engine,
        employee?.workspaceMode === 'work' ? 'work' : cloudSelected ? 'cloud' : 'build',
        fields.kind ?? 'worker',
      )
      return ''
    } catch (cause) {
      return (cause as Error).message
    }
  }

  const choose = async () => {
    try {
      const result = await api.call<{ path: string | null }>('workspace.choose', {
        path: fields.cwd || unifiedRoot || undefined,
      })
      if (result.path) {
        patch({ cwd: result.path })
        setDirectoryMode('bind')
        setError('')
      }
    } catch (e) {
      report(e)
    }
  }

  const defaultFolderPlaceholder = employeeFolderSlug(fields.title.trim() || 'employee')

  const nameField = (
    <label>
      {uiText('Employee name')}
      <input
        name="title"
        autoFocus={!employee}
        required
        value={fields.title}
        onChange={(e) => patch({ title: e.target.value })}
        placeholder={uiText('e.g. Codey')}
      />
      {employee && (
        <small className="name-lock-note">
          {uiText('Only changes the display name; the working folder keeps its original name')}
        </small>
      )}
    </label>
  )

  const formFields = (
    <>
      <div className="creation-identity">
        <div className="employee-preview">
          <EngineMark engine={fields.engine} size={44} />
        </div>
        {!employee && <div className="creation-identity-fields">{nameField}</div>}
      </div>
      {employee && nameField}
      {employee && (
        <label className="employee-role-field">
          {uiText('Role / Description')}
          <textarea
            name="role"
            rows={3}
            value={fields.role ?? ''}
            onChange={(e) => patch({ role: e.target.value })}
            placeholder={uiText('Describe this employee’s responsibilities or specialty…')}
          />
        </label>
      )}

      <OfficeEmployeeCreateFields
        employee={employee}
        fields={fields}
        saving={saving}
        cloudSelected={cloudSelected}
        directoryMode={directoryMode}
        defaultFolderPlaceholder={defaultFolderPlaceholder}
        suggested={suggested}
        unifiedRoot={unifiedRoot}
        pickerOpen={pickerOpen}
        selectedHost={selectedHost}
        onPatch={patch}
        onSetWorkspaceLocation={setWorkspaceLocation}
        onSetDirectoryMode={setDirectoryMode}
        onSetPickerOpen={setPickerOpen}
        onSetError={setError}
        onChooseLocalFolder={choose}
        onConfigure={onConfigure}
        onMigrate={onMigrate}
        onClone={onClone}
        onOpenMigrateModal={() => setMigrateOpen(true)}
        engineWorkspaceError={engineWorkspaceError}
      />

      <OfficeAdvancedSection
        employee={employee}
        fields={fields}
        engineCheck={engineCheck}
        engineWorkspaceError={engineWorkspaceError}
        onPatch={patch}
        onBound={onBound}
        onReportError={report}
        onClearError={() => setError('')}
      />

      {error && (
        <p className="employee-form-error" role="alert">
          {error}
        </p>
      )}
    </>
  )

  return (
    <form
      ref={formRef}
      inert={inert}
      onChangeCapture={() => {
        creationTouched.current = true
      }}
      className={'employee-form' + (!employee ? ' creation-form' : '')}
      onSubmit={async (e) => {
        e.preventDefault()
        if (submitActive.current) return
        if (!employee && cloudSelected && !fields.hostId) {
          setError(uiText('Choose a cloud host first'))
          return
        }
        submitActive.current = true
        setSaving(true)
        setError('')
        try {
          const payload: EmployeeFields = employee
            ? {
                title: fields.title,
                engine: fields.engine,
                avatar: fields.avatar,
                accessory: fields.accessory,
                color: fields.color,
                role: fields.role,
              }
            : {
                ...fields,
                managementRole: fields.managementRole ?? 'employee',
                accessMode: 'trusted',
                remote: undefined,
                workspaceMode: cloudSelected ? 'cloud' : 'local',
                ...(cloudSelected
                  ? {
                      hostId: fields.hostId,
                      ...(fields.remoteDir?.trim() ? { remoteDir: fields.remoteDir.trim() } : {}),
                    }
                  : { hostId: undefined, remoteDir: undefined }),
                directoryMode,
                folderName:
                  directoryMode === 'default' && fields.folderName?.trim()
                    ? fields.folderName.trim()
                    : undefined,
                cwd: directoryMode === 'default' ? undefined : fields.cwd?.trim(),
              }
          const saved = await onSave(payload)
          if (!saved) setError(uiText('Save did not complete; check your directory settings.'))
        } catch (cause) {
          report(cause)
        } finally {
          submitActive.current = false
          setSaving(false)
        }
      }}
    >
      {employee ? <div className="employee-edit-fields">{formFields}</div> : formFields}
      <div className="form-footer">
        {onCancel && (
          <button type="button" className="btn creation-cancel" onClick={onCancel} disabled={saving}>
            {uiText('Cancel')}
          </button>
        )}
        <button
          className="btn primary save-employee"
          disabled={
            saving ||
            !fields.title.trim() ||
            (!employee && !!engineWorkspaceError(fields.engine)) ||
            (!employee && cloudSelected && !fields.hostId) ||
            (!employee && directoryMode === 'bind' && !fields.cwd?.trim()) ||
            (fields.kind === 'cloud-native-worker' && engineCheck.state !== 'ready')
          }
        >
          {saving ? uiText('Saving…') : employee ? uiText('Save changes') : uiText('Create employee')}
        </button>
      </div>
      {employee && migrateOpen && (
        <Suspense fallback={null}>
          <StorageMigrationModal
            entityKind="employee"
            entityId={employee.id}
            entityName={employee.title}
            employee={employee}
            current={{
              kind: cloudSelected ? 'remote' : 'local',
              hostId: employee.hostId,
              hostName: selectedHost?.name ?? employee.nativeOrigin?.host ?? employee.remote?.host,
              os: selectedHost?.os ?? employee.nativeOrigin?.os,
              directory: employee.cwd,
              executionKind: employee.kind ?? 'worker',
            }}
            onClose={() => setMigrateOpen(false)}
            onMigrated={() => {
              setMigrateOpen(false)
              void onBound?.(employee)
            }}
          />
        </Suspense>
      )}
    </form>
  )
}
