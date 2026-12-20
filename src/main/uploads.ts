import { randomUUID, createHash, type Hash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { FileEndpoint } from './transfers'
import { workspaceFiles } from './files'
import { openNoFollowWrite, safeLstat } from './fs/path-guard'
import { remoteFiles, closeRemote } from './tunnel'
import { requestContext } from './request-context'
import type { FileLocation } from '../shared/transfers'

const CHUNK = 256 * 1024
const UPLOAD_IDLE_TTL_MS = 15 * 60 * 1000
const owner = () => JSON.stringify([requestContext().principal, requestContext().clientId ?? 'cli'])

type Upload = {
  id: string
  owner: string
  target: FileEndpoint
  to: FileLocation
  name: string
  bytes: number
  offset: number
  stage: string
  busy: boolean
  updatedAt: number
  hash: Hash
  expectedSha256?: string
  reservation?: string
}

const uploads = new Map<string, Upload>()
const reservations = new Set<string>()
const join = (a: string, b: string) => [a === '.' ? '' : a.replace(/\\/g, '/'), b.replace(/\\/g, '/')].filter(Boolean).join('/')
const uploadRemoteKey = (id: string, end: FileEndpoint) =>
  'upload-' + id + '-' + createHash('sha256').update(JSON.stringify(end.remote ?? null)).digest('hex').slice(0, 16)

function normalizeSha256Hex(raw: unknown, label: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || !/^[a-fA-F0-9]{64}$/.test(raw.trim())) {
    throw Error(`Invalid ${label} SHA-256 digest`)
  }
  return raw.trim().toLowerCase()
}

const call = async (id: string, end: FileEndpoint, operation: string, args: Record<string, unknown>) => {
  await end.validate?.(operation, args)
  const payload = end.allowManagedChannel && end.remote ? { ...args, allowManagedChannel: true } : args
  const result =
    operation === 'copy-commit' && end.commit
      ? await end.commit(payload)
      : end.read
        ? await end.read(operation, payload)
        : end.remote
          ? await remoteFiles(uploadRemoteKey(id, end), end.remote, operation, payload)
          : workspaceFiles(end.root, operation, payload)
  if (operation === 'copy-commit') end.changed?.()
  return result
}

const get = (id: string) => {
  const value = uploads.get(id)
  if (!value || value.owner !== owner()) throw Error('Unknown upload')
  return value
}

async function cleanupFailedUpload(id: string, value: Upload) {
  uploads.delete(id)
  if (value.reservation) reservations.delete(value.reservation)
  try {
    await call(id, value.target, 'copy-remove', { path: value.stage })
  } catch {
    /* ignore best-effort cleanup */
  }
  closeRemote(uploadRemoteKey(id, value.target))
}

async function pruneStaleUploads() {
  const cutoff = Date.now() - UPLOAD_IDLE_TTL_MS
  for (const [id, value] of uploads) {
    if (value.busy || value.updatedAt >= cutoff) continue
    await cleanupFailedUpload(id, value)
  }
}

export async function beginUpload(
  to: FileLocation,
  target: FileEndpoint,
  name: string,
  bytes: number,
  unique = false,
  expectedSha256?: string,
) {
  await pruneStaleUploads()
  if (uploads.size >= 64) throw Error('Too many uploads; finish or cancel existing uploads')
  if (
    typeof name !== 'string' ||
    !name ||
    name === '.' ||
    name === '..' ||
    /[\\/\0\r\n]/.test(name) ||
    name.toLowerCase() === '.aexus-bot' ||
    name.toLowerCase().startsWith('.agents-transfer-')
  ) {
    throw Error('Invalid upload filename')
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 2 * 1024 * 1024 * 1024) {
    throw Error('Files must be at most 2 GiB')
  }
  const normalizedExpected = normalizeSha256Hex(expectedSha256 ?? target.expectedSha256, 'upload')
  const id = randomUUID()
  let reservation: string | undefined
  let stageCreated = false
  const stage = join(target.path, '.agents-transfer-' + id)
  try {
    const info = await call(id, target, 'copy-info', { path: target.path })
    if (!info.directory || info.symlink) throw Error('Upload destination must be an existing directory')
    if (unique) {
      const extension = path.extname(name)
      const stem = name.slice(0, name.length - extension.length)
      let index = 1
      while (true) {
        const key = JSON.stringify([target.remote ?? null, target.root, target.path, name])
        const exists = await call(id, target, 'copy-info', { path: join(target.path, name) })
        if (!exists.exists && !reservations.has(key)) {
          reservations.add(key)
          reservation = key
          break
        }
        name = stem + ' (' + ++index + ')' + extension
      }
    } else if ((await call(id, target, 'copy-info', { path: join(target.path, name) })).exists) {
      throw Error('A file with this name already exists')
    }
    await call(id, target, 'mkdir', { path: stage })
    stageCreated = true
    const value: Upload = {
      id,
      owner: owner(),
      target,
      to,
      name,
      bytes,
      offset: 0,
      stage,
      busy: false,
      updatedAt: Date.now(),
      hash: createHash('sha256'),
      ...(normalizedExpected ? { expectedSha256: normalizedExpected } : {}),
      reservation,
    }
    uploads.set(id, value)
    if (bytes === 0) {
      await call(id, target, 'copy-write', { path: stage + '/payload', offset: 0, data: '', final: true, mode: 0o600 })
    }
    return { id, chunkBytes: CHUNK, size: bytes, name }
  } catch (error) {
    uploads.delete(id)
    if (reservation) reservations.delete(reservation)
    if (stageCreated) {
      try {
        await call(id, target, 'copy-remove', { path: stage })
      } catch {
        /* ignore */
      }
    }
    closeRemote(uploadRemoteKey(id, target))
    throw error
  }
}

export async function uploadChunk(id: string, offset: number, data: string, chunkSha256?: string) {
  const value = get(id)
  if (value.busy) throw Error('Wait for the previous upload chunk')
  if (
    offset !== value.offset ||
    typeof data !== 'string' ||
    data.length > 349528 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
  ) {
    throw Error('Invalid upload chunk or offset')
  }
  const chunkBuffer = Buffer.from(data, 'base64')
  const bytes = chunkBuffer.length
  if (bytes < 1 || bytes > CHUNK || offset + bytes > value.bytes) throw Error('Invalid chunk size')
  value.busy = true
  try {
    if (chunkSha256 !== undefined) {
      let expectedChunkHash: string | undefined
      try {
        expectedChunkHash = normalizeSha256Hex(chunkSha256, 'chunk')
      } catch (err) {
        await cleanupFailedUpload(id, value)
        throw err
      }
      if (expectedChunkHash !== undefined) {
        const actualChunkHash = createHash('sha256').update(chunkBuffer).digest('hex')
        if (actualChunkHash !== expectedChunkHash) {
          await cleanupFailedUpload(id, value)
          throw Error('Upload chunk SHA-256 mismatch; upload aborted')
        }
      }
    }
    await call(id, value.target, 'copy-write', {
      path: value.stage + '/payload',
      offset,
      data,
      final: offset + bytes === value.bytes,
      mode: 0o600,
    })
    value.hash.update(chunkBuffer)
    value.offset += bytes
    value.updatedAt = Date.now()
    return { id, offset: value.offset }
  } finally {
    value.busy = false
  }
}

export async function commitUpload(id: string, expectedSha256?: string) {
  const value = get(id)
  if (value.busy || value.offset !== value.bytes) throw Error('Upload is incomplete')
  value.busy = true
  try {
    let normalizedArgSha: string | undefined
    try {
      normalizedArgSha = normalizeSha256Hex(expectedSha256, 'upload')
    } catch (err) {
      await cleanupFailedUpload(id, value)
      throw err
    }
    const sha256 = value.hash.digest('hex')
    if (
      (normalizedArgSha !== undefined && sha256 !== normalizedArgSha) ||
      (value.expectedSha256 !== undefined && sha256 !== value.expectedSha256)
    ) {
      await cleanupFailedUpload(id, value)
      throw Error('Upload SHA-256 checksum mismatch; upload aborted')
    }
    const destination = join(value.target.path, value.name)
    await call(id, value.target, 'copy-commit', { path: value.stage + '/payload', to: destination })
    await call(id, value.target, 'copy-remove', { path: value.stage })
    uploads.delete(id)
    if (value.reservation) reservations.delete(value.reservation)
    closeRemote(uploadRemoteKey(id, value.target))
    return {
      id,
      state: 'completed',
      destination: value.target.referencePrefix ? value.target.referencePrefix + '/' + destination : destination,
      bytes: value.bytes,
      sha256,
    }
  } finally {
    value.busy = false
  }
}

export async function abortUpload(id: string) {
  const value = get(id)
  if (value.busy) throw Error('Wait for the active chunk before cancellation')
  await call(id, value.target, 'copy-remove', { path: value.stage })
  uploads.delete(id)
  if (value.reservation) reservations.delete(value.reservation)
  closeRemote(uploadRemoteKey(id, value.target))
  return { cancelled: true }
}

const MAX_DOWNLOAD_INFO_CACHE = 256
const downloadInfoCache = new Map<string, { bytes: number; modifiedAt: number }>()
const downloadTargetKey = (target: FileEndpoint) => JSON.stringify([target.remote ?? null, target.root, target.path])

function rememberDownloadInfo(target: FileEndpoint, bytes: number, modifiedAt: number) {
  const key = downloadTargetKey(target)
  downloadInfoCache.delete(key)
  if (downloadInfoCache.size >= MAX_DOWNLOAD_INFO_CACHE) {
    const oldest = downloadInfoCache.keys().next().value
    if (oldest !== undefined) downloadInfoCache.delete(oldest)
  }
  downloadInfoCache.set(key, { bytes, modifiedAt })
}

export async function downloadInfo(target: FileEndpoint) {
  const result = await call('download', target, 'copy-info', { path: target.path })
  if (!result.exists || result.directory || result.symlink || result.regular === false) {
    throw Error('Choose a regular file to download')
  }
  rememberDownloadInfo(target, result.bytes, result.modifiedAt)
  return {
    bytes: result.bytes,
    modifiedAt: result.modifiedAt,
    remote: Boolean(target.remote),
    ...(result.version ? { version: result.version } : {}),
    ...(target.name ? { name: target.name } : {}),
  }
}

export async function downloadChunk(
  target: FileEndpoint,
  offset: number,
  modifiedAt?: number,
  expectedBytes?: number,
) {
  if (modifiedAt !== undefined && (target.remote || target.read)) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid download offset')
    const cached = downloadInfoCache.get(downloadTargetKey(target))
    const knownBytes = expectedBytes ?? (cached?.modifiedAt === modifiedAt ? cached.bytes : undefined)
    if (knownBytes !== undefined && offset > knownBytes) throw Error('Invalid download offset')
    const chunk = await call('download', target, 'copy-read', { path: target.path, offset, length: CHUNK })
    if (chunk.modifiedAt !== undefined && chunk.modifiedAt !== modifiedAt) {
      throw Error('File changed during download; retry')
    }
    const totalBytes =
      chunk.totalBytes ??
      knownBytes ??
      (typeof chunk.bytes === 'number' && chunk.bytes < CHUNK ? offset + chunk.bytes : undefined)
    return { ...chunk, ...(totalBytes !== undefined ? { totalBytes } : {}), modifiedAt }
  }
  const info = await downloadInfo(target)
  if (modifiedAt !== undefined && info.modifiedAt !== modifiedAt) throw Error('File changed during download; retry')
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > info.bytes) throw Error('Invalid download offset')
  return {
    ...(await call('download', target, 'copy-read', { path: target.path, offset, length: CHUNK })),
    totalBytes: info.bytes,
    modifiedAt: info.modifiedAt,
  }
}

function assertValidDownloadDestination(destination: string, overwrite: boolean): void {
  if (!path.isAbsolute(destination) || destination.includes('\0')) {
    throw Error('Choose an absolute Core-host download path')
  }
  const existing = safeLstat(destination)
  if (existing?.isSymbolicLink()) {
    throw Error('Refusing to overwrite symbolic link')
  }
  if (existing && !overwrite) {
    throw Error('Download destination already exists')
  }
  if (existing && !existing.isFile()) {
    throw Error('Download destination must be a regular file')
  }
}

/** A desktop/CLI download streams to a local staging file, never a giant renderer Blob. */
export async function saveDownload(target: FileEndpoint, destination: string, overwrite = false) {
  assertValidDownloadDestination(destination, overwrite)
  const info = await downloadInfo(target)
  const stage = path.join(path.dirname(destination), '.agents-download-' + randomUUID())
  const fd = openNoFollowWrite(stage, { mode: 0o600, exclusive: true })
  let fdClosed = false
  let offset = 0
  try {
    while (offset < info.bytes) {
      const chunk = await downloadChunk(target, offset, info.modifiedAt, info.bytes)
      const data = Buffer.from(chunk.data, 'base64')
      if (!data.length) throw Error('File ended before its advertised size')
      let done = 0
      while (done < data.length) done += fs.writeSync(fd, data, done, data.length - done, offset + done)
      offset += data.length
    }
    const after = await downloadInfo(target)
    if (
      after.modifiedAt !== info.modifiedAt ||
      after.bytes !== info.bytes ||
      (info.version && after.version !== info.version)
    ) {
      throw Error('File changed during download; retry')
    }
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fdClosed = true
    assertValidDownloadDestination(destination, overwrite)
    if (overwrite) {
      fs.renameSync(stage, destination)
    } else {
      fs.linkSync(stage, destination)
      fs.unlinkSync(stage)
    }
    return { path: destination, bytes: offset, saved: true }
  } catch (error) {
    if (!fdClosed) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
    fs.rmSync(stage, { force: true })
    throw error
  }
}

export async function closeUploads() {
  for (const value of uploads.values()) {
    try {
      await call(value.id, value.target, 'copy-remove', { path: value.stage })
      closeRemote(uploadRemoteKey(value.id, value.target))
    } catch {
      /* ignore */
    }
  }
  uploads.clear()
  reservations.clear()
}
