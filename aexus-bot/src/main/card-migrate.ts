import fs from 'node:fs'
import { resolve } from 'node:path'
import { allocateUniqueSlug, allocateUniqueSlugSync, employeeFolderSlug, RESERVED_WORKSPACE_CONTAINER_SET } from '../shared/directory-names'
import { assertEngineWorkspace, isNativeAcp } from '../shared/engines'
import { assertManagementKind, hasGlobalRole } from '../shared/management'
import type { RemoteTarget } from '../shared/remote'
import { rolePolicy } from '../shared/roles'
import { storageFolderName } from '../shared/storage-folder'
import type { StorageMigrationPlan, StorageMigrationProgress } from '../shared/storage-migration'
import { employeeSettings, nativeSessionRefs, type ClonedContextState, type EmployeeKind, type Item, type Store, type StoredSession } from '../shared/types'
import { assetIndex } from './asset-index'
import { invalidateAssetCatalog } from './assets'
import { authorize, callerEmployee, isAppAdministrator, isGlobal, requestContext, withCaller } from './authorization'
import {
  CLONED_CONTEXT_DIR_NAME, buildPortableContextPack, deleteClonedContext, extractSourceHistory,
  readLocalWorkspaceMemory, rollbackLocalClonedContext, writeClonedContextPrompt, writeLocalClonedContext,
  type WorkspaceMemoryFile,
} from './clone-context'
import { readRemoteWorkspaceMemory, rollbackRemoteCloneWorkspace, writeRemoteClonedContext } from './clone-remote'
import { cloudHostDisplayName, cloudHostTarget, getCloudHost } from './cloud-hosts'
import { checkCloudNative } from './cloud-native'
import { materializeLegacyDirectAttachments } from './direct-messages'
import { engineModels } from './engine-models'
import { isInside } from './fs/path-guard'
import { hostRights } from './host-access'
import { invalidateLibraryOverview } from './library'
import { assertConfinedLocalPath, hashMigrationFingerprint, hostPathApi, normalizeHostPath, resolveHostPath, sameRemoteHostIdentity } from './migration-job'
import { ensureEmployeeBootstrap, provisionEmployee } from './plugins/documents'
import { closeRemoteAgentAccess } from './remote-agent-access'
import { reconcileSchedules } from './scheduler/service'
import { closeSession, listLive, reserveEmployee, sessionSnapshot } from './sessions'
import {
  acquireEntityMigrationLock, attachMigrationPromise, awaitMigrationJob, buildDryRunMigrationPlan,
  buildLocalMigrationEndpoint, buildRemoteMigrationEndpoint, buildStorageLocationSummary,
  createMigrationJob, findMigrationByClientRequest, finishMigrationControl, handleEntityMigrationStatus,
  migrationLocation, probeMigrationTarget, runPostCommitSourceCleanup, scanMigrationSource,
  toPublicProgress, transferMigrationDirectory, updateMigrationJob, validateTargetProbeForMode,
  writeMigrationBackup, type MigrationEndpoint, type StagedMigrationTransfer,
} from './storage-migration'
import { enqueueStoreWrite, readStoreReadOnly, transactStore } from './store'
import { closeEmployeeTerminals } from './terminals'
import { appendTranscriptNotice, transcriptItemsReadOnly } from './transcripts'
import { closeRemote, hostConnectionId, pingRemote, remoteFiles } from './tunnel'
import {
  centralizedWorkspacesRoot, cloudDirectory, employeeDestination, employeeWorkspace,
  executionEmployee, invalidateWorkspacePathCache, protectedMigrationPaths,
} from './workspaces'

export type CardMigrateArgs = {
  id: string; hostId?: string | null; kind?: EmployeeKind; remoteDir?: string; cwd?: string; folderName?: string
  directoryMode?: 'default' | 'bind'; model?: string | null; accessMode?: 'trusted' | 'isolated'
  keepSource?: boolean; preserveContext?: boolean; dryRun?: boolean; wait?: boolean; clientRequestId?: string
}

const principalOwnerKey = () => {
  const p = requestContext().principal
  return p.kind === 'operator' ? 'operator' : p.employeeId
}

export function collectUsedCloudEmployeePaths(
  store: Readonly<Store>, targetHostId: string, baseTarget: RemoteTarget, excludeEmployeeId?: string,
): Set<string> {
  const used = new Set<string>()
  const targetRef = { hostId: targetHostId, remote: baseTarget }
  for (const c of store.sessions) {
    if (c.deleting || c.id === excludeEmployeeId || !c.cwd) continue
    const cfg = employeeSettings(store, c)
    if (cfg.mode !== 'cloud') continue
    let remote = cfg.remote ?? undefined
    if (!remote && cfg.hostId) { try { remote = cloudHostTarget(cfg.hostId) } catch {} }
    if (sameRemoteHostIdentity({ hostId: cfg.hostId, remote }, targetRef)) {
      used.add(normalizeHostPath(c.cwd, baseTarget.os ?? remote?.os))
    }
  }
  return used
}

async function resolveMigrationPlan(args: CardMigrateArgs) {
  const store = readStoreReadOnly()
  const stored = store.sessions.find((c) => c.id === args.id && !c.deleting)
  if (!stored) throw Error('Unknown employee')

  const principal = requestContext().principal
  authorize('card.migrate', { id: stored.id }, stored.id)
  if (rolePolicy(stored.managementRole).userManaged && principal.kind !== 'operator') {
    throw Error('Only the user may migrate a Secretary workspace')
  }

  const source = executionEmployee(store, stored)
  const sourceConfig = employeeSettings(store, source)
  const sourceKind: EmployeeKind = source.kind ?? 'worker'
  const sourceHostId = sourceConfig.mode === 'cloud' ? sourceConfig.hostId : undefined
  const sourceHostName = sourceHostId ? cloudHostDisplayName(sourceHostId, source.remote?.host) : undefined
  const sourceModeNormalized = sourceConfig.mode === 'cloud' ? 'cloud' : 'local'

  if (args.directoryMode !== undefined && !['default', 'bind'].includes(args.directoryMode)) throw Error('directoryMode must be default or bind')
  if (args.accessMode !== undefined && !['trusted', 'isolated'].includes(args.accessMode)) throw Error('Invalid process access mode')

  const { targetHostId, targetKind } = employeeDestination(sourceHostId, sourceKind, source.engine, args)
  const targetWorkspaceMode: 'cloud' | 'local' = targetHostId ? 'cloud' : 'local'
  assertEngineWorkspace(source.engine, targetHostId ? 'cloud' : 'build', targetKind)
  assertManagementKind({ ...stored, kind: targetKind }, hasGlobalRole(store.access, stored), targetWorkspaceMode === 'cloud')

  const keepSource = args.keepSource === true
  let targetHostName: string | undefined
  if (targetHostId) {
    targetHostName = getCloudHost(targetHostId).name
    if (!isAppAdministrator(principal) && !hostRights(targetHostId, principal).write) {
      throw Error('Host write authorization required to migrate an employee onto this cloud host')
    }
  }
  if (sourceHostId && !isAppAdministrator(principal)) {
    const srcRights = hostRights(sourceHostId, principal)
    if (!srcRights.read || (!keepSource && !srcRights.write)) {
      throw Error(keepSource ? 'Host read authorization required on the source cloud host' : 'Host write authorization required on the source cloud host to remove the old folder (or pass keepSource=true)')
    }
  }

  const callerMode = (principal.kind === 'agent' ? callerEmployee(principal) : undefined)?.accessMode ?? 'trusted'
  const sourceMode = stored.accessMode ?? 'trusted'
  if (!isAppAdministrator(principal) && (callerMode === 'isolated' || sourceMode === 'isolated') && args.accessMode === 'trusted') {
    throw Error('Only the user or Secretary may downgrade an isolated employee to trusted execution')
  }
  const effectiveAccessMode: 'trusted' | 'isolated' =
    callerMode === 'isolated' || (!isAppAdministrator(principal) && sourceMode === 'isolated')
      ? 'isolated'
      : isGlobal(principal) ? (args.accessMode ?? sourceMode) : callerMode
  if (effectiveAccessMode === 'isolated' && (targetWorkspaceMode === 'cloud' || isNativeAcp(source.engine) || process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec'))) {
    throw Error('Strict isolated execution is not supported on this target engine or cloud host; explicitly pass accessMode="trusted" to downgrade')
  }

  const sourceEndpoint: MigrationEndpoint =
    sourceConfig.mode === 'cloud' && sourceHostId && source.remote
      ? buildRemoteMigrationEndpoint(sourceHostId, sourceHostName, source.remote, source.cwd)
      : buildLocalMigrationEndpoint(fs.existsSync(source.cwd) ? fs.realpathSync(source.cwd) : resolve(source.cwd))

  const cleanCwd = args.cwd?.trim() || undefined
  const cleanFolderName = args.folderName?.trim() || undefined
  const cleanRemoteDir = args.remoteDir?.trim() || undefined
  const dirMode: 'default' | 'bind' = args.directoryMode ?? (cleanCwd ? 'bind' : 'default')
  if (dirMode === 'bind' && cleanFolderName) throw Error('folderName applies only when directoryMode is default')

  let targetEndpoint: MigrationEndpoint
  let resolvedRemoteRoot: string | undefined
  let resolvedTargetRemote: RemoteTarget | undefined

  if (targetWorkspaceMode === 'local') {
    const centralRoot = centralizedWorkspacesRoot(store)
    if (!isAppAdministrator(principal) && cleanCwd) {
      assertConfinedLocalPath(centralRoot, cleanCwd, 'Migrated local workspace must stay inside the unified workspaces root')
    }
    if (dirMode === 'bind') {
      if (!cleanCwd) throw Error('Provide cwd when directoryMode is bind')
      targetEndpoint = buildLocalMigrationEndpoint(employeeWorkspace(store, cleanCwd, stored.id, 'preview', 'existing'))
    } else {
      const activeLocal = new Set(
        store.sessions
          .filter((c) => !c.deleting && c.id !== stored.id && employeeSettings(store, c).mode !== 'cloud')
          .map((c) => (fs.existsSync(c.cwd) ? fs.realpathSync(c.cwd) : resolve(c.cwd))),
      )
      const folder = cleanFolderName
        ? storageFolderName(cleanFolderName)
        : allocateUniqueSlugSync(employeeFolderSlug(stored.title), (cand) => {
            const full = resolve(centralRoot, cand)
            return activeLocal.has(full) || fs.existsSync(full)
          }, stored.id)
      const full = resolve(centralRoot, folder)
      employeeWorkspace(store, full, stored.id, 'preview', 'create')
      targetEndpoint = { kind: 'local', directory: full, parentDirectory: centralRoot, folderName: folder }
    }
  } else {
    const baseTarget = cloudHostTarget(targetHostId!, cleanRemoteDir || undefined)
    const paths = hostPathApi(baseTarget.os)
    const hostBaseDir = resolveHostPath(baseTarget.directory, baseTarget.os)
    const usedOnHost = collectUsedCloudEmployeePaths(store, targetHostId!, baseTarget, stored.id)

    if (dirMode === 'bind') {
      const requested = cleanCwd || cleanRemoteDir
      if (!requested) throw Error('Provide cwd or remoteDir when directoryMode is bind')
      const cfg = { mode: 'cloud' as const, hostId: targetHostId!, directory: hostBaseDir, remote: baseTarget }
      const full = paths.isAbsolute(requested) ? resolveHostPath(requested, baseTarget.os) : resolveHostPath(cloudDirectory(cfg, requested), baseTarget.os)
      if (usedOnHost.has(normalizeHostPath(full, baseTarget.os))) throw Error('Target cloud folder is already owned by another employee')
      resolvedRemoteRoot = cleanRemoteDir ? hostBaseDir : paths.dirname(full)
      targetEndpoint = buildRemoteMigrationEndpoint(targetHostId!, targetHostName, baseTarget, full)
      resolvedTargetRemote = targetEndpoint.remote
    } else {
      const connId = hostConnectionId(targetHostId!)
      const folder = cleanFolderName
        ? storageFolderName(cleanFolderName)
        : await allocateUniqueSlug(employeeFolderSlug(stored.title), async (cand) => {
            if (RESERVED_WORKSPACE_CONTAINER_SET.has(cand)) return true
            const full = resolveHostPath(paths.join(hostBaseDir, cand), baseTarget.os)
            if (usedOnHost.has(normalizeHostPath(full, baseTarget.os))) return true
            try { return Boolean((await remoteFiles(connId, baseTarget, 'copy-info', { path: cand }))?.exists) } catch { return false }
          }, stored.id)
      const full = resolveHostPath(paths.join(hostBaseDir, folder), baseTarget.os)
      if (usedOnHost.has(normalizeHostPath(full, baseTarget.os))) throw Error('Target cloud folder is already owned by another employee')
      resolvedRemoteRoot = hostBaseDir
      targetEndpoint = buildRemoteMigrationEndpoint(targetHostId!, targetHostName, baseTarget, full, { ...baseTarget, directory: hostBaseDir })
      resolvedTargetRemote = targetEndpoint.remote
    }
  }

  const location = migrationLocation(sourceEndpoint, targetEndpoint)
  const sameLocation = location === 'same'
  if (sameLocation && targetKind === sourceKind) throw Error('Employee is already using this execution host, kind, and workspace folder')
  if (location === 'nested') throw Error('Target folder cannot be inside or contain the current workspace folder')

  if (sourceEndpoint.kind === 'remote' && sourceEndpoint.remote) await pingRemote(sourceEndpoint.remote)
  if (targetEndpoint.kind === 'remote' && targetEndpoint.parentRemote) await pingRemote(targetEndpoint.parentRemote)
  if (targetKind === 'cloud-native-worker' && targetHostId) await checkCloudNative(targetHostId, source.engine, cleanRemoteDir)

  const explicitModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined
  const resolvedModel = explicitModel ?? (args.model === null && targetKind === 'cloud-native-worker' && targetHostId
    ? (await engineModels(source.engine, targetKind, targetHostId, undefined, cleanRemoteDir)).defaultModel
    : stored.model)

  const fromSummary = buildStorageLocationSummary({
    kind: sourceEndpoint.kind, directory: sourceEndpoint.directory, hostId: sourceHostId, hostName: sourceHostName,
    os: sourceEndpoint.remote?.os, executionKind: sourceKind,
    managed: sourceModeNormalized === 'local' ? isInside(centralizedWorkspacesRoot(store), sourceEndpoint.directory, { realpath: true }) : true,
  })
  const toSummary = buildStorageLocationSummary({
    kind: targetEndpoint.kind, directory: targetEndpoint.directory, hostId: targetHostId, hostName: targetHostName,
    os: targetEndpoint.remote?.os, executionKind: targetKind, managed: dirMode === 'default',
  })

  return {
    stored, source, sourceConfig, sourceKind, sourceHostId, sourceHostName, sourceEndpoint,
    targetWorkspaceMode, targetHostId, targetHostName, targetKind, targetEndpoint,
    resolvedRemoteRoot, resolvedTargetRemote, dirMode, cleanFolderName, effectiveAccessMode,
    resolvedModel, keepSource, preserveContext: args.preserveContext !== false,
    sameLocationKindSwitchOnly: sameLocation && targetKind !== sourceKind, fromSummary, toSummary,
  }
}

export async function migrateEmployee(
  args: CardMigrateArgs,
): Promise<StorageMigrationPlan | { job: StorageMigrationProgress; employee?: StoredSession }> {
  const caller = requestContext()
  const ownerKey = principalOwnerKey()
  const fingerprint = hashMigrationFingerprint([
    args.id, typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : null,
    args.kind ?? null, args.cwd?.trim() || null, args.remoteDir?.trim() || null, args.folderName?.trim() || null,
    args.directoryMode ?? null, args.model ?? null, args.accessMode ?? null, args.keepSource === true, args.preserveContext !== false,
  ])

  if (!args.dryRun && args.clientRequestId) {
    const existing = findMigrationByClientRequest(ownerKey, 'employee', args.clientRequestId, fingerprint)
    if (existing) {
      const settled = args.wait !== false && existing.status === 'running' ? ((await awaitMigrationJob(existing.jobId)) ?? existing) : existing
      const hydrated = readStoreReadOnly()
      const emp = hydrated.sessions.find((c) => c.id === existing.entityId)
      return { job: toPublicProgress(settled), ...(settled.status === 'completed' && emp ? { employee: executionEmployee(hydrated, emp) } : {}) }
    }
  }

  const plan = await resolveMigrationPlan(args)
  const targetMode = plan.dirMode === 'bind' ? 'bind' : 'create'

  if (args.dryRun) {
    const [scan, probe] = await Promise.all([
      scanMigrationSource(plan.sourceEndpoint, { preserveTrash: false, strictLinks: false }),
      probeMigrationTarget(plan.targetEndpoint),
    ])
    if (!plan.sameLocationKindSwitchOnly) validateTargetProbeForMode(probe, targetMode, 'directoryMode="bind"')
    return buildDryRunMigrationPlan({
      entityKind: 'employee', entityId: plan.stored.id, entityName: plan.stored.title,
      from: plan.fromSummary, to: plan.toSummary, scan, probe, label: 'workspace',
    })
  }

  if (!plan.sameLocationKindSwitchOnly) {
    validateTargetProbeForMode(await probeMigrationTarget(plan.targetEndpoint), targetMode, 'directoryMode="bind"')
  }

  const { job, controller } = createMigrationJob({
    owner: ownerKey, entityKind: 'employee', entityId: plan.stored.id, entityName: plan.stored.title,
    from: plan.fromSummary, to: plan.toSummary, keepSource: plan.keepSource, clientRequestId: args.clientRequestId, fingerprint,
  })

  let releaseEntityLock: (() => void) | undefined, releaseEmployee: (() => void) | undefined
  try {
    releaseEntityLock = acquireEntityMigrationLock('employee', plan.stored.id, job.jobId)
    releaseEmployee = reserveEmployee(plan.stored.id, `migrate:${job.jobId}`)
  } catch (error) {
    releaseEmployee?.(); releaseEntityLock?.()
    updateMigrationJob(job.jobId, { stage: 'failed', status: 'failed', error: (error as Error).message, rolledBack: true }, true)
    finishMigrationControl(job.jobId)
    throw error
  }

  const runPromise = withCaller(caller, async () => {
    const signal = controller.signal
    let staged: StagedMigrationTransfer | undefined, committed = false, wroteCorePrompt = false
    let writtenLocalContextDir: string | undefined, createdLocalContextBaseDir = false
    let writtenRemoteContextDir: string | undefined, finalCwd: string | undefined

    try {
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

      updateMigrationJob(job.jobId, { stage: 'scanning' }, true)
      const scan = await scanMigrationSource(plan.sourceEndpoint, { preserveTrash: false, strictLinks: false, signal })
      updateMigrationJob(job.jobId, { filesTotal: scan.files, bytesTotal: scan.bytes }, true)
      signal.throwIfAborted()

      let extractedItems: Item[] = [], workspaceMemory: WorkspaceMemoryFile[] = []
      const migratedAt = Date.now()
      const makePack = (archiveDir: string, targetCwd: string) => buildPortableContextPack({
        source: plan.source, sourceHostName: plan.sourceHostName, targetId: plan.stored.id, targetTitle: plan.stored.title,
        targetEngine: plan.stored.engine, targetKind: plan.targetKind, targetHostId: plan.targetHostId, targetHostName: plan.targetHostName,
        targetCwd, sameFolderBound: plan.sameLocationKindSwitchOnly, clonedAt: migratedAt, items: extractedItems, workspaceMemory, archiveDir,
      })

      let pack: ReturnType<typeof buildPortableContextPack> | undefined
      if (plan.preserveContext) {
        extractedItems = (await extractSourceHistory(plan.source)).items
        if (plan.sourceEndpoint.kind === 'remote' && plan.sourceHostId && plan.source.remote) {
          workspaceMemory = await readRemoteWorkspaceMemory({
            connId: hostConnectionId(plan.sourceHostId), remote: plan.source.remote,
            cwd: plan.source.cwd, remoteBase: plan.source.remoteRoot ?? plan.sourceConfig.directory ?? plan.source.cwd,
          })
        } else if (plan.sourceEndpoint.kind === 'local') {
          workspaceMemory = readLocalWorkspaceMemory(plan.source.cwd)
        }
        pack = makePack(CLONED_CONTEXT_DIR_NAME, plan.targetEndpoint.directory)
      }

      if (!plan.sameLocationKindSwitchOnly) {
        updateMigrationJob(job.jobId, { stage: 'transferring' }, true)
        staged = await transferMigrationDirectory({
          jobId: job.jobId, source: plan.sourceEndpoint, target: plan.targetEndpoint, mode: targetMode,
          preserveTrash: false, strictLinks: false, signal, onProgress: (prog) => updateMigrationJob(job.jobId, prog),
        })
        updateMigrationJob(job.jobId, {
          stage: 'verifying', filesDone: staged.files, filesTotal: staged.files,
          bytesDone: staged.bytes, bytesTotal: staged.bytes, currentFile: undefined,
        }, true)
        signal.throwIfAborted()
      }

      updateMigrationJob(job.jobId, { stage: 'switching' }, true)
      writeMigrationBackup(job.jobId, {
        version: 1, entityKind: 'employee', jobId: job.jobId, createdAt: migratedAt,
        employee: plan.stored, from: plan.fromSummary, to: plan.toSummary,
      })

      finalCwd = staged ? await staged.promote() : plan.targetEndpoint.directory

      let archiveDir: string | undefined
      if (pack?.hasContent) {
        if (plan.targetWorkspaceMode === 'cloud' && plan.targetHostId && plan.resolvedTargetRemote) {
          const remoteWritten = await writeRemoteClonedContext({
            connId: hostConnectionId(plan.targetHostId), remote: { ...plan.resolvedTargetRemote, directory: finalCwd },
            cwd: finalCwd, remoteBase: plan.resolvedRemoteRoot ?? finalCwd, files: pack.files,
          })
          writtenRemoteContextDir = archiveDir = remoteWritten.contextDirRelative
        } else {
          const localWritten = writeLocalClonedContext(finalCwd, plan.stored.id, pack.files)
          writtenLocalContextDir = archiveDir = localWritten.contextDirRelative
          createdLocalContextBaseDir = localWritten.createdBaseDir
        }
        if (archiveDir && archiveDir !== CLONED_CONTEXT_DIR_NAME) pack = makePack(archiveDir, finalCwd)
        writeClonedContextPrompt(plan.stored.id, pack.inlinePrompt)
        wroteCorePrompt = true
      }

      authorize('card.migrate', { id: plan.stored.id }, plan.stored.id)
      const currentCard = readStoreReadOnly().sessions.find((c) => c.id === plan.stored.id && !c.deleting)
      if (!currentCard || currentCard.cwd !== plan.stored.cwd || currentCard.hostId !== plan.stored.hostId) {
        throw Error('Employee workspace changed concurrently during migration; rolled back safely')
      }

      const transcript = transcriptItemsReadOnly(plan.stored.id)
      const lastTranscriptId = transcript[transcript.length - 1]?.id
      const migrationContext: ClonedContextState | undefined = pack?.hasContent
        ? {
            mode: 'portable', sourceEmployeeId: plan.stored.id, sourceTitle: plan.stored.title,
            sourceEngine: plan.stored.engine, sourceKind: plan.sourceKind,
            ...(plan.sourceHostId ? { sourceHostId: plan.sourceHostId, sourceHostName: plan.sourceHostName } : {}),
            clonedAt: migratedAt, messageCount: pack.messageCount,
            ...(lastTranscriptId ? { boundaryItemId: lastTranscriptId } : {}),
            ...(archiveDir ? { archiveDir } : {}), pendingInjection: true,
          }
        : undefined
      const nativeOrigin = plan.targetKind === 'cloud-native-worker' && plan.resolvedTargetRemote
        ? { kind: 'cloud' as const, hostId: plan.targetHostId!, host: plan.resolvedTargetRemote.host, os: plan.resolvedTargetRemote.os, directory: finalCwd }
        : undefined

      const updatedStore = await enqueueStoreWrite(() =>
        transactStore((draft) => {
          const idx = draft.sessions.findIndex((c) => c.id === plan.stored.id && !c.deleting)
          if (idx < 0) throw Error('Employee no longer exists')
          const prev = draft.sessions[idx]
          const archivedNative = nativeSessionRefs(prev)
          const next: StoredSession = {
            ...prev, kind: plan.targetKind, workspaceMode: plan.targetWorkspaceMode, cwd: finalCwd!,
            directoryMode: plan.dirMode, accessMode: plan.effectiveAccessMode,
            ...(plan.resolvedModel !== undefined ? { model: plan.resolvedModel } : {}),
            ...(archivedNative.length ? { nativeSessions: archivedNative } : {}),
            ...(plan.targetWorkspaceMode === 'cloud' && plan.targetHostId ? { hostId: plan.targetHostId } : {}),
            ...(plan.targetWorkspaceMode === 'cloud' && plan.resolvedRemoteRoot ? { remoteRoot: plan.resolvedRemoteRoot } : {}),
            ...(plan.cleanFolderName ? { folderName: storageFolderName(plan.cleanFolderName) } : {}),
            ...(plan.targetKind === 'worker' && plan.targetWorkspaceMode === 'cloud' && prev.engine === 'codex' ? { codexExecution: 'native-v1' as const } : {}),
            ...(nativeOrigin ? { nativeOrigin } : {}),
            ...(migrationContext ? { clonedContext: migrationContext } : {}),
            remoteAdmin: false,
          }
          if (plan.targetWorkspaceMode !== 'cloud') {
            delete next.hostId; delete next.remoteRoot; delete next.remote; delete next.codexExecution
          } else {
            next.remote = undefined
            if (plan.targetKind === 'cloud-native-worker' || prev.engine !== 'codex') delete next.codexExecution
          }
          if (!nativeOrigin) delete next.nativeOrigin
          if (!plan.cleanFolderName) delete next.folderName
          delete next.pluginId; delete next.threadId; delete next.claudeSessionId; delete next.clineSessionId; delete next.clineConfigRoot
          delete next.piSessionId; delete next.piSessionFile; delete next.piConfigRoot; delete next.nativeConfigRoot; delete next.nativeOwnership; delete next.instructionContext
          if (plan.targetWorkspaceMode === 'cloud') {
            delete next.buildApiGranted
            delete next.buildApiGrantedAt
          }
          if (!plan.sameLocationKindSwitchOnly) delete next.clonedFrom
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

      const fromLabel = plan.sourceHostId ? `${plan.sourceHostName || plan.sourceHostId} (${plan.sourceKind})` : 'Local Mac'
      const toLabel = plan.targetHostId ? `${plan.targetHostName || plan.targetHostId} (${plan.targetKind})` : 'Local Mac'
      try {
        appendTranscriptNotice(plan.stored.id, {
          role: 'notice', id: `mig_${job.jobId}`, createdAt: migratedAt, tone: 'info',
          text: `Workspace migrated from ${fromLabel} (${plan.sourceEndpoint.directory}) to ${toLabel} (${finalCwd}).`,
        })
      } catch {}

      invalidateWorkspacePathCache(plan.sourceEndpoint.directory); invalidateWorkspacePathCache(finalCwd)
      invalidateAssetCatalog(); assetIndex.invalidate(); invalidateLibraryOverview(); reconcileSchedules()

      const cleanRes = !plan.keepSource && !plan.sameLocationKindSwitchOnly
        ? await runPostCommitSourceCleanup({
            jobId: job.jobId, toSummary: plan.toSummary, finalDirectory: finalCwd, sourceEndpoint: plan.sourceEndpoint,
            protectedPaths: protectedMigrationPaths(readStoreReadOnly(), plan.sourceEndpoint, { employee: plan.stored.id }),
            expectedBytes: staged?.bytes ?? scan.bytes,
          })
        : { reclaimedSourceBytes: 0 }

      return updateMigrationJob(job.jobId, {
        stage: 'completed', status: 'completed', to: { ...plan.toSummary, directory: finalCwd },
        reclaimedSourceBytes: cleanRes.reclaimedSourceBytes,
        ...(cleanRes.warning ? { warning: cleanRes.warning } : {}),
        ...(cleanRes.leftoverSourcePath ? { leftoverSourcePath: cleanRes.leftoverSourcePath } : {}),
      }, true)
    } catch (error) {
      if (!committed) {
        if (wroteCorePrompt) deleteClonedContext(plan.stored.id)
        if (finalCwd && plan.dirMode === 'bind') {
          if (plan.targetWorkspaceMode === 'cloud' && plan.targetHostId && plan.resolvedTargetRemote && writtenRemoteContextDir) {
            await rollbackRemoteCloneWorkspace({
              connId: hostConnectionId(plan.targetHostId), remote: { ...plan.resolvedTargetRemote, directory: finalCwd },
              cwd: finalCwd, remoteBase: plan.resolvedRemoteRoot ?? finalCwd, createdWorkspaceDir: false, contextDirRelative: writtenRemoteContextDir,
            }).catch(() => {})
          } else if (writtenLocalContextDir) {
            rollbackLocalClonedContext(finalCwd, writtenLocalContextDir, createdLocalContextBaseDir)
          }
        }
        await staged?.rollback().catch(() => {})
      }
      const cancelled = signal.aborted
      return updateMigrationJob(job.jobId, {
        stage: cancelled ? 'cancelled' : 'failed', status: cancelled ? 'cancelled' : 'failed',
        error: (error as Error).message, rolledBack: !committed,
      }, true)
    } finally {
      releaseEmployee?.(); releaseEntityLock?.(); finishMigrationControl(job.jobId)
    }
  })

  attachMigrationPromise(job.jobId, runPromise)
  if (args.wait === false) return { job: toPublicProgress(job) }

  const finalJob = await runPromise
  if (finalJob.status === 'failed' || finalJob.status === 'cancelled') throw Error(finalJob.error || `Employee migration ${finalJob.status}`)
  const hydrated = readStoreReadOnly()
  const emp = hydrated.sessions.find((c) => c.id === plan.stored.id)
  return { job: toPublicProgress(finalJob), ...(emp ? { employee: executionEmployee(hydrated, emp) } : {}) }
}

export function cardMigrationStatus(args: { jobId?: string; id?: string; entityId?: string; cancel?: boolean }): StorageMigrationProgress | { jobs: StorageMigrationProgress[] } {
  return handleEntityMigrationStatus(args, principalOwnerKey(), isAppAdministrator(), 'employee')
}
