import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { directoryName } from '../../../shared/directory-names'
import { isCloudEmployee, stripTrailingSlashes } from '../../../shared/employee-host'
import { activeModel, modelEfforts } from '../../../shared/engine-commands'
import { assertEngineWorkspace, ENGINE_DEFINITIONS, isNativeAcp } from '../../../shared/engines'
import type { CloudHost } from '../../../shared/remote'
import type { EmployeeKind, Engine, Item, StoredSession } from '../../../shared/types'
import { api } from '../api'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import {
  CloneContextPreview,
  CloneSourceSummaryCard,
  formatCloneContextCountText,
  isNativeForkEligible,
  resolveCloneModeDescriptor,
  supportsNativeSeedingClient,
  type ClonePreviewData,
} from '../office/CloneContextPreview'
import {
  CloneTargetFields,
  formatHostDisplayName,
  type CloneTier,
} from '../office/CloneTargetFields'
import '../styles/creation-forms.css'
import { Icon } from './Icon'
import type { ModelCatalogSnapshot } from './ModelSelect'
import { useCatalog } from './useCatalog'

const wording = (en: string, zh: string) => (interfaceLanguage() === 'zh-CN' ? zh : en)
const normalizePath = stripTrailingSlashes

export function CloneEmployeeForm(props: {
  source: StoredSession
  onCreated: (employee: StoredSession) => void
  onCancel?: () => void
}) {
  return <CloneEmployeeFormInner key={props.source.id} {...props} />
}

function CloneEmployeeFormInner({
  source,
  onCreated,
  onCancel,
}: {
  source: StoredSession
  onCreated: (employee: StoredSession) => void
  onCancel?: () => void
}) {
  useI18n()

  const sourceIsCloud = isCloudEmployee(source)
  const sourceKind: EmployeeKind = source.kind ?? 'worker'

  const [title, setTitle] = useState(() => uiText('{0} Copy', [source.title]))
  const [targetLocation, setTargetLocation] = useState<'local' | 'cloud'>(() => (sourceIsCloud ? 'cloud' : 'local'))
  const [targetKind, setTargetKind] = useState<EmployeeKind>(() => (sourceIsCloud ? sourceKind : 'worker'))
  const [targetHostId, setTargetHostId] = useState<string | undefined>(() => (sourceIsCloud ? source.hostId : undefined))
  const [targetRemoteDir, setTargetRemoteDir] = useState<string | undefined>(() =>
    sourceIsCloud ? source.remoteRoot ?? source.remote?.directory : undefined,
  )
  const [targetEngine, setTargetEngine] = useState<Engine>(source.engine)
  const [targetModel, setTargetModel] = useState<string>(source.model ?? '')
  const [targetEffort, setTargetEffort] = useState<string>(source.effort ?? '')
  const [targetThinking, setTargetThinking] = useState<boolean>(
    source.engine === 'claude' ? Boolean(source.thinking) : false,
  )
  const [directoryMode, setDirectoryMode] = useState<'default' | 'bind'>('default')
  const [folderName, setFolderName] = useState('')
  const [cwd, setCwd] = useState('')
  const [includeWorkspaceMemory, setIncludeWorkspaceMemory] = useState(true)
  const [copyWorkspaceFiles, setCopyWorkspaceFiles] = useState(false)
  const [confirmTrustedAccess, setConfirmTrustedAccess] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [autoFallbackNote, setAutoFallbackNote] = useState('')

  const [suggested, setSuggested] = useState('')
  const [unifiedRoot, setUnifiedRoot] = useState('')
  const [modelCatalog, setModelCatalog] = useState<ModelCatalogSnapshot>({
    models: [],
    defaultModel: undefined,
    loading: true,
    error: '',
  })
  const [engineCheck, setEngineCheck] = useState<{ state: 'idle' | 'checking' | 'ready' | 'error'; message: string }>({
    state: 'ready',
    message: '',
  })
  const [fallbackSummary, setFallbackSummary] = useState<{ loading: boolean; effectiveCount: number }>({
    loading: true,
    effectiveCount: 0,
  })
  const [previewState, setPreviewState] = useState<{ loading: boolean; data: ClonePreviewData | null }>({
    loading: true,
    data: null,
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submitActive = useRef(false)

  const {
    value: hosts,
    ready: hostsReady,
    loading: hostsLoading,
    error: hostsError,
    refresh: refreshHosts,
  } = useCatalog<CloudHost>(
    'host.list',
    true,
    (event) => event.channel === 'store:changed' || event.channel === 'hosts:changed',
  )

  const targetIsCloud = targetLocation === 'cloud'
  const effectiveTargetKind: EmployeeKind = targetIsCloud ? targetKind : 'worker'
  const selectedHost = useMemo(() => hosts.find((host) => host.id === targetHostId), [hosts, targetHostId])
  const sourceHost = useMemo(
    () => (source.hostId ? hosts.find((host) => host.id === source.hostId) : undefined),
    [hosts, source.hostId],
  )

  const report = (cause: unknown) =>
    setError(String((cause as Error)?.message || cause).replace(/^Error invoking remote method '[^']+': Error: /, ''))

  const engineErrorFor = useCallback((engine: Engine, location: 'local' | 'cloud', kind: EmployeeKind) => {
    const label = ENGINE_DEFINITIONS[engine].label
    if (location === 'cloud' && isNativeAcp(engine)) {
      return wording(`${label} currently requires a workspace on this device.`, `${label} 当前仅支持本机工作区。`)
    }
    if (location === 'cloud' && kind === 'cloud-native-worker' && engine !== 'codex' && engine !== 'claude') {
      return wording(
        `${label} only runs on this device with a cloud folder; switch to "This device + Cloud folder".`,
        `${label} 在云端主机上需使用“本机运行 + 云端目录”模式，请切换运行方式。`,
      )
    }
    try {
      assertEngineWorkspace(engine, location === 'cloud' ? 'cloud' : 'build', location === 'cloud' ? kind : 'worker')
      return ''
    } catch (cause) {
      return (cause as Error).message
    }
  }, [])

  const currentEngineError = engineErrorFor(targetEngine, targetLocation, effectiveTargetKind)

  useEffect(() => {
    setConfirmTrustedAccess(false)
  }, [source.id, targetEngine, targetLocation, targetHostId, effectiveTargetKind])

  useEffect(() => {
    let active = true
    setFallbackSummary({ loading: true, effectiveCount: 0 })
    void Promise.allSettled([
      api.call<{ items?: Item[] }>('session.transcript', { id: source.id }),
      api.call<{ messageCount?: number }>('direct.storage', { employee: source.id }),
    ]).then(([transcriptRes, directRes]) => {
      if (!active) return
      const transcriptCount =
        transcriptRes.status === 'fulfilled' && Array.isArray(transcriptRes.value?.items)
          ? transcriptRes.value.items.filter((item) => item.role === 'user' || item.role === 'assistant').length
          : 0
      const directCount =
        directRes.status === 'fulfilled' && typeof directRes.value?.messageCount === 'number'
          ? directRes.value.messageCount
          : 0
      setFallbackSummary({ loading: false, effectiveCount: Math.max(transcriptCount, directCount) })
    })
    return () => {
      active = false
    }
  }, [source.id])

  useEffect(() => {
    if (targetIsCloud && !targetHostId) {
      setPreviewState({ loading: false, data: null })
      return
    }
    let active = true
    setPreviewState({ loading: true, data: null })
    void api
      .call<ClonePreviewData>('card.clone-preview', {
        id: source.id,
        engine: targetEngine,
        hostId: targetIsCloud ? targetHostId : null,
        ...(targetIsCloud && targetRemoteDir?.trim() ? { remoteDir: targetRemoteDir.trim() } : {}),
        kind: effectiveTargetKind,
        includeWorkspaceMemory,
      })
      .then((data) => {
        if (active) setPreviewState({ loading: false, data: data ?? null })
      })
      .catch(() => {
        if (active) setPreviewState({ loading: false, data: null })
      })
    return () => {
      active = false
    }
  }, [source.id, targetEngine, targetIsCloud, targetHostId, targetRemoteDir, effectiveTargetKind, includeWorkspaceMemory])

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

  useEffect(() => {
    if (!targetIsCloud || targetHostId || !hosts.length) return
    const preferred = (source.hostId ? hosts.find((h) => h.id === source.hostId) : undefined) ?? hosts[0]
    if (preferred) {
      setTargetHostId(preferred.id)
      const nextDir =
        preferred.id === source.hostId
          ? source.remoteRoot ?? source.remote?.directory ?? preferred.defaultDirectory
          : preferred.defaultDirectory
      setTargetRemoteDir(nextDir)
      if (directoryMode === 'bind' && !cwd.trim() && nextDir) setCwd(nextDir)
    }
  }, [targetIsCloud, targetHostId, hosts, source.hostId, source.remoteRoot, source.remote?.directory, directoryMode, cwd])

  useEffect(() => {
    setSuggested('')
    if (targetIsCloud && !targetHostId) return
    let active = true
    void api
      .call<{ path: string }>('workspace.suggest', {
        title: title.trim() || 'employee',
        ...(folderName.trim() ? { folderName: folderName.trim() } : {}),
        ...(targetIsCloud && targetHostId
          ? {
              hostId: targetHostId,
              ...(targetRemoteDir?.trim() ? { remoteDir: targetRemoteDir.trim() } : {}),
            }
          : {}),
        directoryMode,
        ...(directoryMode === 'bind' && cwd.trim() ? { path: cwd.trim() } : {}),
      })
      .then((result) => {
        if (active) setSuggested(result.path)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [title, folderName, targetIsCloud, targetHostId, targetRemoteDir, directoryMode, cwd])

  useEffect(() => {
    setPickerOpen(false)
  }, [targetHostId, targetLocation])

  useEffect(() => {
    if (!targetIsCloud || effectiveTargetKind !== 'cloud-native-worker') {
      setEngineCheck({ state: 'ready', message: '' })
      return
    }
    if (!targetHostId) {
      setEngineCheck({ state: 'error', message: uiText('Choose a cloud host first') })
      return
    }
    const compatError = engineErrorFor(targetEngine, 'cloud', 'cloud-native-worker')
    if (compatError) {
      setEngineCheck({ state: 'error', message: compatError })
      return
    }
    let active = true
    setEngineCheck({ state: 'checking', message: uiText('Checking cloud Coding Agent…') })
    void api
      .call<{ version: string; authentication: string }>('engine.remote-check', {
        hostId: targetHostId,
        ...(targetRemoteDir?.trim() ? { directory: targetRemoteDir.trim() } : {}),
        engine: targetEngine,
      })
      .then((result) => {
        if (active) {
          const authLabel =
            result.authentication === 'configured'
              ? uiText('Authenticated')
              : result.authentication === 'not-signed-in'
                ? uiText('Not signed in')
                : result.authentication === 'unknown'
                  ? uiText('Unknown')
                  : uiText(result.authentication)
          setEngineCheck({ state: 'ready', message: `${result.version} · ${uiText('Auth')} ${authLabel}` })
        }
      })
      .catch((cause) => {
        if (active) setEngineCheck({ state: 'error', message: (cause as Error).message })
      })
    return () => {
      active = false
    }
  }, [targetIsCloud, effectiveTargetKind, targetHostId, targetRemoteDir, targetEngine, engineErrorFor])

  const selectedModelInfo = useMemo(
    () => activeModel(modelCatalog.models, targetModel || modelCatalog.defaultModel),
    [modelCatalog.models, modelCatalog.defaultModel, targetModel],
  )
  const efforts = useMemo(() => modelEfforts(targetEngine, selectedModelInfo), [targetEngine, selectedModelInfo])

  useEffect(() => {
    if (targetEffort && efforts.length > 0 && !efforts.includes(targetEffort)) {
      setTargetEffort('')
    } else if (targetEffort && !ENGINE_DEFINITIONS[targetEngine].capabilities.effort) {
      setTargetEffort('')
    }
  }, [targetEngine, efforts, targetEffort])

  const resetRuntime = (engine: Engine, location: 'cloud' | 'local', kind: EmployeeKind, hostId?: string) => {
    const same =
      engine === source.engine &&
      kind === sourceKind &&
      location === (sourceIsCloud ? 'cloud' : 'local') &&
      (location === 'local' || hostId === source.hostId)
    setTargetModel(same ? source.model ?? '' : '')
    setTargetEffort(same ? source.effort ?? '' : '')
    setTargetThinking(engine === 'claude' && source.engine === 'claude' && Boolean(source.thinking))
  }

  const reconcileForTarget = (
    nextLocation: 'local' | 'cloud',
    nextKind: EmployeeKind,
    nextHostId: string | undefined,
  ) => {
    const resolvedKind: EmployeeKind = nextLocation === 'cloud' ? nextKind : 'worker'
    let nextEngine = targetEngine
    const incompatible = engineErrorFor(targetEngine, nextLocation, resolvedKind)
    if (incompatible) {
      const fallback: Engine = !engineErrorFor('codex', nextLocation, resolvedKind) ? 'codex' : 'claude'
      nextEngine = fallback
      setTargetEngine(fallback)
      setAutoFallbackNote(
        uiText('Switched target engine to {0} because {1} is not available on this host mode.', [
          ENGINE_DEFINITIONS[fallback].label,
          ENGINE_DEFINITIONS[targetEngine].label,
        ]),
      )
    } else {
      setAutoFallbackNote('')
    }
    resetRuntime(nextEngine, nextLocation, resolvedKind, nextHostId)
  }

  const switchLocation = (nextLocation: 'local' | 'cloud') => {
    if (nextLocation === targetLocation) return
    setTargetLocation(nextLocation)
    setDirectoryMode('default')
    setCwd('')
    setError('')
    if (nextLocation === 'local') {
      setTargetKind('worker')
      setTargetHostId(undefined)
      setTargetRemoteDir(undefined)
      reconcileForTarget('local', 'worker', undefined)
    } else {
      const preferred = (source.hostId ? hosts.find((h) => h.id === source.hostId) : undefined) ?? hosts[0]
      const nextHostId = preferred?.id
      const nextDir =
        preferred && preferred.id === source.hostId
          ? source.remoteRoot ?? source.remote?.directory ?? preferred.defaultDirectory
          : preferred?.defaultDirectory
      const nextKind: EmployeeKind = sourceIsCloud ? sourceKind : 'worker'
      setTargetHostId(nextHostId)
      setTargetRemoteDir(nextDir)
      setTargetKind(nextKind)
      reconcileForTarget('cloud', nextKind, nextHostId)
    }
  }

  const selectCloudHost = (nextHostId: string) => {
    const host = hosts.find((item) => item.id === nextHostId)
    if (!host) return
    setTargetHostId(host.id)
    const nextDir =
      host.id === source.hostId
        ? source.remoteRoot ?? source.remote?.directory ?? host.defaultDirectory
        : host.defaultDirectory
    setTargetRemoteDir(nextDir)
    if (directoryMode === 'bind') setCwd(nextDir ?? '')
    setError('')
    reconcileForTarget('cloud', targetKind, host.id)
  }

  const switchCloudKind = (nextKind: EmployeeKind) => {
    if (nextKind === targetKind) return
    setTargetKind(nextKind)
    setError('')
    reconcileForTarget('cloud', nextKind, targetHostId)
  }

  const switchEngine = (nextEngine: Engine) => {
    if (nextEngine === targetEngine) return
    setTargetEngine(nextEngine)
    setAutoFallbackNote('')
    setError('')
    resetRuntime(nextEngine, targetLocation, effectiveTargetKind, targetHostId)
  }

  const chooseLocalDirectory = async () => {
    try {
      const parent = suggested ? suggested.replace(/[\\/][^\\/]+$/, '') : unifiedRoot || undefined
      const result = await api.call<{ path: string | null }>('workspace.choose', { path: cwd || parent })
      if (result.path) {
        setCwd(result.path)
        setDirectoryMode('bind')
        setError('')
      }
    } catch (cause) {
      report(cause)
    }
  }

  const sameEngine = targetEngine === source.engine
  const sameHost =
    targetLocation === (sourceIsCloud ? 'cloud' : 'local') &&
    effectiveTargetKind === sourceKind &&
    (targetLocation === 'local' || (targetHostId ?? '') === (source.hostId ?? ''))

  const nativeForkEligible = isNativeForkEligible({
    source,
    sourceIsCloud,
    sourceKind,
    sameEngine,
    sameHost,
    targetEngine,
  })

  const previewData = previewState.data
  const previewMessageCount =
    typeof previewData?.messageCount === 'number'
      ? previewData.messageCount
      : typeof previewData?.turnCount === 'number'
        ? previewData.turnCount
        : undefined
  const effectiveMessageCount = previewMessageCount ?? fallbackSummary.effectiveCount
  const memoryFiles = previewData?.workspaceMemoryFiles ?? previewData?.memoryFiles ?? []
  const memoryFileCount =
    typeof previewData?.memoryFileCount === 'number' ? previewData.memoryFileCount : memoryFiles.length
  const contextLoading = previewState.loading && fallbackSummary.loading && previewMessageCount === undefined

  const fallbackTier: CloneTier = nativeForkEligible
    ? 'native'
    : supportsNativeSeedingClient(targetEngine, effectiveTargetKind)
      ? 'native-seeded'
      : 'portable'
  const resolvedTier: CloneTier =
    previewData?.recommendedMode ?? previewData?.mode ?? previewData?.plannedMode ?? fallbackTier
  const previewEngineWarning = previewData?.targetEngineError ?? previewData?.engineWarning
  const cloneModeInfo = resolveCloneModeDescriptor(resolvedTier)

  const sourceHostLabel = sourceIsCloud
    ? formatHostDisplayName(sourceHost, source.remote?.host, source.hostId)
    : wording('This device', '本机')
  const targetHostLabel = targetIsCloud
    ? formatHostDisplayName(selectedHost, selectedHost?.host, targetHostId)
    : wording('This device', '本机')

  const sameFolderBound =
    directoryMode === 'bind' && sameHost && Boolean(cwd.trim()) && normalizePath(cwd) === normalizePath(source.cwd)
  const canCopyWorkspaceFiles = !sameFolderBound

  const needsTrustedAccessConfirm =
    source.accessMode === 'isolated' &&
    (targetIsCloud || isNativeAcp(targetEngine) || Boolean(previewData?.requiresTrustedAccess))

  const contextCountText = formatCloneContextCountText({
    contextLoading,
    effectiveMessageCount,
    memoryFileCount,
  })

  const defaultFolderPlaceholder = directoryName(title.trim() || 'employee', 'employee')
  const submitDisabled =
    busy ||
    !title.trim() ||
    Boolean(currentEngineError) ||
    (targetIsCloud && !targetHostId) ||
    (directoryMode === 'bind' && !cwd.trim()) ||
    (targetIsCloud && effectiveTargetKind === 'cloud-native-worker' && engineCheck.state !== 'ready') ||
    (needsTrustedAccessConfirm && !confirmTrustedAccess)

  return (
    <form
      className="employee-form creation-form clone-form"
      onSubmit={async (event) => {
        event.preventDefault()
        if (submitActive.current || submitDisabled) return
        if (targetIsCloud && !targetHostId) {
          setError(uiText('Choose a cloud host first'))
          return
        }
        submitActive.current = true
        setBusy(true)
        setError('')
        try {
          const payload: Record<string, unknown> = {
            id: source.id,
            title: title.trim(),
            directoryMode,
            ...(directoryMode === 'default' && folderName.trim() ? { folderName: folderName.trim() } : {}),
            ...(directoryMode === 'bind' && cwd.trim() ? { cwd: cwd.trim() } : {}),
            engine: targetEngine,
            kind: effectiveTargetKind,
            hostId: targetIsCloud ? targetHostId : null,
            ...(targetIsCloud && targetRemoteDir?.trim() ? { remoteDir: targetRemoteDir.trim() } : {}),
            ...(targetModel ? { model: targetModel } : {}),
            ...(ENGINE_DEFINITIONS[targetEngine].capabilities.effort && efforts.length > 0 && targetEffort
              ? { effort: targetEffort }
              : {}),
            ...(ENGINE_DEFINITIONS[targetEngine].capabilities.thinking ? { thinking: targetThinking } : {}),
            contextMode: 'auto',
            includeWorkspaceMemory,
            ...(canCopyWorkspaceFiles && copyWorkspaceFiles ? { copyWorkspaceFiles: true } : {}),
            ...(needsTrustedAccessConfirm && confirmTrustedAccess ? { accessMode: 'trusted' } : {}),
          }
          const created = await api.call<StoredSession>('card.clone', payload)
          onCreated(created)
        } catch (cause) {
          report(cause)
        } finally {
          submitActive.current = false
          setBusy(false)
        }
      }}
    >
      <CloneSourceSummaryCard
        source={source}
        sourceIsCloud={sourceIsCloud}
        sourceHostLabel={sourceHostLabel}
        contextLoading={contextLoading}
        contextCountText={contextCountText}
      />

      <label className="clone-title-field">
        {uiText('New employee name')}
        <input
          name="clone-title"
          autoFocus
          required
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={uiText('{0} Copy', [source.title])}
        />
      </label>

      <CloneTargetFields
        source={source}
        targetIsCloud={targetIsCloud}
        targetLocation={targetLocation}
        targetKind={targetKind}
        effectiveTargetKind={effectiveTargetKind}
        targetHostId={targetHostId}
        targetRemoteDir={targetRemoteDir}
        targetEngine={targetEngine}
        targetModel={targetModel}
        targetEffort={targetEffort}
        targetThinking={targetThinking}
        efforts={efforts}
        directoryMode={directoryMode}
        folderName={folderName}
        cwd={cwd}
        defaultFolderPlaceholder={defaultFolderPlaceholder}
        suggested={suggested}
        unifiedRoot={unifiedRoot}
        pickerOpen={pickerOpen}
        hosts={hosts}
        hostsReady={hostsReady}
        hostsLoading={hostsLoading}
        hostsError={hostsError}
        selectedHost={selectedHost}
        engineCheck={engineCheck}
        cloneModeInfo={cloneModeInfo}
        autoFallbackNote={autoFallbackNote}
        previewEngineWarning={previewEngineWarning}
        previewWarnings={previewData?.warnings}
        currentEngineError={currentEngineError}
        includeWorkspaceMemory={includeWorkspaceMemory}
        memoryFiles={memoryFiles}
        canCopyWorkspaceFiles={canCopyWorkspaceFiles}
        copyWorkspaceFiles={copyWorkspaceFiles}
        engineErrorFor={engineErrorFor}
        onSwitchLocation={switchLocation}
        onSelectCloudHost={selectCloudHost}
        onRefreshHosts={() => void refreshHosts()}
        onSwitchCloudKind={switchCloudKind}
        onSwitchEngine={switchEngine}
        onSetModelCatalog={setModelCatalog}
        onSetTargetModel={(next) => {
          setTargetModel(next)
          setError('')
        }}
        onSetTargetEffort={setTargetEffort}
        onToggleTargetThinking={() => setTargetThinking((prev) => !prev)}
        onSelectDirectoryMode={(value) => {
          setDirectoryMode(value)
          setPickerOpen(false)
          if (value === 'bind') {
            setCwd(targetIsCloud ? targetRemoteDir ?? selectedHost?.defaultDirectory ?? '' : '')
            if (!targetIsCloud) void chooseLocalDirectory()
          }
          setError('')
        }}
        onSetTargetRemoteDir={(nextDir) => {
          setTargetRemoteDir(nextDir)
          setError('')
        }}
        onSetPickerOpen={setPickerOpen}
        onSetFolderName={setFolderName}
        onSetCwd={(nextCwd) => {
          setCwd(nextCwd)
          if (targetIsCloud) setTargetRemoteDir(nextCwd)
          setError('')
        }}
        onChooseLocalDirectory={() => void chooseLocalDirectory()}
        onSetIncludeWorkspaceMemory={setIncludeWorkspaceMemory}
        onSetCopyWorkspaceFiles={setCopyWorkspaceFiles}
      />

      <CloneContextPreview
        needsTrustedAccessConfirm={needsTrustedAccessConfirm}
        confirmTrustedAccess={confirmTrustedAccess}
        onToggleTrustedAccess={(checked) => {
          setConfirmTrustedAccess(checked)
          setError('')
        }}
        resolvedTier={resolvedTier}
        effectiveMessageCount={effectiveMessageCount}
        memoryFileCount={memoryFileCount}
        targetEngine={targetEngine}
        targetHostLabel={targetHostLabel}
        sameFolderBound={sameFolderBound}
        canCopyWorkspaceFiles={canCopyWorkspaceFiles}
        copyWorkspaceFiles={copyWorkspaceFiles}
      />

      {error && (
        <p role="alert" className="employee-form-error">
          {error}
        </p>
      )}

      <div className="form-footer">
        {onCancel && (
          <button type="button" className="btn creation-cancel" disabled={busy} onClick={onCancel}>
            {uiText('Cancel')}
          </button>
        )}
        <button className="btn primary clone-submit" disabled={submitDisabled}>
          <Icon name="git-branch" />
          {busy ? uiText('Cloning…') : uiText('Clone employee')}
        </button>
      </div>
    </form>
  )
}
