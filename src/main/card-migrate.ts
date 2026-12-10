import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os'
import path, { dirname, posix, resolve, win32 } from 'node:path'
import {
  allocateUniqueSlug,
  allocateUniqueSlugSync,
  employeeFolderSlug,
  RESERVED_WORKSPACE_CONTAINERS,
  RESERVED_WORKSPACE_CONTAINER_SET,
} from '../shared/directory-names'
import { assertEngineWorkspace, isNativeAcp } from '../shared/engines'
import { assertManagementKind, hasGlobalRole } from '../shared/management'
import type { RemoteTarget } from '../shared/remote'
import { rolePolicy } from '../shared/roles'
import { storageFolderName } from '../shared/storage-folder'
import type { StorageMigrationPlan, StorageMigrationProgress } from '../shared/storage-migration'
import {
  employeeSettings,
  nativeSessionRefs,
  type ClonedContextState,
  type EmployeeKind,
  type StoredSession,
} from '../shared/types'
import { assetIndex } from './asset-index'
import { invalidateAssetCatalog } from './assets'
import { authorize, callerEmployee, isAppAdministrator, isGlobal, requestContext, withCaller } from './authorization'
import { catalogReadOnly as chatGroupsReadOnly } from './chat-group-store'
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
import { readRemoteWorkspaceMemory, rollbackRemoteCloneWorkspace, writeRemoteClonedContext } from './clone-remote'
import { cloudHostDisplayName, cloudHostTarget, getCloudHost, listCloudHosts } from './cloud-hosts'
import { checkCloudNative } from './cloud-native'
import { materializeLegacyDirectAttachments } from './direct-messages'
import { engineModels } from './engine-models'
import { hostRights } from './host-access'
import { invalidateLibraryOverview } from './library'
import { ensureEmployeeBootstrap, provisionEmployee } from './plugins/documents'
import { closeRemoteAgentAccess } from './remote-agent-access'
import { reconcileSchedules } from './scheduler/service'
import { closeSession, listLive, reserveEmployee, sessionSnapshot } from './sessions'
import {
  acquireEntityMigrationLock,
  attachMigrationPromise,
  awaitMigrationJob,
  buildStorageLocationSummary,
  cancelMigrationJob,
  cleanupMigrationSource,
  createMigrationJob,
  findMigrationByClientRequest,
  finishMigrationControl,
  listMigrationJobsForEntity,
  probeMigrationTarget,
  readMigrationJob,
  scanMigrationSource,
  toPublicProgress,
  transferMigrationDirectory,
  updateMigrationJob,
  writeMigrationBackup,
  type MigrationEndpoint,
  type StagedMigrationTransfer,
} from './storage-migration'
import { enqueueStoreWrite, readStore, transactStore } from './store'
import { closeEmployeeTerminals } from './terminals'
import { appendTranscriptNotice, transcriptItemsReadOnly } from './transcripts'
import { closeRemote, hostConnectionId, pingRemote, remoteFiles } from './tunnel'
import {
  centralizedWorkspacesRoot,
  cloudDirectory,
  cloudRelative,
  employeeWorkspace,
  executionEmployee,
  inside,
  invalidateWorkspacePathCache,
} from './workspaces'

export type CardMigrateArgs = {
  id: string
  hostId?: string | null
  kind?: EmployeeKind
  remoteDir?: string
  cwd?: string
  folderName?: string
  directoryMode?: 'default' | 'bind'
  model?: string | null
  accessMode?: 'trusted' | 'isolated'
  keepSource?: boolean
  preserveContext?: boolean
  dryRun?: boolean
  wait?: boolean
  clientRequestId?: string
}

function principalOwnerKey(): string {
  const p = requestContext().principal
  return p.kind === 'operator' ? 'operator' : p.employeeId
}

const hostNameFor = cloudHostDisplayName

function sameEndpointLocation(a: MigrationEndpoint, b: MigrationEndpoint): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'local') {
    const ca = fs.existsSync(a.directory) ? fs.realpathSync(a.directory) : resolve(a.directory)
    const cb = fs.existsSync(b.directory) ? fs.realpathSync(b.directory) : resolve(b.directory)
    return ca === cb
  }
  const paths = a.remote?.os === 'windows' ? win32 : posix
  return a.hostId === b.hostId && paths.resolve(a.directory) === paths.resolve(b.directory)
}

function endpointsOverlap(a: MigrationEndpoint, b: MigrationEndpoint): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'local') {
    const ca = fs.existsSync(a.directory) ? fs.realpathSync(a.directory) : resolve(a.directory)
    const cb = fs.existsSync(b.directory) ? fs.realpathSync(b.directory) : resolve(b.directory)
    if (ca === cb) return false
    return inside(ca, cb) || inside(cb, ca)
  }
  if (a.hostId !== b.hostId) return false
  const paths = a.remote?.os === 'windows' ? win32 : posix
  const ca = paths.resolve(a.directory)
  const cb = paths.resolve(b.directory)
  if (ca === cb) return false
  const relAB = paths.relative(ca, cb)
  const relBA = paths.relative(cb, ca)
  const aContainsB = !paths.isAbsolute(relAB) && relAB !== '..' && !relAB.startsWith('..' + paths.sep)
  const bContainsA = !paths.isAbsolute(relBA) && relBA !== '..' && !relBA.startsWith('..' + paths.sep)
  return aContainsB || bContainsA
}

function collectProtectedSourcePaths(source: MigrationEndpoint, migratingEmployeeId: string): string[] {
  const store = readStore()
  const protectedPaths: string[] = []
  if (source.kind === 'local') {
    const central = centralizedWorkspacesRoot(store)
    protectedPaths.push(central)
    for (const container of RESERVED_WORKSPACE_CONTAINERS) {
      protectedPaths.push(path.join(central, container))
    }
    for (const card of store.sessions) {
      if (card.deleting || card.id === migratingEmployeeId) continue
      if (employeeSettings(store, card).mode !== 'cloud') protectedPaths.push(card.cwd)
    }
    for (const grp of chatGroupsReadOnly().groups) {
      if (grp.storage?.kind === 'local' && grp.storage.directory) protectedPaths.push(grp.storage.directory)
    }
    for (const host of listCloudHosts()) {
      for (const file of [host.identityFile, host.knownHosts, host.sshConfig]) {
        if (!file) continue
        const resolved = file.startsWith('~/') ? path.join(homedir(), file.slice(2)) : file
        protectedPaths.push(resolved)
      }
    }
    return protectedPaths
  }

  for (const card of store.sessions) {
    if (card.deleting || card.id === migratingEmployeeId) continue
    const cfg = employeeSettings(store, card)
    if (cfg.mode === 'cloud' && cfg.hostId === source.hostId) protectedPaths.push(card.cwd)
  }
  for (const grp of chatGroupsReadOnly().groups) {
    if (grp.storage?.kind === 'remote' && grp.storage.hostId === source.hostId) protectedPaths.push(grp.storage.directory)
  }
  return protectedPaths
}

async function resolveMigrationPlan(args: CardMigrateArgs) {
  const store = readStore()
  const stored = store.sessions.find((c) => c.id === args.id && !c.deleting)
  if (!stored) throw Error('Unknown employee')

  const principal = requestContext().principal
  authorize('card.migrate', { id: stored.id }, stored.id)

  // Secretary records are user-managed; only the real operator may migrate a Secretary (and only local <-> local).
  if (rolePolicy(stored.managementRole).userManaged && principal.kind !== 'operator') {
    throw Error('Only the user may migrate a Secretary workspace')
  }

  const source = executionEmployee(store, stored)
  const sourceConfig = employeeSettings(store, source)
  const sourceKind: EmployeeKind = source.kind ?? 'worker'
  const sourceHostId = sourceConfig.mode === 'cloud' ? sourceConfig.hostId : undefined
  const sourceHostName = sourceHostId ? hostNameFor(sourceHostId, source.remote?.host) : undefined
  const sourceModeNormalized = sourceConfig.mode === 'cloud' ? 'cloud' : 'local'

  if (args.kind !== undefined && !['worker', 'cloud-native-worker'].includes(args.kind)) {
    throw Error('Only Local or Cloud Native Worker employees are supported')
  }
  if (args.directoryMode !== undefined && !['default', 'bind'].includes(args.directoryMode)) {
    throw Error('directoryMode must be default or bind')
  }
  if (args.accessMode !== undefined && !['trusted', 'isolated'].includes(args.accessMode)) {
    throw Error('Invalid process access mode')
  }

  const explicitLocal = args.hostId === null || args.hostId === ''
  const explicitHostId = typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : undefined
  const targetHostId = explicitLocal ? undefined : (explicitHostId ?? sourceHostId)
  const targetWorkspaceMode: 'local' | 'cloud' = targetHostId ? 'cloud' : 'local'
  const targetSettingsMode: 'build' | 'cloud' = targetWorkspaceMode === 'cloud' ? 'cloud' : 'build'

  const targetKind: EmployeeKind =
    args.kind ??
    (targetWorkspaceMode !== 'cloud'
      ? 'worker'
      : sourceKind === 'cloud-native-worker' && (source.engine === 'codex' || source.engine === 'claude')
        ? 'cloud-native-worker'
        : 'worker')

  assertEngineWorkspace(source.engine, targetSettingsMode, targetKind)
  assertManagementKind(
    { ...stored, kind: targetKind },
    hasGlobalRole(store.access, stored),
    targetWorkspaceMode === 'cloud',
  )

  const keepSource = args.keepSource === true

  // Host authorization for non-admin callers (Governor).
  let targetHostName: string | undefined
  if (targetHostId) {
    const host = getCloudHost(targetHostId)
    targetHostName = host.name
    if (!isAppAdministrator(principal) && !hostRights(targetHostId, principal).write) {
      throw Error('Host write authorization required to migrate an employee onto this cloud host')
    }
  }
  if (sourceHostId && !isAppAdministrator(principal)) {
    const srcRights = hostRights(sourceHostId, principal)
    if (!srcRights.read || (!keepSource && !srcRights.write)) {
      throw Error(
        keepSource
          ? 'Host read authorization required on the source cloud host'
          : 'Host write authorization required on the source cloud host to remove the old folder (or pass keepSource=true)',
      )
    }
  }

  // Fail closed for strict isolation.
  const requestedAccessMode = args.accessMode ?? stored.accessMode ?? 'trusted'
  const effectiveAccessMode = isGlobal(principal)
    ? requestedAccessMode
    : (callerEmployee(principal)!.accessMode ?? 'trusted')
  if (effectiveAccessMode === 'isolated' && (targetWorkspaceMode === 'cloud' || isNativeAcp(source.engine))) {
    throw Error(
      'Strict isolated execution is not supported on this target engine or cloud host; explicitly pass accessMode="trusted" to downgrade',
    )
  }

  // Build source endpoint.
  let sourceEndpoint: MigrationEndpoint
  if (sourceConfig.mode === 'cloud' && sourceHostId && source.remote) {
    const paths = source.remote.os === 'windows' ? win32 : posix
    const srcDir = paths.resolve(source.cwd)
    const srcParent = paths.dirname(srcDir)
    const srcBase = paths.basename(srcDir)
    sourceEndpoint = {
      kind: 'remote',
      directory: srcDir,
      parentDirectory: srcParent,
      folderName: srcBase,
      hostId: sourceHostId,
      hostName: sourceHostName,
      remote: { ...source.remote, directory: srcDir },
      parentRemote: { ...source.remote, directory: srcParent },
    }
  } else {
    const srcDir = fs.existsSync(source.cwd) ? fs.realpathSync(source.cwd) : resolve(source.cwd)
    sourceEndpoint = {
      kind: 'local',
      directory: srcDir,
      parentDirectory: dirname(srcDir),
      folderName: path.basename(srcDir),
    }
  }

  // Build target endpoint.
  const cleanCwd = args.cwd?.trim() || undefined
  const cleanFolderName = args.folderName?.trim() || undefined
  const cleanRemoteDir = args.remoteDir?.trim() || undefined
  const dirMode: 'default' | 'bind' = args.directoryMode ?? (cleanCwd ? 'bind' : 'default')
  if (dirMode === 'bind' && cleanFolderName) {
    throw Error('folderName applies only when directoryMode is default')
  }

  let targetEndpoint: MigrationEndpoint
  let resolvedRemoteRoot: string | undefined
  let resolvedTargetRemote: RemoteTarget | undefined

  if (targetWorkspaceMode === 'local') {
    const centralRoot = centralizedWorkspacesRoot(store)
    if (!isGlobal(principal) && cleanCwd) {
      const cand = resolve(centralRoot, cleanCwd)
      if (!inside(centralRoot, cand)) {
        throw Error('Migrated local workspace must stay inside the unified workspaces root')
      }
    }
    if (dirMode === 'bind') {
      if (!cleanCwd) throw Error('Provide cwd when directoryMode is bind')
      const previewPath = employeeWorkspace(store, cleanCwd, stored.id, 'preview', 'existing')
      targetEndpoint = {
        kind: 'local',
        directory: previewPath,
        parentDirectory: dirname(previewPath),
        folderName: path.basename(previewPath),
      }
    } else {
      const activeLocal = new Set(
        store.sessions
          .filter((c) => !c.deleting && c.id !== stored.id && employeeSettings(store, c).mode !== 'cloud')
          .map((c) => (fs.existsSync(c.cwd) ? fs.realpathSync(c.cwd) : resolve(c.cwd))),
      )
      const folder = cleanFolderName
        ? storageFolderName(cleanFolderName)
        : allocateUniqueSlugSync(
            employeeFolderSlug(stored.title),
            (cand) => {
              const full = resolve(centralRoot, cand)
              return activeLocal.has(full) || fs.existsSync(full)
            },
            stored.id,
          )
      const full = resolve(centralRoot, folder)
      employeeWorkspace(store, full, stored.id, 'preview', 'create')
      targetEndpoint = {
        kind: 'local',
        directory: full,
        parentDirectory: centralRoot,
        folderName: folder,
      }
    }
  } else {
    const baseTarget = cloudHostTarget(targetHostId!, cleanRemoteDir || undefined)
    const paths = baseTarget.os === 'windows' ? win32 : posix
    const hostBaseDir = paths.resolve(baseTarget.directory)
    const usedOnHost = new Set(
      store.sessions
        .filter((c) => !c.deleting && c.id !== stored.id && employeeSettings(store, c).hostId === targetHostId)
        .map((c) => paths.resolve(c.cwd)),
    )

    if (dirMode === 'bind') {
      const requested = cleanCwd || cleanRemoteDir
      if (!requested) throw Error('Provide cwd or remoteDir when directoryMode is bind')
      const cfg = { mode: 'cloud' as const, hostId: targetHostId!, directory: hostBaseDir, remote: baseTarget }
      const full = paths.isAbsolute(requested) ? paths.resolve(requested) : cloudDirectory(cfg, requested)
      if (usedOnHost.has(full)) {
        throw Error('Target cloud folder is already owned by another employee')
      }
      const parentDir = paths.dirname(full)
      const baseName = paths.basename(full)
      resolvedRemoteRoot = cleanRemoteDir ? hostBaseDir : parentDir
      resolvedTargetRemote = { ...baseTarget, directory: full }
      targetEndpoint = {
        kind: 'remote',
        directory: full,
        parentDirectory: parentDir,
        folderName: baseName,
        hostId: targetHostId!,
        hostName: targetHostName,
        remote: resolvedTargetRemote,
        parentRemote: { ...baseTarget, directory: parentDir },
      }
    } else {
      const connId = hostConnectionId(targetHostId!)
      const folder = cleanFolderName
        ? storageFolderName(cleanFolderName)
        : await allocateUniqueSlug(
            employeeFolderSlug(stored.title),
            async (cand) => {
              if (RESERVED_WORKSPACE_CONTAINER_SET.has(cand)) return true
              const full = paths.resolve(hostBaseDir, cand)
              if (usedOnHost.has(full)) return true
              try {
                const info = await remoteFiles(connId, baseTarget, 'copy-info', { path: cand })
                return Boolean(info?.exists)
              } catch {
                return false
              }
            },
            stored.id,
          )
      const full = paths.resolve(hostBaseDir, folder)
      if (usedOnHost.has(full)) {
        throw Error('Target cloud folder is already owned by another employee')
      }
      resolvedRemoteRoot = hostBaseDir
      resolvedTargetRemote = { ...baseTarget, directory: full }
      targetEndpoint = {
        kind: 'remote',
        directory: full,
        parentDirectory: hostBaseDir,
        folderName: folder,
        hostId: targetHostId!,
        hostName: targetHostName,
        remote: resolvedTargetRemote,
        parentRemote: { ...baseTarget, directory: hostBaseDir },
      }
    }
  }

  const sameLocation = sameEndpointLocation(sourceEndpoint, targetEndpoint)
  if (sameLocation && targetKind === sourceKind) {
    throw Error('Employee is already using this execution host, kind, and workspace folder')
  }
  if (endpointsOverlap(sourceEndpoint, targetEndpoint)) {
    throw Error('Target folder cannot be inside or contain the current workspace folder')
  }

  // Validate connectivity & cloud-native engine readiness in preflight.
  if (sourceEndpoint.kind === 'remote' && sourceEndpoint.remote) {
    await pingRemote(sourceEndpoint.remote)
  }
  if (targetEndpoint.kind === 'remote' && targetEndpoint.parentRemote) {
    await pingRemote(targetEndpoint.parentRemote)
  }
  if (targetKind === 'cloud-native-worker' && targetHostId) {
    await checkCloudNative(targetHostId, source.engine, cleanRemoteDir)
  }

  // Resolve target model cleanly.
  const explicitModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined
  let resolvedModel: string | undefined = stored.model
  if (explicitModel) {
    resolvedModel = explicitModel
  } else if (args.model === null && targetKind === 'cloud-native-worker' && targetHostId) {
    resolvedModel = (await engineModels(source.engine, targetKind, targetHostId, undefined, cleanRemoteDir)).defaultModel
  }

  const fromSummary = buildStorageLocationSummary({
    kind: sourceEndpoint.kind,
    directory: sourceEndpoint.directory,
    hostId: sourceHostId,
    hostName: sourceHostName,
    os: sourceEndpoint.remote?.os,
    executionKind: sourceKind,
    managed: sourceModeNormalized === 'local' ? inside(centralizedWorkspacesRoot(store), sourceEndpoint.directory) : true,
  })
  const toSummary = buildStorageLocationSummary({
    kind: targetEndpoint.kind,
    directory: targetEndpoint.directory,
    hostId: targetHostId,
    hostName: targetHostName,
    os: targetEndpoint.remote?.os,
    executionKind: targetKind,
    managed: dirMode === 'default',
  })

  return {
    stored,
    source,
    sourceConfig,
    sourceKind,
    sourceHostId,
    sourceHostName,
    sourceEndpoint,
    targetWorkspaceMode,
    targetHostId,
    targetHostName,
    targetKind,
    targetEndpoint,
    resolvedRemoteRoot,
    resolvedTargetRemote,
    dirMode,
    cleanFolderName,
    effectiveAccessMode,
    resolvedModel,
    keepSource,
    preserveContext: args.preserveContext !== false,
    sameLocationKindSwitchOnly: sameLocation && targetKind !== sourceKind,
    fromSummary,
    toSummary,
  }
}

export async function migrateEmployee(
  args: CardMigrateArgs,
): Promise<StorageMigrationPlan | { job: StorageMigrationProgress; employee?: StoredSession }> {
  const caller = requestContext()
  const ownerKey = principalOwnerKey()

  // Stable request fingerprint computed from input arguments BEFORE resolving auto-slugged paths,
  // so idempotent retries after completion do not collide with the newly created target folder.
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        args.id,
        typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : null,
        args.kind ?? null,
        args.cwd?.trim() || null,
        args.remoteDir?.trim() || null,
        args.folderName?.trim() || null,
        args.directoryMode ?? null,
        args.model ?? null,
        args.accessMode ?? null,
        args.keepSource === true,
        args.preserveContext !== false,
      ]),
    )
    .digest('hex')

  if (!args.dryRun && args.clientRequestId) {
    const existing = findMigrationByClientRequest(ownerKey, 'employee', args.clientRequestId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw Error('clientRequestId already used with different migration parameters')
      }
      if (args.wait !== false && existing.status === 'running') {
        const awaited = await awaitMigrationJob(existing.jobId)
        const hydrated = readStore()
        const emp = hydrated.sessions.find((c) => c.id === existing.entityId)
        return {
          job: toPublicProgress(awaited ?? existing),
          ...(emp ? { employee: executionEmployee(hydrated, emp) } : {}),
        }
      }
      const hydrated = readStore()
      const emp = hydrated.sessions.find((c) => c.id === existing.entityId)
      return {
        job: toPublicProgress(existing),
        ...(existing.status === 'completed' && emp ? { employee: executionEmployee(hydrated, emp) } : {}),
      }
    }
  }

  const plan = await resolveMigrationPlan(args)

  if (args.dryRun) {
    const [scan, probe] = await Promise.all([
      scanMigrationSource(plan.sourceEndpoint, { preserveTrash: false, strictLinks: false }),
      probeMigrationTarget(plan.targetEndpoint),
    ])
    if (!plan.sameLocationKindSwitchOnly) {
      if (plan.dirMode === 'default' && probe.exists) {
        throw Error('Target folder already exists; choose a different folderName or directoryMode="bind"')
      }
      if (plan.dirMode === 'bind' && (!probe.exists || !probe.isDir || probe.symlink)) {
        throw Error('Target existing folder does not exist or is not a physical directory')
      }
    }
    const warning =
      probe.freeBytes !== undefined && scan.bytes > 0 && probe.freeBytes < scan.bytes * 1.1
        ? `Target host free space (${probe.freeBytes} bytes) may be insufficient for workspace (${scan.bytes} bytes)`
        : undefined
    return {
      dryRun: true,
      entityKind: 'employee',
      entityId: plan.stored.id,
      entityName: plan.stored.title,
      from: plan.fromSummary,
      to: plan.toSummary,
      estimatedFiles: scan.files,
      estimatedBytes: scan.bytes,
      ...(probe.freeBytes !== undefined ? { targetFreeBytes: probe.freeBytes } : {}),
      ...(warning ? { warning } : {}),
    }
  }

  // Pre-validate target directory state before spawning background work.
  if (!plan.sameLocationKindSwitchOnly) {
    const probe = await probeMigrationTarget(plan.targetEndpoint)
    if (plan.dirMode === 'default' && probe.exists) {
      throw Error('Target folder already exists; choose a different folderName or directoryMode="bind"')
    }
    if (plan.dirMode === 'bind' && (!probe.exists || !probe.isDir || probe.symlink)) {
      throw Error('Target existing folder does not exist or is not a physical directory')
    }
  }

  // Synchronously acquire entity lock + employee reservation so busy conflicts fail fast!
  const { job, controller } = createMigrationJob({
    owner: ownerKey,
    entityKind: 'employee',
    entityId: plan.stored.id,
    entityName: plan.stored.title,
    from: plan.fromSummary,
    to: plan.toSummary,
    keepSource: plan.keepSource,
    clientRequestId: args.clientRequestId,
    fingerprint,
  })

  let releaseEntityLock: (() => void) | undefined
  let releaseEmployee: (() => void) | undefined
  try {
    releaseEntityLock = acquireEntityMigrationLock('employee', plan.stored.id, job.jobId)
    releaseEmployee = reserveEmployee(plan.stored.id, `migrate:${job.jobId}`)
  } catch (error) {
    releaseEmployee?.()
    releaseEntityLock?.()
    updateMigrationJob(job.jobId, {
      stage: 'failed',
      status: 'failed',
      error: (error as Error).message,
      rolledBack: true,
    }, true)
    finishMigrationControl(job.jobId)
    throw error
  }

  const runPromise = withCaller(caller, async () => {
    const signal = controller.signal
    let staged: StagedMigrationTransfer | undefined
    let committed = false
    let wroteCorePrompt = false
    let writtenLocalContextDir: string | undefined
    let createdLocalContextBaseDir = false
    let writtenRemoteContextDir: string | undefined
    let finalCwd: string | undefined

    try {
      // Phase 1: Quiesce live sessions, terminals, tunnels, and legacy DM attachments.
      updateMigrationJob(job.jobId, { stage: 'quiescing' }, true)
      signal.throwIfAborted()
      for (const live of listLive()) {
        const snap = sessionSnapshot(live.id)
        if (snap.cardId !== plan.stored.id) continue
        if (snap.busy) throw Error('Employee is busy; stop or finish the active turn before migrating')
        await closeSession(live.id)
      }
      await closeEmployeeTerminals(plan.stored.id)
      closeRemote(plan.stored.id)
      closeRemoteAgentAccess(plan.stored.id)
      await materializeLegacyDirectAttachments(plan.stored.id)
      signal.throwIfAborted()

      // Phase 2: Scan source directory.
      updateMigrationJob(job.jobId, { stage: 'scanning' }, true)
      const scan = await scanMigrationSource(plan.sourceEndpoint, { preserveTrash: false, strictLinks: false, signal })
      updateMigrationJob(job.jobId, { filesTotal: scan.files, bytesTotal: scan.bytes }, true)
      signal.throwIfAborted()

      // Phase 3: Extract portable context before changing anything on disk.
      let pack: ReturnType<typeof buildPortableContextPack> | undefined
      let extractedItems: import('../shared/types').Item[] = []
      let workspaceMemory: WorkspaceMemoryFile[] = []
      const migratedAt = Date.now()
      if (plan.preserveContext) {
        const extracted = await extractSourceHistory(plan.source)
        extractedItems = extracted.items
        if (plan.sourceEndpoint.kind === 'remote' && plan.sourceHostId && plan.source.remote) {
          workspaceMemory = await readRemoteWorkspaceMemory({
            connId: hostConnectionId(plan.sourceHostId),
            remote: plan.source.remote,
            cwd: plan.source.cwd,
            remoteBase: plan.source.remoteRoot ?? plan.sourceConfig.directory ?? plan.source.cwd,
          })
        } else if (plan.sourceEndpoint.kind === 'local') {
          workspaceMemory = readLocalWorkspaceMemory(plan.source.cwd)
        }
        pack = buildPortableContextPack({
          source: plan.source,
          sourceHostName: plan.sourceHostName,
          targetId: plan.stored.id,
          targetTitle: plan.stored.title,
          targetEngine: plan.stored.engine,
          targetKind: plan.targetKind,
          targetHostId: plan.targetHostId,
          targetHostName: plan.targetHostName,
          targetCwd: plan.targetEndpoint.directory,
          sameFolderBound: plan.sameLocationKindSwitchOnly,
          clonedAt: migratedAt,
          items: extractedItems,
          workspaceMemory,
          archiveDir: CLONED_CONTEXT_DIR_NAME,
        })
      }

      // Phase 4: Transfer files into target staging directory.
      if (!plan.sameLocationKindSwitchOnly) {
        updateMigrationJob(job.jobId, { stage: 'transferring' }, true)
        staged = await transferMigrationDirectory({
          jobId: job.jobId,
          source: plan.sourceEndpoint,
          target: plan.targetEndpoint,
          mode: plan.dirMode === 'bind' ? 'bind' : 'create',
          preserveTrash: false,
          strictLinks: false,
          signal,
          onProgress: (prog) => {
            updateMigrationJob(job.jobId, {
              filesDone: prog.filesDone,
              filesTotal: prog.filesTotal,
              bytesDone: prog.bytesDone,
              bytesTotal: prog.bytesTotal,
              currentFile: prog.currentFile,
              speedBytesPerSec: prog.speedBytesPerSec,
            })
          },
        })

        // Phase 5: Verify manifest integrity.
        updateMigrationJob(job.jobId, {
          stage: 'verifying',
          filesDone: staged.files,
          filesTotal: staged.files,
          bytesDone: staged.bytes,
          bytesTotal: staged.bytes,
          currentFile: undefined,
        }, true)
        signal.throwIfAborted()
      }

      // Phase 6: Atomic promote + portable context + store commit.
      updateMigrationJob(job.jobId, { stage: 'switching' }, true)
      writeMigrationBackup(job.jobId, {
        version: 1,
        entityKind: 'employee',
        jobId: job.jobId,
        createdAt: migratedAt,
        employee: plan.stored,
        from: plan.fromSummary,
        to: plan.toSummary,
      })

      finalCwd = staged ? await staged.promote() : plan.targetEndpoint.directory

      // Write portable context pack into migrated workspace if needed.
      let archiveDir: string | undefined
      if (pack?.hasContent) {
        if (plan.targetWorkspaceMode === 'cloud' && plan.targetHostId && plan.resolvedTargetRemote) {
          const remoteWritten = await writeRemoteClonedContext({
            connId: hostConnectionId(plan.targetHostId),
            remote: { ...plan.resolvedTargetRemote, directory: finalCwd },
            cwd: finalCwd,
            remoteBase: plan.resolvedRemoteRoot ?? finalCwd,
            files: pack.files,
          })
          writtenRemoteContextDir = remoteWritten.contextDirRelative
          archiveDir = remoteWritten.contextDirRelative
        } else {
          const localWritten = writeLocalClonedContext(finalCwd, plan.stored.id, pack.files)
          writtenLocalContextDir = localWritten.contextDirRelative
          createdLocalContextBaseDir = localWritten.createdBaseDir
          archiveDir = localWritten.contextDirRelative
        }
        if (archiveDir && archiveDir !== CLONED_CONTEXT_DIR_NAME) {
          pack = buildPortableContextPack({
            source: plan.source,
            sourceHostName: plan.sourceHostName,
            targetId: plan.stored.id,
            targetTitle: plan.stored.title,
            targetEngine: plan.stored.engine,
            targetKind: plan.targetKind,
            targetHostId: plan.targetHostId,
            targetHostName: plan.targetHostName,
            targetCwd: finalCwd,
            sameFolderBound: plan.sameLocationKindSwitchOnly,
            clonedAt: migratedAt,
            items: extractedItems,
            workspaceMemory,
            archiveDir,
          })
        }
        writeClonedContextPrompt(plan.stored.id, pack.inlinePrompt)
        wroteCorePrompt = true
      }

      // Re-verify caller authorization and source immutability right before atomic store swap.
      authorize('card.migrate', { id: plan.stored.id }, plan.stored.id)
      const latestCheck = readStore()
      const currentCard = latestCheck.sessions.find((c) => c.id === plan.stored.id && !c.deleting)
      if (!currentCard || currentCard.cwd !== plan.stored.cwd || currentCard.hostId !== plan.stored.hostId) {
        throw Error('Employee workspace changed concurrently during migration; rolled back safely')
      }

      const transcript = transcriptItemsReadOnly(plan.stored.id)
      const lastTranscriptId = transcript[transcript.length - 1]?.id
      const migrationContext: ClonedContextState | undefined = pack?.hasContent
        ? {
            mode: 'portable',
            sourceEmployeeId: plan.stored.id,
            sourceTitle: plan.stored.title,
            sourceEngine: plan.stored.engine,
            sourceKind: plan.sourceKind,
            ...(plan.sourceHostId ? { sourceHostId: plan.sourceHostId, sourceHostName: plan.sourceHostName } : {}),
            clonedAt: migratedAt,
            messageCount: pack.messageCount,
            ...(lastTranscriptId ? { boundaryItemId: lastTranscriptId } : {}),
            ...(archiveDir ? { archiveDir } : {}),
            pendingInjection: true,
          }
        : undefined

      const nativeOrigin =
        plan.targetKind === 'cloud-native-worker' && plan.resolvedTargetRemote
          ? {
              kind: 'cloud' as const,
              hostId: plan.targetHostId!,
              host: plan.resolvedTargetRemote.host,
              os: plan.resolvedTargetRemote.os,
              directory: finalCwd,
            }
          : undefined

      const updatedStore = await enqueueStoreWrite(() =>
        transactStore((draft) => {
          const idx = draft.sessions.findIndex((c) => c.id === plan.stored.id && !c.deleting)
          if (idx < 0) throw Error('Employee no longer exists')
          const prev = draft.sessions[idx]
          const archivedNative = nativeSessionRefs(prev)
          const next: StoredSession = {
            ...prev,
            kind: plan.targetKind,
            workspaceMode: plan.targetWorkspaceMode,
            cwd: finalCwd!,
            directoryMode: plan.dirMode,
            accessMode: plan.effectiveAccessMode,
            ...(plan.resolvedModel !== undefined ? { model: plan.resolvedModel } : {}),
            ...(archivedNative.length ? { nativeSessions: archivedNative } : {}),
            ...(plan.targetWorkspaceMode === 'cloud' && plan.targetHostId ? { hostId: plan.targetHostId } : {}),
            ...(plan.targetWorkspaceMode === 'cloud' && plan.resolvedRemoteRoot ? { remoteRoot: plan.resolvedRemoteRoot } : {}),
            ...(plan.cleanFolderName ? { folderName: storageFolderName(plan.cleanFolderName) } : {}),
            ...(plan.targetKind === 'worker' && plan.targetWorkspaceMode === 'cloud' && prev.engine === 'codex'
              ? { codexExecution: 'native-v1' as const }
              : {}),
            ...(nativeOrigin ? { nativeOrigin } : {}),
            ...(migrationContext ? { clonedContext: migrationContext } : {}),
            remoteAdmin: false,
          }
          // Strip stale host/plugin/native fields cleanly.
          if (plan.targetWorkspaceMode !== 'cloud') {
            delete next.hostId
            delete next.remoteRoot
            delete next.remote
            delete next.codexExecution
          } else {
            next.remote = undefined
            if (plan.targetKind === 'cloud-native-worker' || prev.engine !== 'codex') delete next.codexExecution
          }
          if (!nativeOrigin) delete next.nativeOrigin
          if (!plan.cleanFolderName) delete next.folderName
          delete next.pluginId
          delete next.threadId
          delete next.claudeSessionId
          delete next.clineSessionId
          delete next.piSessionId
          delete next.nativeOwnership
          delete next.instructionContext
          if (!migrationContext) delete next.clonedContext
          draft.sessions[idx] = next
        }).store,
      )
      committed = true

      const updatedCard = updatedStore.sessions.find((c) => c.id === plan.stored.id)!
      if (plan.targetWorkspaceMode !== 'cloud') {
        provisionEmployee(finalCwd, centralizedWorkspacesRoot(updatedStore), employeeSettings(updatedStore, updatedCard))
      }
      ensureEmployeeBootstrap(updatedCard, updatedStore)

      // Append transparent migration notice to Core transcript (best-effort post-commit).
      const fromLabel = plan.sourceHostId ? `${plan.sourceHostName || plan.sourceHostId} (${plan.sourceKind})` : 'Local Mac'
      const toLabel = plan.targetHostId ? `${plan.targetHostName || plan.targetHostId} (${plan.targetKind})` : 'Local Mac'
      try {
        appendTranscriptNotice(plan.stored.id, {
          role: 'notice',
          id: `mig_${job.jobId}`,
          createdAt: migratedAt,
          tone: 'info',
          text: `Workspace migrated from ${fromLabel} (${plan.sourceEndpoint.directory}) to ${toLabel} (${finalCwd}).`,
        })
      } catch {
        /* non-fatal audit notice */
      }

      invalidateWorkspacePathCache(plan.sourceEndpoint.directory)
      invalidateWorkspacePathCache(finalCwd)
      invalidateAssetCatalog()
      assetIndex.invalidate()
      invalidateLibraryOverview()
      reconcileSchedules()

      // Phase 7: Post-commit old source cleanup (non-fatal if cleanup encounters transient error).
      let warning: string | undefined
      let reclaimedSourceBytes = 0
      let leftoverSourcePath: string | undefined
      if (!plan.keepSource && !plan.sameLocationKindSwitchOnly) {
        updateMigrationJob(job.jobId, { stage: 'cleaning', to: { ...plan.toSummary, directory: finalCwd } }, true)
        try {
          const protectedPaths = collectProtectedSourcePaths(plan.sourceEndpoint, plan.stored.id)
          const cleaned = await cleanupMigrationSource(plan.sourceEndpoint, protectedPaths)
          if (cleaned.removed) reclaimedSourceBytes = staged?.bytes ?? scan.bytes
        } catch (cleanErr) {
          warning = `Migration committed, but old folder cleanup failed (${plan.sourceEndpoint.directory}): ${(cleanErr as Error).message}`
          leftoverSourcePath = plan.sourceEndpoint.directory
        }
      }

      return updateMigrationJob(
        job.jobId,
        {
          stage: 'completed',
          status: 'completed',
          to: { ...plan.toSummary, directory: finalCwd },
          reclaimedSourceBytes,
          ...(warning ? { warning } : {}),
          ...(leftoverSourcePath ? { leftoverSourcePath } : {}),
        },
        true,
      )
    } catch (error) {
      if (!committed) {
        if (wroteCorePrompt) deleteClonedContext(plan.stored.id)
        if (finalCwd && plan.dirMode === 'bind') {
          if (plan.targetWorkspaceMode === 'cloud' && plan.targetHostId && plan.resolvedTargetRemote && writtenRemoteContextDir) {
            await rollbackRemoteCloneWorkspace({
              connId: hostConnectionId(plan.targetHostId),
              remote: { ...plan.resolvedTargetRemote, directory: finalCwd },
              cwd: finalCwd,
              remoteBase: plan.resolvedRemoteRoot ?? finalCwd,
              createdWorkspaceDir: false,
              contextDirRelative: writtenRemoteContextDir,
            }).catch(() => {})
          } else if (writtenLocalContextDir) {
            rollbackLocalClonedContext(finalCwd, writtenLocalContextDir, createdLocalContextBaseDir)
          }
        }
        await staged?.rollback().catch(() => {})
      }
      const cancelled = signal.aborted
      return updateMigrationJob(
        job.jobId,
        {
          stage: cancelled ? 'cancelled' : 'failed',
          status: cancelled ? 'cancelled' : 'failed',
          error: (error as Error).message,
          rolledBack: !committed,
        },
        true,
      )
    } finally {
      releaseEmployee?.()
      releaseEntityLock?.()
      finishMigrationControl(job.jobId)
    }
  })

  attachMigrationPromise(job.jobId, runPromise)

  if (args.wait === false) {
    return { job: toPublicProgress(job) }
  }
  const finalJob = await runPromise
  if (finalJob.status === 'failed' || finalJob.status === 'cancelled') {
    throw Error(finalJob.error || `Employee migration ${finalJob.status}`)
  }
  const hydrated = readStore()
  const emp = hydrated.sessions.find((c) => c.id === plan.stored.id)
  return {
    job: toPublicProgress(finalJob),
    ...(emp ? { employee: executionEmployee(hydrated, emp) } : {}),
  }
}

export function cardMigrationStatus(args: {
  jobId?: string
  id?: string
  entityId?: string
  cancel?: boolean
}): StorageMigrationProgress | { jobs: StorageMigrationProgress[] } {
  const ownerKey = principalOwnerKey()
  const admin = isAppAdministrator()
  const jobId = args.jobId ?? args.id
  if (!jobId) {
    return { jobs: listMigrationJobsForEntity(ownerKey, admin, 'employee', args.entityId) }
  }
  if (args.cancel) {
    return cancelMigrationJob(jobId, ownerKey, admin, 'employee')
  }
  return toPublicProgress(readMigrationJob(jobId, ownerKey, admin, 'employee'))
}
