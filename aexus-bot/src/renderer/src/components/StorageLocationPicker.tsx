import { useCallback, useEffect, useMemo, useState } from 'react'
import { employeeFolderSlug, normalizeFolderSlug } from '../../../shared/directory-names'
import { ENGINE_DEFINITIONS, assertEngineWorkspace, isNativeAcp } from '../../../shared/engines'
import type { CloudHost } from '../../../shared/remote'
import type { ManagementRole } from '../../../shared/roles'
import type { MigrationEntityKind } from '../../../shared/storage-migration'
import type { EmployeeKind, Engine } from '../../../shared/types'
import { api } from '../api'
import { translate as uiText, useI18n } from '../i18n'
import { EmployeeFolderPicker } from '../office/EmployeeFolderPicker'
import { RemoteConnectionFields } from '../office/RemoteConnectionFields'
import { Icon } from './Icon'
import { useCatalog } from './useCatalog'
import '../styles/storage-migration.css'

export type StorageLocationValue = {
  location: 'local' | 'remote'
  hostId?: string
  /** Parent directory (when mode === 'create') or bound folder (when mode === 'bind'). */
  directory?: string
  /** 'auto' uses canonical English slug; 'custom' uses explicit folderName; 'bind' uses an existing directory. */
  folderMode: 'auto' | 'custom' | 'bind'
  folderName?: string
  /** Employee execution mode when targeting a cloud host. */
  executionKind?: EmployeeKind
}

export type StorageLocationValidation = {
  valid: boolean
  previewPath: string
  slug: string
  error: string
  engineCheckState: 'idle' | 'checking' | 'ready' | 'error'
  engineCheckMessage: string
  selectedHost?: CloudHost
}

const containerSubdirFor = (kind: MigrationEntityKind): string =>
  kind === 'group' ? 'groups' : kind === 'bot-channel' ? 'bot-channels' : kind === 'channel' ? 'channels' : ''

export function defaultEntitySlug(entityName: string, entityKind: MigrationEntityKind): string {
  const trimmed = entityName.trim()
  if (entityKind === 'employee') return employeeFolderSlug(trimmed || 'employee')
  const fallback = entityKind === 'group' ? 'group' : entityKind === 'bot-channel' ? 'channel' : 'channel'
  return normalizeFolderSlug(trimmed || fallback, fallback, 64)
}

function normalizeDirPath(value?: string): string {
  return (value ?? '').trim().replace(/[\\/]+$/, '')
}

function joinPath(base: string, segments: string[], windows: boolean): string {
  const sep = windows ? '\\' : '/'
  const cleanBase = base.replace(/[\\/]+$/, '')
  const cleanParts = segments.map((s) => s.replace(/^[\\/]+|[\\/]+$/g, '')).filter(Boolean)
  return [cleanBase, ...cleanParts].filter(Boolean).join(sep)
}

export function StorageLocationPicker({
  entityKind,
  entityId,
  entityName,
  value,
  onChange,
  engine,
  managementRole,
  disabled = false,
  borderless = false,
  showLabel = true,
  onValidationChange,
}: {
  entityKind: MigrationEntityKind
  entityId?: string
  entityName: string
  value: StorageLocationValue
  onChange: (next: StorageLocationValue) => void
  engine?: Engine
  managementRole?: ManagementRole
  disabled?: boolean
  borderless?: boolean
  showLabel?: boolean
  onValidationChange?: (state: StorageLocationValidation) => void
}) {
  const { language } = useI18n()

  const { value: hosts } = useCatalog<CloudHost>(
    'host.list',
    true,
    (event) => event.channel === 'store:changed' || event.channel === 'hosts:changed',
  )

  const [unifiedRoot, setUnifiedRoot] = useState('')
  const [suggestedPath, setSuggestedPath] = useState('')
  const [browseError, setBrowseError] = useState('')
  const [cloudPickerOpen, setCloudPickerOpen] = useState(false)
  const [engineCheck, setEngineCheck] = useState<{ state: 'idle' | 'checking' | 'ready' | 'error'; message: string }>({
    state: 'ready',
    message: '',
  })

  const isEmployee = entityKind === 'employee'
  const isSecretary = isEmployee && managementRole === 'secretary'
  const isRemote = value.location === 'remote' && !isSecretary
  const selectedHost = useMemo(() => hosts.find((h) => h.id === value.hostId), [hosts, value.hostId])
  const effectiveExecutionKind: EmployeeKind = isEmployee && isRemote ? (value.executionKind ?? 'cloud-native-worker') : 'worker'

  // Fetch local workspaces root for clean fallback previews.
  useEffect(() => {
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
  }, [])

  // Pre-select first registered cloud host when user switches to Cloud and no hostId is chosen yet.
  useEffect(() => {
    if (!isRemote || value.hostId || !hosts.length) return
    const first = hosts[0]
    if (first) {
      onChange({
        ...value,
        hostId: first.id,
        directory: value.directory || first.defaultDirectory,
      })
    }
  }, [isRemote, value.hostId, hosts])

  // Close remote folder browser when switching location/host.
  useEffect(() => {
    setCloudPickerOpen(false)
    setBrowseError('')
  }, [value.location, value.hostId])

  const computedSlug = useMemo(() => defaultEntitySlug(entityName, entityKind), [entityName, entityKind])
  const effectiveFolderName = value.folderMode === 'custom' ? (value.folderName ?? '').trim() : ''
  const isCustomRemoteParent =
    isRemote &&
    Boolean(value.directory?.trim()) &&
    (!selectedHost?.defaultDirectory || normalizeDirPath(value.directory) !== normalizeDirPath(selectedHost.defaultDirectory))

  // Ask Core for collision-safe live path suggestion.
  useEffect(() => {
    if (isRemote && !value.hostId) {
      setSuggestedPath('')
      return
    }
    if (value.folderMode === 'bind') {
      setSuggestedPath(value.directory?.trim() ?? '')
      return
    }
    let active = true
    void api
      .call<{ path: string }>('workspace.suggest', {
        title: entityName.trim() || entityKind,
        entityKind,
        ...(entityId ? { entityId } : {}),
        ...(effectiveFolderName ? { folderName: effectiveFolderName } : {}),
        ...(isRemote && value.hostId
          ? {
              hostId: value.hostId,
              ...(isCustomRemoteParent ? { remoteDir: value.directory!.trim() } : {}),
            }
          : !isEmployee && value.directory?.trim()
            ? { path: value.directory.trim() }
            : {}),
        directoryMode: 'default',
      })
      .then((result) => {
        if (active && result?.path) setSuggestedPath(result.path)
      })
      .catch(() => {
        if (active) setSuggestedPath('')
      })
    return () => {
      active = false
    }
  }, [entityName, entityKind, entityId, effectiveFolderName, isRemote, isEmployee, isCustomRemoteParent, value.hostId, value.directory, value.folderMode])

  // Engine compatibility check for employees moving to/using Cloud Hosts.
  const engineCompatibilityError = useMemo(() => {
    if (!isEmployee || !engine) return ''
    if (isSecretary && value.location === 'remote') {
      return uiText('Secretaries must run on the Local (Core host).')
    }
    if (!isRemote) return ''
    const label = ENGINE_DEFINITIONS[engine].label
    if (isNativeAcp(engine)) {
      return uiText('{0} currently requires a Local (Core host) workspace.', [label])
    }
    if (effectiveExecutionKind === 'cloud-native-worker' && engine !== 'codex' && engine !== 'claude') {
      return uiText('{0} supports Tunnel mode on cloud hosts; switch to Local engine + Cloud folder (Tunnel).', [label])
    }
    try {
      assertEngineWorkspace(engine, 'cloud', effectiveExecutionKind)
      return ''
    } catch (cause) {
      return (cause as Error).message
    }
  }, [isEmployee, engine, isSecretary, value.location, isRemote, effectiveExecutionKind])

  // Live remote coding agent readiness probe when targeting cloud-native-worker.
  useEffect(() => {
    if (!isEmployee || !engine || !isRemote || effectiveExecutionKind !== 'cloud-native-worker') {
      setEngineCheck({ state: 'ready', message: '' })
      return
    }
    if (!value.hostId) {
      setEngineCheck({ state: 'error', message: uiText('Choose a cloud host first') })
      return
    }
    if (engineCompatibilityError) {
      setEngineCheck({ state: 'error', message: engineCompatibilityError })
      return
    }
    let active = true
    setEngineCheck({ state: 'checking', message: uiText('Checking cloud Coding Agent…') })
    void api
      .call<{ version: string; authentication: string }>('engine.remote-check', {
        hostId: value.hostId,
        ...(value.directory?.trim() ? { directory: value.directory.trim() } : {}),
        engine,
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
  }, [isEmployee, engine, isRemote, effectiveExecutionKind, value.hostId, value.directory, engineCompatibilityError, language])

  const isWindowsTarget = isRemote ? selectedHost?.os === 'windows' : api.platform === 'windows'
  const fallbackPreview = useMemo(() => {
    if (value.folderMode === 'bind') return value.directory?.trim() ?? ''
    const folder = effectiveFolderName || computedSlug
    const subdir = containerSubdirFor(entityKind)
    const baseRoot = isRemote
      ? value.directory?.trim() || selectedHost?.defaultDirectory || ''
      : (!isEmployee ? value.directory?.trim() : '') || unifiedRoot || ''
    if (!baseRoot) {
      return isRemote ? '' : joinPath(uiText('Default application storage'), [subdir, folder], isWindowsTarget)
    }
    // If user picked an explicit custom parent directory, join directly unless using the default root.
    const useSubdir =
      Boolean(subdir) &&
      (!value.directory?.trim() ||
        (isRemote &&
          Boolean(selectedHost?.defaultDirectory) &&
          normalizeDirPath(value.directory) === normalizeDirPath(selectedHost?.defaultDirectory)) ||
        (!isRemote && Boolean(unifiedRoot) && normalizeDirPath(value.directory) === normalizeDirPath(unifiedRoot)))
    return joinPath(baseRoot, useSubdir ? [subdir, folder] : [folder], isWindowsTarget)
  }, [value.folderMode, value.directory, effectiveFolderName, computedSlug, entityKind, isRemote, isEmployee, selectedHost?.defaultDirectory, unifiedRoot, isWindowsTarget])

  const previewPath = value.folderMode === 'bind' ? (value.directory?.trim() ?? '') : suggestedPath || fallbackPreview

  const validationError = useMemo(() => {
    if (isSecretary && value.location === 'remote') return uiText('Secretaries must run on the Local (Core host).')
    if (engineCompatibilityError) return engineCompatibilityError
    if (isRemote && !value.hostId) return uiText('Choose a cloud host first')
    if (value.folderMode === 'custom' && !effectiveFolderName) return uiText('Enter a folder name or switch to Auto English folder.')
    if (value.folderMode === 'bind' && !value.directory?.trim()) return uiText('Choose an existing folder')
    if (isEmployee && isRemote && effectiveExecutionKind === 'cloud-native-worker' && engineCheck.state === 'error') {
      return engineCheck.message
    }
    return ''
  }, [isSecretary, value.location, engineCompatibilityError, isRemote, value.hostId, value.folderMode, effectiveFolderName, value.directory, isEmployee, effectiveExecutionKind, engineCheck.state, engineCheck.message])

  const valid =
    !validationError &&
    !(isEmployee && isRemote && effectiveExecutionKind === 'cloud-native-worker' && engineCheck.state !== 'ready')

  useEffect(() => {
    onValidationChange?.({
      valid,
      previewPath,
      slug: effectiveFolderName || computedSlug,
      error: validationError,
      engineCheckState: engineCheck.state,
      engineCheckMessage: engineCheck.message,
      selectedHost,
    })
  }, [valid, previewPath, effectiveFolderName, computedSlug, validationError, engineCheck.state, engineCheck.message, selectedHost, onValidationChange])

  const chooseLocalDirectory = useCallback(async () => {
    setBrowseError('')
    try {
      const result = await api.call<{ path: string | null }>('workspace.choose', {
        path: value.directory || unifiedRoot || undefined,
      })
      if (result.path) {
        onChange({ ...value, directory: result.path })
      }
    } catch (cause) {
      setBrowseError((cause as Error).message)
    }
  }, [value, unifiedRoot, onChange])

  const switchLocation = (nextLocation: 'local' | 'remote') => {
    if (nextLocation === value.location || (nextLocation === 'remote' && isSecretary)) return
    setBrowseError('')
    if (nextLocation === 'local') {
      onChange({
        location: 'local',
        hostId: undefined,
        directory: undefined,
        folderMode: value.folderMode === 'bind' ? 'auto' : value.folderMode,
        folderName: value.folderName,
        executionKind: 'worker',
      })
    } else {
      const preferred = hosts[0]
      const defaultKind: EmployeeKind =
        isEmployee && engine && (engine === 'codex' || engine === 'claude') ? 'cloud-native-worker' : 'worker'
      onChange({
        location: 'remote',
        hostId: preferred?.id,
        directory: preferred?.defaultDirectory,
        folderMode: value.folderMode === 'bind' ? 'auto' : value.folderMode,
        folderName: value.folderName,
        executionKind: defaultKind,
      })
    }
  }

  return (
    <div className={`storage-location-picker${borderless ? ' is-borderless' : ''}`} data-storage-location-picker={entityKind}>
      {showLabel && <span className="storage-picker-label">{uiText('Target storage host')}</span>}
      <div className="storage-picker-segmented" role="group" aria-label={uiText('Storage location')}>
        <button
          type="button"
          data-storage-location-option="local"
          aria-pressed={!isRemote}
          disabled={disabled}
          onClick={() => switchLocation('local')}
        >
          <Icon name="device-desktop" />
          <span>{uiText('Local (Core host)')}</span>
        </button>
        <button
          type="button"
          data-storage-location-option="remote"
          aria-pressed={isRemote}
          disabled={disabled || isSecretary}
          title={isSecretary ? uiText('Secretaries must run on the Local (Core host).') : undefined}
          onClick={() => switchLocation('remote')}
        >
          <Icon name="server" />
          <span>{uiText('Cloud host')}</span>
        </button>
      </div>

      {isSecretary && (
        <p className="storage-picker-note" role="status">
          <Icon name="info" />
          <span>{uiText('Secretaries must run on the Local (Core host).')}</span>
        </p>
      )}

      {isRemote && (
        <RemoteConnectionFields
          directoryLabel={value.folderMode === 'bind' ? 'Remote working folder' : 'Remote parent folder'}
          value={{ mode: 'cloud', hostId: value.hostId, directory: value.directory }}
          onChange={(next) => {
            onChange({
              ...value,
              hostId: next.hostId,
              directory: next.directory,
            })
          }}
        />
      )}

      {isEmployee && isRemote && (
        <div>
          <span className="storage-picker-label">{uiText('Execution mode')}</span>
          <div className="storage-picker-segmented" role="group" aria-label={uiText('Execution mode')}>
            <button
              type="button"
              data-storage-execution-kind="cloud-native-worker"
              aria-pressed={effectiveExecutionKind === 'cloud-native-worker'}
              disabled={disabled || (engine ? engine !== 'codex' && engine !== 'claude' : false)}
              onClick={() => onChange({ ...value, executionKind: 'cloud-native-worker' })}
            >
              <Icon name="cloud" />
              <span>{uiText('Cloud engine (Native)')}</span>
            </button>
            <button
              type="button"
              data-storage-execution-kind="worker"
              aria-pressed={effectiveExecutionKind === 'worker'}
              disabled={disabled || (engine ? isNativeAcp(engine) : false)}
              onClick={() => onChange({ ...value, executionKind: 'worker' })}
            >
              <Icon name="plug" />
              <span>{uiText('Local engine + Cloud folder (Tunnel)')}</span>
            </button>
          </div>
          {effectiveExecutionKind === 'cloud-native-worker' && engineCheck.message && (
            <p
              className={`storage-picker-note ${engineCheck.state === 'error' ? 'is-error' : engineCheck.state === 'ready' ? 'is-ready' : ''}`}
              role="status"
              style={{ marginTop: 8 }}
            >
              <Icon name={engineCheck.state === 'checking' ? 'loading' : engineCheck.state === 'error' ? 'warning' : 'check'} />
              <span>{engineCheck.message}</span>
            </p>
          )}
        </div>
      )}

      <div>
        <span className="storage-picker-label">{uiText('Storage folder mode')}</span>
        <div className="storage-picker-segmented" role="group" aria-label={uiText('Storage folder mode')}>
          <button
            type="button"
            data-storage-folder-mode="auto"
            aria-pressed={value.folderMode === 'auto'}
            disabled={disabled}
            onClick={() => onChange({ ...value, folderMode: 'auto', folderName: '' })}
          >
            <span>{uiText('Auto English folder (Recommended)')}</span>
          </button>
          <button
            type="button"
            data-storage-folder-mode="custom"
            aria-pressed={value.folderMode === 'custom'}
            disabled={disabled}
            onClick={() => onChange({ ...value, folderMode: 'custom', folderName: value.folderName || computedSlug })}
          >
            <span>{uiText('Custom folder name')}</span>
          </button>
          <button
            type="button"
            data-storage-folder-mode="bind"
            aria-pressed={value.folderMode === 'bind'}
            disabled={disabled}
            onClick={() => {
              onChange({
                ...value,
                folderMode: 'bind',
                directory: isRemote ? value.directory || selectedHost?.defaultDirectory || '' : value.directory || '',
              })
              if (isRemote && value.hostId) setCloudPickerOpen(true)
            }}
          >
            <span>{uiText('Use an existing folder')}</span>
          </button>
        </div>
      </div>

      {!isRemote && !isEmployee && value.folderMode !== 'bind' && (
        <label className="storage-picker-field">
          <span>{uiText('Parent folder')}</span>
          <div className="storage-picker-folder-row">
            <input
              name="storage-parent-dir"
              disabled={disabled}
              value={value.directory ?? ''}
              placeholder={unifiedRoot || uiText('Default application storage')}
              onChange={(event) => onChange({ ...value, directory: event.target.value || undefined })}
            />
            <button type="button" disabled={disabled} onClick={() => void chooseLocalDirectory()}>
              {uiText('Browse')}
            </button>
          </div>
        </label>
      )}

      {value.folderMode === 'custom' && (
        <label className="storage-picker-field">
          <span>{uiText('Folder name')}</span>
          <input
            name="storage-custom-folder-name"
            disabled={disabled}
            maxLength={120}
            value={value.folderName ?? ''}
            placeholder={computedSlug}
            onChange={(event) => onChange({ ...value, folderName: event.target.value })}
          />
        </label>
      )}

      {value.folderMode === 'bind' && (
        <>
          <label className="storage-picker-field">
            <span>{uiText('Existing folder')}</span>
            <div className="storage-picker-folder-row">
              <input
                name="storage-bind-dir"
                disabled={disabled}
                required
                value={value.directory ?? ''}
                placeholder={uiText('Choose an existing folder')}
                onChange={(event) => onChange({ ...value, directory: event.target.value })}
              />
              <button
                type="button"
                disabled={disabled || (isRemote && !value.hostId)}
                onClick={() => (isRemote ? setCloudPickerOpen(true) : void chooseLocalDirectory())}
              >
                {uiText('Browse')}
              </button>
            </div>
          </label>
          {cloudPickerOpen && isRemote && value.hostId && (
            <EmployeeFolderPicker
              hostId={value.hostId}
              initialPath={value.directory || selectedHost?.defaultDirectory}
              windows={selectedHost?.os === 'windows'}
              selected={value.directory ?? ''}
              onSelect={(nextDir) => {
                onChange({ ...value, directory: nextDir })
              }}
              onClose={() => setCloudPickerOpen(false)}
            />
          )}
        </>
      )}

      <output className="storage-picker-preview" data-storage-path-preview="true" title={previewPath}>
        <div className="storage-picker-preview-head">
          <span>
            <Icon name={isRemote ? 'server' : 'folder'} />
            {uiText('Target folder preview')}
          </span>
          {value.folderMode === 'auto' && (
            <span className="storage-picker-slug-pill">{uiText('Auto English slug · no spaces')}</span>
          )}
        </div>
        <code>{previewPath || uiText(isRemote ? 'Choose a cloud host first' : 'Choose a storage folder')}</code>
      </output>

      {(engineCompatibilityError || browseError) && (
        <p className="storage-picker-note is-error" role="alert">
          <Icon name="warning" />
          <span>{engineCompatibilityError || browseError}</span>
        </p>
      )}
    </div>
  )
}
