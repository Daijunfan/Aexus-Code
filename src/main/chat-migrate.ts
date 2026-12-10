import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os'
import path, { dirname, posix, resolve, win32 } from 'node:path'
import { APP_HOME } from '../shared/core-paths'
import {
  allocateUniqueSlug,
  allocateUniqueSlugSync,
  directoryName,
  normalizeFolderSlug,
  RESERVED_WORKSPACE_CONTAINERS,
} from '../shared/directory-names'
import { isBotChannel, type ChatGroup } from '../shared/chat-groups'
import { storageFolderName, type GroupStorage } from '../shared/storage-folder'
import type { MigrationEntityKind, StorageMigrationPlan, StorageMigrationProgress } from '../shared/storage-migration'
import { employeeSettings } from '../shared/types'
import { requireAppAdministrator } from './application-authority'
import { assetIndex } from './asset-index'
import { invalidateAssetCatalog } from './assets'
import { atomicJson, readJson } from './atomic-file'
import { isAppAdministrator, requestContext, withCaller } from './authorization'
import { catalog, catalogReadOnly, emitChatChange, groupId as parseGroupId, indexFile } from './chat-group-store'
import { cloudHostDisplayName, cloudHostTarget, getCloudHost, listCloudHosts } from './cloud-hosts'
import { sharedFilesChanged } from './conversation-workspaces'
import { withGroupFileMutation } from './group-file-mutations'
import { invalidateLibraryOverview } from './library'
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
  isEntityMigrating,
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
import { readStore } from './store'
import { closeRemote, hostConnectionId, pingRemote, remoteFiles } from './tunnel'
import {
  centralizedWorkspacesRoot,
  defaultLocalEntityRoot,
  entityBucketSubdir,
  inside,
  invalidateWorkspacePathCache,
} from './workspaces'

export type ChatMigrateArgs = {
  id: string
  hostId?: string | null
  storageDir?: string
  directory?: string
  folderName?: string
  mode?: 'create' | 'bind'
  keepSource?: boolean
  expectedRevision?: number
  dryRun?: boolean
  wait?: boolean
  clientRequestId?: string
}

export { assertGroupNotMigrating } from './storage-migration'

function principalOwnerKey(): string {
  const p = requestContext().principal
  return p.kind === 'operator' ? 'operator' : p.employeeId
}

const hostNameFor = cloudHostDisplayName

function resolveCurrentGroupStorage(group: ChatGroup): { endpoint: MigrationEndpoint; legacyWrapperDir?: string } {
  if (group.storage) {
    if (group.storage.kind === 'remote') {
      const hostId = group.storage.hostId!
      const remote = cloudHostTarget(hostId, group.storage.directory)
      const paths = remote.os === 'windows' ? win32 : posix
      const dir = paths.resolve(group.storage.directory)
      const parentDir = paths.dirname(dir)
      const baseName = paths.basename(dir)
      return {
        endpoint: {
          kind: 'remote',
          directory: dir,
          parentDirectory: parentDir,
          folderName: baseName,
          hostId,
          hostName: hostNameFor(hostId, remote.host),
          remote: { ...remote, directory: dir },
          parentRemote: { ...remote, directory: parentDir },
        },
      }
    }
    const dir = fs.existsSync(group.storage.directory) ? fs.realpathSync(group.storage.directory) : resolve(group.storage.directory)
    const legacyBase = path.join(fs.existsSync(APP_HOME) ? fs.realpathSync(APP_HOME) : resolve(APP_HOME), 'conversation-workspaces', 'group', group.id)
    const legacyWrapperDir = dirname(dir) === legacyBase ? legacyBase : undefined
    return {
      endpoint: {
        kind: 'local',
        directory: dir,
        parentDirectory: dirname(dir),
        folderName: path.basename(dir),
      },
      ...(legacyWrapperDir ? { legacyWrapperDir } : {}),
    }
  }

  // Legacy group without explicit `group.storage` field -> APP_HOME/conversation-workspaces/group/<id>/<folderName>
  const appBase = fs.existsSync(APP_HOME) ? fs.realpathSync(APP_HOME) : resolve(APP_HOME)
  const wrapperDir = path.join(appBase, 'conversation-workspaces', 'group', group.id)
  const metaFile = path.join(wrapperDir, 'workspace.json')
  const meta = readJson<{ version?: number; folderName?: string }>(metaFile, () => ({
    version: 1,
    folderName: directoryName(group.name, 'conversation'),
  }))
  const folderName = typeof meta.folderName === 'string' && meta.folderName ? meta.folderName : directoryName(group.name, 'conversation')
  const dir = path.join(wrapperDir, folderName)
  return {
    endpoint: {
      kind: 'local',
      directory: dir,
      parentDirectory: wrapperDir,
      folderName,
    },
    legacyWrapperDir: wrapperDir,
  }
}

function sameEndpoint(a: MigrationEndpoint, b: MigrationEndpoint): boolean {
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

function collectProtectedGroupPaths(source: MigrationEndpoint, migratingGroupId: string): string[] {
  const store = readStore()
  const protectedPaths: string[] = []
  if (source.kind === 'local') {
    const central = centralizedWorkspacesRoot(store)
    protectedPaths.push(central)
    for (const container of RESERVED_WORKSPACE_CONTAINERS) {
      protectedPaths.push(path.join(central, container))
    }
    for (const card of store.sessions) {
      if (!card.deleting && employeeSettings(store, card).mode !== 'cloud') protectedPaths.push(card.cwd)
    }
    for (const grp of catalogReadOnly().groups) {
      if (grp.id === migratingGroupId) continue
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
    if (!card.deleting && employeeSettings(store, card).hostId === source.hostId) protectedPaths.push(card.cwd)
  }
  for (const grp of catalogReadOnly().groups) {
    if (grp.id === migratingGroupId) continue
    if (grp.storage?.kind === 'remote' && grp.storage.hostId === source.hostId) protectedPaths.push(grp.storage.directory)
  }
  return protectedPaths
}

async function resolveChatMigrationPlan(args: ChatMigrateArgs) {
  requireAppAdministrator()
  const gid = parseGroupId(args.id)
  const group = catalogReadOnly().groups.find((g) => g.id === gid)
  if (!group) throw Error('Unknown chat group')
  if (group.bot) throw Error('External Worker connectors do not have a local/cloud shared storage folder to migrate')
  if (args.expectedRevision !== undefined && args.expectedRevision !== group.revision) {
    throw Error('Group changed; reload before migrating storage')
  }

  const entityKind: MigrationEntityKind = isBotChannel(group) ? 'bot-channel' : 'group'
  const bucket = entityBucketSubdir(entityKind)!
  const fallback = entityKind === 'bot-channel' ? 'channel' : 'group'

  const { endpoint: sourceEndpoint, legacyWrapperDir } = resolveCurrentGroupStorage(group)
  const store = readStore()

  const explicitLocal = args.hostId === null || args.hostId === ''
  const explicitHostId = typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : undefined
  const targetHostId = explicitLocal ? undefined : (explicitHostId ?? (sourceEndpoint.kind === 'remote' ? sourceEndpoint.hostId : undefined))
  const targetKind: 'local' | 'remote' = targetHostId ? 'remote' : 'local'
  const targetHostName = targetHostId ? hostNameFor(targetHostId) : undefined

  const cleanDir = (args.storageDir ?? args.directory)?.trim() || undefined
  const cleanFolderName = args.folderName?.trim() || undefined
  const mode: 'create' | 'bind' = args.mode ?? (cleanDir && !cleanFolderName ? 'bind' : 'create')
  if (!['create', 'bind'].includes(mode)) throw Error('mode must be create or bind')
  if (mode === 'bind' && cleanFolderName) throw Error('folderName applies only when mode is create')
  if (mode === 'bind' && !cleanDir) throw Error('Provide storageDir when mode is bind')

  const baseSlug = normalizeFolderSlug(group.name, fallback, 64)
  let targetEndpoint: MigrationEndpoint

  if (targetKind === 'local') {
    const defaultParent = defaultLocalEntityRoot(store, entityKind)
    if (mode === 'bind') {
      if (!path.isAbsolute(cleanDir!)) throw Error('Choose an absolute folder on the Core host')
      const resolvedDir = fs.existsSync(cleanDir!) ? fs.realpathSync(cleanDir!) : resolve(cleanDir!)
      const appHomeReal = fs.existsSync(APP_HOME) ? fs.realpathSync(APP_HOME) : resolve(APP_HOME)
      if (resolvedDir === appHomeReal || inside(appHomeReal, resolvedDir)) {
        throw Error('Target group storage folder must be outside the application data directory')
      }
      targetEndpoint = {
        kind: 'local',
        directory: resolvedDir,
        parentDirectory: dirname(resolvedDir),
        folderName: path.basename(resolvedDir),
      }
    } else {
      const parentDir = cleanDir ? resolve(cleanDir) : defaultParent
      if (!path.isAbsolute(parentDir)) throw Error('Choose an absolute parent folder on the Core host')
      const appHomeReal = fs.existsSync(APP_HOME) ? fs.realpathSync(APP_HOME) : resolve(APP_HOME)
      if (parentDir === appHomeReal || inside(appHomeReal, parentDir)) {
        throw Error('Target group storage parent folder must be outside the application data directory')
      }
      if (!cleanDir) fs.mkdirSync(defaultParent, { recursive: true, mode: 0o700 })
      const realParent = fs.existsSync(parentDir) ? fs.realpathSync(parentDir) : parentDir
      const usedLocal = new Set(
        catalogReadOnly()
          .groups.filter((g) => g.id !== group.id && g.storage?.kind === 'local' && g.storage.directory)
          .map((g) => (fs.existsSync(g.storage!.directory) ? fs.realpathSync(g.storage!.directory) : resolve(g.storage!.directory))),
      )
      const folder = cleanFolderName
        ? storageFolderName(cleanFolderName)
        : allocateUniqueSlugSync(
            baseSlug,
            (cand) => {
              const full = path.join(realParent, cand)
              return usedLocal.has(full) || fs.existsSync(full)
            },
            group.id,
          )
      targetEndpoint = {
        kind: 'local',
        directory: path.join(realParent, folder),
        parentDirectory: realParent,
        folderName: folder,
      }
    }
  } else {
    const baseTarget = cloudHostTarget(targetHostId!, cleanDir || undefined)
    const paths = baseTarget.os === 'windows' ? win32 : posix
    if (mode === 'bind') {
      const dir = paths.resolve(baseTarget.directory)
      const parentDir = paths.dirname(dir)
      const baseName = paths.basename(dir)
      targetEndpoint = {
        kind: 'remote',
        directory: dir,
        parentDirectory: parentDir,
        folderName: baseName,
        hostId: targetHostId!,
        hostName: targetHostName,
        remote: { ...baseTarget, directory: dir },
        parentRemote: { ...baseTarget, directory: parentDir },
      }
    } else {
      const connId = hostConnectionId(targetHostId!)
      let parentTarget = baseTarget
      let parentDir = paths.resolve(baseTarget.directory)
      if (!cleanDir) {
        if (!args.dryRun) {
          const bucketRes = await remoteFiles(connId, baseTarget, 'directory', {
            path: bucket,
            create: true,
            exclusive: false,
          })
          parentDir = paths.resolve(bucketRes.path)
          parentTarget = cloudHostTarget(targetHostId!, parentDir)
        } else {
          parentDir = paths.join(parentDir, bucket)
          parentTarget = { ...baseTarget, directory: parentDir }
        }
      }
      const usedRemote = new Set(
        catalogReadOnly()
          .groups.filter((g) => g.id !== group.id && g.storage?.kind === 'remote' && g.storage.hostId === targetHostId)
          .map((g) => paths.resolve(g.storage!.directory)),
      )
      const folder = cleanFolderName
        ? storageFolderName(cleanFolderName)
        : await allocateUniqueSlug(
            baseSlug,
            async (cand) => {
              const full = paths.resolve(parentDir, cand)
              if (usedRemote.has(full)) return true
              try {
                const info = await remoteFiles(connId, parentTarget, 'copy-info', { path: cand })
                return Boolean(info?.exists)
              } catch {
                return false
              }
            },
            group.id,
          )
      const full = paths.resolve(parentDir, folder)
      targetEndpoint = {
        kind: 'remote',
        directory: full,
        parentDirectory: parentDir,
        folderName: folder,
        hostId: targetHostId!,
        hostName: targetHostName,
        remote: { ...parentTarget, directory: full },
        parentRemote: parentTarget,
      }
    }
  }

  if (sameEndpoint(sourceEndpoint, targetEndpoint)) {
    throw Error('Conversation is already using this storage folder')
  }
  if (endpointsOverlap(sourceEndpoint, targetEndpoint)) {
    throw Error('Target storage folder cannot be inside or contain the current storage folder')
  }

  // Check remote host connectivity upfront.
  if (sourceEndpoint.kind === 'remote' && sourceEndpoint.remote) {
    await pingRemote(sourceEndpoint.remote)
  }
  if (targetEndpoint.kind === 'remote' && targetEndpoint.parentRemote) {
    await pingRemote(targetEndpoint.parentRemote)
  }

  const fromSummary = buildStorageLocationSummary({
    kind: sourceEndpoint.kind,
    directory: sourceEndpoint.directory,
    hostId: sourceEndpoint.hostId,
    hostName: sourceEndpoint.hostName,
    os: sourceEndpoint.remote?.os,
    managed: !group.storage || Boolean(legacyWrapperDir) || inside(centralizedWorkspacesRoot(store), sourceEndpoint.directory),
  })
  const toSummary = buildStorageLocationSummary({
    kind: targetEndpoint.kind,
    directory: targetEndpoint.directory,
    hostId: targetHostId,
    hostName: targetHostName,
    os: targetEndpoint.remote?.os,
    managed: mode === 'create' && !cleanDir,
  })

  return {
    group,
    entityKind,
    sourceEndpoint,
    legacyWrapperDir,
    targetEndpoint,
    targetKind,
    targetHostId,
    mode,
    keepSource: args.keepSource === true,
    expectedRevision: args.expectedRevision,
    fromSummary,
    toSummary,
  }
}

export async function migrateChatStorage(
  args: ChatMigrateArgs,
): Promise<StorageMigrationPlan | { job: StorageMigrationProgress; group?: ChatGroup }> {
  requireAppAdministrator()
  const caller = requestContext()
  const ownerKey = principalOwnerKey()
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        args.id,
        typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : null,
        (args.storageDir ?? args.directory)?.trim() || null,
        args.folderName?.trim() || null,
        args.mode ?? null,
        args.keepSource === true,
      ]),
    )
    .digest('hex')

  if (!args.dryRun && args.clientRequestId) {
    const existing =
      findMigrationByClientRequest(ownerKey, 'bot-channel', args.clientRequestId) ??
      findMigrationByClientRequest(ownerKey, 'group', args.clientRequestId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw Error('clientRequestId already used with different migration parameters')
      }
      if (args.wait !== false && existing.status === 'running') {
        const awaited = await awaitMigrationJob(existing.jobId)
        const latest = catalogReadOnly().groups.find((g) => g.id === existing.entityId)
        return { job: toPublicProgress(awaited ?? existing), ...(latest ? { group: latest } : {}) }
      }
      const latest = catalogReadOnly().groups.find((g) => g.id === existing.entityId)
      return {
        job: toPublicProgress(existing),
        ...(existing.status === 'completed' && latest ? { group: latest } : {}),
      }
    }
  }

  const plan = await resolveChatMigrationPlan(args)

  if (args.dryRun) {
    const [scan, probe] = await Promise.all([
      scanMigrationSource(plan.sourceEndpoint, { preserveTrash: true, strictLinks: true }),
      probeMigrationTarget(plan.targetEndpoint),
    ])
    if (plan.mode === 'create' && probe.exists) {
      throw Error('Target folder already exists; choose a different folderName or mode="bind"')
    }
    if (plan.mode === 'bind' && (!probe.exists || !probe.isDir || probe.symlink)) {
      throw Error('Target existing folder does not exist or is not a physical directory')
    }
    const warning =
      probe.freeBytes !== undefined && scan.bytes > 0 && probe.freeBytes < scan.bytes * 1.1
        ? `Target host free space (${probe.freeBytes} bytes) may be insufficient (${scan.bytes} bytes)`
        : undefined
    return {
      dryRun: true,
      entityKind: plan.entityKind,
      entityId: plan.group.id,
      entityName: plan.group.name,
      from: plan.fromSummary,
      to: plan.toSummary,
      estimatedFiles: scan.files,
      estimatedBytes: scan.bytes,
      ...(probe.freeBytes !== undefined ? { targetFreeBytes: probe.freeBytes } : {}),
      ...(warning ? { warning } : {}),
    }
  }

  const probe = await probeMigrationTarget(plan.targetEndpoint)
  if (plan.mode === 'create' && probe.exists) {
    throw Error('Target folder already exists; choose a different folderName or mode="bind"')
  }
  if (plan.mode === 'bind' && (!probe.exists || !probe.isDir || probe.symlink)) {
    throw Error('Target existing folder does not exist or is not a physical directory')
  }

  const { job, controller } = createMigrationJob({
    owner: ownerKey,
    entityKind: plan.entityKind,
    entityId: plan.group.id,
    entityName: plan.group.name,
    from: plan.fromSummary,
    to: plan.toSummary,
    keepSource: plan.keepSource,
    clientRequestId: args.clientRequestId,
    fingerprint,
  })

  let releaseEntityLock: (() => void) | undefined
  try {
    releaseEntityLock = acquireEntityMigrationLock(plan.entityKind, plan.group.id, job.jobId)
  } catch (error) {
    updateMigrationJob(
      job.jobId,
      { stage: 'failed', status: 'failed', error: (error as Error).message, rolledBack: true },
      true,
    )
    finishMigrationControl(job.jobId)
    throw error
  }

  const runPromise = withCaller(caller, async () => {
    const signal = controller.signal
    let staged: StagedMigrationTransfer | undefined
    let committed = false

    try {
      // Phase 1: Quiesce active file mutations on this conversation.
      updateMigrationJob(job.jobId, { stage: 'quiescing' }, true)
      await withGroupFileMutation('group:' + plan.group.id, async () => {})
      signal.throwIfAborted()

      // Phase 2: Scan source (create empty source locally if legacy group never materialized a folder yet).
      updateMigrationJob(job.jobId, { stage: 'scanning' }, true)
      const scan = await scanMigrationSource(plan.sourceEndpoint, { preserveTrash: true, strictLinks: true, signal })
      updateMigrationJob(job.jobId, { filesTotal: scan.files, bytesTotal: scan.bytes }, true)
      signal.throwIfAborted()

      // Phase 3: Copy files (or create empty target dir if legacy source dir did not exist on disk).
      let finalDirectory: string
      if (scan.exists) {
        updateMigrationJob(job.jobId, { stage: 'transferring' }, true)
        staged = await transferMigrationDirectory({
          jobId: job.jobId,
          source: plan.sourceEndpoint,
          target: plan.targetEndpoint,
          mode: plan.mode,
          preserveTrash: true,
          strictLinks: true,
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
        updateMigrationJob(
          job.jobId,
          {
            stage: 'verifying',
            filesDone: staged.files,
            filesTotal: staged.files,
            bytesDone: staged.bytes,
            bytesTotal: staged.bytes,
            currentFile: undefined,
          },
          true,
        )
        signal.throwIfAborted()
      }

      // Phase 4: Atomic promote + groups.json swap.
      updateMigrationJob(job.jobId, { stage: 'switching' }, true)
      writeMigrationBackup(job.jobId, {
        version: 1,
        entityKind: plan.entityKind,
        jobId: job.jobId,
        createdAt: Date.now(),
        group: plan.group,
        from: plan.fromSummary,
        to: plan.toSummary,
      })

      if (staged) {
        finalDirectory = await staged.promote()
      } else if (plan.targetKind === 'local') {
        if (plan.mode === 'create') {
          fs.mkdirSync(plan.targetEndpoint.directory, { recursive: true, mode: 0o700 })
        }
        finalDirectory = fs.realpathSync(plan.targetEndpoint.directory)
        invalidateWorkspacePathCache(finalDirectory)
      } else {
        const connId = hostConnectionId(plan.targetHostId!)
        const res = await remoteFiles(connId, plan.targetEndpoint.parentRemote!, 'directory', {
          path: plan.targetEndpoint.folderName,
          create: plan.mode === 'create',
          exclusive: plan.mode === 'create',
        })
        finalDirectory = String(res.path || plan.targetEndpoint.directory)
      }

      // Re-check auth & revision right before atomic catalog write.
      requireAppAdministrator()
      const nextStorage: GroupStorage =
        plan.targetKind === 'remote'
          ? { kind: 'remote', hostId: plan.targetHostId!, directory: finalDirectory }
          : { kind: 'local', directory: finalDirectory }

      await withGroupFileMutation('group:' + plan.group.id, async () => {
        const store = catalog()
        const current = store.groups.find((g) => g.id === plan.group.id)
        if (!current) throw Error('Conversation no longer exists')
        if (plan.expectedRevision !== undefined && current.revision !== plan.expectedRevision) {
          throw Error('Group changed during migration; rolled back safely')
        }
        if (JSON.stringify(current.storage ?? null) !== JSON.stringify(plan.group.storage ?? null)) {
          throw Error('Group storage changed concurrently during migration; rolled back safely')
        }
        current.storage = nextStorage
        current.revision++
        current.updatedAt = Date.now()
        atomicJson(indexFile, store, true, true)
      })
      committed = true

      closeRemote('group-files-' + plan.group.id)
      invalidateWorkspacePathCache(plan.sourceEndpoint.directory)
      invalidateWorkspacePathCache(finalDirectory)
      invalidateAssetCatalog()
      assetIndex.invalidate()
      invalidateLibraryOverview()
      emitChatChange(plan.group.id)
      sharedFilesChanged('group:' + plan.group.id)

      // Phase 5: Post-commit old source cleanup (non-fatal).
      let warning: string | undefined
      let reclaimedSourceBytes = 0
      let leftoverSourcePath: string | undefined
      if (!plan.keepSource && scan.exists) {
        updateMigrationJob(job.jobId, { stage: 'cleaning', to: { ...plan.toSummary, directory: finalDirectory } }, true)
        try {
          const protectedPaths = collectProtectedGroupPaths(plan.sourceEndpoint, plan.group.id)
          const cleaned = await cleanupMigrationSource(plan.sourceEndpoint, protectedPaths)
          if (cleaned.removed) reclaimedSourceBytes = staged?.bytes ?? scan.bytes
          // Remove empty legacy wrapper `APP_HOME/conversation-workspaces/group/<id>/` (with workspace.json) if applicable.
          if (plan.legacyWrapperDir && fs.existsSync(plan.legacyWrapperDir)) {
            const remaining = fs.readdirSync(plan.legacyWrapperDir).filter((n) => n !== 'workspace.json' && n !== '.DS_Store')
            if (remaining.length === 0) {
              fs.rmSync(plan.legacyWrapperDir, { recursive: true, force: true })
            }
          }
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
          to: { ...plan.toSummary, directory: finalDirectory },
          reclaimedSourceBytes,
          ...(warning ? { warning } : {}),
          ...(leftoverSourcePath ? { leftoverSourcePath } : {}),
        },
        true,
      )
    } catch (error) {
      if (!committed) {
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
    throw Error(finalJob.error || `Chat storage migration ${finalJob.status}`)
  }
  const latest = catalogReadOnly().groups.find((g) => g.id === plan.group.id)
  return { job: toPublicProgress(finalJob), ...(latest ? { group: latest } : {}) }
}

export function chatMigrationStatus(args: {
  jobId?: string
  id?: string
  entityId?: string
  cancel?: boolean
}): StorageMigrationProgress | { jobs: StorageMigrationProgress[] } {
  requireAppAdministrator()
  const ownerKey = principalOwnerKey()
  const admin = isAppAdministrator()
  const jobId = args.jobId ?? args.id
  if (!jobId) {
    return { jobs: listMigrationJobsForEntity(ownerKey, admin, ['group', 'bot-channel'], args.entityId) }
  }
  if (args.cancel) {
    return cancelMigrationJob(jobId, ownerKey, admin, ['group', 'bot-channel'])
  }
  return toPublicProgress(readMigrationJob(jobId, ownerKey, admin, ['group', 'bot-channel']))
}
