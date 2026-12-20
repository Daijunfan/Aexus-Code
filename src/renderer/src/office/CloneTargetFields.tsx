import { memo } from 'react'
import { ENGINE_DEFINITIONS } from '../../../shared/engines'
import type { CloudHost } from '../../../shared/remote'
import { ENGINES, type EmployeeKind, type Engine, type StoredSession } from '../../../shared/types'
import { api } from '../api'
import { AppSelect } from '../components/AppSelect'
import { EngineMark } from '../components/EngineMark'
import { Icon } from '../components/Icon'
import { ModelSelect, type ModelCatalogSnapshot } from '../components/ModelSelect'
import { interfaceLanguage, translate as uiText } from '../i18n'
import { EmployeeFolderPicker } from './EmployeeFolderPicker'

const wording = (en: string, zh: string) => (interfaceLanguage() === 'zh-CN' ? zh : en)

export type CloneTier = 'native' | 'native-seeded' | 'portable'

export type CloneModeDescriptor = {
  tier: CloneTier
  label: string
  icon: string
}

export function formatCloudHostLabel(host: CloudHost): string {
  const name = host.name.trim()
  const addr = host.host?.trim() ?? ''
  if (addr && addr !== name) return `${name} · ${addr}`
  return name || addr || host.id
}

export function formatHostDisplayName(host?: CloudHost, fallbackHost?: string, fallbackId?: string): string {
  if (host) return formatCloudHostLabel(host)
  const h = fallbackHost?.trim()
  const id = fallbackId?.trim()
  if (h && id && h !== id) return h
  return h || id || uiText('Cloud Host')
}

function formatEffortLabel(level: string): string {
  switch (level) {
    case 'low':
      return uiText('Low')
    case 'medium':
      return uiText('Medium')
    case 'high':
      return uiText('High')
    case 'xhigh':
      return uiText('Extra high')
    case 'max':
      return uiText('Max')
    default:
      return uiText(level.charAt(0).toUpperCase() + level.slice(1))
  }
}

export const CloneTargetFields = memo(function CloneTargetFields({
  source,
  targetIsCloud,
  targetLocation,
  targetKind,
  effectiveTargetKind,
  targetHostId,
  targetRemoteDir,
  targetEngine,
  targetModel,
  targetEffort,
  targetThinking,
  efforts,
  directoryMode,
  folderName,
  cwd,
  defaultFolderPlaceholder,
  suggested,
  unifiedRoot,
  pickerOpen,
  hosts,
  hostsReady,
  hostsLoading,
  hostsError,
  selectedHost,
  engineCheck,
  cloneModeInfo,
  autoFallbackNote,
  previewEngineWarning,
  previewWarnings,
  currentEngineError,
  includeWorkspaceMemory,
  memoryFiles,
  canCopyWorkspaceFiles,
  copyWorkspaceFiles,
  engineErrorFor,
  onSwitchLocation,
  onSelectCloudHost,
  onRefreshHosts,
  onSwitchCloudKind,
  onSwitchEngine,
  onSetModelCatalog,
  onSetTargetModel,
  onSetTargetEffort,
  onToggleTargetThinking,
  onSelectDirectoryMode,
  onSetTargetRemoteDir,
  onSetPickerOpen,
  onSetFolderName,
  onSetCwd,
  onChooseLocalDirectory,
  onSetIncludeWorkspaceMemory,
  onSetCopyWorkspaceFiles,
}: {
  source: StoredSession
  targetIsCloud: boolean
  targetLocation: 'local' | 'cloud'
  targetKind: EmployeeKind
  effectiveTargetKind: EmployeeKind
  targetHostId?: string
  targetRemoteDir?: string
  targetEngine: Engine
  targetModel: string
  targetEffort: string
  targetThinking: boolean
  efforts: string[]
  directoryMode: 'default' | 'bind'
  folderName: string
  cwd: string
  defaultFolderPlaceholder: string
  suggested: string
  unifiedRoot: string
  pickerOpen: boolean
  hosts: CloudHost[]
  hostsReady: boolean
  hostsLoading: boolean
  hostsError: string
  selectedHost?: CloudHost
  engineCheck: { state: 'idle' | 'checking' | 'ready' | 'error'; message: string }
  cloneModeInfo: CloneModeDescriptor
  autoFallbackNote: string
  previewEngineWarning?: string
  previewWarnings?: string[]
  currentEngineError: string
  includeWorkspaceMemory: boolean
  memoryFiles: string[]
  canCopyWorkspaceFiles: boolean
  copyWorkspaceFiles: boolean
  engineErrorFor: (engine: Engine, location: 'local' | 'cloud', kind: EmployeeKind) => string
  onSwitchLocation: (loc: 'local' | 'cloud') => void
  onSelectCloudHost: (hostId: string) => void
  onRefreshHosts: () => void
  onSwitchCloudKind: (kind: EmployeeKind) => void
  onSwitchEngine: (engine: Engine) => void
  onSetModelCatalog: (snap: ModelCatalogSnapshot) => void
  onSetTargetModel: (model: string) => void
  onSetTargetEffort: (effort: string) => void
  onToggleTargetThinking: () => void
  onSelectDirectoryMode: (mode: 'default' | 'bind') => void
  onSetTargetRemoteDir: (dir: string) => void
  onSetPickerOpen: (updater: (open: boolean) => boolean) => void
  onSetFolderName: (name: string) => void
  onSetCwd: (cwd: string) => void
  onChooseLocalDirectory: () => void
  onSetIncludeWorkspaceMemory: (checked: boolean) => void
  onSetCopyWorkspaceFiles: (checked: boolean) => void
}) {
  return (
    <>
      <section className="creation-section clone-host-section">
        <h3>
          <Icon name={targetIsCloud ? 'server' : 'device-desktop'} />
          {uiText('Target execution host')}
        </h3>
        <div className="directory-mode-options" role="group" aria-label={uiText('Target execution host')}>
          <button
            type="button"
            data-clone-host-location="local"
            aria-pressed={!targetIsCloud}
            className={!targetIsCloud ? 'selected' : ''}
            onClick={() => onSwitchLocation('local')}
          >
            <Icon name="device-desktop" />
            {wording('This device', '本机')}
          </button>
          <button
            type="button"
            data-clone-host-location="cloud"
            aria-pressed={targetIsCloud}
            className={targetIsCloud ? 'selected' : ''}
            onClick={() => onSwitchLocation('cloud')}
          >
            <Icon name="server" />
            {wording('Cloud', '云端')}
          </button>
        </div>

        {targetIsCloud && (
          <div className="clone-cloud-panel">
            {hostsReady && !hosts.length ? (
              <div className="remote-fields cloud-host-binding" role="group" aria-label={uiText('Cloud Host')}>
                <p className="workspace-note" style={{ marginTop: 0 }}>
                  {uiText('No cloud hosts configured yet. Add a cloud host in Library to clone onto a remote server.')}
                </p>
                <div className="host-binding-actions" style={{ margin: '8px 0 0' }}>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() =>
                      void api.call('view.open', { kind: 'settings', settings: 'library', librarySection: 'hosts' })
                    }
                  >
                    <Icon name="add" />
                    {uiText('Add Cloud Host')}
                  </button>
                  <button type="button" aria-label={uiText('Refresh list')} onClick={onRefreshHosts}>
                    <Icon name="refresh" />
                  </button>
                </div>
                {hostsError && (
                  <p className="workspace-note" role="alert">
                    {hostsError}
                  </p>
                )}
              </div>
            ) : (
              <div className="remote-fields cloud-host-binding" role="group" aria-label={uiText('Cloud Host')}>
                <label>
                  {uiText('Cloud Host')}
                  <AppSelect
                    name="cloud-host-id"
                    disabled={hostsLoading}
                    required
                    value={targetHostId ?? ''}
                    onChange={(event) => onSelectCloudHost(event.target.value)}
                  >
                    <option value="" disabled>
                      {uiText(hostsLoading ? 'Loading…' : 'Choose a registered host')}
                    </option>
                    {hosts.map((host) => (
                      <option key={host.id} value={host.id}>
                        {formatCloudHostLabel(host)}
                      </option>
                    ))}
                  </AppSelect>
                </label>
                <div className="host-binding-actions">
                  <button
                    type="button"
                    onClick={() =>
                      void api.call('view.open', { kind: 'settings', settings: 'library', librarySection: 'hosts' })
                    }
                  >
                    <Icon name="settings-gear" />
                    {uiText('Manage hosts')}
                  </button>
                  <button type="button" aria-label={uiText('Refresh list')} onClick={onRefreshHosts}>
                    <Icon name="refresh" />
                  </button>
                  {selectedHost && (
                    <span>
                      {selectedHost.os === 'windows'
                        ? 'Windows'
                        : selectedHost.os === 'macos'
                          ? 'macOS'
                          : selectedHost.distribution || 'Linux'}
                    </span>
                  )}
                </div>
                {hostsError && (
                  <p className="workspace-note" role="alert">
                    {hostsError}
                  </p>
                )}
              </div>
            )}

            {(!hostsReady || hosts.length > 0) && (
              <div className="clone-cloud-kind-block">
                <span className="clone-sublabel">{uiText('Execution mode')}</span>
                <div className="directory-mode-options" role="group" aria-label={uiText('Execution mode')}>
                  <button
                    type="button"
                    data-clone-kind="cloud-native-worker"
                    aria-pressed={targetKind === 'cloud-native-worker'}
                    className={targetKind === 'cloud-native-worker' ? 'selected' : ''}
                    onClick={() => onSwitchCloudKind('cloud-native-worker')}
                  >
                    <Icon name="cloud" />
                    {wording('Run in cloud', '云端运行')}
                  </button>
                  <button
                    type="button"
                    data-clone-kind="worker"
                    aria-pressed={targetKind === 'worker'}
                    className={targetKind === 'worker' ? 'selected' : ''}
                    onClick={() => onSwitchCloudKind('worker')}
                  >
                    <Icon name="plug" />
                    {wording('This device + Cloud folder', '本机运行 + 云端目录')}
                  </button>
                </div>
                {targetKind === 'cloud-native-worker' && engineCheck.message && (
                  <p className={`native-engine-check ${engineCheck.state}`} role="status">
                    {engineCheck.message}
                  </p>
                )}
                {previewEngineWarning && (
                  <p className="native-engine-check error" role="status">
                    {previewEngineWarning}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="creation-section creation-engine clone-engine-section">
        <h3>
          <Icon name="cpu" />
          <span>{uiText('Target coding engine')}</span>
          <span className={`clone-mode-badge tone-${cloneModeInfo.tier}`} data-clone-mode-badge={cloneModeInfo.tier}>
            <Icon name={cloneModeInfo.icon} />
            {cloneModeInfo.label}
          </span>
          <button
            type="button"
            className="creation-engine-settings"
            aria-label={uiText('Configure engines')}
            title={uiText('Configure engines')}
            onClick={() => void api.call('view.open', { kind: 'settings' })}
          >
            <Icon name="settings-gear" />
          </button>
        </h3>
        <div className="engine-choices clone-engine-choices" role="group" aria-label={uiText('Target coding engine')}>
          {ENGINES.map(({ value: engine }) => {
            const disabledReason = engineErrorFor(engine, targetLocation, effectiveTargetKind)
            const isSourceEngine = engine === source.engine
            return (
              <button
                type="button"
                key={engine}
                aria-label={ENGINE_DEFINITIONS[engine].label}
                data-clone-engine={engine}
                aria-pressed={engine === targetEngine}
                disabled={Boolean(disabledReason)}
                title={disabledReason || ENGINE_DEFINITIONS[engine].description}
                className={engine === targetEngine ? 'selected' : ''}
                onClick={() => onSwitchEngine(engine)}
              >
                <EngineMark engine={engine} size={20} />
                <span className="clone-engine-label">{ENGINE_DEFINITIONS[engine].label}</span>
                {isSourceEngine && <em className="clone-engine-current">{uiText('Current')}</em>}
              </button>
            )
          })}
        </div>
        {autoFallbackNote && (
          <p className="clone-fallback-note" role="status">
            <Icon name="info" />
            <span>{autoFallbackNote}</span>
          </p>
        )}
        {!targetIsCloud && previewEngineWarning && (
          <p className="clone-fallback-note is-warn" role="status">
            <Icon name="warning" />
            <span>{previewEngineWarning}</span>
          </p>
        )}
        {previewWarnings && previewWarnings.length > 0 && (
          <p className="clone-fallback-note is-warn" role="status">
            <Icon name="warning" />
            <span>{previewWarnings.join(' · ')}</span>
          </p>
        )}
        {currentEngineError && (
          <p className="employee-form-error" role="alert">
            {currentEngineError}
          </p>
        )}

        <div className="clone-runtime-controls">
          <div className="clone-model-col">
            <ModelSelect
              engine={targetEngine}
              kind={effectiveTargetKind}
              hostId={effectiveTargetKind === 'cloud-native-worker' ? targetHostId : undefined}
              remoteDir={effectiveTargetKind === 'cloud-native-worker' ? targetRemoteDir : undefined}
              value={targetModel}
              discoverSelectedModel
              onCatalogChange={onSetModelCatalog}
              onChange={onSetTargetModel}
            />
          </div>
          {ENGINE_DEFINITIONS[targetEngine].capabilities.effort && efforts.length > 0 && (
            <label className="clone-effort-col">
              {uiText('Reasoning effort')}
              <AppSelect
                name="clone-effort"
                value={targetEffort}
                onChange={(event) => onSetTargetEffort(event.target.value)}
              >
                <option value="">{uiText('Default')}</option>
                {efforts.map((level) => (
                  <option key={level} value={level}>
                    {formatEffortLabel(level)}
                  </option>
                ))}
              </AppSelect>
            </label>
          )}
          {ENGINE_DEFINITIONS[targetEngine].capabilities.thinking && (
            <div className="clone-thinking-col">
              <span className="clone-sublabel">{uiText('Thinking')}</span>
              <button
                type="button"
                className={`clone-thinking-toggle${targetThinking ? ' on' : ''}`}
                data-control="clone-thinking"
                aria-pressed={targetThinking}
                onClick={onToggleTargetThinking}
              >
                <Icon name="lightbulb" />
                <span>{targetThinking ? uiText('Thinking on') : uiText('Thinking off')}</span>
              </button>
            </div>
          )}
        </div>
      </section>

      <section className="creation-section creation-workspace">
        <h3>
          <Icon name={targetIsCloud ? 'server' : 'folder-opened'} />
          {uiText('Target workspace directory')}
        </h3>
        <div className="workspace-contract">
          <div className="directory-mode-options" role="group" aria-label={uiText('Employee directory mode')}>
            {(['default', 'bind'] as const).map((value) => (
              <button
                key={value}
                type="button"
                data-clone-directory-mode={value}
                aria-pressed={directoryMode === value}
                className={directoryMode === value ? 'selected' : ''}
                onClick={() => onSelectDirectoryMode(value)}
              >
                {value === 'default'
                  ? uiText(targetIsCloud ? 'Create employee subfolder' : 'Create automatically')
                  : uiText('Bind an existing folder')}
              </button>
            ))}
          </div>

          {directoryMode === 'default' ? (
            <>
              {targetIsCloud && (
                <label>
                  {uiText('Remote parent folder')}
                  <div className="folder-input">
                    <input
                      name="clone-remote-parent"
                      required
                      value={targetRemoteDir ?? ''}
                      onChange={(event) => onSetTargetRemoteDir(event.target.value)}
                      placeholder={uiText('Choose an existing folder')}
                    />
                    <button
                      type="button"
                      disabled={!targetHostId}
                      onClick={() => onSetPickerOpen((open) => !open)}
                    >
                      {uiText('Browse')}
                    </button>
                  </div>
                </label>
              )}
              {pickerOpen && targetIsCloud && targetHostId && (
                <EmployeeFolderPicker
                  hostId={targetHostId}
                  initialPath={targetRemoteDir || selectedHost?.defaultDirectory}
                  windows={selectedHost?.os === 'windows'}
                  selected={targetRemoteDir ?? ''}
                  onSelect={(nextDir) => {
                    onSetTargetRemoteDir(nextDir)
                    onSetPickerOpen(() => false)
                  }}
                  onClose={() => onSetPickerOpen(() => false)}
                />
              )}
              <label>
                {uiText('Folder name (optional)')}
                <input
                  name="clone-folder-name"
                  value={folderName}
                  placeholder={defaultFolderPlaceholder}
                  onChange={(event) => onSetFolderName(event.target.value)}
                />
              </label>
              <label>
                {uiText('New working directory')}
                <code className="default-employee-path" data-clone-default-cwd>
                  {suggested ||
                    (targetIsCloud
                      ? uiText('Choose a cloud host first')
                      : unifiedRoot
                        ? `${unifiedRoot}/${folderName.trim() || defaultFolderPlaceholder}`
                        : source.cwd)}
                </code>
              </label>
            </>
          ) : (
            <>
              <label>
                {uiText('Bound working directory')}
                <div className="folder-input">
                  <input
                    name="clone-cwd"
                    required
                    value={cwd}
                    onChange={(event) => onSetCwd(event.target.value)}
                    placeholder={uiText('Enter an existing directory within the allowed scope')}
                  />
                  <button
                    type="button"
                    disabled={targetIsCloud && !targetHostId}
                    onClick={() =>
                      targetIsCloud ? onSetPickerOpen((open) => !open) : onChooseLocalDirectory()
                    }
                  >
                    {uiText(targetIsCloud ? 'Browse' : 'Choose directory')}
                  </button>
                </div>
              </label>
              {pickerOpen && targetIsCloud && targetHostId && (
                <EmployeeFolderPicker
                  hostId={targetHostId}
                  initialPath={cwd || targetRemoteDir || selectedHost?.defaultDirectory}
                  windows={selectedHost?.os === 'windows'}
                  selected={cwd}
                  onSelect={(nextCwd) => {
                    onSetCwd(nextCwd)
                    onSetPickerOpen(() => false)
                  }}
                  onClose={() => onSetPickerOpen(() => false)}
                />
              )}
            </>
          )}

          <label className="clone-memory-checkbox">
            <input
              type="checkbox"
              name="clone-include-workspace-memory"
              checked={includeWorkspaceMemory}
              onChange={(event) => onSetIncludeWorkspaceMemory(event.target.checked)}
            />
            <span>
              <strong>{uiText('Include workspace memory files (CLAUDE.md / AGENTS.md / MEMORY.md)')}</strong>
              <small>
                {memoryFiles.length > 0
                  ? uiText('Detected: {0}. Carried over as project memory into the cloned session.', [
                      memoryFiles.join(', '),
                    ])
                  : uiText('Copies read-only project memory notes from the source folder into the cloned session.')}
              </small>
            </span>
          </label>

          {canCopyWorkspaceFiles && (
            <label className="clone-memory-checkbox">
              <input
                type="checkbox"
                name="clone-copy-workspace-files"
                checked={copyWorkspaceFiles}
                onChange={(event) => onSetCopyWorkspaceFiles(event.target.checked)}
              />
              <span>
                <strong>{uiText('Copy workspace files')}</strong>
                <small>
                  {uiText(
                    'Copies files from the source workspace into the cloned workspace (supports Local ↔ Cloud and Cloud ↔ Cloud).',
                  )}
                </small>
              </span>
            </label>
          )}
        </div>
      </section>
    </>
  )
})
