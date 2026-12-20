import fs from 'node:fs'
import path, { dirname, posix, resolve, win32 } from 'node:path'
import { assertEngineWorkspace, engineDefinition, isEngine, isNativeAcp } from '../shared/engines'
import { assertManagementKind } from '../shared/management'
import type { RemoteTarget } from '../shared/remote'
import {
  employeeSettings,
  type CloneContextMode,
  type EffortLevel,
  type EmployeeKind,
  type Engine,
  type PermissionMode,
  type StoredSession,
} from '../shared/types'
import { callerEmployee, isAppAdministrator, isGlobal, requestContext } from './authorization'
import { CLONED_CONTEXT_DIR_NAME, extractSourceHistory, readLocalWorkspaceMemory } from './clone-context'
import { readRemoteWorkspaceMemoryWithWarnings } from './clone-remote'
import { supportsNativeSessionSeeding } from './clone-seeders'
import { cloudHostTarget, getCloudHost } from './cloud-hosts'
import { checkCloudNative } from './cloud-native'
import { defaultEmployeeModel, engineModels } from './engine-models'
import { assertEngineExecutable } from './engines/registry'
import { hostRights } from './host-access'
import { assertConfinedLocalPath } from './migration-job'
import type { MigrationEndpoint } from './storage-migration'
import { employeeFields, getPreferences, readStoreReadOnly } from './store'
import { checkRemote, hostConnectionId, remoteFiles, resolveEmployeeWorkspace } from './tunnel'
import { centralizedWorkspacesRoot, employeeDestination, executionEmployee } from './workspaces'

export type CloneArgs = {
  title: string
  folderName?: string
  cwd?: string
  directoryMode?: 'default' | 'bind'
  engine?: Engine
  kind?: EmployeeKind
  hostId?: string | null
  remoteDir?: string
  model?: string | null
  effort?: EffortLevel | 'default' | null
  thinking?: boolean
  permissionMode?: PermissionMode
  accessMode?: 'trusted' | 'isolated'
  contextMode?: CloneContextMode
  includeWorkspaceMemory?: boolean
  copyWorkspaceFiles?: boolean
}

export type ClonePreviewArgs = Partial<
  Pick<
    CloneArgs,
    'engine' | 'kind' | 'hostId' | 'remoteDir' | 'title' | 'folderName' | 'directoryMode' | 'cwd' | 'includeWorkspaceMemory'
  >
>

export type ClonePreviewResult = {
  messageCount: number
  historySource: 'transcript' | 'native' | 'direct' | 'empty'
  workspaceMemoryFiles: string[]
  recommendedMode: 'native' | 'native-seeded' | 'portable'
  supportsNativeSeeding: boolean
  targetHostReachable: boolean
  targetEngineReady: boolean
  targetEngineError?: string
  defaultTargetCwd?: string
  requiresTrustedAccess?: boolean
  warnings: string[]
}

export const COPY_EXCLUDED_ARTIFACTS = [CLONED_CONTEXT_DIR_NAME, '.DS_Store', '.git/index.lock'] as const

export function computeNativeForkBlockReason(params: {
  source: StoredSession
  sourceConfig: ReturnType<typeof employeeSettings>
  sourceKind: EmployeeKind
  targetEngine: Engine
  sameEngine: boolean
  sameHost: boolean
  sameKind: boolean
}): string | undefined {
  const { source, sourceConfig, sourceKind, targetEngine, sameEngine, sameHost, sameKind } = params
  if (!sameEngine) {
    return 'Native fork requires the same Coding Agent engine'
  }
  if (!sameHost || !sameKind) {
    return 'Native fork requires the same execution host and worker kind'
  }
  if (!engineDefinition(targetEngine).capabilities.clone) {
    return `${engineDefinition(targetEngine).label} does not support native session cloning`
  }
  if (sourceKind === 'cloud-native-worker' && source.engine === 'claude') {
    return '云端 Claude Code 会话克隆尚未提供可靠的原生复制接口；原会话保持不变'
  }
  if (source.nativeConfigRoot) {
    return 'Isolated native-history cloning is not supported by the current adapter'
  }
  if (
    sourceConfig.mode === 'cloud' &&
    sourceKind !== 'cloud-native-worker' &&
    source.engine === 'codex' &&
    source.threadId &&
    source.codexExecution !== 'native-v1'
  ) {
    return '请先打开原员工完成云端会话迁移，再克隆'
  }
  return undefined
}

export function buildCloneEndpoint(params: {
  isCloud: boolean
  cwd: string
  hostId?: string
  hostName?: string
  remote?: RemoteTarget
}): MigrationEndpoint {
  if (params.isCloud && params.hostId && params.remote) {
    const paths = params.remote.os === 'windows' ? win32 : posix
    const dir = paths.resolve(params.cwd)
    const parent = paths.dirname(dir)
    const base = paths.basename(dir)
    return {
      kind: 'remote',
      directory: dir,
      parentDirectory: parent,
      folderName: base,
      hostId: params.hostId,
      hostName: params.hostName,
      remote: { ...params.remote, directory: dir },
      parentRemote: { ...params.remote, directory: parent },
    }
  }
  const dir = fs.existsSync(params.cwd) ? fs.realpathSync(params.cwd) : resolve(params.cwd)
  return {
    kind: 'local',
    directory: dir,
    parentDirectory: dirname(dir),
    folderName: path.basename(dir),
  }
}

export async function cleanupCopiedExcludedArtifacts(params: {
  targetIsCloud: boolean
  cwd: string
  targetHostId?: string
  targetRemote?: RemoteTarget
  remoteFilesImpl?: typeof remoteFiles
}): Promise<void> {
  if (!params.targetIsCloud) {
    for (const rel of COPY_EXCLUDED_ARTIFACTS) {
      const full = path.join(params.cwd, rel)
      try {
        if (fs.existsSync(full) && !fs.lstatSync(full).isSymbolicLink()) {
          fs.rmSync(full, { recursive: true, force: true })
        }
      } catch {
        /* best effort */
      }
    }
    return
  }
  if (!params.targetHostId || !params.targetRemote) return
  const callRemote = params.remoteFilesImpl ?? remoteFiles
  const connId = hostConnectionId(params.targetHostId)
  const targetRemote = { ...params.targetRemote, directory: params.cwd }
  for (const rel of COPY_EXCLUDED_ARTIFACTS) {
    try {
      await callRemote(connId, targetRemote, 'remove-directory', {
        path: rel,
        protectedPaths: [],
        allowRoot: false,
      })
    } catch {
      try {
        await callRemote(connId, targetRemote, 'copy-remove', { path: rel })
      } catch {
        await callRemote(connId, targetRemote, 'channel-delete-files', { paths: [rel] }).catch(() => {})
      }
    }
  }
}

// The preview and the write use the same destination, folder and continuity rules.
export function planClone(id: string, args: ClonePreviewArgs) {
  const store = readStoreReadOnly()
  const stored = store.sessions.find((c) => c.id === id && !c.deleting)
  if (!stored) throw new Error('Unknown employee')
  const source = executionEmployee(store, stored)
  const sourceConfig = employeeSettings(store, source)
  const sourceKind: EmployeeKind = source.kind ?? 'worker'
  const sourceHostId = sourceConfig.mode === 'cloud' ? sourceConfig.hostId : undefined

  if (args.engine !== undefined && !isEngine(args.engine)) {
    throw new Error('Unknown engine')
  }
  const targetEngine = args.engine ?? source.engine
  const { explicitLocal, targetHostId, targetKind } = employeeDestination(sourceHostId, sourceKind, targetEngine, args)
  const targetWorkspaceMode = targetHostId ? 'cloud' : !explicitLocal && sourceConfig.mode === 'work' ? 'work' : 'local'
  const targetSettingsMode = targetWorkspaceMode === 'local' ? 'build' : targetWorkspaceMode
  const sameHost = targetSettingsMode === sourceConfig.mode && targetHostId === sourceHostId
  const sameEngine = targetEngine === source.engine
  const sameKind = targetKind === sourceKind
  const targetRemoteDir = targetHostId ? args.remoteDir?.trim() || (sameHost ? sourceConfig.directory : undefined) : undefined
  const nativeForkBlockReason = computeNativeForkBlockReason({
    source,
    sourceConfig,
    sourceKind,
    targetEngine,
    sameEngine,
    sameHost,
    sameKind,
  })
  const canNativeSeed = supportsNativeSessionSeeding(targetEngine, targetKind, targetWorkspaceMode)
  const recommendedMode: ClonePreviewResult['recommendedMode'] = !nativeForkBlockReason
    ? 'native'
    : canNativeSeed
      ? 'native-seeded'
      : 'portable'

  const title = args.title?.trim() || `${source.title} Copy`
  const cwd = args.cwd?.trim() || undefined
  const directoryMode = args.directoryMode ?? (cwd ? 'bind' : 'default')
  const folderName = args.folderName?.trim() || undefined
  const workspaceRequest = {
    title,
    cwd,
    folderName,
    directoryMode,
    ...(targetWorkspaceMode === 'work'
      ? { id: source.id }
      : {
          workspaceMode: targetWorkspaceMode,
          hostId: targetHostId ?? null,
          remoteDir: targetRemoteDir,
          ...(targetHostId && sameHost && directoryMode === 'bind' ? { id: source.id } : {}),
        }),
  } satisfies Parameters<typeof resolveEmployeeWorkspace>[1]
  return {
    store,
    stored,
    source,
    sourceConfig,
    sourceKind,
    sourceHostId,
    targetEngine,
    targetKind,
    targetHostId,
    targetWorkspaceMode,
    targetSettingsMode,
    targetRemoteDir,
    sameHost,
    sameRuntime: sameHost && sameKind && sameEngine,
    nativeForkBlockReason,
    canNativeSeed,
    recommendedMode,
    workspaceRequest,
  } as const
}

export type PlannedClone = ReturnType<typeof planClone>

/**
 * Preview clone context availability, recommended continuity tier, workspace memory files,
 * and target host/engine readiness without mutating any state or creating an employee.
 */
export async function previewEmployeeClone(id: string, args: ClonePreviewArgs = {}): Promise<ClonePreviewResult> {
  const {
    store,
    source,
    sourceConfig,
    sourceHostId,
    targetEngine,
    targetHostId,
    targetKind,
    targetSettingsMode,
    targetWorkspaceMode,
    targetRemoteDir,
    canNativeSeed,
    recommendedMode,
    workspaceRequest,
  } = planClone(id, args)
  const warnings: string[] = []
  const principal = requestContext().principal
  const requiresTrustedAccess =
    source.accessMode === 'isolated' &&
    (targetWorkspaceMode === 'cloud' ||
      isNativeAcp(targetEngine) ||
      process.platform !== 'darwin' ||
      !fs.existsSync('/usr/bin/sandbox-exec'))

  // Extract history count and source accurately (including native/cloud-native fallback).
  const extracted = await extractSourceHistory(source)
  const messageCount = extracted.items.filter((item) => item.role === 'user' || item.role === 'assistant').length

  // Discover workspace memory files (respecting cloud host read authorization).
  const workspaceMemoryFiles: string[] = []
  if (args.includeWorkspaceMemory !== false) {
    if (sourceConfig.mode === 'cloud' && sourceHostId && source.remote) {
      if (isAppAdministrator(principal) || hostRights(sourceHostId, principal).read) {
        const remoteMem = await readRemoteWorkspaceMemoryWithWarnings({
          connId: hostConnectionId(sourceHostId),
          remote: source.remote,
          cwd: source.cwd,
          remoteBase: source.remoteRoot ?? sourceConfig.directory ?? source.cwd,
        })
        workspaceMemoryFiles.push(...remoteMem.files.map((f) => f.relativePath))
        warnings.push(...remoteMem.warnings)
      } else {
        warnings.push('Host read authorization is required to inspect workspace memory on the source cloud host')
      }
    } else if (sourceConfig.mode !== 'cloud') {
      workspaceMemoryFiles.push(...readLocalWorkspaceMemory(source.cwd).map((f) => f.relativePath))
    }
  }

  // Probe target host reachability and engine readiness.
  let targetHostReachable = targetWorkspaceMode !== 'cloud'
  let targetEngineReady = true
  let targetEngineError: string | undefined

  try {
    assertEngineWorkspace(targetEngine, targetSettingsMode, targetKind)
    assertManagementKind({ kind: targetKind, managementRole: 'employee' }, false, targetWorkspaceMode === 'cloud')
  } catch (error) {
    targetEngineReady = false
    targetEngineError = (error as Error).message
  }

  if (targetEngineReady) {
    if (targetWorkspaceMode === 'cloud') {
      if (!targetHostId) {
        targetHostReachable = false
        targetEngineReady = false
        targetEngineError = '请先选择已注册的云主机'
      } else {
        try {
          if (targetKind === 'cloud-native-worker') {
            try {
              await checkCloudNative(targetHostId, targetEngine, targetRemoteDir)
              targetHostReachable = true
              targetEngineReady = true
            } catch (error) {
              const message = (error as Error).message
              targetEngineReady = false
              targetEngineError = message
              targetHostReachable = !/ssh|timed?\s*out|unreachable|refused|connect|host|tunnel/i.test(message)
            }
          } else {
            try {
              await checkRemote(cloudHostTarget(targetHostId, targetRemoteDir))
              targetHostReachable = true
            } catch (error) {
              targetHostReachable = false
              warnings.push(`Cloud host reachability check failed: ${(error as Error).message}`)
            }
            try {
              await assertEngineExecutable(targetEngine)
              targetEngineReady = true
            } catch (error) {
              targetEngineReady = false
              targetEngineError = (error as Error).message
            }
          }
        } catch (error) {
          targetHostReachable = false
          targetEngineReady = false
          targetEngineError = (error as Error).message
        }
      }
    } else {
      try {
        await assertEngineExecutable(targetEngine)
        targetEngineReady = true
      } catch (error) {
        targetEngineReady = false
        targetEngineError = (error as Error).message
      }
    }
  }

  // Best-effort default target workspace path preview.
  let defaultTargetCwd: string | undefined
  try {
    const previewResolved = await resolveEmployeeWorkspace(store, { ...workspaceRequest, preview: true })
    defaultTargetCwd = previewResolved.cwd
  } catch {
    /* non-fatal preview */
  }

  return {
    messageCount,
    historySource: messageCount > 0 ? extracted.sourceUsed : 'empty',
    workspaceMemoryFiles,
    recommendedMode,
    supportsNativeSeeding: canNativeSeed,
    targetHostReachable,
    targetEngineReady,
    ...(targetEngineError ? { targetEngineError } : {}),
    ...(defaultTargetCwd ? { defaultTargetCwd } : {}),
    ...(requiresTrustedAccess ? { requiresTrustedAccess: true } : {}),
    warnings,
  }
}

export async function validateAndPrepareCloneSettings(plan: PlannedClone, args: CloneArgs) {
  const {
    store,
    source,
    sourceHostId,
    targetEngine,
    targetHostId,
    targetKind,
    targetWorkspaceMode,
    targetSettingsMode,
    targetRemoteDir,
    sameRuntime,
    nativeForkBlockReason,
    canNativeSeed,
    recommendedMode,
    workspaceRequest,
  } = plan
  const cleanCwdInput = workspaceRequest.cwd

  if ((args as Record<string, unknown>).remote !== undefined) {
    throw new Error('请先在 Cloud Hosts 中登记云主机，再通过 hostId 绑定员工')
  }
  employeeFields({ title: args.title })
  const title = args.title?.trim()
  if (!title) throw new Error('请填写克隆员工的名称')
  if (args.thinking !== undefined && typeof args.thinking !== 'boolean') {
    throw new Error('thinking must be a boolean; CLI uses --thinking on|off')
  }
  if (args.includeWorkspaceMemory !== undefined && typeof args.includeWorkspaceMemory !== 'boolean') {
    throw new Error('includeWorkspaceMemory must be a boolean')
  }
  if (args.copyWorkspaceFiles !== undefined && typeof args.copyWorkspaceFiles !== 'boolean') {
    throw new Error('copyWorkspaceFiles must be a boolean')
  }
  if (args.accessMode !== undefined && !['trusted', 'isolated'].includes(args.accessMode)) {
    throw new Error('Invalid process access mode')
  }
  if (
    args.contextMode !== undefined &&
    !['auto', 'native', 'native-seeded', 'portable'].includes(args.contextMode)
  ) {
    throw new Error('contextMode must be auto, native, native-seeded, or portable')
  }
  if (
    args.permissionMode !== undefined &&
    !['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'].includes(args.permissionMode)
  ) {
    throw new Error('Invalid engine permission mode')
  }
  const includeWorkspaceMemory = args.includeWorkspaceMemory ?? true
  const copyWorkspaceFiles = args.copyWorkspaceFiles === true

  assertEngineWorkspace(targetEngine, targetSettingsMode, targetKind)
  assertManagementKind({ kind: targetKind, managementRole: 'employee' }, false, targetWorkspaceMode === 'cloud')

  const principal = requestContext().principal
  let targetHostName: string | undefined
  if (targetHostId) {
    const host = getCloudHost(targetHostId)
    targetHostName = host.name
    cloudHostTarget(targetHostId, targetRemoteDir)
    if (!isAppAdministrator(principal) && !hostRights(targetHostId, principal).write) {
      throw new Error('Host write authorization required to clone an employee onto this cloud host')
    }
  }
  const canReadSourceHost = !sourceHostId || isAppAdministrator(principal) || hostRights(sourceHostId, principal).read
  if (args.includeWorkspaceMemory === true && !canReadSourceHost) {
    throw new Error('Host read authorization required to include workspace memory from the source cloud host')
  }
  if (copyWorkspaceFiles && !canReadSourceHost) {
    throw new Error('Host read authorization required to copy workspace files from the source cloud host')
  }

  // Fail closed for strict isolation: never silently downgrade isolated -> trusted.
  const callerCard = principal.kind === 'agent' ? callerEmployee(principal) : undefined
  const callerMode = callerCard?.accessMode ?? 'trusted'
  const sourceMode = source.accessMode ?? 'trusted'
  if (!isAppAdministrator(principal) && (callerMode === 'isolated' || sourceMode === 'isolated') && args.accessMode === 'trusted') {
    throw new Error('Only the user or Secretary may downgrade an isolated employee to trusted execution')
  }
  const effectiveAccessMode: 'trusted' | 'isolated' =
    callerMode === 'isolated' || (!isAppAdministrator(principal) && sourceMode === 'isolated')
      ? 'isolated'
      : isGlobal(principal)
        ? (args.accessMode ?? sourceMode)
        : callerMode
  if (
    effectiveAccessMode === 'isolated' &&
    (targetWorkspaceMode === 'cloud' ||
      isNativeAcp(targetEngine) ||
      process.platform !== 'darwin' ||
      !fs.existsSync('/usr/bin/sandbox-exec'))
  ) {
    throw new Error(
      'Strict isolated execution is not supported on this target engine or cloud host; explicitly pass accessMode="trusted" to downgrade',
    )
  }

  // Local path confinement for non-admin callers (Manager/Governor: canonical realpath + no escaping symlinks).
  if (!isAppAdministrator(principal) && targetWorkspaceMode === 'local' && cleanCwdInput) {
    assertConfinedLocalPath(
      centralizedWorkspacesRoot(store),
      cleanCwdInput,
      'Manager-created workspace must stay inside the unified workspaces root',
    )
  }

  const requestedContextMode: CloneContextMode = args.contextMode ?? 'auto'
  if (requestedContextMode === 'native' && nativeForkBlockReason) throw new Error(nativeForkBlockReason)
  if (requestedContextMode === 'native-seeded' && !canNativeSeed) {
    throw new Error(`${engineDefinition(targetEngine).label} (${targetKind}) does not support native session seeding`)
  }
  const resolvedMode = requestedContextMode === 'auto' ? recommendedMode : requestedContextMode

  if (targetKind === 'cloud-native-worker') {
    await checkCloudNative(targetHostId!, targetEngine, targetRemoteDir)
  } else if (targetWorkspaceMode === 'cloud' && targetHostId) {
    await checkRemote(cloudHostTarget(targetHostId, targetRemoteDir))
  }

  const explicitModel = typeof args.model === 'string' ? args.model.trim() : ''
  const model =
    explicitModel ||
    (args.model !== null && sameRuntime
      ? source.model
      : targetKind === 'cloud-native-worker'
        ? (await engineModels(targetEngine, targetKind, targetHostId, undefined, targetRemoteDir)).defaultModel
        : defaultEmployeeModel(targetEngine, targetKind))

  const effort: EffortLevel | undefined =
    targetEngine === 'cline' || targetEngine === 'pi'
      ? undefined
      : args.effort !== undefined
        ? args.effort === 'default' || args.effort === null
          ? undefined
          : args.effort
        : sameRuntime
          ? source.effort
          : undefined

  const thinking =
    targetEngine === 'claude' ? (args.thinking ?? (sameRuntime ? (source.thinking ?? false) : false)) : false

  let permissionMode: PermissionMode =
    args.permissionMode ?? source.permissionMode ?? getPreferences().defaultPermissionMode ?? 'bypassPermissions'
  if (permissionMode === 'plan' && !engineDefinition(targetEngine).capabilities.plan) {
    permissionMode = 'default'
  }
  const planMode = sameRuntime && engineDefinition(targetEngine).capabilities.plan ? (source.planMode ?? false) : false
  const fastMode = sameRuntime && (targetEngine === 'codex' || targetEngine === 'claude') ? (source.fastMode ?? false) : false

  return {
    title,
    includeWorkspaceMemory,
    copyWorkspaceFiles,
    principal,
    targetHostName,
    canReadSourceHost,
    effectiveAccessMode,
    requestedContextMode,
    resolvedMode,
    model,
    effort,
    thinking,
    permissionMode,
    planMode,
    fastMode,
  }
}
