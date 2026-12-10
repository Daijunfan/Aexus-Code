import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { directoryName } from '../../../shared/directory-names'
import { activeModel, modelEfforts } from '../../../shared/engine-commands'
import { ENGINE_DEFINITIONS, assertEngineWorkspace, isNativeAcp } from '../../../shared/engines'
import type { CloudHost } from '../../../shared/remote'
import { ENGINES, type EmployeeKind, type Engine, type Item, type StoredSession } from '../../../shared/types'
import { api } from '../api'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { EmployeeFolderPicker } from '../office/EmployeeFolderPicker'
import '../styles/creation-forms.css'
import { AppSelect } from './AppSelect'
import { EmployeePortrait } from './EmployeePortrait'
import { EngineMark } from './EngineMark'
import { Icon } from './Icon'
import { ModelSelect, type ModelCatalogSnapshot } from './ModelSelect'
import { isCloudEmployee, shortTailPath, stripTrailingSlashes } from '../../../shared/employee-host'
import { useCatalog } from './useCatalog'

const wording = (en: string, zh: string) => (interfaceLanguage() === 'zh-CN' ? zh : en)

const normalizePath = stripTrailingSlashes

type CloneTier = 'native' | 'native-seeded' | 'portable'

type CloneModeDescriptor = {
  tier: CloneTier
  label: string
  icon: string
}

type ClonePreviewData = {
  mode?: CloneTier
  plannedMode?: CloneTier
  recommendedMode?: CloneTier
  messageCount?: number
  turnCount?: number
  historySource?: string
  workspaceMemoryFiles?: string[]
  memoryFiles?: string[]
  memoryFileCount?: number
  supportsNativeSeeding?: boolean
  targetHostReachable?: boolean
  targetEngineReady?: boolean
  targetEngineError?: string
  defaultTargetCwd?: string
  engineAvailable?: boolean
  engineStatus?: string
  engineWarning?: string
  warnings?: string[]
  requiresTrustedAccess?: boolean
}

function formatCloudHostLabel(host: CloudHost): string {
  const name = host.name.trim()
  const addr = host.host?.trim() ?? ''
  if (addr && addr !== name) return `${name} · ${addr}`
  return name || addr || host.id
}

function formatHostDisplayName(host?: CloudHost, fallbackHost?: string, fallbackId?: string): string {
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

function supportsNativeSeedingClient(engine: Engine, kind: EmployeeKind): boolean {
  if (engine === 'claude' || engine === 'codex') return true
  if (engine === 'pi' && kind === 'worker') return true
  return false
}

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
  const [targetThinking, setTargetThinking] = useState<boolean>(source.engine === 'claude' ? Boolean(source.thinking) : false)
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
  const [fallbackSummary, setFallbackSummary] = useState<{
    loading: boolean
    effectiveCount: number
  }>({
    loading: true,
    effectiveCount: 0,
  })
  const [previewState, setPreviewState] = useState<{
    loading: boolean
    data: ClonePreviewData | null
  }>({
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

  // Reset trusted access confirmation when switching source employee.
  useEffect(() => {
    setConfirmTrustedAccess(false)
  }, [source.id])

  // Fast fallback count from transcript/direct storage while clone-preview resolves.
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
      setFallbackSummary({
        loading: false,
        effectiveCount: Math.max(transcriptCount, directCount),
      })
    })
    return () => {
      active = false
    }
  }, [source.id])

  // Accurate server-side preview (reads real native & cloud-native history + workspace memory files).
  useEffect(() => {
    let active = true
    setPreviewState((prev) => ({ loading: true, data: prev.data }))
    void api
      .call<ClonePreviewData>('card.clone-preview', {
        id: source.id,
        engine: targetEngine,
        hostId: targetIsCloud ? targetHostId ?? null : null,
        kind: effectiveTargetKind,
      })
      .then((data) => {
        if (active) setPreviewState({ loading: false, data: data ?? null })
      })
      .catch(() => {
        if (active) setPreviewState((prev) => ({ loading: false, data: prev.data }))
      })
    return () => {
      active = false
    }
  }, [source.id, targetEngine, targetIsCloud, targetHostId, effectiveTargetKind])

  // Load Core unified local workspaces root for local preview fallback.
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

  // If user switches to Cloud and no host is selected yet, pre-select source host or first host once loaded.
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

  // Live workspace path suggestion on target host (Local or Cloud).
  useEffect(() => {
    if (targetIsCloud && !targetHostId) {
      setSuggested('')
      return
    }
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

  // Live remote readiness check when targeting cloud-native-worker.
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
  const efforts = useMemo(
    () => modelEfforts(targetEngine, selectedModelInfo),
    [targetEngine, selectedModelInfo],
  )

  // Clear effort if the newly selected model/engine does not support it.
  useEffect(() => {
    if (targetEffort && efforts.length > 0 && !efforts.includes(targetEffort)) {
      setTargetEffort('')
    } else if (targetEffort && !ENGINE_DEFINITIONS[targetEngine].capabilities.effort) {
      setTargetEffort('')
    }
  }, [targetEngine, efforts, targetEffort])

  const reconcileForTarget = (nextLocation: 'local' | 'cloud', nextKind: EmployeeKind, nextHostId: string | undefined) => {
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
    const matchesSourceRuntime =
      nextEngine === source.engine &&
      nextLocation === (sourceIsCloud ? 'cloud' : 'local') &&
      resolvedKind === sourceKind &&
      (nextLocation === 'local' || (nextHostId ?? '') === (source.hostId ?? ''))
    if (matchesSourceRuntime) {
      setTargetModel(source.model ?? '')
      setTargetEffort(source.effort ?? '')
      setTargetThinking(source.engine === 'claude' ? Boolean(source.thinking) : false)
    } else {
      setTargetModel('')
      setTargetEffort('')
      setTargetThinking(nextEngine === 'claude' && source.engine === 'claude' ? Boolean(source.thinking) : false)
    }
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
      const preferred =
        (source.hostId ? hosts.find((h) => h.id === source.hostId) : undefined) ?? hosts[0]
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
    const matchesSourceRuntime =
      nextEngine === source.engine &&
      targetLocation === (sourceIsCloud ? 'cloud' : 'local') &&
      effectiveTargetKind === sourceKind &&
      (targetLocation === 'local' || (targetHostId ?? '') === (source.hostId ?? ''))
    if (matchesSourceRuntime) {
      setTargetModel(source.model ?? '')
      setTargetEffort(source.effort ?? '')
      setTargetThinking(source.engine === 'claude' ? Boolean(source.thinking) : false)
    } else {
      setTargetModel('')
      setTargetEffort('')
      setTargetThinking(false)
    }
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

  const nativeForkEligible =
    sameEngine &&
    sameHost &&
    Boolean(ENGINE_DEFINITIONS[targetEngine].capabilities.clone) &&
    !(sourceKind === 'cloud-native-worker' && source.engine === 'claude') &&
    !source.nativeConfigRoot &&
    !(
      sourceIsCloud &&
      sourceKind !== 'cloud-native-worker' &&
      source.engine === 'codex' &&
      source.threadId &&
      source.codexExecution !== 'native-v1'
    ) &&
    Boolean(source.threadId || source.claudeSessionId)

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

  const cloneModeInfo: CloneModeDescriptor =
    resolvedTier === 'native'
      ? { tier: 'native', label: wording('Full memory copy', '完整记忆复制'), icon: 'git-branch' }
      : resolvedTier === 'native-seeded'
        ? { tier: 'native-seeded', label: wording('Memory transfer', '记忆迁移'), icon: 'arrow-swap' }
        : { tier: 'portable', label: wording('Context carryover', '上下文延续'), icon: 'sync' }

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

  const contextCountText = contextLoading
    ? uiText('Loading…')
    : effectiveMessageCount > 0 && memoryFileCount > 0
      ? effectiveMessageCount === 1 && memoryFileCount === 1
        ? uiText('1 message · 1 memory file')
        : effectiveMessageCount === 1
          ? uiText('1 message · {0} memory files', [memoryFileCount])
          : memoryFileCount === 1
            ? uiText('{0} messages · 1 memory file', [effectiveMessageCount])
            : uiText('{0} messages · {1} memory files', [effectiveMessageCount, memoryFileCount])
      : effectiveMessageCount > 0
        ? effectiveMessageCount === 1
          ? uiText('1 message in memory')
          : uiText('{0} messages in memory', [effectiveMessageCount])
        : memoryFileCount > 0
          ? memoryFileCount === 1
            ? uiText('1 workspace memory file')
            : uiText('{0} workspace memory files', [memoryFileCount])
          : uiText('Empty context · settings only')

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
      {/* 1. Source Employee Summary Card */}
      <section className="clone-source-card" aria-label={uiText('Source employee')}>
        <div className="clone-source-avatar">
          <EmployeePortrait employeeId={source.id} avatar={source.avatar} color={source.color} />
        </div>
        <div className="clone-source-copy">
          <div className="clone-source-header">
            <span className="clone-source-eyebrow">{uiText('Source employee')}</span>
            <span className="clone-context-count" data-loading={contextLoading ? 'true' : undefined}>
              <Icon name="history" />
              {contextCountText}
            </span>
          </div>
          <strong className="clone-source-title">{source.title}</strong>
          <div className="clone-source-meta">
            <span>
              <EngineMark engine={source.engine} size={14} />
              {ENGINE_DEFINITIONS[source.engine].label}
            </span>
            <span>
              <Icon name={sourceIsCloud ? 'server' : 'device-desktop'} />
              {sourceHostLabel}
              {sourceIsCloud && (
                <em>
                  {' · '}
                  {wording('Cloud', '云端')}
                </em>
              )}
            </span>
          </div>
          <code className="clone-source-cwd" title={source.cwd}>
            {shortTailPath(source.cwd)}
          </code>
        </div>
      </section>

      {/* 2. New Employee Name */}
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

      {/* 3. Target Execution Host */}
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
            onClick={() => switchLocation('local')}
          >
            <Icon name="device-desktop" />
            {wording('This device', '本机')}
          </button>
          <button
            type="button"
            data-clone-host-location="cloud"
            aria-pressed={targetIsCloud}
            className={targetIsCloud ? 'selected' : ''}
            onClick={() => switchLocation('cloud')}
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
                    onClick={() => void api.call('view.open', { kind: 'library', librarySection: 'hosts' })}
                  >
                    <Icon name="add" />
                    {uiText('Add Cloud Host')}
                  </button>
                  <button type="button" aria-label={uiText('Refresh list')} onClick={() => void refreshHosts()}>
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
                    onChange={(event) => selectCloudHost(event.target.value)}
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
                    onClick={() => void api.call('view.open', { kind: 'library', librarySection: 'hosts' })}
                  >
                    <Icon name="settings-gear" />
                    {uiText('Manage hosts')}
                  </button>
                  <button type="button" aria-label={uiText('Refresh list')} onClick={() => void refreshHosts()}>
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
                    onClick={() => switchCloudKind('cloud-native-worker')}
                  >
                    <Icon name="cloud" />
                    {wording('Run in cloud', '云端运行')}
                  </button>
                  <button
                    type="button"
                    data-clone-kind="worker"
                    aria-pressed={targetKind === 'worker'}
                    className={targetKind === 'worker' ? 'selected' : ''}
                    onClick={() => switchCloudKind('worker')}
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

      {/* 4. Target Coding Agent Engine + Dynamic Model / Effort / Thinking */}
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
                onClick={() => switchEngine(engine)}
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
        {previewData?.warnings && previewData.warnings.length > 0 && (
          <p className="clone-fallback-note is-warn" role="status">
            <Icon name="warning" />
            <span>{previewData.warnings.join(' · ')}</span>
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
              onCatalogChange={setModelCatalog}
              onChange={(next) => {
                setTargetModel(next)
                setError('')
              }}
            />
          </div>
          {ENGINE_DEFINITIONS[targetEngine].capabilities.effort && efforts.length > 0 && (
            <label className="clone-effort-col">
              {uiText('Reasoning effort')}
              <AppSelect
                name="clone-effort"
                value={targetEffort}
                onChange={(event) => setTargetEffort(event.target.value)}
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
                onClick={() => setTargetThinking((previous) => !previous)}
              >
                <Icon name="lightbulb" />
                <span>{targetThinking ? uiText('Thinking on') : uiText('Thinking off')}</span>
              </button>
            </div>
          )}
        </div>
      </section>

      {/* 5. Target Workspace Directory & Carryover Controls */}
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
                onClick={() => {
                  setDirectoryMode(value)
                  setPickerOpen(false)
                  if (value === 'bind') {
                    setCwd(targetIsCloud ? targetRemoteDir ?? selectedHost?.defaultDirectory ?? '' : '')
                    if (!targetIsCloud) void chooseLocalDirectory()
                  }
                  setError('')
                }}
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
                      onChange={(event) => {
                        setTargetRemoteDir(event.target.value)
                        setError('')
                      }}
                      placeholder={uiText('Choose an existing folder')}
                    />
                    <button
                      type="button"
                      disabled={!targetHostId}
                      onClick={() => setPickerOpen((open) => !open)}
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
                    setTargetRemoteDir(nextDir)
                    setPickerOpen(false)
                    setError('')
                  }}
                  onClose={() => setPickerOpen(false)}
                />
              )}
              <label>
                {uiText('Folder name (optional)')}
                <input
                  name="clone-folder-name"
                  value={folderName}
                  placeholder={defaultFolderPlaceholder}
                  onChange={(event) => setFolderName(event.target.value)}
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
                    onChange={(event) => {
                      setCwd(event.target.value)
                      if (targetIsCloud) setTargetRemoteDir(event.target.value)
                    }}
                    placeholder={uiText('Enter an existing directory within the allowed scope')}
                  />
                  <button
                    type="button"
                    disabled={targetIsCloud && !targetHostId}
                    onClick={() => (targetIsCloud ? setPickerOpen((open) => !open) : void chooseLocalDirectory())}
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
                    setCwd(nextCwd)
                    setTargetRemoteDir(nextCwd)
                    setPickerOpen(false)
                    setError('')
                  }}
                  onClose={() => setPickerOpen(false)}
                />
              )}
            </>
          )}

          <label className="clone-memory-checkbox">
            <input
              type="checkbox"
              name="clone-include-workspace-memory"
              checked={includeWorkspaceMemory}
              onChange={(event) => setIncludeWorkspaceMemory(event.target.checked)}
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
                onChange={(event) => setCopyWorkspaceFiles(event.target.checked)}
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

      {/* 5b. Isolated accessMode Recovery (when cloning isolated employee to Cloud or ACP) */}
      {needsTrustedAccessConfirm && (
        <label className="clone-memory-checkbox clone-access-recovery" data-clone-access-recovery="true">
          <input
            type="checkbox"
            name="clone-confirm-trusted-access"
            checked={confirmTrustedAccess}
            onChange={(event) => {
              setConfirmTrustedAccess(event.target.checked)
              setError('')
            }}
          />
          <span>
            <strong>{uiText('Switch cloned employee to Trusted access mode')}</strong>
            <small>
              {wording(
                'Source employee uses Isolated access mode, which is not supported on cloud hosts or this coding engine. Confirm switching this clone to Trusted access to continue.',
                '原员工使用隔离访问模式，云端主机或当前编码引擎暂不支持该模式。请确认将克隆员工切换为受信任访问模式后继续。',
              )}
            </small>
          </span>
        </label>
      )}

      {/* 6. Truthful Inherited vs. Isolated Banner */}
      <section className="clone-contract-banner" aria-label={uiText('What is copied vs. isolated')}>
        <div className="clone-contract-row is-inherited">
          <Icon name="pass" />
          <div>
            <strong>{uiText('Inherited')}</strong>
            <p>
              {resolvedTier === 'native'
                ? wording(
                    'Full conversation memory, character and role settings copied into an independent copy.',
                    '完整对话记忆、形象与角色设置将复制到独立的新员工中。',
                  )
                : resolvedTier === 'native-seeded' && (effectiveMessageCount > 0 || memoryFileCount > 0)
                  ? wording(
                      `Conversation memory (${effectiveMessageCount} messages) is carried over into ${ENGINE_DEFINITIONS[targetEngine].label} for seamless continuation.`,
                      `对话记忆（${effectiveMessageCount} 条消息）将直接迁移到 ${ENGINE_DEFINITIONS[targetEngine].label} 中以无缝续接。`,
                    )
                  : effectiveMessageCount > 0
                    ? uiText(
                        'Full conversation memory ({0} messages) synced seamlessly into {1}, plus character and role settings.',
                        [effectiveMessageCount, ENGINE_DEFINITIONS[targetEngine].label],
                      )
                    : uiText('Character, role and model settings copied into an independent fresh session.')}
            </p>
          </div>
        </div>
        <div className="clone-contract-row is-isolated">
          <Icon name="info" />
          <div>
            <strong>{uiText('Isolated')}</strong>
            <p>
              {uiText('Runs independently on {0} ({1}). Deleting one employee does not delete the other.', [
                ENGINE_DEFINITIONS[targetEngine].label,
                targetHostLabel,
              ])}{' '}
              {sameFolderBound
                ? uiText('Binding the same folder shares existing workspace files directly.')
                : canCopyWorkspaceFiles && copyWorkspaceFiles
                  ? uiText('Source workspace files will be copied into the cloned directory; background processes are not copied.')
                  : uiText('Workspace files and background processes are not copied automatically.')}
            </p>
          </div>
        </div>
      </section>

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
