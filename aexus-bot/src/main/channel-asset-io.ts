import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ChannelStorage } from '../shared/channels'
import type { RemoteTarget } from '../shared/remote'
import { channelRemoteOp } from './channel-storage-pool'
import { cloudHostTarget } from './cloud-hosts'
import { isInside, safeLstat } from './fs/path-guard'

export const CHANNEL_MANAGED_DIR = '.aexus-channel'
const SMALL_PUT_LIMIT = 15 * 1024 * 1024
const CHUNK_SIZE = 256 * 1024

const fail = (message: string, code = 'INVALID_CHANNEL_STORAGE', status = 400) =>
  Object.assign(new Error(message), { code, status })

export function mimeExtension(mimeType?: string): string {
  switch (mimeType) {
    case 'image/png':
      return 'png'
    case 'image/jpeg':
      return 'jpg'
    case 'image/webp':
      return 'webp'
    case 'image/gif':
      return 'gif'
    default:
      return 'bin'
  }
}

export function extMimeType(filePath: string, fallback = 'application/octet-stream'): string {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.pdf') return 'application/pdf'
  if (ext === '.mp4') return 'video/mp4'
  if (ext === '.webm') return 'video/webm'
  if (ext === '.mp3') return 'audio/mpeg'
  if (ext === '.ogg') return 'audio/ogg'
  if (ext === '.m4a') return 'audio/mp4'
  return fallback
}

export function sha256Buffer(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export function sha256FileSync(filePath: string): { bytes: number; sha256: string } {
  const fd = fs.openSync(filePath, 'r')
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(256 * 1024)
  let bytes = 0
  try {
    for (;;) {
      const read = fs.readSync(fd, buf, 0, buf.length, null)
      if (!read) break
      bytes += read
      hash.update(buf.subarray(0, read))
    }
  } finally {
    fs.closeSync(fd)
  }
  return { bytes, sha256: hash.digest('hex') }
}

export function channelMediaRelPath(mediaId: string, sha256: string, ext: string): string {
  const bucket = /^[a-f0-9]{2}/i.test(sha256) ? sha256.slice(0, 2).toLowerCase() : '00'
  const safeId = mediaId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '') || 'bin'
  return `${CHANNEL_MANAGED_DIR}/media/${bucket}/${safeId}.${safeExt}`
}

export function channelAvatarRelPath(kind: 'channel' | 'source', id: string, ext: string): string {
  const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '') || 'bin'
  if (kind === 'channel') return `${CHANNEL_MANAGED_DIR}/avatars/channel.${safeExt}`
  const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_')
  return `${CHANNEL_MANAGED_DIR}/avatars/sources/${safeId}.${safeExt}`
}

export function normalizeRelPath(relPath: string): string {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!clean || clean === '.' || clean === '..') throw fail('Invalid channel asset relative path')
  const parts = clean.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..' || /[\0\r\n]/.test(p))) {
    throw fail('Invalid channel asset relative path')
  }
  return parts.join('/')
}

export function channelRemoteTarget(storage: ChannelStorage | undefined): RemoteTarget | undefined {
  if (!storage || storage.kind !== 'remote' || !storage.hostId) return undefined
  return cloudHostTarget(storage.hostId, storage.directory)
}

function resolveLocalRel(rootDir: string, relPath: string): string {
  const clean = normalizeRelPath(relPath)
  const root = path.resolve(rootDir)
  const full = path.resolve(root, clean)
  if (!isInside(root, full)) throw fail('Channel asset path escapes storage root', 'INVALID_PATH', 403)
  return full
}

function ensureNoLocalSymlinks(rootDir: string, relPath: string): void {
  const clean = normalizeRelPath(relPath)
  let current = path.resolve(rootDir)
  if (safeLstat(current)?.isSymbolicLink()) {
    throw fail('Refusing symbolic link inside channel storage', 'SYMLINK_FORBIDDEN', 403)
  }
  for (const part of clean.split('/')) {
    current = path.join(current, part)
    if (safeLstat(current)?.isSymbolicLink()) {
      throw fail('Refusing symbolic link inside channel storage', 'SYMLINK_FORBIDDEN', 403)
    }
  }
}

export function putChannelAssetBytesLocalSync(
  storage: ChannelStorage,
  relPath: string,
  data: Buffer,
  expectedSha256?: string,
): { bytes: number; sha256: string } {
  if (storage.kind !== 'local') throw fail('Cannot synchronously write to remote channel storage')
  const sha256 = sha256Buffer(data)
  if (expectedSha256 && sha256 !== expectedSha256) throw fail('Channel asset checksum mismatch', 'CHECKSUM_MISMATCH', 409)
  const full = resolveLocalRel(storage.directory, relPath)
  ensureNoLocalSymlinks(storage.directory, relPath)
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 })
  const tmp = `${full}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 })
    fs.renameSync(tmp, full)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
  return { bytes: data.length, sha256 }
}

export async function putChannelAssetBytes(
  storage: ChannelStorage,
  relPath: string,
  data: Buffer,
  expectedSha256?: string,
): Promise<{ bytes: number; sha256: string }> {
  const clean = normalizeRelPath(relPath)
  const sha256 = sha256Buffer(data)
  if (expectedSha256 && sha256 !== expectedSha256) throw fail('Channel asset checksum mismatch', 'CHECKSUM_MISMATCH', 409)
  if (storage.kind === 'local') {
    return putChannelAssetBytesLocalSync(storage, clean, data, sha256)
  }
  const target = channelRemoteTarget(storage)
  if (!target || !storage.hostId) throw fail('Remote channel storage missing cloud host')
  if (data.length <= SMALL_PUT_LIMIT) {
    await channelRemoteOp(storage.hostId, target, 'channel-asset-put', {
      path: clean,
      data: data.toString('base64'),
      sha256,
    })
    return { bytes: data.length, sha256 }
  }
  const stageRel = `.agents-transfer-${randomUUID()}`
  try {
    for (let offset = 0; offset < data.length; offset += CHUNK_SIZE) {
      const slice = data.subarray(offset, Math.min(data.length, offset + CHUNK_SIZE))
      await channelRemoteOp(storage.hostId, target, 'copy-write', {
        path: stageRel,
        offset,
        data: slice.toString('base64'),
        allowManagedChannel: true,
      })
    }
    const dirPart = path.posix.dirname(clean)
    if (dirPart && dirPart !== '.') {
      await channelRemoteOp(storage.hostId, target, 'mkdir-parents', {
        path: dirPart,
        allowManagedChannel: true,
      })
    }
    await channelRemoteOp(storage.hostId, target, 'copy-replace', {
      path: stageRel,
      to: clean,
      allowManagedChannel: true,
      force: true,
    })
    return { bytes: data.length, sha256 }
  } catch (error) {
    await channelRemoteOp(storage.hostId, target, 'copy-remove', {
      path: stageRel,
      allowManagedChannel: true,
    }).catch(() => {})
    throw error
  }
}

export function readChannelAssetBytesLocalSync(
  storage: ChannelStorage,
  relPath: string,
  mimeType?: string,
): { data: Buffer; mimeType: string } {
  if (storage.kind !== 'local') throw fail('Cannot synchronously read remote channel storage')
  const full = resolveLocalRel(storage.directory, relPath)
  ensureNoLocalSymlinks(storage.directory, relPath)
  if (!fs.existsSync(full)) throw fail('Channel asset file not found', 'ASSET_NOT_FOUND', 404)
  const data = fs.readFileSync(full)
  return { data, mimeType: mimeType || extMimeType(full) }
}

export async function readChannelAssetBytes(
  storage: ChannelStorage,
  relPath: string,
  opts?: { maxEdge?: number; mimeType?: string; sha256?: string },
): Promise<{ data: Buffer; mimeType: string }> {
  const clean = normalizeRelPath(relPath)
  if (storage.kind === 'local') {
    return readChannelAssetBytesLocalSync(storage, clean, opts?.mimeType)
  }
  const target = channelRemoteTarget(storage)
  if (!target || !storage.hostId) throw fail('Remote channel storage missing cloud host')
  const res = await channelRemoteOp<{ data: string; mimeType?: string }>(storage.hostId, target, 'channel-asset-read', {
    path: clean,
    ...(opts?.maxEdge ? { maxEdge: opts.maxEdge } : {}),
    ...(opts?.mimeType ? { mimeType: opts.mimeType } : {}),
    ...(opts?.sha256 ? { sha256: opts.sha256 } : {}),
  })
  return {
    data: Buffer.from(res.data, 'base64'),
    mimeType: res.mimeType || opts?.mimeType || extMimeType(clean),
  }
}

export async function deleteChannelAssetRelPaths(
  storage: ChannelStorage,
  relPaths: string[],
  opts?: { removeEmptyRoot?: boolean },
): Promise<{ removed: number; reclaimedBytes: number }> {
  const unique = [...new Set(relPaths.map((p) => normalizeRelPath(p)))]
  if (!unique.length && !opts?.removeEmptyRoot) return { removed: 0, reclaimedBytes: 0 }
  if (storage.kind === 'local') {
    let removed = 0
    let reclaimedBytes = 0
    for (const rel of unique) {
      try {
        const full = resolveLocalRel(storage.directory, rel)
        ensureNoLocalSymlinks(storage.directory, rel)
        const st = safeLstat(full)
        if (!st || st.isSymbolicLink() || st.isDirectory()) continue
        reclaimedBytes += st.size
        fs.rmSync(full, { force: true })
        removed += 1
      } catch {
        /* ignore */
      }
    }
    return { removed, reclaimedBytes }
  }
  const target = channelRemoteTarget(storage)
  if (!target || !storage.hostId) return { removed: 0, reclaimedBytes: 0 }
  let removed = 0
  let reclaimedBytes = 0
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += 500) chunks.push(unique.slice(i, i + 500))
  if (!chunks.length) chunks.push([])
  for (let idx = 0; idx < chunks.length; idx++) {
    const isLast = idx === chunks.length - 1
    const res = await channelRemoteOp<{ removed?: number; reclaimedBytes?: number }>(
      storage.hostId,
      target,
      'channel-delete-files',
      { paths: chunks[idx], ...(isLast && opts?.removeEmptyRoot ? { removeEmptyRoot: true } : {}) },
    )
    removed += Number(res?.removed ?? 0)
    reclaimedBytes += Number(res?.reclaimedBytes ?? 0)
  }
  return { removed, reclaimedBytes }
}
