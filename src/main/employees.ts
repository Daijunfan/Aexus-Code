import fs from 'node:fs'
import path, { dirname, posix, resolve, win32 } from 'node:path'
import { assertEngineWorkspace, engineDefinition, isEngine, isNativeAcp } from '../shared/engines'
import { assertManagementKind } from '../shared/management'
import type { RemoteTarget } from '../shared/remote'
import { storageFolderName } from '../shared/storage-folder'
import {
  employeeSettings,
  nativeSessionRefs,
  type CloneContextMode,
  type ClonedContextState,
  type EffortLevel,
  type EmployeeKind,
  type Engine,
  type PermissionMode,
  type StoredSession,
} from '../shared/types'
import { authorize, callerEmployee, isAppAdministrator, isGlobal, requestContext } from './authorization'
import {
  CLONED_CONTEXT_DIR_NAME,
  buildPortableContextPack,
  deleteClonedContext,
  extractSourceHistory,
  readLocalWorkspaceMemory,
  rollbackLocalClonedContext,
  writeClonedContextPrompt,
  writeLocalClonedContext,
  type WorkspaceMemoryFile,
} from './clone-context'
import {
  readRemoteWorkspaceMemoryWithWarnings,
  rollbackRemoteCloneWorkspace,
  writeRemoteClonedContext,
} from './clone-remote'
import { seedTargetNativeSession, supportsNativeSessionSeeding } from './clone-seeders'
import { cloudHostDisplayName, cloudHostTarget, getCloudHost } from './cloud-hosts'
import { checkCloudNative } from './cloud-native'
import { copyDirectHistory, deleteDirectHistory } from './direct-messages'
import { defaultEmployeeModel, engineModels } from './engine-models'
import { assertEngineExecutable } from './engines/registry'
import { hostRights } from './host-access'
import { readyInitialization } from './initialization-state'
import { deleteNativeSessions, forkEmployeeContext } from './native-sessions'
import { ensureEmployeeBootstrap, provisionEmployee } from './plugins/documents'
import { newSessionId, reserveEmployee } from './sessions'
import { transferMigrationDirectory, type MigrationEndpoint } from './storage-migration'
import { employeeFields, getPreferences, patchSession, readStore } from './store'
import { copyTranscript, deleteTranscript, seedTranscript } from './transcripts'
import { checkRemote, hostConnectionId, remoteFiles, resolveEmployeeWorkspace } from './tunnel'
import {
  centralizedWorkspacesRoot,
  employeeRoot,
  executionEmployee,
  inside,
  invalidateWorkspacePathCache,
} from './workspaces'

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

export type ClonePreviewArgs = {
  engine?: Engine
  kind?: EmployeeKind
  hostId?: string | null
  remoteDir?: string
  title?: string
  folderName?: string
  directoryMode?: 'default' | 'bind'
  cwd?: string
  includeWorkspaceMemory?: boolean
}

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

const COPY_EXCLUDED_ARTIFACTS = [CLONED_CONTEXT_DIR_NAME, '.DS_Store', '.git/index.lock'] as const

const hostDisplayName = cloudHostDisplayName

function computeNativeForkBlockReason(params: {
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

function buildCloneEndpoint(params: {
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

async function cleanupCopiedExcludedArtifacts(params: {
  targetIsCloud: boolean
  cwd: string
  targetHostId?: string
  targetRemote?: RemoteTarget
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
  const connId = hostConnectionId(params.targetHostId)
  const targetRemote = { ...params.targetRemote, directory: params.cwd }
  for (const rel of COPY_EXCLUDED_ARTIFACTS) {
    try {
      await remoteFiles(connId, targetRemote, 'delete', { path: rel })
    } catch {
      /* absent or non-removable */
    }
  }
}

/**
 * Preview clone context availability, recommended continuity tier, workspace memory files,
 * and target host/engine readiness without mutating any state or creating an employee.
 */
export async function previewEmployeeClone(id: string, args: ClonePreviewArgs = {}): Promise<ClonePreviewResult> {
  const store = readStore()
  const stored = store.sessions.find((c) => c.id === id && !c.deleting)
  if (!stored) throw new Error('Unknown employee')
  const source = executionEmployee(store, stored)
  const sourceConfig = employeeSettings(store, source)
  const sourceKind: EmployeeKind = source.kind ?? 'worker'
  const sourceHostId = sourceConfig.mode === 'cloud' ? sourceConfig.hostId : undefined

  if (args.engine !== undefined && !isEngine(args.engine)) {
    throw new Error('Unknown engine')
  }
  if (args.kind !== undefined && !['worker', 'cloud-native-worker'].includes(args.kind)) {
    throw new Error('Only Local or Cloud Native Worker employees are supported')
  }

  const targetEngine: Engine = args.engine ?? source.engine
  const explicitLocal = args.hostId === null || args.hostId === ''
  const explicitHostId = typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : undefined
  const targetHostId = explicitLocal ? undefined : (explicitHostId ?? sourceHostId)

  const targetWorkspaceMode: 'local' | 'cloud' | 'work' = targetHostId
    ? 'cloud'
    : !explicitLocal && sourceConfig.mode === 'work'
      ? 'work'
      : 'local'
  const targetSettingsMode: 'build' | 'cloud' | 'work' =
    targetWorkspaceMode === 'local' ? 'build' : targetWorkspaceMode
  const targetKind: EmployeeKind =
    args.kind ??
    (targetWorkspaceMode !== 'cloud'
      ? 'worker'
      : sourceKind === 'cloud-native-worker' && (targetEngine === 'codex' || targetEngine === 'claude')
        ? 'cloud-native-worker'
        : 'worker')

  const sourceModeNormalized = sourceConfig.mode === 'build' ? 'local' : sourceConfig.mode
  const sameHost = targetWorkspaceMode === sourceModeNormalized && targetHostId === sourceHostId
  const sameEngine = targetEngine === source.engine
  const sameKind = targetKind === sourceKind
  const targetRemoteDir =
    targetWorkspaceMode === 'cloud'
      ? args.remoteDir?.trim() || (sameHost ? sourceConfig.directory : undefined)
      : undefined

  const warnings: string[] = []
  const principal = requestContext().principal
  const requiresTrustedAccess =
    source.accessMode === 'isolated' && (targetWorkspaceMode === 'cloud' || isNativeAcp(targetEngine))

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

  // Compute recommended tier.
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
  const recommendedMode: 'native' | 'native-seeded' | 'portable' = !nativeForkBlockReason
    ? 'native'
    : canNativeSeed
      ? 'native-seeded'
      : 'portable'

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
          getCloudHost(targetHostId)
          const targetRemote = cloudHostTarget(targetHostId, targetRemoteDir)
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
              await checkRemote(targetRemote)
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
    const previewTitle = args.title?.trim() || `${source.title} Copy`
    const previewMode = args.directoryMode ?? (args.cwd?.trim() ? 'bind' : 'default')
    const previewReq =
      targetWorkspaceMode === 'cloud' && targetHostId
        ? {
            title: previewTitle,
            folderName: args.folderName?.trim() || undefined,
            cwd: args.cwd?.trim() || undefined,
            directoryMode: previewMode,
            workspaceMode: 'cloud' as const,
            hostId: targetHostId,
            remoteDir: targetRemoteDir,
            ...(sameHost && previewMode === 'bind' ? { id: source.id } : {}),
          }
        : targetWorkspaceMode === 'work'
          ? {
              title: previewTitle,
              folderName: args.folderName?.trim() || undefined,
              cwd: args.cwd?.trim() || undefined,
              directoryMode: previewMode,
              id: source.id,
            }
          : {
              title: previewTitle,
              folderName: args.folderName?.trim() || undefined,
              cwd: args.cwd?.trim() || undefined,
              directoryMode: previewMode,
              workspaceMode: 'local' as const,
              hostId: null,
            }
    const previewResolved = await resolveEmployeeWorkspace(store, { ...previewReq, preview: true })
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

/**
 * Clone an employee across any engine or execution host with an independent session,
 * independent cleanup ownership, and seamless 3-tier conversation continuity:
 * 1. Native fork (same engine + same host + fork-capable)
 * 2. Native session seeding (Claude / Codex / Pi across engines & hosts)
 * 3. Seamless portable continuity handoff (ACP engines & automatic fallback)
 */
export async function cloneEmployee(id: string, args: CloneArgs) {
  const targetId = newSessionId()
  const release = reserveEmployee(id, 'clone:' + targetId)

  let cwd: string | undefined
  let created = false
  let native: Partial<StoredSession> = {}
  let targetWorkspaceMode: 'local' | 'cloud' | 'work' = 'local'
  let targetHostId: string | undefined
  let resolvedRemote: RemoteTarget | undefined
  let resolvedRemoteRoot: string | undefined
  let writtenRemoteContextDir: string | undefined
  let writtenLocalContextDir: string | undefined
  let createdLocalContextBaseDir = false
  let wroteCorePrompt = false
  let wroteTranscript = false
  let wroteDirect = false
  let seededRollback: (() => Promise<void>) | undefined
  let stagedTransferRollback: (() => Promise<void>) | undefined

  const store = readStore()
  const stored = store.sessions.find((c) => c.id === id)!
  const source = executionEmployee(store, stored)
  const sourceConfig = employeeSettings(store, source)
  const sourceKind: EmployeeKind = source.kind ?? 'worker'
  const sourceHostId = sourceConfig.mode === 'cloud' ? sourceConfig.hostId : undefined
  const sourceHostName = sourceHostId ? hostDisplayName(sourceHostId, source.remote?.host) : undefined

  try {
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
    if (args.kind !== undefined && !['worker', 'cloud-native-worker'].includes(args.kind)) {
      throw new Error('Only Local or Cloud Native Worker employees are supported')
    }
    if (args.engine !== undefined && !isEngine(args.engine)) {
      throw new Error('Unknown engine')
    }

    const includeWorkspaceMemory = args.includeWorkspaceMemory ?? true
    const copyWorkspaceFiles = args.copyWorkspaceFiles === true

    const targetEngine: Engine = args.engine ?? source.engine
    const explicitLocal = args.hostId === null || args.hostId === ''
    const explicitHostId = typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : undefined
    targetHostId = explicitLocal ? undefined : (explicitHostId ?? sourceHostId)

    if (targetHostId) {
      targetWorkspaceMode = 'cloud'
    } else if (!explicitLocal && sourceConfig.mode === 'work') {
      targetWorkspaceMode = 'work'
    } else {
      targetWorkspaceMode = 'local'
    }

    const targetSettingsMode: 'build' | 'cloud' | 'work' =
      targetWorkspaceMode === 'local' ? 'build' : targetWorkspaceMode
    const targetKind: EmployeeKind =
      args.kind ??
      (targetWorkspaceMode !== 'cloud'
        ? 'worker'
        : sourceKind === 'cloud-native-worker' && (targetEngine === 'codex' || targetEngine === 'claude')
          ? 'cloud-native-worker'
          : 'worker')

    const sourceModeNormalized = sourceConfig.mode === 'build' ? 'local' : sourceConfig.mode
    const sameHost = targetWorkspaceMode === sourceModeNormalized && targetHostId === sourceHostId
    const sameEngine = targetEngine === source.engine
    const sameKind = targetKind === sourceKind
    const sameRuntime = sameEngine && sameHost && sameKind

    const targetRemoteDir =
      targetWorkspaceMode === 'cloud'
        ? args.remoteDir?.trim() || (sameHost ? sourceConfig.directory : undefined)
        : undefined

    // Validate engine/workspace/kind boundaries before any side effects.
    assertEngineWorkspace(targetEngine, targetSettingsMode, targetKind)
    assertManagementKind({ kind: targetKind, managementRole: 'employee' }, false, targetWorkspaceMode === 'cloud')

    // Validate host registration & per-host authorization for non-appAdministrator agents (e.g. Governor).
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
    const requestedAccessMode = args.accessMode ?? source.accessMode ?? 'trusted'
    const effectiveAccessMode = isGlobal(principal)
      ? requestedAccessMode
      : (callerEmployee(principal)!.accessMode ?? 'trusted')
    if (effectiveAccessMode === 'isolated' && (targetWorkspaceMode === 'cloud' || isNativeAcp(targetEngine))) {
      throw new Error(
        'Strict isolated execution is not supported on this target engine or cloud host; explicitly pass accessMode="trusted" to downgrade',
      )
    }

    // Local path confinement for non-global callers (defense-in-depth, matching card.create).
    const cleanCwdInput = args.cwd?.trim() || undefined
    if (!isGlobal(principal) && targetWorkspaceMode === 'local' && cleanCwdInput) {
      const root = centralizedWorkspacesRoot(store)
      const candidate = resolve(root, cleanCwdInput)
      if (!inside(root, candidate)) {
        throw new Error('Manager-created workspace must stay inside the unified workspaces root')
      }
    }

    // Determine 3-tier continuity mode: native fork -> native-seeded -> portable.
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

    const requestedContextMode: CloneContextMode = args.contextMode ?? 'auto'
    let resolvedMode: 'native' | 'native-seeded' | 'portable'
    if (requestedContextMode === 'native') {
      if (nativeForkBlockReason) throw new Error(nativeForkBlockReason)
      resolvedMode = 'native'
    } else if (requestedContextMode === 'native-seeded') {
      if (!canNativeSeed) {
        throw new Error(`${engineDefinition(targetEngine).label} (${targetKind}) does not support native session seeding`)
      }
      resolvedMode = 'native-seeded'
    } else if (requestedContextMode === 'portable') {
      resolvedMode = 'portable'
    } else {
      resolvedMode = !nativeForkBlockReason ? 'native' : canNativeSeed ? 'native-seeded' : 'portable'
    }

    // Probe target cloud host before provisioning.
    if (targetKind === 'cloud-native-worker') {
      await checkCloudNative(targetHostId!, targetEngine, targetRemoteDir)
    } else if (targetWorkspaceMode === 'cloud' && targetHostId) {
      await checkRemote(cloudHostTarget(targetHostId, targetRemoteDir))
    }

    // Resolve target model, effort, thinking, and permission settings safely for target engine/host.
    const explicitModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined
    let model: string | undefined
    if (explicitModel) {
      model = explicitModel
    } else if (args.model === null) {
      model =
        targetKind === 'cloud-native-worker'
          ? (await engineModels(targetEngine, targetKind, targetHostId, undefined, targetRemoteDir)).defaultModel
          : defaultEmployeeModel(targetEngine, targetKind)
    } else if (sameRuntime) {
      model = source.model
    } else if (targetKind === 'cloud-native-worker') {
      model = (await engineModels(targetEngine, targetKind, targetHostId, undefined, targetRemoteDir)).defaultModel
    } else {
      model = defaultEmployeeModel(targetEngine, targetKind)
    }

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
    const remoteAdmin =
      sameRuntime && targetWorkspaceMode === 'cloud' && targetKind === 'worker' && targetEngine === 'codex'
        ? (source.remoteAdmin ?? false)
        : false

    // Resolve & provision target workspace (preview first, then create/bind).
    // Only pass id: source.id on same-host bind mode so default mode never collides with source.cwd.
    const mode = args.directoryMode ?? (cleanCwdInput ? 'bind' : 'default')
    const cleanFolderName = args.folderName?.trim() || undefined
    const workspaceRequest =
      targetWorkspaceMode === 'cloud'
        ? {
            title,
            folderName: cleanFolderName,
            cwd: cleanCwdInput,
            directoryMode: mode,
            workspaceMode: 'cloud' as const,
            hostId: targetHostId!,
            remoteDir: targetRemoteDir,
            ...(sameHost && mode === 'bind' ? { id: source.id } : {}),
          }
        : targetWorkspaceMode === 'work'
          ? {
              title,
              folderName: cleanFolderName,
              cwd: cleanCwdInput,
              directoryMode: mode,
              id: source.id,
            }
          : {
              title,
              folderName: cleanFolderName,
              cwd: cleanCwdInput,
              directoryMode: mode,
              workspaceMode: 'local' as const,
              hostId: null,
            }

    await resolveEmployeeWorkspace(store, { ...workspaceRequest, preview: true })
    const resolved = await resolveEmployeeWorkspace(readStore(), { ...workspaceRequest, preview: false })
    cwd = resolved.cwd
    resolvedRemote = resolved.remote
    resolvedRemoteRoot = resolved.remoteRoot
    created = mode === 'default'

    const clonedAt = Date.now()
    const sameFolderBound = sameHost && Boolean(cwd && source.cwd && cwd === source.cwd)
    const warnings: string[] = []
    let workspaceFilesCopied = false

    // Optional cross-host workspace file copy (Local<->Local, Local<->Cloud, Cloud A<->Cloud B).
    if (copyWorkspaceFiles && !sameFolderBound) {
      const sourceEndpoint = buildCloneEndpoint({
        isCloud: sourceConfig.mode === 'cloud',
        cwd: source.cwd,
        hostId: sourceHostId,
        hostName: sourceHostName,
        remote: source.remote ?? undefined,
      })
      const targetEndpoint = buildCloneEndpoint({
        isCloud: targetWorkspaceMode === 'cloud',
        cwd,
        hostId: targetHostId,
        hostName: targetHostName,
        remote: resolvedRemote,
      })
      const safeJobSuffix = targetId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'copy'
      const staged = await transferMigrationDirectory({
        jobId: `mig_clone_${safeJobSuffix}`,
        source: sourceEndpoint,
        target: targetEndpoint,
        mode: 'bind',
        preserveTrash: false,
        strictLinks: false,
      })
      stagedTransferRollback = staged.rollback
      await staged.promote()
      if (created) {
        await cleanupCopiedExcludedArtifacts({
          targetIsCloud: targetWorkspaceMode === 'cloud',
          cwd,
          targetHostId,
          targetRemote: resolvedRemote,
        })
      }
      workspaceFilesCopied = true
    }

    const workspaceFilesAvailable = sameFolderBound || workspaceFilesCopied

    const readWorkspaceMemory = async (): Promise<WorkspaceMemoryFile[]> => {
      if (!includeWorkspaceMemory) return []
      if (sourceConfig.mode === 'cloud' && sourceHostId && source.remote) {
        if (!canReadSourceHost) {
          warnings.push('Skipped remote workspace memory: host read authorization required on source cloud host')
          return []
        }
        const remoteMem = await readRemoteWorkspaceMemoryWithWarnings({
          connId: hostConnectionId(sourceHostId),
          remote: source.remote,
          cwd: source.cwd,
          remoteBase: source.remoteRoot ?? sourceConfig.directory ?? source.cwd,
        })
        warnings.push(...remoteMem.warnings)
        return remoteMem.files
      }
      if (sourceConfig.mode !== 'cloud') {
        return readLocalWorkspaceMemory(source.cwd)
      }
      return []
    }

    let clonedContext: ClonedContextState

    if (resolvedMode === 'native') {
      native = await forkEmployeeContext(
        executionEmployee(store, source),
        cwd,
        title,
        targetWorkspaceMode === 'work' ? dirname(employeeRoot(store, source)!) : undefined,
        { model, hasModelOverride: true },
      )
      const copiedTranscript = copyTranscript(source.id, targetId)
      wroteTranscript = true
      const copiedDirect = copyDirectHistory(source.id, targetId)
      wroteDirect = copiedDirect.count > 0

      // Also write a seamless fallback continuity prompt if source history exists,
      // so native resume failure can transparently recover without losing memory.
      let hasFallbackPrompt = false
      let extractedMessageCount = 0
      try {
        const extracted = await extractSourceHistory(source)
        const workspaceMemory = await readWorkspaceMemory()
        const fallbackPack = buildPortableContextPack({
          source,
          sourceHostName,
          targetId,
          targetTitle: title,
          targetEngine,
          targetKind,
          targetHostId,
          targetHostName,
          targetCwd: cwd,
          sameFolderBound,
          workspaceFilesAvailable,
          clonedAt,
          items: extracted.items,
          workspaceMemory,
          archiveDir: CLONED_CONTEXT_DIR_NAME,
        })
        extractedMessageCount = fallbackPack.messageCount
        if (fallbackPack.hasContent) {
          writeClonedContextPrompt(targetId, fallbackPack.inlinePrompt)
          wroteCorePrompt = true
          hasFallbackPrompt = true
        }
      } catch (error) {
        warnings.push(`Fallback continuity prompt skipped: ${(error as Error).message}`)
      }

      clonedContext = {
        mode: 'native',
        sourceEmployeeId: source.id,
        sourceTitle: source.title,
        sourceEngine: source.engine,
        sourceKind,
        ...(sourceHostId ? { sourceHostId, sourceHostName } : {}),
        clonedAt,
        messageCount: Math.max(copiedTranscript.count, copiedDirect.count, extractedMessageCount),
        ...(copiedTranscript.lastItemId ? { boundaryItemId: copiedTranscript.lastItemId } : {}),
        ...(copiedDirect.lastEntryId ? { directBoundaryItemId: copiedDirect.lastEntryId } : {}),
        pendingInjection: false,
        ...(hasFallbackPrompt ? { hasFallbackPrompt: true } : {}),
        ...(workspaceFilesCopied ? { workspaceFilesCopied: true } : {}),
        ...(warnings.length ? { warnings } : {}),
      }
    } else {
      const extracted = await extractSourceHistory(source)
      const workspaceMemory = await readWorkspaceMemory()

      let pack = buildPortableContextPack({
        source,
        sourceHostName,
        targetId,
        targetTitle: title,
        targetEngine,
        targetKind,
        targetHostId,
        targetHostName,
        targetCwd: cwd,
        sameFolderBound,
        workspaceFilesAvailable,
        clonedAt,
        items: extracted.items,
        workspaceMemory,
        archiveDir: CLONED_CONTEXT_DIR_NAME,
      })

      let copiedTranscript = copyTranscript(source.id, targetId)
      wroteTranscript = true
      if (copiedTranscript.count === 0 && extracted.items.length > 0) {
        seedTranscript(targetId, extracted.items)
        copiedTranscript = {
          count: extracted.items.length,
          lastItemId: extracted.items[extracted.items.length - 1]?.id,
        }
      }
      const copiedDirect = copyDirectHistory(source.id, targetId)
      wroteDirect = copiedDirect.count > 0

      let seeded = false
      let seededNativeId: string | undefined

      if (resolvedMode === 'native-seeded' && pack.hasContent) {
        const seedResult = await seedTargetNativeSession({
          engine: targetEngine,
          kind: targetKind,
          workspaceMode: targetWorkspaceMode,
          targetId,
          cwd,
          remote: resolvedRemote,
          model,
          ir: pack.ir,
        })
        if (seedResult.seeded) {
          seededRollback = seedResult.rollback
          native = { ...seedResult.native }
          seeded = true
          seededNativeId = seedResult.seededNativeId
          writeClonedContextPrompt(targetId, pack.inlinePrompt)
          wroteCorePrompt = true
        } else if (requestedContextMode === 'native-seeded') {
          throw new Error(seedResult.reason)
        } else {
          warnings.push(`Native session seeding unavailable (${seedResult.reason}); fell back to portable continuity`)
          resolvedMode = 'portable'
        }
      }

      if (seeded) {
        clonedContext = {
          mode: 'native-seeded',
          sourceEmployeeId: source.id,
          sourceTitle: source.title,
          sourceEngine: source.engine,
          sourceKind,
          ...(sourceHostId ? { sourceHostId, sourceHostName } : {}),
          clonedAt,
          messageCount: pack.messageCount,
          ...(copiedTranscript.lastItemId ? { boundaryItemId: copiedTranscript.lastItemId } : {}),
          ...(copiedDirect.lastEntryId ? { directBoundaryItemId: copiedDirect.lastEntryId } : {}),
          pendingInjection: false,
          hasFallbackPrompt: true,
          ...(seededNativeId ? { seededNativeId } : {}),
          ...(workspaceFilesCopied ? { workspaceFilesCopied: true } : {}),
          ...(warnings.length ? { warnings } : {}),
        }
      } else if (resolvedMode === 'native-seeded' && !pack.hasContent) {
        clonedContext = {
          mode: 'native-seeded',
          sourceEmployeeId: source.id,
          sourceTitle: source.title,
          sourceEngine: source.engine,
          sourceKind,
          ...(sourceHostId ? { sourceHostId, sourceHostName } : {}),
          clonedAt,
          messageCount: 0,
          ...(copiedTranscript.lastItemId ? { boundaryItemId: copiedTranscript.lastItemId } : {}),
          ...(copiedDirect.lastEntryId ? { directBoundaryItemId: copiedDirect.lastEntryId } : {}),
          pendingInjection: false,
          hasFallbackPrompt: false,
          ...(workspaceFilesCopied ? { workspaceFilesCopied: true } : {}),
          ...(warnings.length ? { warnings } : {}),
        }
      } else {
        let archiveDir: string | undefined
        if (pack.hasContent) {
          if (targetWorkspaceMode === 'cloud') {
            const remoteWritten = await writeRemoteClonedContext({
              connId: hostConnectionId(targetHostId!),
              remote: resolvedRemote!,
              cwd,
              remoteBase: resolvedRemoteRoot ?? resolvedRemote!.directory,
              files: pack.files,
            })
            writtenRemoteContextDir = remoteWritten.contextDirRelative
            archiveDir = remoteWritten.contextDirRelative
          } else {
            const localWritten = writeLocalClonedContext(cwd, targetId, pack.files)
            writtenLocalContextDir = localWritten.contextDirRelative
            createdLocalContextBaseDir = localWritten.createdBaseDir
            archiveDir = localWritten.contextDirRelative
          }

          if (archiveDir && archiveDir !== CLONED_CONTEXT_DIR_NAME) {
            pack = buildPortableContextPack({
              source,
              sourceHostName,
              targetId,
              targetTitle: title,
              targetEngine,
              targetKind,
              targetHostId,
              targetHostName,
              targetCwd: cwd,
              sameFolderBound,
              workspaceFilesAvailable,
              clonedAt,
              items: extracted.items,
              workspaceMemory,
              archiveDir,
            })
          }

          writeClonedContextPrompt(targetId, pack.inlinePrompt)
          wroteCorePrompt = true
        }

        clonedContext = {
          mode: 'portable',
          sourceEmployeeId: source.id,
          sourceTitle: source.title,
          sourceEngine: source.engine,
          sourceKind,
          ...(sourceHostId ? { sourceHostId, sourceHostName } : {}),
          clonedAt,
          messageCount: pack.messageCount,
          ...(copiedTranscript.lastItemId ? { boundaryItemId: copiedTranscript.lastItemId } : {}),
          ...(copiedDirect.lastEntryId ? { directBoundaryItemId: copiedDirect.lastEntryId } : {}),
          ...(archiveDir ? { archiveDir } : {}),
          pendingInjection: pack.hasContent,
          hasFallbackPrompt: pack.hasContent,
          ...(workspaceFilesCopied ? { workspaceFilesCopied: true } : {}),
          ...(warnings.length ? { warnings } : {}),
        }
      }
    }

    // Re-verify source immutability and caller authorization right before committing state.
    const latest = readStore()
    const current = latest.sessions.find((c) => c.id === id)
    if (
      !current ||
      JSON.stringify(current) !== JSON.stringify(stored) ||
      JSON.stringify(employeeSettings(latest, source)) !== JSON.stringify(sourceConfig)
    ) {
      throw new Error('原员工工作配置已变化，请重试克隆')
    }
    authorize('card.clone', { id }, id)
    if (targetHostId && !isAppAdministrator(principal) && !hostRights(targetHostId, principal).write) {
      throw new Error('Host write authorization required to clone an employee onto this cloud host')
    }

    const nativeOrigin =
      targetKind === 'cloud-native-worker' && resolvedRemote
        ? {
            kind: 'cloud' as const,
            hostId: targetHostId!,
            host: resolvedRemote.host,
            os: resolvedRemote.os,
            directory: cwd,
          }
        : undefined

    // Explicit allowlist construction: never leak source native IDs, profiles, instructionContext,
    // usage, pendingMessages, remoteAdmin, or stale cloud/plugin bindings onto the cloned employee.
    const cloned: StoredSession = {
      id: targetId,
      title,
      engine: targetEngine,
      kind: targetKind,
      workspaceMode: targetWorkspaceMode,
      ...(targetHostId ? { hostId: targetHostId } : {}),
      ...(targetWorkspaceMode === 'cloud' && resolvedRemoteRoot ? { remoteRoot: resolvedRemoteRoot } : {}),
      ...(targetWorkspaceMode === 'work' && source.pluginId ? { pluginId: source.pluginId } : {}),
      ...(cleanFolderName ? { folderName: storageFolderName(cleanFolderName) } : {}),
      directoryMode: mode,
      cwd,
      createdAt: clonedAt,
      createdBy: principal,
      managementRole: 'employee',
      accessMode: effectiveAccessMode,
      initialization: readyInitialization({ mode: 'local', docsVerified: false }),
      ...(source.avatar !== undefined ? { avatar: source.avatar } : {}),
      ...(source.accessory !== undefined ? { accessory: source.accessory } : {}),
      ...(source.role !== undefined ? { role: source.role } : {}),
      ...(source.color !== undefined ? { color: source.color } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      thinking,
      permissionMode,
      planMode,
      fastMode,
      remoteAdmin,
      ...(targetEngine === 'codex' && targetWorkspaceMode === 'cloud' && targetKind !== 'cloud-native-worker'
        ? { codexExecution: 'native-v1' as const }
        : {}),
      ...(native.threadId ? { threadId: native.threadId } : {}),
      ...(native.claudeSessionId ? { claudeSessionId: native.claudeSessionId } : {}),
      ...(native.piSessionId ? { piSessionId: native.piSessionId } : {}),
      ...(native.piSessionFile ? { piSessionFile: native.piSessionFile } : {}),
      ...(nativeOrigin ? { nativeOrigin } : {}),
      clonedFrom: id,
      clonedContext,
    }

    if (targetWorkspaceMode !== 'cloud') {
      const targetRoot =
        targetWorkspaceMode === 'work' ? employeeRoot(latest, source)! : centralizedWorkspacesRoot(latest)
      provisionEmployee(cwd, targetRoot, employeeSettings(latest, cloned))
    }
    ensureEmployeeBootstrap(cloned, latest)
    patchSession(targetId, cloned)
    const hydrated = readStore()
    return executionEmployee(hydrated, hydrated.sessions.find((c) => c.id === targetId)!)
  } catch (error) {
    // Atomic rollback: only newly created clone resources are cleaned up; source is never mutated.
    if (seededRollback) {
      await seededRollback().catch(() => {})
    } else if (native.threadId || native.claudeSessionId) {
      await deleteNativeSessions(
        nativeSessionRefs({
          ...source,
          ...native,
          nativeSessions: [],
          threadId: native.threadId,
          claudeSessionId: native.claudeSessionId,
        }),
      ).catch(() => {})
    }
    if (stagedTransferRollback) {
      await stagedTransferRollback().catch(() => {})
    }
    if (wroteTranscript) deleteTranscript(targetId)
    if (wroteDirect) deleteDirectHistory(targetId)
    if (wroteCorePrompt) deleteClonedContext(targetId)
    if (cwd) {
      if (targetWorkspaceMode === 'cloud' && targetHostId && resolvedRemote) {
        await rollbackRemoteCloneWorkspace({
          connId: hostConnectionId(targetHostId),
          remote: resolvedRemote,
          cwd,
          remoteBase: resolvedRemoteRoot ?? resolvedRemote.directory,
          createdWorkspaceDir: created,
          contextDirRelative: writtenRemoteContextDir,
        }).catch(() => {})
      } else {
        if (writtenLocalContextDir) {
          rollbackLocalClonedContext(cwd, writtenLocalContextDir, createdLocalContextBaseDir)
        }
        if (created) {
          try {
            const currentStore = readStore()
            const canonicalCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : resolve(cwd)
            const centralRoot = centralizedWorkspacesRoot(currentStore)
            const canonicalCentral = fs.existsSync(centralRoot) ? fs.realpathSync(centralRoot) : resolve(centralRoot)
            const ownedByOther = currentStore.sessions.some(
              (c) =>
                !c.deleting &&
                employeeSettings(currentStore, c).mode !== 'cloud' &&
                (fs.existsSync(c.cwd) ? fs.realpathSync(c.cwd) : resolve(c.cwd)) === canonicalCwd,
            )
            if (
              fs.existsSync(cwd) &&
              !fs.lstatSync(cwd).isSymbolicLink() &&
              canonicalCwd !== canonicalCentral &&
              !ownedByOther
            ) {
              fs.rmSync(cwd, { recursive: true, force: true })
              invalidateWorkspacePathCache(cwd)
            }
          } catch {
            /* directory may already be gone */
          }
        }
      }
    }
    throw error
  } finally {
    release()
  }
}
