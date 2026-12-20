import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { RemoteTarget } from '../shared/remote'
import { workspaceFiles } from './files'
import { hostPathApi } from './migration-job'
import {
  computeManifestDigest,
  createInitialLocalPromotionState,
  isExcludedMigrationEntry,
  promoteLocalStageIntoTarget,
  rollbackLocalPromotedStage,
  speedBytes,
  type MigrationEndpoint,
  type MigrationProgressCallback,
  type StagedMigrationTransfer,
} from './storage-migration-local'
import { removeRemotePromotedEntries } from './storage-migration-stream'
import { closeRemote, remoteFiles } from './tunnel'

const CHUNK_SIZE = 256 * 1024

export async function copyViaTunnelChunks(params: {
  jobId: string
  source: MigrationEndpoint
  target: MigrationEndpoint
  mode: 'create' | 'bind'
  preserveTrash: boolean
  strictLinks: boolean
  signal?: AbortSignal
  onProgress?: MigrationProgressCallback
}): Promise<StagedMigrationTransfer> {
  const { jobId, source, target, mode, preserveTrash, strictLinks, signal, onProgress } = params
  const effectivePreserveTrash = preserveTrash && target.kind === 'local'
  const stageRel = `.agents-transfer-${randomUUID()}`
  const payloadRel = `${stageRel}/payload`
  const localStageDir = target.kind === 'local' ? path.join(target.parentDirectory, stageRel) : ''
  const localPayloadDir = target.kind === 'local' ? path.join(localStageDir, 'payload') : ''
  const fromConn = `mig-from-${jobId}`,
    toConn = `mig-to-${jobId}`

  const callSource = (op: string, args: Record<string, unknown>) =>
    source.kind === 'remote'
      ? remoteFiles(fromConn, source.remote!, op, args, 45_000)
      : Promise.resolve(workspaceFiles(source.directory, op, { ...args, literalPaths: true }))
  const callTargetParent = (op: string, args: Record<string, unknown>) =>
    target.kind === 'remote'
      ? remoteFiles(toConn, target.parentRemote!, op, args, 45_000)
      : Promise.resolve(workspaceFiles(target.parentDirectory, op, { ...args, literalPaths: true }))

  if (target.kind === 'local') fs.mkdirSync(target.parentDirectory, { recursive: true })

  let staged = false,
    remotePromoted = false,
    remoteCreatedWholeDir = false,
    remoteWasEmptyExisting = false,
    remoteEmptyRemoved = false,
    remoteCreatedDotBot = false,
    remoteCreatedTrashDir = false,
    remoteResolvedDir = target.directory
  let remotePromotedEntries: string[] = []
  let replayedTrashIds: string[] = []
  const localState = createInitialLocalPromotionState()

  const rollback = async () => {
    const rbConn = `mig-rb-parent-${randomUUID()}`
    try {
      if (target.kind === 'local') {
        rollbackLocalPromotedStage(staged ? [localStageDir] : [], target.directory, localState)
        staged = false
        return
      }
      if ((mode === 'create' || remoteCreatedWholeDir) && remotePromoted) {
        await remoteFiles(rbConn, target.parentRemote!, 'remove-directory', {
          path: target.folderName,
          protectedPaths: [],
          allowRoot: false,
        }).catch(() => {})
        remotePromoted = false
        remotePromotedEntries = []
        replayedTrashIds = []
      } else if (remoteWasEmptyExisting && (remotePromoted || remoteEmptyRemoved)) {
        if (remotePromoted) {
          await remoteFiles(rbConn, target.parentRemote!, 'remove-directory', {
            path: target.folderName,
            protectedPaths: [],
            allowRoot: false,
          }).catch(() => {})
        }
        await remoteFiles(rbConn, target.parentRemote!, 'directory', {
          path: target.folderName,
          create: true,
        }).catch(() => {})
        remotePromoted = false
        remoteEmptyRemoved = false
        remotePromotedEntries = []
        replayedTrashIds = []
      } else if (
        remotePromotedEntries.length > 0 ||
        replayedTrashIds.length > 0 ||
        remoteCreatedDotBot ||
        remoteCreatedTrashDir
      ) {
        await removeRemotePromotedEntries(target, remotePromotedEntries, {
          allowRemoveDotAexusBot: remoteCreatedDotBot,
          replayedTrashIds,
          removeEmptyTrashDir: !remoteCreatedDotBot && remoteCreatedTrashDir,
          resolvedTargetDirectory: remoteResolvedDir,
        })
        remotePromotedEntries = []
        replayedTrashIds = []
        remoteCreatedDotBot = false
        remoteCreatedTrashDir = false
        remotePromoted = false
      }
      if (staged) {
        await remoteFiles(rbConn, target.parentRemote!, 'copy-remove', { path: stageRel }, 45_000).catch(() => {})
        staged = false
      }
    } finally {
      closeRemote(fromConn)
      closeRemote(toConn)
      closeRemote(rbConn)
    }
  }

  try {
    type ChunkFileSpec = {
      rel: string
      dstStageRel: string
      bytes: number
      mode: number
      modifiedAt: number
      sha256?: string
    }
    type TrashBlobFileSpec = ChunkFileSpec & { relInBlob: string }
    type TrashTransferItem = {
      sourceStem: string
      origRel: string
      isDirectory: boolean
      manifest: Record<string, unknown>
      subDirs: string[]
      files: TrashBlobFileSpec[]
    }

    const dirs: string[] = []
    const files: ChunkFileSpec[] = []
    const trashItems: TrashTransferItem[] = []
    const rootMetadataDirs: string[] = []
    let totalBytes = 0

    const normMode = (info: any) =>
      source.remote?.os === 'windows' ? (info.mode & 0o222 ? 0o644 : 0o444) : Number(info.mode || 0o644)

    const walk = async (rel: string) => {
      signal?.throwIfAborted()
      const listing = await callSource('list', { path: rel, hidden: true })
      for (const entry of [...(listing.entries ?? [])].sort((a: any, b: any) =>
        String(a.name).localeCompare(String(b.name)),
      )) {
        const entryRel = String(entry.path || entry.name).replaceAll('\\', '/')
        const relParts = entryRel.split('/').filter(Boolean)
        if (
          preserveTrash &&
          target.kind === 'remote' &&
          relParts.length === 1 &&
          relParts[0].toLowerCase() === '.aexus-bot' &&
          entry.directory &&
          !entry.symlink
        ) {
          rootMetadataDirs.push(entryRel)
        }
        if (isExcludedMigrationEntry(relParts, effectivePreserveTrash)) continue
        if (entry.symlink) {
          if (strictLinks) throw Error('Shared files cannot contain symbolic links: ' + entryRel)
          continue
        }
        if (entry.directory) {
          dirs.push(entryRel)
          await walk(entryRel)
        } else {
          const info = await callSource('copy-info', { path: entryRel })
          if (!info.regular || info.symlink) continue
          const bytes = Number(info.bytes || 0)
          files.push({
            rel: entryRel,
            dstStageRel: `${payloadRel}/${entryRel}`,
            bytes,
            mode: normMode(info),
            modifiedAt: Number(info.modifiedAt || 0),
          })
          totalBytes += bytes
        }
      }
    }
    await walk('.')

    // Collect recoverable .aexus-bot/trash entries (both regular files & directories) for remote tunnel-chunk targets
    for (const botDir of rootMetadataDirs) {
      const sub = await callSource('list', { path: botDir, hidden: true }).catch(() => ({ entries: [] }))
      const trashEntry = (sub.entries ?? []).find(
        (e: any) => e.directory && !e.symlink && String(e.name).toLowerCase() === 'trash',
      )
      if (!trashEntry) continue
      const trashDirRel = String(trashEntry.path || `${botDir}/${trashEntry.name}`).replaceAll('\\', '/')
      const trashListing = await callSource('list', { path: trashDirRel, hidden: true }).catch(() => ({ entries: [] }))
      for (const mEntry of [...(trashListing.entries ?? [])].sort((a: any, b: any) =>
        String(a.name).localeCompare(String(b.name)),
      )) {
        const mName = String(mEntry.name || '')
        if (!mName.endsWith('.json') || mEntry.directory || mEntry.symlink) continue
        const stem = mName.slice(0, -5)
        if (!stem) continue
        const mRel = `${trashDirRel}/${mName}`,
          blobRel = `${trashDirRel}/${stem}`
        const mRead = await callSource('read', { path: mRel }).catch(() => null)
        if (!mRead?.content) continue
        let parsed: any
        try {
          parsed = JSON.parse(String(mRead.content))
        } catch {
          continue
        }
        if (!parsed?.path || parsed.restoredAt) continue
        const origRel = String(parsed.path).replaceAll('\\', '/').replace(/^\/+/, '')
        if (
          !origRel ||
          origRel.includes('\0') ||
          origRel.split('/').some((seg) => !seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.aexus-bot')
        ) {
          continue
        }
        const blobInfo = await callSource('copy-info', { path: blobRel }).catch(() => null)
        if (!blobInfo?.exists || blobInfo.symlink) continue
        const itemIdx = trashItems.length
        const { id: _dropId, ...restManifest } = parsed

        if (blobInfo.regular && !blobInfo.directory) {
          const bytes = Number(blobInfo.bytes || 0)
          const spec: TrashBlobFileSpec = {
            rel: blobRel,
            dstStageRel: `${stageRel}/trash_${itemIdx}/blob`,
            relInBlob: '',
            bytes,
            mode: normMode(blobInfo),
            modifiedAt: Number(blobInfo.modifiedAt || 0),
          }
          trashItems.push({
            sourceStem: stem,
            origRel,
            isDirectory: false,
            manifest: {
              ...restManifest,
              path: origRel,
              directory: false,
              bytes,
              deletedAt: typeof parsed.deletedAt === 'number' ? parsed.deletedAt : Number(blobInfo.modifiedAt || Date.now()),
            },
            subDirs: [],
            files: [spec],
          })
          totalBytes += bytes
        } else if (blobInfo.directory) {
          const subDirs: string[] = []
          const dirFiles: TrashBlobFileSpec[] = []
          let dirBytes = 0
          const walkTrashBlob = async (curRel: string) => {
            signal?.throwIfAborted()
            const subLs = await callSource('list', { path: curRel, hidden: true })
            for (const subEntry of [...(subLs.entries ?? [])].sort((a: any, b: any) =>
              String(a.name).localeCompare(String(b.name)),
            )) {
              const entryRel = String(subEntry.path || `${curRel}/${subEntry.name}`).replaceAll('\\', '/')
              const relInBlob = entryRel.startsWith(`${blobRel}/`) ? entryRel.slice(blobRel.length + 1) : String(subEntry.name)
              if (!relInBlob || relInBlob.split('/').some((seg) => !seg || seg === '.' || seg === '..')) continue
              if (subEntry.symlink) {
                if (strictLinks) throw Error('Shared files cannot contain symbolic links: ' + entryRel)
                continue
              }
              if (subEntry.directory) {
                subDirs.push(relInBlob)
                await walkTrashBlob(entryRel)
              } else {
                const fInfo = await callSource('copy-info', { path: entryRel })
                if (!fInfo.regular || fInfo.symlink) continue
                const bytes = Number(fInfo.bytes || 0)
                dirFiles.push({
                  rel: entryRel,
                  dstStageRel: `${stageRel}/trash_${itemIdx}/blob/${relInBlob}`,
                  relInBlob,
                  bytes,
                  mode: normMode(fInfo),
                  modifiedAt: Number(fInfo.modifiedAt || 0),
                })
                dirBytes += bytes
                totalBytes += bytes
              }
            }
          }
          await walkTrashBlob(blobRel)
          trashItems.push({
            sourceStem: stem,
            origRel,
            isDirectory: true,
            manifest: {
              ...restManifest,
              path: origRel,
              directory: true,
              bytes: typeof parsed.bytes === 'number' ? parsed.bytes : dirBytes,
              deletedAt: typeof parsed.deletedAt === 'number' ? parsed.deletedAt : Number(blobInfo.modifiedAt || Date.now()),
            },
            subDirs,
            files: dirFiles,
          })
        }
      }
    }
    signal?.throwIfAborted()

    if (target.kind === 'local') {
      fs.mkdirSync(localPayloadDir, { recursive: true, mode: 0o700 })
      staged = true
      for (const dir of dirs) {
        signal?.throwIfAborted()
        fs.mkdirSync(path.join(localPayloadDir, ...dir.split('/')), { recursive: true })
      }
    } else {
      await callTargetParent('mkdir', { path: stageRel })
      staged = true
      await callTargetParent('mkdir', { path: payloadRel })
      for (const dir of dirs) {
        signal?.throwIfAborted()
        await callTargetParent('mkdir', { path: `${payloadRel}/${dir}` })
      }
    }

    const startedAt = Date.now()
    const manifestLines: string[] = dirs.map((d) => `D\t${d}\n`)
    const totalTrashFiles = trashItems.reduce((sum, item) => sum + item.files.length, 0)
    const totalFileCount = files.length + totalTrashFiles
    let filesDone = 0,
      bytesDone = 0

    const transferOne = async (file: ChunkFileSpec, recordInManifest: boolean) => {
      signal?.throwIfAborted()
      const fileHash = createHash('sha256')
      let offset = 0
      const localDstFile = target.kind === 'local' ? path.join(localPayloadDir, ...file.rel.split('/')) : ''
      const localFd = target.kind === 'local' ? fs.openSync(localDstFile, 'wx', (file.mode || 0o644) | 0o600) : -1
      try {
        do {
          signal?.throwIfAborted()
          const chunk = file.bytes
            ? await callSource('copy-read', {
                path: file.rel,
                offset,
                length: Math.min(CHUNK_SIZE, file.bytes - offset),
              })
            : { data: '', bytes: 0 }
          if (file.bytes && (!chunk.bytes || offset + chunk.bytes > file.bytes)) {
            throw Error(`Source file changed during migration: ${file.rel}`)
          }
          const buf = chunk.data ? Buffer.from(chunk.data, 'base64') : Buffer.alloc(0)
          if (buf.length) fileHash.update(buf)
          if (target.kind === 'local') {
            if (buf.length) fs.writeSync(localFd, buf, 0, buf.length, offset)
          } else {
            await callTargetParent('copy-write', {
              path: file.dstStageRel,
              offset,
              data: chunk.data || '',
              mode: file.mode,
              final: offset + chunk.bytes === file.bytes,
            })
          }
          offset += chunk.bytes
          bytesDone += chunk.bytes
          onProgress?.({
            filesDone,
            filesTotal: totalFileCount,
            bytesDone,
            bytesTotal: totalBytes,
            currentFile: file.rel,
            speedBytesPerSec: speedBytes(bytesDone, startedAt),
          })
        } while (offset < file.bytes)
      } finally {
        if (localFd >= 0) fs.closeSync(localFd)
      }
      const afterSrc = await callSource('copy-info', { path: file.rel })
      if (Number(afterSrc.bytes) !== file.bytes || Math.abs(Number(afterSrc.modifiedAt) - file.modifiedAt) > 2) {
        throw Error(`Source file changed during migration: ${file.rel}`)
      }
      if (target.kind === 'local') {
        const st = fs.lstatSync(localDstFile)
        if (!st.isFile() || st.size !== file.bytes) throw Error(`Target verification failed for ${file.rel}`)
      } else {
        const afterDst = await callTargetParent('copy-info', { path: file.dstStageRel })
        if (!afterDst.exists || Number(afterDst.bytes) !== file.bytes) {
          throw Error(`Target verification failed for ${file.rel}`)
        }
      }
      const digestHex = fileHash.digest('hex')
      file.sha256 = digestHex
      if (recordInManifest) manifestLines.push(`F\t${file.rel}\t${file.bytes}\t${digestHex}\n`)
      filesDone++
      onProgress?.({
        filesDone,
        filesTotal: totalFileCount,
        bytesDone,
        bytesTotal: totalBytes,
        currentFile: file.rel,
        speedBytesPerSec: speedBytes(bytesDone, startedAt),
      })
    }

    for (const file of files) await transferOne(file, true)
    for (const item of trashItems) {
      for (const f of item.files) await transferOne(f, false)
    }

    const digest = computeManifestDigest(manifestLines)
    closeRemote(fromConn)
    const topLevelNames = [
      ...new Set([...dirs, ...files.map((f) => f.rel)].map((rel) => rel.split('/')[0]).filter(Boolean)),
    ]

    const promote = async (): Promise<string> => {
      try {
        if (target.kind === 'local') {
          const finalDir = promoteLocalStageIntoTarget(localPayloadDir, target.directory, mode, localState)
          fs.rmSync(localStageDir, { recursive: true, force: true })
          staged = false
          return finalDir
        }
        const parentInfo = await callTargetParent('directory', { path: '.', create: false })
        const resolvedParentDir = String(parentInfo.path || target.parentDirectory)

        if (mode === 'bind') {
          const info = await callTargetParent('copy-info', { path: target.folderName })
          if (!info?.exists) {
            remoteCreatedWholeDir = true
            await callTargetParent('copy-commit', { path: payloadRel, to: target.folderName })
            remotePromoted = true
          } else {
            if (!info.directory || info.symlink) throw Error('Target folder must be an existing physical directory')
            const existingEntries = (await callTargetParent('list', { path: target.folderName, hidden: true })).entries ?? []
            if (existingEntries.length === 0) {
              remoteWasEmptyExisting = true
              await callTargetParent('remove-empty-directory', { path: target.folderName })
              remoteEmptyRemoved = true
              try {
                await callTargetParent('copy-commit', { path: payloadRel, to: target.folderName })
                remotePromoted = true
              } catch (err) {
                await callTargetParent('directory', { path: target.folderName, create: true })
                  .then(() => {
                    remoteEmptyRemoved = false
                  })
                  .catch(() => {})
                throw err
              }
            } else {
              const fold = (n: string) => (target.remote?.os === 'windows' ? n.toLowerCase() : n)
              const occupied = new Set(existingEntries.map((e: any) => fold(String(e.name))))
              for (const name of topLevelNames) {
                if (occupied.has(fold(name))) throw Error(`Target folder already contains conflicting entry: ${name}`)
              }
              for (const name of topLevelNames) {
                await callTargetParent('copy-commit', {
                  path: `${payloadRel}/${name}`,
                  to: `${target.folderName}/${name}`,
                })
                remotePromotedEntries.push(name)
              }
              remotePromoted = true
            }
          }
        } else {
          await callTargetParent('copy-commit', { path: payloadRel, to: target.folderName })
          remotePromoted = true
          remoteCreatedWholeDir = true
        }

        const resolved = await callTargetParent('directory', { path: target.folderName, create: false })
        const resolvedDir = String(resolved.path || target.directory)
        remoteResolvedDir = resolvedDir

        if (trashItems.length > 0) {
          const remoteBase = target.parentRemote ?? target.remote!
          const remotePaths = hostPathApi(remoteBase.os)
          const wsTarget: RemoteTarget = { ...remoteBase, directory: resolvedDir }

          const dotBotInfo = await remoteFiles(toConn, wsTarget, 'copy-info', { path: '.aexus-bot' }).catch(() => ({
            exists: false,
            symlink: false,
          }))
          if (dotBotInfo?.symlink) throw Error('Remote .aexus-bot cannot be a symbolic link')
          const dotBotPreExisted = Boolean(dotBotInfo?.exists)
          const trashDirInfo = dotBotPreExisted
            ? await remoteFiles(toConn, wsTarget, 'copy-info', { path: '.aexus-bot/trash' }).catch(() => ({
                exists: false,
                symlink: false,
              }))
            : { exists: false, symlink: false }
          if (trashDirInfo?.symlink) throw Error('Remote .aexus-bot/trash cannot be a symbolic link')
          const trashDirPreExisted = Boolean(trashDirInfo?.exists)

          let bootTrashId: string | undefined
          if (!trashDirPreExisted) {
            const bootFile = `.aexus-trash-init-${randomUUID()}`
            await remoteFiles(toConn, wsTarget, 'write', { path: bootFile, content: '', create: true })
            try {
              const bootRes = await remoteFiles(toConn, wsTarget, 'trash', { path: bootFile })
              bootTrashId = typeof bootRes?.id === 'string' ? bootRes.id : undefined
              remoteCreatedDotBot = !dotBotPreExisted
              remoteCreatedTrashDir = true
            } catch (err) {
              await remoteFiles(toConn, wsTarget, 'channel-delete-files', { paths: [bootFile] }).catch(() => {})
              throw err
            }
          }

          const trashTarget: RemoteTarget = {
            ...remoteBase,
            directory: remotePaths.join(resolvedDir, '.aexus-bot', 'trash'),
          }
          const trashConn = `mig-trash-${jobId}`
          try {
            if (bootTrashId) {
              await remoteFiles(trashConn, trashTarget, 'channel-delete-files', {
                paths: [bootTrashId, `${bootTrashId}.json`],
              }).catch(() => {})
            }
            const existingTrash = await remoteFiles(trashConn, trashTarget, 'list', { path: '.', hidden: true }).catch(
              () => ({ entries: [] }),
            )
            const occupiedTrash = new Set(
              (existingTrash.entries ?? []).map((e: any) => String(e.name || '').toLowerCase()),
            )

            for (const item of trashItems) {
              const validUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(item.sourceStem)
              const lowerStem = item.sourceStem.toLowerCase()
              const newId =
                validUuid && !occupiedTrash.has(lowerStem) && !occupiedTrash.has(`${lowerStem}.json`)
                  ? lowerStem
                  : randomUUID()
              occupiedTrash.add(newId)
              occupiedTrash.add(`${newId}.json`)
              replayedTrashIds.push(newId)

              if (item.isDirectory) {
                await remoteFiles(trashConn, trashTarget, 'mkdir-parents', { path: newId })
                for (const sub of item.subDirs) {
                  await remoteFiles(trashConn, trashTarget, 'mkdir-parents', { path: `${newId}/${sub}` })
                }
                for (const f of item.files) {
                  const srcAbs = remotePaths.join(resolvedParentDir, ...f.dstStageRel.split('/'))
                  await remoteFiles(
                    trashConn,
                    trashTarget,
                    'same-host-copy',
                    {
                      sourceAbsolutePath: srcAbs,
                      to: `${newId}/${f.relInBlob}`,
                      mode: f.mode,
                      expectedBytes: f.bytes,
                      expectedSha256: f.sha256,
                      overwrite: true,
                    },
                    45_000,
                  )
                }
              } else {
                const f = item.files[0]
                const srcAbs = remotePaths.join(resolvedParentDir, ...f.dstStageRel.split('/'))
                await remoteFiles(
                  trashConn,
                  trashTarget,
                  'same-host-copy',
                  {
                    sourceAbsolutePath: srcAbs,
                    to: newId,
                    mode: f.mode,
                    expectedBytes: f.bytes,
                    expectedSha256: f.sha256,
                    overwrite: true,
                  },
                  45_000,
                )
              }

              await remoteFiles(trashConn, trashTarget, 'write', {
                path: `${newId}.json`,
                content: JSON.stringify(item.manifest),
                create: true,
              })
            }
          } finally {
            closeRemote(trashConn)
          }
        }

        await callTargetParent('copy-remove', { path: stageRel }).catch(() => {})
        staged = false
        return resolvedDir
      } finally {
        closeRemote(toConn)
      }
    }

    return {
      transferMethod: 'tunnel-chunks',
      stagePath: target.kind === 'local' ? localStageDir : stageRel,
      files: filesDone,
      bytes: bytesDone,
      digest,
      promote,
      rollback,
    }
  } catch (error) {
    await rollback()
    throw error
  }
}
