import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path'
import type { NativeImage } from 'electron'
import type {
  NativeImageDragEndEvent,
  NativeImageDragPrepareRequest,
  NativeImageDragPrepareResult,
  NativeImageDragRequest,
} from '../shared/native-drag'
import type { FileLocation } from '../shared/transfers'
import { workspacePath } from './files'
import type { FileEndpoint } from './transfers'

export type DetectedImageFormat = {
  mime: string
  ext: string
  animated?: boolean
  transcodeForCompat?: boolean
}

export type DragIconFactory = {
  createFromBuffer: (buffer: Buffer, options?: { width?: number; height?: number; scaleFactor?: number }) => NativeImage
  createFromPath: (path: string) => NativeImage
  createFromBitmap: (buffer: Buffer, options: { width: number; height: number; scaleFactor?: number }) => NativeImage
}

export type NativeFileDragDeps = {
  cacheRoot: string
  pid?: number
  resolveEndpoint: (location: FileLocation) => FileEndpoint
  readEndpointBytes?: (endpoint: FileEndpoint, maxBytes: number) => Promise<Buffer>
  iconFactory: DragIconFactory
  maxFileBytes?: number
  maxCompatPngBytes?: number
  maxCacheFiles?: number
  maxCacheBytes?: number
  staleDirTtlMs?: number
  now?: () => number
  onDragStarted?: (info: { file: string; filename: string; mimeType: string; bytes: number; iconSize: { width: number; height: number } }) => void
}

const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024
const DEFAULT_MAX_COMPAT_PNG_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_ICON_BYTES = 512 * 1024
const DEFAULT_MAX_CACHE_FILES = 64
const DEFAULT_MAX_CACHE_BYTES = 160 * 1024 * 1024
const DEFAULT_STALE_DIR_TTL_MS = 30 * 60 * 1000
const PROTECT_RECENT_MS = 60 * 1000
const MAX_TOKENS = 48
const MAX_ICON_CACHE = 32
const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+)(?:;[a-z0-9.=_-]+)*;base64,([A-Za-z0-9+/=\s]+)$/i

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff])

/** Detect real image format via file header magic bytes (never trusting filename extensions alone). */
export function detectImageFormat(bytes: Buffer): DetectedImageFormat | null {
  if (bytes.length < 4) return null
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIG)) {
    return { mime: 'image/png', ext: '.png' }
  }
  if (bytes.subarray(0, 3).equals(JPEG_SIG)) {
    return { mime: 'image/jpeg', ext: '.jpg' }
  }
  if (bytes.length >= 6) {
    const head6 = bytes.subarray(0, 6).toString('ascii')
    if (head6 === 'GIF87a' || head6 === 'GIF89a') {
      return { mime: 'image/gif', ext: '.gif', animated: true }
    }
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    // Walk actual RIFF sub-chunks (avoids false positives on EXIF/XMP text like "ANIMATION").
    let animated = false
    let pos = 12
    const limit = Math.min(bytes.length, 4096)
    while (pos + 8 <= limit) {
      const fourcc = bytes.subarray(pos, pos + 4).toString('ascii')
      const chunkLen = bytes.readUInt32LE(pos + 4)
      const dataStart = pos + 8
      if (fourcc === 'ANIM') {
        animated = true
        break
      }
      if (fourcc === 'VP8X' && dataStart < bytes.length && (bytes[dataStart] & 0x02) !== 0) {
        animated = true
        break
      }
      const step = 8 + chunkLen + (chunkLen & 1)
      if (step <= 8 || pos + step > limit) break
      pos += step
    }
    return { mime: 'image/webp', ext: '.webp', animated, transcodeForCompat: !animated }
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mime: 'image/bmp', ext: '.bmp' }
  }
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  ) {
    return { mime: 'image/tiff', ext: '.tiff' }
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii')
    if (brand === 'avif') return { mime: 'image/avif', ext: '.avif', animated: false, transcodeForCompat: true }
    if (brand === 'avis') return { mime: 'image/avif', ext: '.avif', animated: true, transcodeForCompat: false }
  }
  const probe = bytes.subarray(0, Math.min(bytes.length, 512)).toString('utf8').trimStart()
  if (/^(?:<\?xml[\s\S]{0,160}\?>\s*)?(?:<!doctype\s+svg[^>]*>\s*)?<svg[\s>]/i.test(probe)) {
    return { mime: 'image/svg+xml', ext: '.svg', transcodeForCompat: true }
  }
  return null
}

/** Produce a clean, cross-app compatible filename (NFC, no unsafe chars, magic-byte-verified extension). */
export function sanitizeDragFilename(rawName: string | undefined, ext: string): string {
  const normalizedExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`
  const leaf = typeof rawName === 'string' ? basename(rawName.replace(/\\/g, '/').trim()) : ''
  const nfc = leaf.normalize('NFC')
  const rawExt = extname(nfc).toLowerCase()
  // Strip known or mismatched extension from stem before appending the verified extension.
  const hasKnownExt = /^\.(png|jpe?g|gif|webp|bmp|tiff?|avif|svg|heic|heif|ico|tmp|bin|dat|blob|octet)$/i.test(rawExt)
  const rawStem = hasKnownExt ? nfc.slice(0, -rawExt.length) : nfc
  const cleanedStem = rawStem
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*#%;]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\-_\s]+/, '')
    .replace(/[.\s]+$/, '')
  const chars = Array.from(cleanedStem)
  const truncated = (chars.length > 96 ? chars.slice(0, 96).join('') : cleanedStem).replace(/[.\s]+$/, '')
  const stem = truncated || 'image'
  const finalExt = normalizedExt === '.jpg' && rawExt === '.jpeg' ? '.jpeg' : normalizedExt
  return `${stem}${finalExt}`
}

function decodeBase64DataUrl(dataUrl: unknown, maxBytes: number): Buffer | null {
  if (typeof dataUrl !== 'string' || dataUrl.length < 24) return null
  // Base64 expands bytes by ~4/3; reject huge strings before allocation.
  if (dataUrl.length > Math.ceil(maxBytes * 1.4) + 128) return null
  const match = DATA_URL_RE.exec(dataUrl)
  if (!match) return null
  const bytes = Buffer.from(match[2], 'base64')
  if (!bytes.length || bytes.length > maxBytes) return null
  return bytes
}

function readHeaderBytes(filePath: string, maxLen = 4096): Buffer {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxLen)
    const n = readSync(fd, buf, 0, maxLen, 0)
    return buf.subarray(0, n)
  } finally {
    closeSync(fd)
  }
}

function cloneOrCopyFileSync(sourcePath: string, destPath: string): void {
  const tmpPath = `${destPath}.tmp-${randomUUID().slice(0, 8)}`
  try {
    try {
      // Zero-extra-space copy-on-write clone on APFS (macOS) / Btrfs / XFS.
      copyFileSync(sourcePath, tmpPath, fsConstants.COPYFILE_FICLONE)
    } catch {
      copyFileSync(sourcePath, tmpPath)
    }
    chmodSync(tmpPath, 0o644)
    renameSync(tmpPath, destPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup errors
    }
    throw err
  }
}

function writeFileAtomicSync(destPath: string, bytes: Buffer): void {
  const tmpPath = `${destPath}.tmp-${randomUUID().slice(0, 8)}`
  try {
    writeFileSync(tmpPath, bytes, { mode: 0o644 })
    chmodSync(tmpPath, 0o644)
    renameSync(tmpPath, destPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup errors
    }
    throw err
  }
}

function buildFallbackIcon(factory: DragIconFactory): NativeImage {
  // 48x48 @2x (24x24 pt) crisp light-tinted framed tile so icon.isEmpty() is never true on macOS.
  const size = 48
  const buf = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4
      const border = x < 2 || y < 2 || x >= size - 2 || y >= size - 2
      const inner = x >= 8 && y >= 10 && x < size - 8 && y < size - 10
      // BGRA layout for Electron NativeImage.createFromBitmap
      if (border) {
        buf[idx] = 0xb8
        buf[idx + 1] = 0xa8
        buf[idx + 2] = 0x9c
        buf[idx + 3] = 0xee
      } else if (inner) {
        buf[idx] = 0xde
        buf[idx + 1] = 0xe6
        buf[idx + 2] = 0xee
        buf[idx + 3] = 0xf2
      } else {
        buf[idx] = 0xf4
        buf[idx + 1] = 0xf6
        buf[idx + 2] = 0xf8
        buf[idx + 3] = 0xf6
      }
    }
  }
  return factory.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 })
}

function assertNoSymlinkSegments(root: string, absFile: string): void {
  const rel = relative(root, absFile)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('File path outside workspace root')
  }
  let cursor = root
  for (const part of rel.split(sep)) {
    if (!part || part === '.') continue
    cursor = join(cursor, part)
    if (lstatSync(cursor).isSymbolicLink()) {
      throw new Error('Only regular image files can be dragged')
    }
  }
}

function isThenable(value: unknown): value is Promise<unknown> {
  return Boolean(value && (typeof value === 'object' || typeof value === 'function') && typeof (value as Promise<unknown>).then === 'function')
}

function stageableLocalPath(endpoint: FileEndpoint): string | null {
  if (endpoint.remote || !endpoint.root || !isAbsolute(endpoint.root)) return null
  const absPath = workspacePath(endpoint.root, endpoint.path)
  if (!existsSync(absPath)) return null
  assertNoSymlinkSegments(endpoint.root, absPath)
  const st = lstatSync(absPath)
  if (st.isSymbolicLink() || !st.isFile()) return null
  return absPath
}

function isAllowedLocation(location: unknown): location is FileLocation {
  if (!location || typeof location !== 'object' || Array.isArray(location)) return false
  const candidate = location as FileLocation
  // Never allow renderer to request arbitrary host filesystem paths via local:true.
  if (candidate.local) return false
  if (typeof candidate.path !== 'string' || !candidate.path.trim()) return false
  return Boolean(
    candidate.group ||
      candidate.employee ||
      candidate.channel ||
      candidate.worker ||
      candidate.conversation ||
      candidate.shared ||
      candidate.asset,
  )
}

type StagedEntry = {
  file: string
  dir: string
  filename: string
  mimeType: string
  bytes: number
  touchedAt: number
}

export function createNativeFileDragManager(deps: NativeFileDragDeps) {
  const maxFileBytes = deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxCompatPngBytes = deps.maxCompatPngBytes ?? DEFAULT_MAX_COMPAT_PNG_BYTES
  const maxCacheFiles = deps.maxCacheFiles ?? DEFAULT_MAX_CACHE_FILES
  const maxCacheBytes = deps.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES
  const staleDirTtlMs = deps.staleDirTtlMs ?? DEFAULT_STALE_DIR_TTL_MS
  const now = deps.now ?? (() => Date.now())
  const pid = deps.pid ?? process.pid

  const entries = new Map<string, StagedEntry>()
  const tokens = new Map<string, string>()
  const iconCache = new Map<string, NativeImage>()
  let fallbackIcon: NativeImage | undefined
  let sessionDir: string | undefined
  let sweptStale = false

  function ensureSessionDir(): string {
    if (sessionDir && existsSync(sessionDir)) return sessionDir
    mkdirSync(deps.cacheRoot, { recursive: true, mode: 0o755 })
    const canonicalRoot = realpathSync(deps.cacheRoot)
    if (!sweptStale) {
      sweptStale = true
      sweepStaleSessionDirs(canonicalRoot)
    }
    const dir = join(canonicalRoot, `p-${pid}`)
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    try {
      chmodSync(dir, 0o755)
    } catch {
      // ignore chmod failures on restricted filesystems
    }
    sessionDir = realpathSync(dir)
    return sessionDir
  }

  function sweepStaleSessionDirs(root: string): void {
    const cutoff = now() - staleDirTtlMs
    try {
      for (const name of readdirSync(root)) {
        if (!/^p-\d+$/.test(name) || name === `p-${pid}`) continue
        const full = join(root, name)
        try {
          const st = lstatSync(full)
          if (st.isDirectory() && !st.isSymbolicLink() && st.mtimeMs < cutoff) {
            rmSync(full, { recursive: true, force: true })
          }
        } catch {
          // ignore per-dir errors
        }
      }
    } catch {
      // ignore sweep errors
    }
  }

  function pruneCache(protectedKey?: string): void {
    let totalBytes = 0
    for (const item of entries.values()) totalBytes += item.bytes
    if (entries.size <= maxCacheFiles && totalBytes <= maxCacheBytes) return
    const ordered = [...entries.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt)
    const ts = now()
    for (const [key, item] of ordered) {
      if (entries.size <= maxCacheFiles && totalBytes <= maxCacheBytes) break
      if (key === protectedKey) continue
      // Protect recently started drags so target apps finishing an async drop read never lose the file,
      // while still strictly bounding burst memory/disk usage at 2x cache thresholds.
      if (
        ts - item.touchedAt < PROTECT_RECENT_MS &&
        entries.size < maxCacheFiles * 2 &&
        totalBytes < maxCacheBytes * 2
      ) {
        continue
      }
      entries.delete(key)
      iconCache.delete(item.file)
      totalBytes -= item.bytes
      for (const [tok, targetKey] of tokens) {
        if (targetKey === key) tokens.delete(tok)
      }
      try {
        rmSync(item.dir, { recursive: true, force: true })
      } catch {
        // ignore cleanup error
      }
    }
  }

  function touchEntry(key: string): StagedEntry | null {
    const existing = entries.get(key)
    if (!existing) return null
    try {
      const st = lstatSync(existing.file)
      if (!st.isFile() || st.isSymbolicLink()) {
        entries.delete(key)
        return null
      }
      existing.touchedAt = now()
      return existing
    } catch {
      entries.delete(key)
      return null
    }
  }

  function rememberToken(key: string): string {
    const token = randomUUID()
    tokens.set(token, key)
    while (tokens.size > MAX_TOKENS) {
      const oldest = tokens.keys().next().value
      if (!oldest) break
      tokens.delete(oldest)
    }
    return token
  }

  function stageBytes(bytes: Buffer, rawName: string | undefined, compatiblePngDataUrl?: string): { key: string; entry: StagedEntry } {
    if (!bytes.length || bytes.length > maxFileBytes) {
      throw new Error('Image exceeds maximum drag size')
    }
    const detected = detectImageFormat(bytes)
    if (!detected) {
      throw new Error('Unsupported image format')
    }
    let finalBytes = bytes
    let finalMime = detected.mime
    let finalExt = detected.ext

    // Convert static WebP / AVIF / SVG to lossless PNG when caller supplied one,
    // ensuring QQ / WeChat / Keynote / PowerPoint accept them as native inline images.
    if (detected.transcodeForCompat && compatiblePngDataUrl) {
      const compatBytes = decodeBase64DataUrl(compatiblePngDataUrl, maxCompatPngBytes)
      if (compatBytes) {
        const compatFmt = detectImageFormat(compatBytes)
        if (compatFmt?.mime === 'image/png') {
          finalBytes = compatBytes
          finalMime = 'image/png'
          finalExt = '.png'
        }
      }
    }

    const filename = sanitizeDragFilename(rawName, finalExt)
    const digest = createHash('sha256').update(finalBytes).update('\0').update(filename).digest('hex').slice(0, 16)
    const key = `bytes:${digest}`
    const hit = touchEntry(key)
    if (hit) return { key, entry: hit }

    const dir = join(ensureSessionDir(), digest)
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    const dest = join(dir, filename)
    writeFileAtomicSync(dest, finalBytes)
    const realDest = realpathSync(dest)
    const entry: StagedEntry = {
      file: realDest,
      dir: realpathSync(dir),
      filename,
      mimeType: finalMime,
      bytes: finalBytes.length,
      touchedAt: now(),
    }
    entries.set(key, entry)
    pruneCache(key)
    return { key, entry }
  }

  function stageLocalFileSync(
    endpoint: FileEndpoint,
    rawName: string | undefined,
    compatiblePngDataUrl?: string,
  ): { key: string; entry: StagedEntry } {
    const absPath = workspacePath(endpoint.root, endpoint.path)
    assertNoSymlinkSegments(endpoint.root, absPath)
    const st = lstatSync(absPath)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('Only regular image files can be dragged')
    }
    if (st.size <= 0 || st.size > maxFileBytes) {
      throw new Error('Image exceeds maximum drag size')
    }
    const header = readHeaderBytes(absPath, 4096)
    const detected = detectImageFormat(header)
    if (!detected) {
      throw new Error('Unsupported image format')
    }
    const preferredName = rawName || endpoint.name || basename(absPath)
    if (detected.transcodeForCompat && compatiblePngDataUrl) {
      const compatBytes = decodeBase64DataUrl(compatiblePngDataUrl, maxCompatPngBytes)
      if (compatBytes && detectImageFormat(compatBytes)?.mime === 'image/png') {
        return stageBytes(compatBytes, preferredName)
      }
    }
    const filename = sanitizeDragFilename(preferredName, detected.ext)
    const realSrc = realpathSync(absPath)
    const digest = createHash('sha256')
      .update(`${realSrc}\0${st.size}\0${st.mtimeMs}\0${filename}`)
      .digest('hex')
      .slice(0, 16)
    const key = `file:${digest}`
    const hit = touchEntry(key)
    if (hit) return { key, entry: hit }

    const dir = join(ensureSessionDir(), digest)
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    const dest = join(dir, filename)
    cloneOrCopyFileSync(realSrc, dest)
    const realDest = realpathSync(dest)
    const entry: StagedEntry = {
      file: realDest,
      dir: realpathSync(dir),
      filename,
      mimeType: detected.mime,
      bytes: st.size,
      touchedAt: now(),
    }
    entries.set(key, entry)
    pruneCache(key)
    return { key, entry }
  }

  function resolveAndStageSync(req: NativeImageDragRequest): StagedEntry {
    if (typeof req.token === 'string' && req.token) {
      const key = tokens.get(req.token)
      if (key) {
        const hit = touchEntry(key)
        if (hit) return hit
      }
    }

    if (isAllowedLocation(req.location)) {
      try {
        const endpoint = deps.resolveEndpoint(req.location)
        if (!endpoint.remote && isAbsolute(endpoint.root)) {
          const validation = endpoint.validate?.('copy-info', { path: endpoint.path })
          if (isThenable(validation)) {
            validation.catch(() => {})
          } else if (stageableLocalPath(endpoint)) {
            return stageLocalFileSync(endpoint, req.name, req.compatiblePngDataUrl).entry
          }
        }
      } catch {
        // Fall through to inline dataUrl if endpoint needs async resolution or is virtual/remote.
      }
    }

    if (req.dataUrl) {
      const bytes = decodeBase64DataUrl(req.dataUrl, maxFileBytes)
      if (bytes) {
        return stageBytes(bytes, req.name, req.compatiblePngDataUrl).entry
      }
    }

    if (req.compatiblePngDataUrl) {
      const bytes = decodeBase64DataUrl(req.compatiblePngDataUrl, maxCompatPngBytes)
      if (bytes) {
        return stageBytes(bytes, req.name).entry
      }
    }

    throw new Error('Image is not ready for native drag')
  }

  async function prepare(req: NativeImageDragPrepareRequest): Promise<NativeImageDragPrepareResult> {
    try {
      if (!req || typeof req !== 'object') return { ok: false, error: 'Invalid drag request' }
      if (isAllowedLocation(req.location)) {
        try {
          const endpoint = deps.resolveEndpoint(req.location)
          if (endpoint.validate) {
            await endpoint.validate('copy-info', { path: endpoint.path })
          }
          if (stageableLocalPath(endpoint)) {
            const { key, entry } = stageLocalFileSync(endpoint, req.name, req.compatiblePngDataUrl)
            return {
              ok: true,
              token: rememberToken(key),
              filename: entry.filename,
              mimeType: entry.mimeType,
              bytes: entry.bytes,
            }
          }
          if (deps.readEndpointBytes && (endpoint.read || !endpoint.remote)) {
            const raw = await deps.readEndpointBytes(endpoint, maxFileBytes)
            const { key, entry } = stageBytes(raw, req.name || endpoint.name || basename(endpoint.path), req.compatiblePngDataUrl)
            return {
              ok: true,
              token: rememberToken(key),
              filename: entry.filename,
              mimeType: entry.mimeType,
              bytes: entry.bytes,
            }
          }
        } catch {
          // Fall through to caller-supplied dataUrl if remote/unavailable.
        }
      }

      if (req.dataUrl) {
        const bytes = decodeBase64DataUrl(req.dataUrl, maxFileBytes)
        if (bytes) {
          const { key, entry } = stageBytes(bytes, req.name, req.compatiblePngDataUrl)
          return {
            ok: true,
            token: rememberToken(key),
            filename: entry.filename,
            mimeType: entry.mimeType,
            bytes: entry.bytes,
          }
        }
      }

      if (req.compatiblePngDataUrl) {
        const bytes = decodeBase64DataUrl(req.compatiblePngDataUrl, maxCompatPngBytes)
        if (bytes) {
          const { key, entry } = stageBytes(bytes, req.name)
          return {
            ok: true,
            token: rememberToken(key),
            filename: entry.filename,
            mimeType: entry.mimeType,
            bytes: entry.bytes,
          }
        }
      }

      return { ok: false, error: 'No valid image source available' }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  function buildDragIcon(stagedFile: string, iconDataUrl?: string): NativeImage {
    if (iconDataUrl) {
      const iconBytes = decodeBase64DataUrl(iconDataUrl, DEFAULT_MAX_ICON_BYTES)
      if (iconBytes) {
        const fmt = detectImageFormat(iconBytes)
        if (fmt && (fmt.mime === 'image/png' || fmt.mime === 'image/jpeg')) {
          try {
            const img = deps.iconFactory.createFromBuffer(iconBytes, { scaleFactor: 2 })
            if (!img.isEmpty()) {
              const sz = img.getSize()
              if (sz.width > 0 && sz.height > 0) {
                const maxPt = 112
                if (sz.width > maxPt || sz.height > maxPt) {
                  const resized =
                    sz.width >= sz.height
                      ? img.resize({ width: maxPt, quality: 'good' })
                      : img.resize({ height: maxPt, quality: 'good' })
                  if (!resized.isEmpty()) return resized
                } else {
                  return img
                }
              }
            }
          } catch {
            // Fall through to disk/fallback icon.
          }
        }
      }
    }

    const cached = iconCache.get(stagedFile)
    if (cached && !cached.isEmpty()) return cached

    try {
      const raw = deps.iconFactory.createFromPath(stagedFile)
      if (!raw.isEmpty()) {
        const sz = raw.getSize()
        const maxPt = 96
        const resized =
          sz.width > maxPt || sz.height > maxPt
            ? sz.width >= sz.height
              ? raw.resize({ width: maxPt, quality: 'good' })
              : raw.resize({ height: maxPt, quality: 'good' })
            : raw
        if (!resized.isEmpty()) {
          iconCache.set(stagedFile, resized)
          while (iconCache.size > MAX_ICON_CACHE) {
            const oldest = iconCache.keys().next().value
            if (!oldest) break
            iconCache.delete(oldest)
          }
          return resized
        }
      }
    } catch {
      // Electron NativeImage does not decode WebP/GIF/AVIF/SVG — use guaranteed non-empty fallback.
    }

    if (!fallbackIcon || fallbackIcon.isEmpty()) {
      fallbackIcon = buildFallbackIcon(deps.iconFactory)
    }
    return fallbackIcon
  }

  function start(
    sender: { startDrag: (item: { file: string; icon: NativeImage }) => void },
    req: NativeImageDragRequest,
  ): NativeImageDragEndEvent {
    try {
      if (!req || typeof req !== 'object') {
        return { ok: false, error: 'Invalid drag request' }
      }
      const entry = resolveAndStageSync(req)
      const icon = buildDragIcon(entry.file, req.iconDataUrl)
      if (icon.isEmpty()) {
        return { ok: false, error: 'Drag preview icon is empty' }
      }
      // Double-check file is readable right before handing canonical path to macOS AppKit / OS drag manager.
      const st = statSync(entry.file)
      if (!st.isFile() || st.size <= 0) {
        return { ok: false, error: 'Staged drag image missing' }
      }
      deps.onDragStarted?.({
        file: entry.file,
        filename: entry.filename,
        mimeType: entry.mimeType,
        bytes: entry.bytes,
        iconSize: icon.getSize(),
      })
      sender.startDrag({ file: entry.file, icon })
      return { ok: true, filename: entry.filename, mimeType: entry.mimeType }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  function dispose(): void {
    entries.clear()
    tokens.clear()
    iconCache.clear()
    if (sessionDir) {
      try {
        rmSync(sessionDir, { recursive: true, force: true })
      } catch {
        // ignore cleanup error
      }
      sessionDir = undefined
    }
  }

  return {
    prepare,
    start,
    dispose,
    resolveAndStageSync,
    buildDragIcon,
    getSessionDir: () => sessionDir,
    getCacheSize: () => entries.size,
  }
}
