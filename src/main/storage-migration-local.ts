import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { RemoteTarget } from '../shared/remote'
import type { StorageMigrationProgress } from '../shared/storage-migration'
import { isInside } from './fs/path-guard'
import { invalidateWorkspacePathCache } from './workspaces'

export type MigrationEndpoint = {
  kind: 'local' | 'remote'
  directory: string
  parentDirectory: string
  folderName: string
  hostId?: string
  hostName?: string
  remote?: RemoteTarget
  parentRemote?: RemoteTarget
}

export type PersistedMigrationJob = StorageMigrationProgress & {
  owner: string
  clientRequestId?: string
  fingerprint?: string
  keepSource?: boolean
  leftoverSourcePath?: string
}

export type MigrationScanResult = {
  exists: boolean
  isDir: boolean
  files: number
  bytes: number
  symlinks: number
  dirs: number
}

export type MigrationTargetProbe = {
  exists: boolean
  isDir: boolean
  symlink: boolean
  empty: boolean
  freeBytes?: number
}

export type MigrationProgressCallback = (u: {
  filesDone: number
  filesTotal: number
  bytesDone: number
  bytesTotal: number
  currentFile?: string
  speedBytesPerSec?: number
}) => void

export type StagedMigrationTransfer = {
  transferMethod: 'local-copy' | 'ssh-tar-stream' | 'tunnel-chunks'
  stagePath: string
  files: number
  bytes: number
  digest: string
  promote: () => Promise<string>
  rollback: () => Promise<void>
}

export type LocalPromotionState = {
  promoted: boolean
  createdTargetDir: boolean
  wasExistingEmptyDir: boolean
  removedExistingEmptyDir: boolean
  originalEmptyDirMode?: number
  promotedEntries: string[]
  promotedTrashIds: string[]
  promotedTrashDirRel?: string
  createdTrashDir: boolean
}

export function createInitialLocalPromotionState(): LocalPromotionState {
  return {
    promoted: false,
    createdTargetDir: false,
    wasExistingEmptyDir: false,
    removedExistingEmptyDir: false,
    promotedEntries: [],
    promotedTrashIds: [],
    createdTrashDir: false,
  }
}

export function isExcludedMigrationEntry(relParts: string[], preserveTrash: boolean): boolean {
  for (let i = 0; i < relParts.length; i++) {
    const lower = relParts[i].toLowerCase()
    if (
      lower === '.margin-reader' ||
      lower === '.aexus-channel' ||
      lower.startsWith('.agents-transfer-') ||
      lower.startsWith('.aexus-migrate-') ||
      lower.startsWith('.aexus-channel-migrate-')
    ) {
      return true
    }
    if (lower === '.aexus-bot') {
      if (!preserveTrash) return true
      if (i + 1 < relParts.length) {
        const next = relParts[i + 1].toLowerCase()
        if (next === 'trash') return false
        if (next === 'employees') return true
      }
      return false
    }
  }
  return false
}

export function isSafeInternalSymlink(rootResolved: string, linkFull: string, linkTarget: string): boolean {
  if (!linkTarget || path.isAbsolute(linkTarget)) return false
  try {
    if (!fs.existsSync(linkFull)) return false
    const parentReal = fs.realpathSync(path.dirname(linkFull))
    const targetReal = fs.realpathSync(linkFull)
    const lexicalTarget = path.resolve(parentReal, linkTarget)
    return (
      isInside(rootResolved, parentReal, { allowEqual: true, realpath: true }) &&
      isInside(rootResolved, targetReal, { allowEqual: true, realpath: true }) &&
      isInside(rootResolved, lexicalTarget, { allowEqual: true })
    )
  } catch {
    return false
  }
}

export function computeManifestDigest(lines: string[]): string {
  const hash = createHash('sha256')
  for (const line of [...lines].sort()) hash.update(line, 'utf8')
  return hash.digest('hex')
}

export const b64urlJson = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
export const speedBytes = (bytesDone: number, startedAt: number) =>
  Math.round(bytesDone / Math.max(0.05, (Date.now() - startedAt) / 1000))

export function scanLocalMigrationSource(
  dir: string,
  opts: { preserveTrash: boolean; strictLinks: boolean; signal?: AbortSignal },
): MigrationScanResult {
  if (!fs.existsSync(dir)) return { exists: false, isDir: false, files: 0, bytes: 0, symlinks: 0, dirs: 0 }
  const st = fs.lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) throw Error(`Source path is not a physical directory: ${dir}`)
  const rootResolved = fs.realpathSync(dir)
  let files = 0,
    bytes = 0,
    symlinks = 0,
    dirs = 0
  const walk = (cur: string) => {
    opts.signal?.throwIfAborted()
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name)
      const relParts = path.relative(rootResolved, full).split(path.sep).filter(Boolean)
      if (isExcludedMigrationEntry(relParts, opts.preserveTrash)) continue
      if (entry.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(full)
        if (opts.strictLinks) throw Error('Shared files cannot contain symbolic links: ' + relParts.join('/'))
        if (isSafeInternalSymlink(rootResolved, full, linkTarget)) symlinks++
      } else if (entry.isDirectory()) {
        dirs++
        walk(full)
      } else if (entry.isFile()) {
        files++
        bytes += fs.lstatSync(full).size
      }
    }
  }
  walk(rootResolved)
  return { exists: true, isDir: true, files, bytes, symlinks, dirs }
}

export function probeLocalMigrationTarget(dir: string): MigrationTargetProbe {
  let lstat: fs.Stats | undefined
  try {
    lstat = fs.lstatSync(dir)
  } catch {}
  const exists = Boolean(lstat)
  const symlink = Boolean(lstat?.isSymbolicLink())
  const isDir = Boolean(lstat && !symlink && lstat.isDirectory())
  const empty = isDir ? fs.readdirSync(dir).length === 0 : false
  let probe = dir
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe)
  let freeBytes: number | undefined
  try {
    const sf = fs.statfsSync(probe)
    freeBytes = Number(sf.bavail) * Number(sf.bsize)
  } catch {}
  return { exists, isDir, symlink, empty, freeBytes }
}

export function pathExistsNoFollow(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw err
  }
}

export function promoteLocalStageIntoTarget(
  stageDir: string,
  targetDirectory: string,
  mode: 'create' | 'bind',
  state: LocalPromotionState,
): string {
  const targetExists = pathExistsNoFollow(targetDirectory)
  if (mode === 'create' || !targetExists) {
    if (mode === 'create' && targetExists) throw Error('Target folder already exists')
    fs.mkdirSync(path.dirname(targetDirectory), { recursive: true })
    fs.renameSync(stageDir, targetDirectory)
    state.promoted = true
    state.createdTargetDir = true
  } else {
    const stat = fs.lstatSync(targetDirectory)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('Target path must be a physical folder')
    const existingNames = fs.readdirSync(targetDirectory)
    if (existingNames.length === 0) {
      state.wasExistingEmptyDir = true
      state.originalEmptyDirMode = stat.mode & 0o777
      fs.rmdirSync(targetDirectory)
      state.removedExistingEmptyDir = true
      try {
        fs.renameSync(stageDir, targetDirectory)
        state.promoted = true
      } catch (err) {
        if (!pathExistsNoFollow(targetDirectory)) {
          try {
            fs.mkdirSync(targetDirectory, { recursive: true, mode: state.originalEmptyDirMode || 0o755 })
            state.removedExistingEmptyDir = false
          } catch {}
        }
        throw err
      }
    } else {
      const stageItems = fs.readdirSync(stageDir)
      const existingDotBot = existingNames.find((n) => n.toLowerCase() === '.aexus-bot')
      const stageDotBot = stageItems.find((n) => n.toLowerCase() === '.aexus-bot')

      for (const name of stageItems) {
        if (stageDotBot && existingDotBot && name === stageDotBot) continue
        if (pathExistsNoFollow(path.join(targetDirectory, name))) {
          throw Error(`Target folder already contains conflicting entry: ${name}`)
        }
      }

      if (stageDotBot && existingDotBot) {
        const dstBotFull = path.join(targetDirectory, existingDotBot)
        const dstBotStat = fs.lstatSync(dstBotFull)
        if (dstBotStat.isSymbolicLink() || !dstBotStat.isDirectory()) {
          throw Error(`Target folder already contains conflicting entry: ${existingDotBot}`)
        }
        const stageBotFull = path.join(stageDir, stageDotBot)
        const stageTrashEntry = fs.existsSync(stageBotFull)
          ? fs.readdirSync(stageBotFull).find((n) => n.toLowerCase() === 'trash')
          : undefined
        if (stageTrashEntry) {
          const stageTrashFull = path.join(stageBotFull, stageTrashEntry)
          const existingTrashEntry = fs.readdirSync(dstBotFull).find((n) => n.toLowerCase() === 'trash')
          const dstTrashName = existingTrashEntry ?? 'trash'
          const dstTrashFull = path.join(dstBotFull, dstTrashName)
          if (existingTrashEntry) {
            const trashStat = fs.lstatSync(dstTrashFull)
            if (trashStat.isSymbolicLink() || !trashStat.isDirectory()) {
              throw Error(`Target folder already contains conflicting entry: ${existingDotBot}`)
            }
          }
          state.promotedTrashDirRel = path.join(existingDotBot, dstTrashName)
          if (!existingTrashEntry) {
            fs.mkdirSync(dstTrashFull, { recursive: true, mode: 0o700 })
            state.createdTrashDir = true
          }
          for (const mName of fs.readdirSync(stageTrashFull)) {
            if (!mName.endsWith('.json')) continue
            const stem = mName.slice(0, -5)
            const srcManifest = path.join(stageTrashFull, mName)
            const srcBlob = path.join(stageTrashFull, stem)
            if (!fs.existsSync(srcBlob)) continue
            const collision =
              pathExistsNoFollow(path.join(dstTrashFull, mName)) || pathExistsNoFollow(path.join(dstTrashFull, stem))
            const dstId = !collision && /^[a-f0-9-]{36}$/i.test(stem) ? stem : randomUUID()
            state.promotedTrashIds.push(dstId)
            fs.renameSync(srcBlob, path.join(dstTrashFull, dstId))
            fs.renameSync(srcManifest, path.join(dstTrashFull, `${dstId}.json`))
          }
        }
        fs.rmSync(stageBotFull, { recursive: true, force: true })
      }

      for (const name of fs.readdirSync(stageDir)) {
        fs.renameSync(path.join(stageDir, name), path.join(targetDirectory, name))
        state.promotedEntries.push(name)
      }
      fs.rmdirSync(stageDir)
      state.promoted = true
    }
  }
  invalidateWorkspacePathCache(targetDirectory)
  return fs.realpathSync(targetDirectory)
}

export function rollbackLocalPromotedStage(
  stagePathsToClean: string[],
  targetDirectory: string,
  state: LocalPromotionState,
): void {
  if (state.promotedTrashIds.length > 0 && state.promotedTrashDirRel) {
    const trashDir = path.join(targetDirectory, state.promotedTrashDirRel)
    for (const id of [...state.promotedTrashIds].reverse()) {
      fs.rmSync(path.join(trashDir, id), { recursive: true, force: true })
      fs.rmSync(path.join(trashDir, `${id}.json`), { force: true })
    }
    state.promotedTrashIds.length = 0
    if (state.createdTrashDir) {
      try {
        fs.rmdirSync(trashDir)
      } catch {}
      state.createdTrashDir = false
    }
    invalidateWorkspacePathCache(targetDirectory)
  }
  if (state.promotedEntries.length > 0) {
    for (const name of [...state.promotedEntries].reverse()) {
      fs.rmSync(path.join(targetDirectory, name), { recursive: true, force: true })
    }
    state.promotedEntries.length = 0
    state.promoted = false
    invalidateWorkspacePathCache(targetDirectory)
  } else if (state.promoted && state.createdTargetDir) {
    fs.rmSync(targetDirectory, { recursive: true, force: true })
    state.promoted = false
    invalidateWorkspacePathCache(targetDirectory)
  } else if (state.wasExistingEmptyDir && (state.promoted || state.removedExistingEmptyDir)) {
    if (state.promoted) {
      fs.rmSync(targetDirectory, { recursive: true, force: true })
    }
    if (!fs.existsSync(targetDirectory)) {
      fs.mkdirSync(targetDirectory, { recursive: true, mode: state.originalEmptyDirMode || 0o755 })
    }
    state.promoted = false
    state.removedExistingEmptyDir = false
    invalidateWorkspacePathCache(targetDirectory)
  }
  for (const sp of stagePathsToClean) {
    if (sp && fs.existsSync(sp)) {
      fs.rmSync(sp, { recursive: true, force: true })
      invalidateWorkspacePathCache(sp)
    }
  }
}

const hashLocalFile = (filePath: string) =>
  new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    fs.createReadStream(filePath)
      .on('data', (c) => hash.update(c))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')))
  })

export async function copyLocalToLocal(params: {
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
  const srcResolved = fs.realpathSync(source.directory)
  fs.mkdirSync(target.parentDirectory, { recursive: true })
  const stagePath = path.join(target.parentDirectory, `.aexus-migrate-${jobId}`)
  fs.mkdirSync(stagePath, { recursive: false, mode: 0o700 })

  const entries: Array<{
    kind: 'D' | 'F' | 'L'
    rel: string
    full: string
    linkTarget?: string
    size: number
    mode: number
    mtimeMs: number
  }> = []
  let totalFiles = 0,
    totalBytes = 0
  const walk = (cur: string) => {
    signal?.throwIfAborted()
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name)
      const relParts = path.relative(srcResolved, full).split(path.sep).filter(Boolean)
      if (isExcludedMigrationEntry(relParts, preserveTrash)) continue
      const rel = relParts.join('/')
      const st = fs.lstatSync(full)
      if (entry.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(full)
        if (strictLinks) throw Error('Shared files cannot contain symbolic links: ' + rel)
        if (isSafeInternalSymlink(srcResolved, full, linkTarget)) {
          entries.push({ kind: 'L', rel, full, linkTarget, size: 0, mode: st.mode & 0o777, mtimeMs: st.mtimeMs })
        }
      } else if (entry.isDirectory()) {
        entries.push({ kind: 'D', rel, full, size: 0, mode: st.mode & 0o777, mtimeMs: st.mtimeMs })
        walk(full)
      } else if (entry.isFile()) {
        totalFiles++
        totalBytes += st.size
        entries.push({ kind: 'F', rel, full, size: st.size, mode: st.mode & 0o777, mtimeMs: st.mtimeMs })
      }
    }
  }

  const localState = createInitialLocalPromotionState()
  const rollback = async () => {
    try {
      rollbackLocalPromotedStage([stagePath], target.directory, localState)
    } catch {}
  }

  try {
    walk(srcResolved)
    const startedAt = Date.now()
    const srcLines: string[] = [],
      dstLines: string[] = []
    let filesDone = 0,
      bytesDone = 0
    for (const item of entries) {
      signal?.throwIfAborted()
      const dstFull = path.join(stagePath, ...item.rel.split('/'))
      if (item.kind === 'D') {
        fs.mkdirSync(dstFull, { recursive: true })
        srcLines.push(`D\t${item.rel}\n`)
        dstLines.push(`D\t${item.rel}\n`)
      } else if (item.kind === 'L') {
        fs.mkdirSync(path.dirname(dstFull), { recursive: true })
        fs.symlinkSync(item.linkTarget!, dstFull)
        srcLines.push(`L\t${item.rel}\t${item.linkTarget}\n`)
        dstLines.push(`L\t${item.rel}\t${item.linkTarget}\n`)
      } else {
        fs.mkdirSync(path.dirname(dstFull), { recursive: true })
        try {
          await fs.promises.copyFile(item.full, dstFull, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
        } catch {
          await fs.promises.copyFile(item.full, dstFull, fs.constants.COPYFILE_EXCL)
        }
        try {
          await fs.promises.chmod(dstFull, (item.mode || 0o644) | 0o600)
          const sec = item.mtimeMs / 1000
          await fs.promises.utimes(dstFull, sec, sec)
        } catch {}
        const [srcHash, dstHash] = await Promise.all([hashLocalFile(item.full), hashLocalFile(dstFull)])
        const dstStat = fs.lstatSync(dstFull)
        if (srcHash !== dstHash || dstStat.size !== item.size) {
          throw Error(`Checksum mismatch during local copy for ${item.rel}`)
        }
        srcLines.push(`F\t${item.rel}\t${item.size}\t${srcHash}\n`)
        dstLines.push(`F\t${item.rel}\t${dstStat.size}\t${dstHash}\n`)
        filesDone++
        bytesDone += item.size
        onProgress?.({
          filesDone,
          filesTotal: totalFiles,
          bytesDone,
          bytesTotal: totalBytes,
          currentFile: item.rel,
          speedBytesPerSec: speedBytes(bytesDone, startedAt),
        })
      }
    }
    const srcDigest = computeManifestDigest(srcLines),
      dstDigest = computeManifestDigest(dstLines)
    if (srcDigest !== dstDigest) throw Error('Manifest verification failed after local copy')
    return {
      transferMethod: 'local-copy',
      stagePath,
      files: filesDone,
      bytes: bytesDone,
      digest: dstDigest,
      promote: async () => promoteLocalStageIntoTarget(stagePath, target.directory, mode, localState),
      rollback,
    }
  } catch (error) {
    await rollback()
    throw error
  }
}
