import fs from 'node:fs'
import path, { dirname, resolve } from 'node:path'
import { isBotChannel, type ChatGroup } from '../shared/chat-groups'
import { APP_HOME } from '../shared/core-paths'
import { allocateUniqueSlug, allocateUniqueSlugSync, directoryName, normalizeFolderSlug } from '../shared/directory-names'
import type { RemoteTarget } from '../shared/remote'
import { storageFolderName, type GroupStorage } from '../shared/storage-folder'
import type { MigrationEntityKind, StorageMigrationPlan, StorageMigrationProgress } from '../shared/storage-migration'
import { requireAppAdministrator } from './application-authority'
import { assetIndex } from './asset-index'
import { invalidateAssetCatalog } from './assets'
import { atomicJson, readJson } from './atomic-file'
import { isAppAdministrator, requestContext, withCaller } from './authorization'
import { catalog, catalogReadOnly, emitChatChange, groupId as parseGroupId, indexFile } from './chat-group-store'
import { cloudHostDisplayName, cloudHostTarget } from './cloud-hosts'
import { sharedFilesChanged } from './conversation-workspaces'
import { isInside } from './fs/path-guard'
import { withGroupFileMutation } from './group-file-mutations'
import { invalidateLibraryOverview } from './library'
import { hashMigrationFingerprint, hostPathApi, normalizeHostPath, resolveHostPath, sameRemoteHostIdentity } from './migration-job'
import {
  acquireEntityMigrationLock, assertGroupNotMigrating, attachMigrationPromise, awaitMigrationJob,
  buildDryRunMigrationPlan, buildLocalMigrationEndpoint, buildRemoteMigrationEndpoint, buildStorageLocationSummary,
  createMigrationJob, findMigrationByClientRequest, finishMigrationControl, handleEntityMigrationStatus,
  migrationLocation, probeMigrationTarget, runPostCommitSourceCleanup, scanMigrationSource,
  toPublicProgress, transferMigrationDirectory, updateMigrationJob, validateTargetProbeForMode,
  writeMigrationBackup, type MigrationEndpoint, type StagedMigrationTransfer,
} from './storage-migration'
import { readStoreReadOnly } from './store'
import { closeRemote, hostConnectionId, pingRemote, remoteFiles } from './tunnel'
import { centralizedWorkspacesRoot, defaultLocalEntityRoot, entityBucketSubdir, invalidateWorkspacePathCache, protectedMigrationPaths } from './workspaces'

export { assertGroupNotMigrating }

export type ChatMigrateArgs = {
  id: string; hostId?: string | null; storageDir?: string; directory?: string; folderName?: string
  mode?: 'create' | 'bind'; keepSource?: boolean; expectedRevision?: number; dryRun?: boolean; wait?: boolean; clientRequestId?: string
}

const principalOwnerKey = () => {
  const p = requestContext().principal
  return p.kind === 'operator' ? 'operator' : p.employeeId
}

function resolveCurrentGroupStorage(group: ChatGroup): { endpoint: MigrationEndpoint; legacyWrapperDir?: string } {
  const appBase = fs.existsSync(APP_HOME) ? fs.realpathSync(APP_HOME) : resolve(APP_HOME)
  if (group.storage) {
    if (group.storage.kind === 'remote') {
      const hostId = group.storage.hostId!
      const remote = cloudHostTarget(hostId, group.storage.directory)
      return { endpoint: buildRemoteMigrationEndpoint(hostId, cloudHostDisplayName(hostId, remote.host), remote, group.storage.directory) }
    }
    const dir = fs.existsSync(group.storage.directory) ? fs.realpathSync(group.storage.directory) : resolve(group.storage.directory)
    const legacyBase = path.join(appBase, 'conversation-workspaces', 'group', group.id)
    return { endpoint: buildLocalMigrationEndpoint(dir), ...(dirname(dir) === legacyBase ? { legacyWrapperDir: legacyBase } : {}) }
  }
  const wrapperDir = path.join(appBase, 'conversation-workspaces', 'group', group.id)
  const meta = readJson<{ version?: number; folderName?: string }>(path.join(wrapperDir, 'workspace.json'), () => ({
    version: 1, folderName: directoryName(group.name, 'conversation'),
  }))
  const folderName = typeof meta.folderName === 'string' && meta.folderName ? meta.folderName : directoryName(group.name, 'conversation')
  return { endpoint: { kind: 'local', directory: path.join(wrapperDir, folderName), parentDirectory: wrapperDir, folderName }, legacyWrapperDir: wrapperDir }
}

async function resolveChatMigrationPlan(args: ChatMigrateArgs) {
  requireAppAdministrator()
  const gid = parseGroupId(args.id)
  const group = catalogReadOnly().groups.find((g) => g.id === gid)
  if (!group) throw Error('Unknown chat group')
  if (group.bot) throw Error('External Worker connectors do not have a local/cloud shared storage folder to migrate')
  if (args.expectedRevision !== undefined && args.expectedRevision !== group.revision) throw Error('Group changed; reload before migrating storage')

  const entityKind: MigrationEntityKind = isBotChannel(group) ? 'bot-channel' : 'group'
  const bucket = entityBucketSubdir(entityKind)!
  const { endpoint: sourceEndpoint, legacyWrapperDir } = resolveCurrentGroupStorage(group)
  const store = readStoreReadOnly()

  const explicitLocal = args.hostId === null || args.hostId === ''
  const explicitHostId = typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : undefined
  const targetHostId = explicitLocal ? undefined : (explicitHostId ?? (sourceEndpoint.kind === 'remote' ? sourceEndpoint.hostId : undefined))
  const targetKind: 'local' | 'remote' = targetHostId ? 'remote' : 'local'
  const targetHostName = targetHostId ? cloudHostDisplayName(targetHostId) : undefined

  const cleanDir = (args.storageDir ?? args.directory)?.trim() || undefined
  const cleanFolderName = args.folderName?.trim() || undefined
  const mode: 'create' | 'bind' = args.mode ?? (cleanDir && !cleanFolderName ? 'bind' : 'create')
  if (!['create', 'bind'].includes(mode)) throw Error('mode must be create or bind')
  if (mode === 'bind' && cleanFolderName) throw Error('folderName applies only when mode is create')
  if (mode === 'bind' && !cleanDir) throw Error('Provide storageDir when mode is bind')

  const baseSlug = normalizeFolderSlug(group.name, entityKind === 'bot-channel' ? 'channel' : 'group', 64)
  let targetEndpoint: MigrationEndpoint

  if (targetKind === 'local') {
    const defaultParent = defaultLocalEntityRoot(store, entityKind)
    if (mode === 'bind') {
      if (!path.isAbsolute(cleanDir!)) throw Error('Choose an absolute folder on the Core host')
      const resolvedDir = fs.existsSync(cleanDir!) ? fs.realpathSync(cleanDir!) : resolve(cleanDir!)
      if (isInside(APP_HOME, resolvedDir, { allowEqual: true, realpath: true })) throw Error('Target group storage folder must be outside the application data directory')
      targetEndpoint = buildLocalMigrationEndpoint(resolvedDir)
    } else {
      const parentDir = cleanDir ? resolve(cleanDir) : defaultParent
      if (!path.isAbsolute(parentDir)) throw Error('Choose an absolute parent folder on the Core host')
      if (isInside(APP_HOME, parentDir, { allowEqual: true, realpath: true })) throw Error('Target group storage parent folder must be outside the application data directory')
      if (!cleanDir && !args.dryRun) fs.mkdirSync(defaultParent, { recursive: true, mode: 0o700 })
      const realParent = fs.existsSync(parentDir) ? fs.realpathSync(parentDir) : parentDir
      const usedLocal = new Set(
        catalogReadOnly().groups
          .filter((g) => g.id !== group.id && g.storage?.kind === 'local' && g.storage.directory)
          .map((g) => (fs.existsSync(g.storage!.directory) ? fs.realpathSync(g.storage!.directory) : resolve(g.storage!.directory))),
      )
      const folder = cleanFolderName
        ? storageFolderName(cleanFolderName)
        : allocateUniqueSlugSync(baseSlug, (cand) => { const full = path.join(realParent, cand); return usedLocal.has(full) || fs.existsSync(full) }, group.id)
      targetEndpoint = { kind: 'local', directory: path.join(realParent, folder), parentDirectory: realParent, folderName: folder }
    }
  } else {
    const baseTarget = cloudHostTarget(targetHostId!, cleanDir || undefined)
    const paths = hostPathApi(baseTarget.os)
    if (mode === 'bind') {
      targetEndpoint = buildRemoteMigrationEndpoint(targetHostId!, targetHostName, baseTarget, baseTarget.directory)
    } else {
      const connId = hostConnectionId(targetHostId!)
      let parentTarget = baseTarget
      let parentDir = resolveHostPath(baseTarget.directory, baseTarget.os)
      if (!cleanDir) {
        if (!args.dryRun) {
          const bucketRes = await remoteFiles(connId, baseTarget, 'directory', { path: bucket, create: true, exclusive: false })
          parentDir = resolveHostPath(bucketRes.path, baseTarget.os)
          parentTarget = cloudHostTarget(targetHostId!, parentDir)
        } else {
          const info = await remoteFiles(connId, baseTarget, 'copy-info', { path: bucket })
          if (info.exists && (info.symlink || !info.directory)) throw Error('Invalid shared storage parent: ' + bucket)
          parentDir = resolveHostPath(paths.join(parentDir, bucket), baseTarget.os)
        }
      }
      const targetRef = { hostId: targetHostId!, remote: baseTarget }
      const usedRemote = new Set(
        catalogReadOnly().groups
          .filter((g) => {
            if (g.id === group.id || g.storage?.kind !== 'remote' || !g.storage.hostId) return false
            let otherRemote: RemoteTarget | undefined
            try { otherRemote = cloudHostTarget(g.storage.hostId) } catch {}
            return sameRemoteHostIdentity({ hostId: g.storage.hostId, remote: otherRemote }, targetRef)
          })
          .map((g) => normalizeHostPath(g.storage!.directory, baseTarget.os)),
      )
      const folder = cleanFolderName
        ? storageFolderName(cleanFolderName)
        : await allocateUniqueSlug(baseSlug, async (cand) => {
            const full = resolveHostPath(paths.join(parentDir, cand), baseTarget.os)
            if (usedRemote.has(normalizeHostPath(full, baseTarget.os))) return true
            const relative = paths.relative(parentTarget.directory, full).split(paths.sep).join('/')
            return Boolean((await remoteFiles(connId, parentTarget, 'copy-info', { path: relative }))?.exists)
          }, group.id)
      targetEndpoint = buildRemoteMigrationEndpoint(targetHostId!, targetHostName, parentTarget, resolveHostPath(paths.join(parentDir, folder), baseTarget.os), parentTarget)
    }
  }

  const location = migrationLocation(sourceEndpoint, targetEndpoint)
  if (location === 'same') throw Error('Conversation is already using this storage folder')
  if (location === 'nested') throw Error('Target storage folder cannot be inside or contain the current storage folder')

  if (sourceEndpoint.kind === 'remote' && sourceEndpoint.remote) await pingRemote(sourceEndpoint.remote)
  if (targetEndpoint.kind === 'remote' && targetEndpoint.parentRemote) await pingRemote(targetEndpoint.parentRemote)

  const fromSummary = buildStorageLocationSummary({
    kind: sourceEndpoint.kind, directory: sourceEndpoint.directory, hostId: sourceEndpoint.hostId,
    hostName: sourceEndpoint.hostName, os: sourceEndpoint.remote?.os,
    managed: !group.storage || Boolean(legacyWrapperDir) || isInside(centralizedWorkspacesRoot(store), sourceEndpoint.directory, { realpath: true }),
  })
  const toSummary = buildStorageLocationSummary({
    kind: targetEndpoint.kind, directory: targetEndpoint.directory, hostId: targetHostId,
    hostName: targetHostName, os: targetEndpoint.remote?.os, managed: mode === 'create' && !cleanDir,
  })

  return { group, entityKind, sourceEndpoint, legacyWrapperDir, targetEndpoint, targetKind, targetHostId, mode, keepSource: args.keepSource === true, expectedRevision: args.expectedRevision, fromSummary, toSummary }
}

export async function migrateChatStorage(
  args: ChatMigrateArgs,
): Promise<StorageMigrationPlan | { job: StorageMigrationProgress; group?: ChatGroup }> {
  requireAppAdministrator()
  const caller = requestContext()
  const ownerKey = principalOwnerKey()
  const fingerprint = hashMigrationFingerprint([
    args.id, typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : null,
    (args.storageDir ?? args.directory)?.trim() || null, args.folderName?.trim() || null, args.mode ?? null, args.keepSource === true,
  ])

  if (!args.dryRun && args.clientRequestId) {
    const existing = findMigrationByClientRequest(ownerKey, ['bot-channel', 'group'], args.clientRequestId, fingerprint)
    if (existing) {
      const settled = args.wait !== false && existing.status === 'running' ? ((await awaitMigrationJob(existing.jobId)) ?? existing) : existing
      const latest = catalogReadOnly().groups.find((g) => g.id === existing.entityId)
      return { job: toPublicProgress(settled), ...(settled.status === 'completed' && latest ? { group: latest } : {}) }
    }
  }

  const plan = await resolveChatMigrationPlan(args)
  const probe = await probeMigrationTarget(plan.targetEndpoint)
  validateTargetProbeForMode(probe, plan.mode, 'mode="bind"')

  if (args.dryRun) {
    const scan = await scanMigrationSource(plan.sourceEndpoint, { preserveTrash: true, strictLinks: true })
    return buildDryRunMigrationPlan({
      entityKind: plan.entityKind, entityId: plan.group.id, entityName: plan.group.name,
      from: plan.fromSummary, to: plan.toSummary, scan, probe,
    })
  }

  const { job, controller } = createMigrationJob({
    owner: ownerKey, entityKind: plan.entityKind, entityId: plan.group.id, entityName: plan.group.name,
    from: plan.fromSummary, to: plan.toSummary, keepSource: plan.keepSource, clientRequestId: args.clientRequestId, fingerprint,
  })

  let releaseEntityLock: (() => void) | undefined
  try {
    releaseEntityLock = acquireEntityMigrationLock(plan.entityKind, plan.group.id, job.jobId)
  } catch (error) {
    updateMigrationJob(job.jobId, { stage: 'failed', status: 'failed', error: (error as Error).message, rolledBack: true }, true)
    finishMigrationControl(job.jobId)
    throw error
  }

  const runPromise = withCaller(caller, async () => {
    const signal = controller.signal
    let staged: StagedMigrationTransfer | undefined, committed = false
    try {
      updateMigrationJob(job.jobId, { stage: 'quiescing' }, true)
      await withGroupFileMutation('group:' + plan.group.id, async () => {})
      signal.throwIfAborted()

      updateMigrationJob(job.jobId, { stage: 'scanning' }, true)
      const scan = await scanMigrationSource(plan.sourceEndpoint, { preserveTrash: true, strictLinks: true, signal })
      updateMigrationJob(job.jobId, { filesTotal: scan.files, bytesTotal: scan.bytes }, true)
      signal.throwIfAborted()

      let finalDirectory: string
      if (scan.exists) {
        updateMigrationJob(job.jobId, { stage: 'transferring' }, true)
        staged = await transferMigrationDirectory({
          jobId: job.jobId, source: plan.sourceEndpoint, target: plan.targetEndpoint, mode: plan.mode,
          preserveTrash: true, strictLinks: true, signal, onProgress: (prog) => updateMigrationJob(job.jobId, prog),
        })
        updateMigrationJob(job.jobId, {
          stage: 'verifying', filesDone: staged.files, filesTotal: staged.files,
          bytesDone: staged.bytes, bytesTotal: staged.bytes, currentFile: undefined,
        }, true)
        signal.throwIfAborted()
      }

      updateMigrationJob(job.jobId, { stage: 'switching' }, true)
      writeMigrationBackup(job.jobId, {
        version: 1, entityKind: plan.entityKind, jobId: job.jobId, createdAt: Date.now(),
        group: plan.group, from: plan.fromSummary, to: plan.toSummary,
      })

      if (staged) {
        finalDirectory = await staged.promote()
      } else if (plan.targetKind === 'local') {
        if (plan.mode === 'create') fs.mkdirSync(plan.targetEndpoint.directory, { recursive: true, mode: 0o700 })
        finalDirectory = fs.realpathSync(plan.targetEndpoint.directory)
        invalidateWorkspacePathCache(finalDirectory)
      } else {
        const res = await remoteFiles(hostConnectionId(plan.targetHostId!), plan.targetEndpoint.parentRemote!, 'directory', {
          path: plan.targetEndpoint.folderName, create: plan.mode === 'create', exclusive: plan.mode === 'create',
        })
        finalDirectory = String(res.path || plan.targetEndpoint.directory)
      }

      requireAppAdministrator()
      const nextStorage: GroupStorage = plan.targetKind === 'remote'
        ? { kind: 'remote', hostId: plan.targetHostId!, directory: finalDirectory }
        : { kind: 'local', directory: finalDirectory }

      await withGroupFileMutation('group:' + plan.group.id, async () => {
        const store = catalog()
        const current = store.groups.find((g) => g.id === plan.group.id)
        if (!current) throw Error('Conversation no longer exists')
        if (plan.expectedRevision !== undefined && current.revision !== plan.expectedRevision) throw Error('Group changed during migration; rolled back safely')
        if (JSON.stringify(current.storage ?? null) !== JSON.stringify(plan.group.storage ?? null)) throw Error('Group storage changed concurrently during migration; rolled back safely')
        current.storage = nextStorage
        current.revision++
        current.updatedAt = Date.now()
        atomicJson(indexFile, store, true, true)
      })
      committed = true

      closeRemote('group-files-' + plan.group.id)
      invalidateWorkspacePathCache(plan.sourceEndpoint.directory); invalidateWorkspacePathCache(finalDirectory)
      invalidateAssetCatalog(); assetIndex.invalidate(); invalidateLibraryOverview()
      emitChatChange(plan.group.id); sharedFilesChanged('group:' + plan.group.id)

      const cleanRes = !plan.keepSource && scan.exists
        ? await runPostCommitSourceCleanup({
            jobId: job.jobId, toSummary: plan.toSummary, finalDirectory, sourceEndpoint: plan.sourceEndpoint,
            protectedPaths: protectedMigrationPaths(readStoreReadOnly(), plan.sourceEndpoint, { group: plan.group.id }),
            expectedBytes: staged?.bytes ?? scan.bytes,
            afterRemove: () => {
              if (plan.legacyWrapperDir && fs.existsSync(plan.legacyWrapperDir)) {
                const remaining = fs.readdirSync(plan.legacyWrapperDir).filter((n) => n !== 'workspace.json' && n !== '.DS_Store')
                if (remaining.length === 0) fs.rmSync(plan.legacyWrapperDir, { recursive: true, force: true })
              }
            },
          })
        : { reclaimedSourceBytes: 0 }

      return updateMigrationJob(job.jobId, {
        stage: 'completed', status: 'completed', to: { ...plan.toSummary, directory: finalDirectory },
        reclaimedSourceBytes: cleanRes.reclaimedSourceBytes,
        ...(cleanRes.warning ? { warning: cleanRes.warning } : {}),
        ...(cleanRes.leftoverSourcePath ? { leftoverSourcePath: cleanRes.leftoverSourcePath } : {}),
      }, true)
    } catch (error) {
      if (!committed) await staged?.rollback().catch(() => {})
      const cancelled = signal.aborted
      return updateMigrationJob(job.jobId, {
        stage: cancelled ? 'cancelled' : 'failed', status: cancelled ? 'cancelled' : 'failed',
        error: (error as Error).message, rolledBack: !committed,
      }, true)
    } finally {
      releaseEntityLock?.(); finishMigrationControl(job.jobId)
    }
  })

  attachMigrationPromise(job.jobId, runPromise)
  if (args.wait === false) return { job: toPublicProgress(job) }

  const finalJob = await runPromise
  if (finalJob.status === 'failed' || finalJob.status === 'cancelled') throw Error(finalJob.error || `Chat storage migration ${finalJob.status}`)
  const latest = catalogReadOnly().groups.find((g) => g.id === plan.group.id)
  return { job: toPublicProgress(finalJob), ...(latest ? { group: latest } : {}) }
}

export function chatMigrationStatus(args: { jobId?: string; id?: string; entityId?: string; cancel?: boolean }): StorageMigrationProgress | { jobs: StorageMigrationProgress[] } {
  requireAppAdministrator()
  return handleEntityMigrationStatus(args, principalOwnerKey(), isAppAdministrator(), ['group', 'bot-channel'])
}
