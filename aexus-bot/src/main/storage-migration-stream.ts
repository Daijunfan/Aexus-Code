import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type { RemoteTarget } from '../shared/remote'
import { childEnv } from './exec'
import { hostPathApi } from './migration-job'
import { terminateTree } from './platform'
import {
  b64urlJson,
  createInitialLocalPromotionState,
  probeLocalMigrationTarget,
  promoteLocalStageIntoTarget,
  rollbackLocalPromotedStage,
  speedBytes,
  type MigrationEndpoint,
  type MigrationProgressCallback,
  type MigrationTargetProbe,
  type StagedMigrationTransfer,
} from './storage-migration-local'
import { closeRemote, python, remoteFiles, tunnelConfig, tunnelDirectory } from './tunnel'

export function isMigrationStreamAvailable(): boolean {
  return (
    process.env.AEXUS_BOT_MIGRATION_TRANSPORT !== 'chunks' &&
    fs.existsSync(path.join(tunnelDirectory(), 'migration_stream.py'))
  )
}

export function runMigrationStreamJson(
  subcmd: string,
  payload: Record<string, unknown>,
  timeoutMs = 60_000,
  signal?: AbortSignal,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(python(), [path.join(tunnelDirectory(), 'migration_stream.py'), subcmd], {
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    let out = '',
      err = ''
    let settled = false
    const finishReject = (reason: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(reason)
    }
    const onAbort = () => {
      terminateTree(child, true)
      finishReject(signal?.reason instanceof Error ? signal.reason : new Error('Migration cancelled'))
    }
    const timer = setTimeout(() => {
      terminateTree(child, true)
      finishReject(new Error(`Remote migration ${subcmd} timed out`))
    }, timeoutMs)
    timer.unref?.()
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (err += c))
    child.stdin.on('error', () => {})
    child.on('error', (error) => finishReject(error))
    child.on('close', (code) => {
      if (settled) return
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) {
        settled = true
        reject(signal.reason instanceof Error ? signal.reason : new Error('Migration cancelled'))
        return
      }
      settled = true
      if (code !== 0) {
        let msg = err.trim()
        for (const line of msg.split('\n').reverse()) {
          try {
            const parsed = JSON.parse(line)
            if (parsed?.error) {
              msg = parsed.error
              break
            }
          } catch {}
        }
        return reject(new Error(msg || `Remote migration ${subcmd} failed`))
      }
      try {
        resolve(JSON.parse(out))
      } catch {
        reject(new Error(`Invalid JSON output from migration ${subcmd}`))
      }
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

export async function probeRemoteMigrationTarget(
  endpoint: MigrationEndpoint,
  signal?: AbortSignal,
): Promise<MigrationTargetProbe> {
  if (endpoint.kind === 'local') return probeLocalMigrationTarget(endpoint.directory)
  if (isMigrationStreamAvailable()) {
    return runMigrationStreamJson(
      'remote-statfs',
      {
        target: tunnelConfig(endpoint.parentRemote ?? endpoint.remote!),
        worker: { directory: endpoint.directory },
      },
      30_000,
      signal,
    )
  }
  const connId = `mig-probe-${randomUUID()}`
  try {
    const parentTarget = endpoint.parentRemote ?? endpoint.remote!
    const paths = hostPathApi(parentTarget.os)
    const rel = paths.relative(parentTarget.directory, endpoint.directory).split(paths.sep).join('/') || '.'
    const info = await remoteFiles(connId, parentTarget, 'copy-info', { path: rel, strictLinks: true })
    if (!info?.exists) return { exists: false, isDir: false, symlink: false, empty: false }
    if (info.symlink || !info.directory) {
      return { exists: true, isDir: false, symlink: Boolean(info.symlink), empty: false }
    }
    const listing = await remoteFiles(connId, parentTarget, 'list', { path: rel, hidden: true })
    return { exists: true, isDir: true, symlink: false, empty: (listing.entries ?? []).length === 0 }
  } finally {
    closeRemote(connId)
  }
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function removeRemotePromotedEntries(
  target: MigrationEndpoint,
  entries: readonly string[],
  options: {
    allowRemoveDotAexusBot?: boolean
    replayedTrashIds?: readonly string[]
    removeEmptyTrashDir?: boolean
    resolvedTargetDirectory?: string
  } = {},
): Promise<void> {
  const remoteBase = target.remote ?? target.parentRemote
  if (!remoteBase) return
  const resolvedDir = options.resolvedTargetDirectory || target.directory
  const remotePaths = hostPathApi(remoteBase.os)
  const wsTarget: RemoteTarget = { ...remoteBase, directory: resolvedDir }
  const nonMetadata = entries.filter((name) => name.toLowerCase() !== '.aexus-bot')
  const connId = `mig-rb-${randomUUID()}`
  try {
    if (nonMetadata.length) {
      await remoteFiles(connId, wsTarget, 'channel-delete-files', { paths: nonMetadata }).catch(async () => {
        for (const name of nonMetadata) {
          await remoteFiles(connId, wsTarget, 'remove-directory', {
            path: name,
            protectedPaths: [],
            allowRoot: false,
          }).catch(() => {})
        }
      })
    }

    if (options.replayedTrashIds && options.replayedTrashIds.length > 0 && !options.allowRemoveDotAexusBot) {
      const trashTarget: RemoteTarget = {
        ...remoteBase,
        directory: remotePaths.join(resolvedDir, '.aexus-bot', 'trash'),
      }
      const trashConn = `mig-rb-trash-${randomUUID()}`
      try {
        const trashPaths = options.replayedTrashIds.flatMap((id) => [id, `${id}.json`])
        await remoteFiles(trashConn, trashTarget, 'channel-delete-files', { paths: trashPaths }).catch(() => {})
      } finally {
        closeRemote(trashConn)
      }
    }

    const wantsDotBotRemoval =
      options.allowRemoveDotAexusBot === true &&
      (entries.some((name) => name.toLowerCase() === '.aexus-bot') ||
        Boolean(options.replayedTrashIds && options.replayedTrashIds.length > 0))

    if (wantsDotBotRemoval) {
      const dotBotDir = remotePaths.join(resolvedDir, '.aexus-bot')
      if (isMigrationStreamAvailable()) {
        await runMigrationStreamJson(
          'remote-cleanup',
          { target: tunnelConfig(target.parentRemote ?? remoteBase), worker: { directory: dotBotDir, protectedPaths: [] } },
          30_000,
        ).catch(() => {})
      } else {
        const dotBotTarget: RemoteTarget = { ...remoteBase, directory: dotBotDir }
        for (let attempt = 0; attempt < 2; attempt++) {
          const botConn = `mig-rb-bot-${randomUUID()}`
          try {
            await remoteFiles(botConn, dotBotTarget, 'remove-directory', {
              path: '.',
              protectedPaths: [],
              allowRoot: true,
            })
            break
          } catch {
            if (attempt === 0) await delay(60)
          } finally {
            closeRemote(botConn)
          }
        }
      }
    } else if (options.removeEmptyTrashDir) {
      const dotBotTarget: RemoteTarget = {
        ...remoteBase,
        directory: remotePaths.join(resolvedDir, '.aexus-bot'),
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const botConn = `mig-rb-empty-trash-${randomUUID()}`
        try {
          await remoteFiles(botConn, dotBotTarget, 'remove-empty-directory', { path: 'trash' })
          break
        } catch {
          if (attempt === 0) await delay(60)
        } finally {
          closeRemote(botConn)
        }
      }
    }
  } finally {
    closeRemote(connId)
  }
}

export async function copyViaSshTarStream(params: {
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
  const script = path.join(tunnelDirectory(), 'migration_stream.py')
  const stagePath =
    target.kind === 'local'
      ? path.join(target.parentDirectory, `.aexus-migrate-${jobId}`)
      : hostPathApi(target.remote?.os).join(target.parentDirectory, `.aexus-migrate-${jobId}`)
  if (target.kind === 'local') fs.mkdirSync(target.parentDirectory, { recursive: true })

  const packSubcmd = source.kind === 'local' ? 'local-pack' : 'remote-pack'
  const packArg =
    source.kind === 'local'
      ? b64urlJson({ directory: source.directory, preserveTrash, strictLinks })
      : b64urlJson({
          target: tunnelConfig(source.remote!),
          worker: { directory: source.directory, preserveTrash, strictLinks },
        })
  const unpackSubcmd = target.kind === 'local' ? 'local-unpack' : 'remote-unpack'
  const unpackArg =
    target.kind === 'local'
      ? b64urlJson({ stageDir: stagePath, strictLinks })
      : b64urlJson({
          target: tunnelConfig(target.parentRemote ?? target.remote!),
          worker: { stageDir: stagePath, strictLinks },
        })

  const localState = createInitialLocalPromotionState()
  let remotePromoted = false,
    remoteCreatedWholeDir = false,
    remoteWasEmptyExisting = false,
    remoteEmptyMayBeRemoved = false,
    remoteDotBotPreExisted = false
  let remotePromotedEntries: string[] = []

  const recreateEmptyRemoteTarget = async () => {
    const connId = `mig-recreate-${randomUUID()}`
    try {
      await remoteFiles(connId, target.parentRemote ?? target.remote!, 'directory', {
        path: target.folderName,
        create: true,
      }).catch(() => {})
    } finally {
      closeRemote(connId)
    }
  }

  const rollback = async () => {
    try {
      if (target.kind === 'local') return rollbackLocalPromotedStage([stagePath], target.directory, localState)
      const parentTunnel = tunnelConfig(target.parentRemote ?? target.remote!)
      if (remotePromoted) {
        if (mode === 'create' || remoteCreatedWholeDir) {
          await runMigrationStreamJson(
            'remote-cleanup',
            { target: parentTunnel, worker: { directory: target.directory, protectedPaths: [] } },
            30_000,
          ).catch(() => {})
        } else if (remoteWasEmptyExisting) {
          await runMigrationStreamJson(
            'remote-cleanup',
            { target: parentTunnel, worker: { directory: target.directory, protectedPaths: [] } },
            30_000,
          ).catch(() => {})
          await recreateEmptyRemoteTarget()
        } else if (remotePromotedEntries.length > 0) {
          await removeRemotePromotedEntries(target, remotePromotedEntries, {
            allowRemoveDotAexusBot: !remoteDotBotPreExisted,
          })
          remotePromotedEntries = []
        }
        remotePromoted = false
      } else if (remoteWasEmptyExisting && remoteEmptyMayBeRemoved) {
        await recreateEmptyRemoteTarget()
        remoteEmptyMayBeRemoved = false
      }
      await runMigrationStreamJson(
        'remote-cleanup',
        { target: parentTunnel, worker: { directory: stagePath, protectedPaths: [] } },
        30_000,
      ).catch(() => {})
    } catch {}
  }

  const startedAt = Date.now()
  let filesTotal = 0,
    bytesTotal = 0,
    packErr = '',
    unpackErr = ''
  let packManifest: { files: number; bytes: number; digest: string } | undefined
  let unpackManifest: { files: number; bytes: number; digest: string } | undefined

  try {
    await new Promise<void>((resolve, reject) => {
      const spawnBase = {
        env: childEnv(),
        detached: process.platform !== 'win32',
        windowsHide: true,
      }
      const packer: ChildProcess = spawn(python(), [script, packSubcmd, packArg], {
        ...spawnBase,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const unpacker: ChildProcess = spawn(python(), [script, unpackSubcmd, unpackArg], {
        ...spawnBase,
        stdio: ['pipe', 'ignore', 'pipe'],
      })
      let settled = false
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        terminateTree(packer, true)
        terminateTree(unpacker, true)
        signal?.removeEventListener('abort', onAbort)
        reject(error)
      }
      const onAbort = () => fail(signal?.reason instanceof Error ? signal.reason : new Error('Migration cancelled'))
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      packer.stdout!.pipe(unpacker.stdin!)
      unpacker.stdin!.on('error', () => {})

      createInterface({ input: packer.stderr! }).on('line', (line) => {
        try {
          const ev = JSON.parse(line)
          if (ev.type === 'scan') {
            filesTotal = Number(ev.files || 0)
            bytesTotal = Number(ev.bytes || 0)
          } else if (ev.type === 'progress') {
            const bytesDone = Number(ev.bytesDone || 0)
            onProgress?.({
              filesDone: Number(ev.filesDone || 0),
              filesTotal: Number(ev.filesTotal || filesTotal),
              bytesDone,
              bytesTotal: Number(ev.bytesTotal || bytesTotal),
              currentFile: ev.currentFile,
              speedBytesPerSec: speedBytes(bytesDone, startedAt),
            })
          } else if (ev.type === 'manifest') {
            packManifest = { files: Number(ev.files || 0), bytes: Number(ev.bytes || 0), digest: String(ev.digest || '') }
          } else if (ev.type === 'error') packErr = String(ev.error || line)
        } catch {
          packErr = (packErr + '\n' + line).slice(-2000)
        }
      })
      createInterface({ input: unpacker.stderr! }).on('line', (line) => {
        try {
          const ev = JSON.parse(line)
          if (ev.type === 'manifest') {
            unpackManifest = {
              files: Number(ev.files || 0),
              bytes: Number(ev.bytes || 0),
              digest: String(ev.digest || ''),
            }
          } else if (ev.type === 'error') unpackErr = String(ev.error || line)
        } catch {
          unpackErr = (unpackErr + '\n' + line).slice(-2000)
        }
      })
      packer.on('error', fail)
      unpacker.on('error', fail)
      let packCode: number | null = null,
        unpackCode: number | null = null
      const checkDone = () => {
        if (settled || packCode === null || unpackCode === null) return
        signal?.removeEventListener('abort', onAbort)
        settled = true
        if (packCode !== 0) return reject(new Error(packErr.trim() || `Source pack failed (exit ${packCode})`))
        if (unpackCode !== 0) return reject(new Error(unpackErr.trim() || `Target unpack failed (exit ${unpackCode})`))
        resolve()
      }
      packer.on('close', (code) => {
        packCode = code ?? 1
        if (packCode !== 0 && unpackCode === null) {
          try {
            unpacker.stdin?.destroy()
          } catch {}
        }
        checkDone()
      })
      unpacker.on('close', (code) => {
        unpackCode = code ?? 1
        if (unpackCode !== 0 && packCode === null) terminateTree(packer, true)
        checkDone()
      })
    })

    if (!packManifest || !unpackManifest) throw Error('Migration stream ended without verification manifest')
    if (
      packManifest.files !== unpackManifest.files ||
      packManifest.bytes !== unpackManifest.bytes ||
      packManifest.digest !== unpackManifest.digest
    ) {
      throw Error(
        `Migration manifest mismatch (source ${packManifest.files} files/${packManifest.bytes}B vs target ${unpackManifest.files} files/${unpackManifest.bytes}B)`,
      )
    }

    const promote = async (): Promise<string> => {
      if (target.kind === 'local') return promoteLocalStageIntoTarget(stagePath, target.directory, mode, localState)
      let preStageEntries: string[] = []
      if (mode === 'bind') {
        const preProbe = await probeRemoteMigrationTarget(target)
        if (!preProbe.exists) remoteCreatedWholeDir = true
        else if (preProbe.empty) remoteWasEmptyExisting = true
        else {
          const connId = `mig-stage-ls-${randomUUID()}`
          try {
            const [stageLs, targetLs] = await Promise.all([
              remoteFiles(connId, { ...(target.parentRemote ?? target.remote!), directory: stagePath }, 'list', {
                path: '.',
                hidden: true,
              }),
              remoteFiles(connId, { ...(target.parentRemote ?? target.remote!), directory: target.directory }, 'list', {
                path: '.',
                hidden: true,
              }),
            ])
            preStageEntries = (stageLs.entries ?? []).map((e: any) => String(e.name)).filter(Boolean)
            remoteDotBotPreExisted = (targetLs.entries ?? []).some(
              (e: any) => String(e.name || '').toLowerCase() === '.aexus-bot',
            )
          } catch {} finally {
            closeRemote(connId)
          }
        }
      }
      if (remoteWasEmptyExisting) remoteEmptyMayBeRemoved = true
      let res: any
      try {
        res = await runMigrationStreamJson(
          'remote-promote',
          {
            target: tunnelConfig(target.parentRemote ?? target.remote!),
            worker: { stageDir: stagePath, targetDir: target.directory, mode },
          },
          30_000,
        )
      } catch (err) {
        if (remoteWasEmptyExisting) {
          await recreateEmptyRemoteTarget()
          remoteEmptyMayBeRemoved = false
        }
        throw err
      }
      remotePromoted = true
      remoteEmptyMayBeRemoved = false
      if (Array.isArray(res?.promotedEntries)) remotePromotedEntries = res.promotedEntries.map(String)
      else if (preStageEntries.length > 0) remotePromotedEntries = preStageEntries
      return String(res.path || target.directory)
    }

    return {
      transferMethod: 'ssh-tar-stream',
      stagePath,
      files: unpackManifest.files,
      bytes: unpackManifest.bytes,
      digest: unpackManifest.digest,
      promote,
      rollback,
    }
  } catch (error) {
    await rollback()
    throw error
  }
}
