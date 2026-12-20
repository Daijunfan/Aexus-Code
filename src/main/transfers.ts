import { directoryName, needsDirectoryName } from '../shared/directory-names'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RemoteTarget } from '../shared/remote'
import type { FileLocation, TransferJob } from '../shared/transfers'
import { workspaceFiles } from './files'
import { remoteFiles, closeRemote } from './tunnel'

export type FileEndpoint = {
  root: string
  path: string
  remote?: RemoteTarget
  name?: string
  referencePrefix?: string
  replace?: boolean
  createParents?: boolean
  expectedBytes?: number
  expectedSha256?: string
  allowManagedChannel?: boolean
  read?: (operation: string, args: Record<string, any>) => any | Promise<any>
  commit?: (args: Record<string, unknown>) => unknown | Promise<unknown>
  changed?: () => void
  validate?: (operation: string, args: Record<string, unknown>) => void | Promise<void>
}

type Task = { job: TransferJob; source: FileEndpoint; target: FileEndpoint; cancelled: boolean; done?: Promise<void> }
const tasks = new Map<string, Task>()
const CHUNK = 256 * 1024
let stopping = false

export function normalizeTransferRelativePath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/')
}

const join = (a: string, b: string) =>
  [a === '.' ? '' : normalizeTransferRelativePath(a), normalizeTransferRelativePath(b)].filter(Boolean).join('/')

function sameRemoteHost(a?: RemoteTarget, b?: RemoteTarget): boolean {
  if (!a || !b) return false
  return JSON.stringify({ ...a, directory: undefined }) === JSON.stringify({ ...b, directory: undefined })
}

async function ensureTargetDirectory(
  call: (end: FileEndpoint, side: string, op: string, args: Record<string, unknown>) => Promise<any>,
  target: FileEndpoint,
  allowCreate: boolean,
) {
  const targetRel = normalizeTransferRelativePath(target.path)
  let targetInfo = await call(target, 'to', 'copy-info', { path: targetRel })
  if (!targetInfo.exists && allowCreate && targetRel && targetRel !== '.') {
    if (target.remote) {
      await call(target, 'to', 'mkdir-parents', {
        path: targetRel,
        ...(target.allowManagedChannel ? { allowManagedChannel: true } : {}),
      })
    } else {
      const parts = targetRel.split('/').filter((p) => p && p !== '.')
      let prefix = ''
      for (const part of parts) {
        prefix = prefix ? `${prefix}/${part}` : part
        const info = await call(target, 'to', 'copy-info', { path: prefix })
        if (!info.exists) {
          try {
            await call(target, 'to', 'mkdir', { path: prefix })
          } catch (err) {
            const after = await call(target, 'to', 'copy-info', { path: prefix })
            if (!after.exists || !after.directory || after.symlink) throw err
          }
        } else if (!info.directory || info.symlink) {
          throw Error('目标必须是已有文件夹')
        }
      }
    }
    targetInfo = await call(target, 'to', 'copy-info', { path: targetRel })
  }
  if (!targetInfo.directory || targetInfo.symlink) throw Error('目标必须是已有文件夹')
  return targetInfo
}

async function request(task: Task, end: FileEndpoint, side: string, op: string, args: Record<string, unknown>) {
  await end.validate?.(op, args)
  const payload = end.allowManagedChannel && end.remote ? { ...args, allowManagedChannel: true } : args
  const result =
    op === 'copy-commit' && end.commit
      ? await end.commit(payload)
      : end.read
        ? await end.read(op, payload)
        : end.remote
          ? await remoteFiles(`transfer-${task.job.id}-${side}`, end.remote, op, payload)
          : workspaceFiles(end.root, op, payload)
  if (op === 'copy-commit') end.changed?.()
  return result
}

export const listTransfers = () => [...tasks.values()].map((t) => ({ ...t.job })).reverse()

export function getTransfer(id: string) {
  const t = tasks.get(id)
  if (!t) throw Error('Unknown transfer')
  return { ...t.job }
}

export function cancelTransfer(id: string) {
  const t = tasks.get(id)
  if (!t) throw Error('Unknown transfer')
  if (['queued', 'running'].includes(t.job.state)) {
    t.cancelled = true
    if (t.job.state === 'queued') t.job.state = 'cancelled'
    else {
      closeRemote(`transfer-${id}-from`)
      closeRemote(`transfer-${id}-to`)
    }
  }
  return getTransfer(id)
}

export function startTransfer(from: FileLocation, to: FileLocation, source: FileEndpoint, target: FileEndpoint) {
  if (stopping) throw Error('文件传输服务正在关闭')
  const sourcePathApi = source.remote ? (source.remote.os === 'windows' ? path.win32 : path.posix) : path
  const normalizedSourceRel = normalizeTransferRelativePath(source.path)
  const name =
    source.name ??
    (normalizedSourceRel === '.'
      ? sourcePathApi.basename(source.root)
      : path.posix.basename(normalizedSourceRel))
  if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) throw Error('请选择有效文件或文件夹')
  const job: TransferJob = {
    id: randomUUID(),
    from,
    to,
    name,
    state: 'queued',
    bytes: 0,
    totalBytes: 0,
    files: 0,
    totalFiles: 0,
    createdAt: Date.now(),
  }
  tasks.set(job.id, { job, source, target, cancelled: false })
  for (const [id, t] of tasks) {
    if (tasks.size > 100 && ['completed', 'failed', 'cancelled'].includes(t.job.state)) tasks.delete(id)
  }
  pump()
  return { ...job }
}

function pump() {
  if (stopping) return
  let available = 2 - [...tasks.values()].filter((t) => t.job.state === 'running').length
  for (const task of tasks.values()) {
    if (available > 0 && task.job.state === 'queued') {
      available--
      task.job.state = 'running'
      task.done = copy(task).finally(() => pump())
    }
  }
}

async function copy(task: Task) {
  const { job, source, target } = task
  const sourceRel = normalizeTransferRelativePath(source.path)
  const targetRel = normalizeTransferRelativePath(target.path)
  const stage = join(targetRel, `.agents-transfer-${job.id}`)
  const payload = join(stage, 'payload')
  let destination = join(targetRel, job.name)
  const check = () => {
    if (task.cancelled) throw Error('传输已取消')
  }
  const call = (end: FileEndpoint, side: string, op: string, args: Record<string, unknown>) =>
    request(task, end, side, op, args)
  let staged = false
  try {
    check()
    await ensureTargetDirectory(call, { ...target, path: targetRel }, Boolean(target.createParents || job.to.conversation))
    const sourceInfo = await call(source, 'from', 'copy-info', { path: sourceRel })
    if (!sourceInfo.exists) throw Error('源文件不存在')
    if (sourceInfo.directory && needsDirectoryName(job.name, sourceRel)) {
      job.name = directoryName(job.name)
      destination = join(targetRel, job.name)
    }
    if ((await call(target, 'to', 'copy-info', { path: destination })).exists && !target.replace) {
      throw Error('目标已有同名文件，请先重命名；源文件未移动')
    }

    const pathApi = source.remote ? (source.remote.os === 'windows' ? path.win32 : path.posix) : path
    const sameHost =
      JSON.stringify(source.remote ? { ...source.remote, directory: undefined } : null) ===
      JSON.stringify(target.remote ? { ...target.remote, directory: undefined } : null)
    if (sameHost) {
      const a = pathApi.resolve(source.root, source.path)
      const b = pathApi.resolve(target.root, destination)
      const relative = pathApi.relative(a, b)
      if (
        !relative ||
        (sourceInfo.directory &&
          !relative.startsWith('..' + pathApi.sep) &&
          relative !== '..' &&
          !pathApi.isAbsolute(relative))
      ) {
        throw Error('不能复制到源目录本身或其子目录')
      }
    }

    // Same-remote-host single-file fast-path: copy directly on the remote host without hairpinning through Mac Core.
    if (
      sameRemoteHost(source.remote, target.remote) &&
      !source.read &&
      !sourceInfo.directory &&
      !sourceInfo.symlink &&
      sourceInfo.regular !== false
    ) {
      const mode = source.remote?.os === 'windows' ? (sourceInfo.mode & 0o222 ? 0o644 : 0o444) : sourceInfo.mode
      job.totalBytes = sourceInfo.bytes
      job.totalFiles = 1
      await call(target, 'to', 'mkdir', { path: stage })
      staged = true
      check()
      const sourceAbsolutePath = pathApi.resolve(source.root, source.path)
      const copied = await call(target, 'to', 'same-host-copy', {
        sourceAbsolutePath,
        to: payload,
        mode,
        expectedBytes: target.expectedBytes ?? sourceInfo.bytes,
        ...(target.expectedSha256 ? { expectedSha256: target.expectedSha256 } : {}),
        ...(target.allowManagedChannel ? { allowManagedChannel: true } : {}),
      })
      const after = await call(source, 'from', 'copy-info', { path: sourceRel })
      if (after.bytes !== sourceInfo.bytes || after.modifiedAt !== sourceInfo.modifiedAt) {
        throw Error('源文件在传输过程中发生变化，请重试')
      }
      job.bytes = Number(copied.bytes ?? sourceInfo.bytes)
      job.files = 1
      check()
      await call(target, 'to', 'copy-commit', {
        path: payload,
        to: destination,
        bytes: job.bytes,
        sha256: copied.sha256,
        sameHostCopied: true,
      })
      job.destination = destination
      job.state = 'completed'
      return
    }

    const files: { path: string; relative: string; bytes: number; modifiedAt: number; mode: number }[] = []
    const directories: string[] = []
    const walk = async (value: string, relative: string, info: any) => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      check()
      if (info.symlink) throw Error('暂不复制软链接，请选择实际文件')
      const normalizedValue = normalizeTransferRelativePath(value)
      if (info.directory) {
        directories.push(relative)
        const list = await call(source, 'from', 'list', { path: normalizedValue, hidden: true })
        for (const e of list.entries) {
          const lowerName = String(e.name ?? '').toLowerCase()
          if (
            lowerName === '.aexus-bot' ||
            lowerName === '.margin-reader' ||
            lowerName.startsWith('.agents-transfer-')
          ) {
            continue
          }
          const entryPath = normalizeTransferRelativePath(String(e.path ?? ''))
          const entryName =
            e.directory && needsDirectoryName(e.name, entryPath) ? directoryName(e.name) : e.name
          await walk(entryPath, join(relative, entryName), {
            ...e,
            path: entryPath,
            regular: !e.directory && !e.symlink,
            mode: e.mode,
          })
        }
      } else {
        if (info.regular === false) throw Error('只能传输普通文件和文件夹')
        const stat = await call(source, 'from', 'copy-info', { path: normalizedValue })
        if (!stat.regular || stat.symlink) throw Error('只能传输普通文件')
        const mode = source.remote?.os === 'windows' ? (stat.mode & 0o222 ? 0o644 : 0o444) : stat.mode
        files.push({
          path: normalizedValue,
          relative,
          bytes: stat.bytes,
          modifiedAt: stat.modifiedAt,
          mode,
        })
        job.totalBytes += stat.bytes
        job.totalFiles++
      }
    }
    await walk(sourceRel, '', sourceInfo)
    check()
    // A unique staging tree prevents failed/cancelled copies from appearing as complete files.
    await call(target, 'to', 'mkdir', { path: stage })
    staged = true
    for (const dir of directories) {
      check()
      await call(target, 'to', 'mkdir', { path: join(payload, dir) })
    }
    for (const file of files) {
      let offset = 0
      do {
        check()
        const chunk = file.bytes
          ? await call(source, 'from', 'copy-read', { path: file.path, offset, length: CHUNK })
          : { data: '', bytes: 0 }
        if (chunk.modifiedAt !== undefined && chunk.modifiedAt !== file.modifiedAt) {
          throw Error('源文件在传输过程中发生变化，请重试')
        }
        if (file.bytes && (!chunk.bytes || offset + chunk.bytes > file.bytes)) {
          throw Error('源文件在传输过程中发生变化，请重试')
        }
        check()
        await call(target, 'to', 'copy-write', {
          path: join(payload, file.relative),
          offset,
          data: chunk.data,
          mode: file.mode,
          final: offset + chunk.bytes === file.bytes,
        })
        offset += chunk.bytes
        job.bytes += chunk.bytes
        await new Promise<void>((resolve) => setImmediate(resolve))
      } while (offset < file.bytes)
      const after = await call(source, 'from', 'copy-info', { path: file.path })
      if (after.bytes !== file.bytes || after.modifiedAt !== file.modifiedAt) {
        throw Error('源文件在传输过程中发生变化，请重试')
      }
      job.files++
    }
    check()
    await call(target, 'to', 'copy-commit', { path: payload, to: destination })
    job.destination = destination
    job.state = 'completed'
  } catch (error) {
    job.state = task.cancelled ? 'cancelled' : 'failed'
    job.error = (error as Error).message
  } finally {
    if (staged) {
      try {
        await call(target, 'to', 'copy-remove', { path: stage })
      } catch {
        job.error = (job.error || '传输失败') + `；临时文件待连接恢复后清理：${stage}`
      }
    }
    closeRemote(`transfer-${job.id}-from`)
    closeRemote(`transfer-${job.id}-to`)
  }
}

export async function closeTransfers() {
  stopping = true
  for (const t of tasks.values()) cancelTransfer(t.job.id)
  await Promise.all([...tasks.values()].map((t) => t.done))
}
