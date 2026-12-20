import fs from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { RemoteTarget } from '../shared/remote'
import { storageFolderName } from '../shared/storage-folder'
import { employeeSettings, nativeSessionRefs, type ClonedContextState, type StoredSession } from '../shared/types'
import { authorize, isAppAdministrator } from './authorization'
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
import { seedTargetNativeSession } from './clone-seeders'
import { cloudHostDisplayName } from './cloud-hosts'
import { copyDirectHistory, deleteDirectHistory } from './direct-messages'
import {
  buildCloneEndpoint,
  cleanupCopiedExcludedArtifacts,
  planClone,
  previewEmployeeClone,
  validateAndPrepareCloneSettings,
  type CloneArgs,
  type ClonePreviewArgs,
  type ClonePreviewResult,
} from './employees-clone-plan'
import { isInside } from './fs/path-guard'
import { hostRights } from './host-access'
import { readyInitialization } from './initialization-state'
import { isSameHostPath } from './migration-job'
import { deleteNativeSessions, forkEmployeeContext } from './native-sessions'
import { ensureEmployeeBootstrap, provisionEmployee } from './plugins/documents'
import { newSessionId, reserveEmployee } from './sessions'
import { transferMigrationDirectory } from './storage-migration'
import { patchSession, readStoreReadOnly } from './store'
import { copyTranscript, deleteTranscript, seedTranscript } from './transcripts'
import { hostConnectionId, resolveEmployeeWorkspace } from './tunnel'
import {
  centralizedWorkspacesRoot,
  employeeRoot,
  executionEmployee,
  invalidateWorkspacePathCache,
} from './workspaces'

export {
  cleanupCopiedExcludedArtifacts,
  previewEmployeeClone,
  type CloneArgs,
  type ClonePreviewArgs,
  type ClonePreviewResult,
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

  let cwd: string | undefined
  let created = false
  let native: Partial<StoredSession> = {}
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

  const planned = planClone(id, args)
  const {
    store,
    stored,
    source,
    sourceConfig,
    sourceKind,
    sourceHostId,
    targetEngine,
    targetHostId,
    targetKind,
    targetWorkspaceMode,
    sameHost,
    workspaceRequest,
  } = planned
  const { directoryMode: mode, folderName: cleanFolderName } = workspaceRequest
  const sourceHostName = sourceHostId ? cloudHostDisplayName(sourceHostId, source.remote?.host) : undefined

  const release = reserveEmployee(id, 'clone:' + targetId)
  try {
    const validated = await validateAndPrepareCloneSettings(planned, args)
    const {
      title,
      includeWorkspaceMemory,
      copyWorkspaceFiles,
      principal,
      targetHostName,
      canReadSourceHost,
      effectiveAccessMode,
      requestedContextMode,
      model,
      effort,
      thinking,
      permissionMode,
      planMode,
      fastMode,
    } = validated
    let resolvedMode = validated.resolvedMode

    await resolveEmployeeWorkspace(store, { ...workspaceRequest, preview: true })
    const resolved = await resolveEmployeeWorkspace(readStoreReadOnly(), { ...workspaceRequest, preview: false })
    cwd = resolved.cwd
    resolvedRemote = resolved.remote
    resolvedRemoteRoot = resolved.remoteRoot
    created = mode === 'default'

    const clonedAt = Date.now()
    const sameFolderBound =
      sameHost &&
      Boolean(
        cwd &&
          source.cwd &&
          (targetWorkspaceMode === 'cloud'
            ? isSameHostPath(cwd, source.cwd, resolvedRemote?.os)
            : isInside(cwd, source.cwd, { allowEqual: true, realpath: true }) &&
              isInside(source.cwd, cwd, { allowEqual: true, realpath: true })),
      )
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
    const latest = readStoreReadOnly()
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
      remoteAdmin: false,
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
    const hydrated = readStoreReadOnly()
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
            const currentStore = readStoreReadOnly()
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
