import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_APP_HOME } from '../../shared/core-paths'
import type { BotTransportUploadSource } from './transport'

export function inferMimeFromFilename(name?: string): string | undefined {
  if (!name) return undefined
  const ext = name.split('.').at(-1)?.toLowerCase()
  switch (ext) {
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'bmp':
      return 'image/bmp'
    case 'avif':
      return 'image/avif'
    case 'svg':
      return 'image/svg+xml'
    case 'pdf':
      return 'application/pdf'
    default:
      return undefined
  }
}

export function detectImageMimeFromBytes(bytes: Buffer): string | undefined {
  if (!bytes || bytes.length < 4) return undefined
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii')
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
  }
  return undefined
}

export function normalizeMimeType(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const clean = raw.split(';')[0]?.trim().toLowerCase()
  return clean || undefined
}

export function defaultImageName(mimeType?: string): string {
  switch (normalizeMimeType(mimeType)) {
    case 'image/jpeg':
      return 'image.jpg'
    case 'image/webp':
      return 'image.webp'
    case 'image/gif':
      return 'image.gif'
    case 'image/avif':
      return 'image.avif'
    default:
      return 'image.png'
  }
}

export async function readUploadBuffer(
  source: BotTransportUploadSource,
  opts: { maxBytes?: number; maxBytesError?: string; chunkSize?: number } = {},
): Promise<Buffer> {
  if (opts.maxBytes !== undefined && source.bytes > opts.maxBytes) {
    throw new Error(opts.maxBytesError || `Attachments are limited to ${opts.maxBytes} bytes.`)
  }
  const chunkSize = opts.chunkSize ?? 256 * 1024
  if (source.bytes === 0) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  for (let offset = 0; offset < source.bytes; ) {
    const bytes = await source.read(offset, Math.min(chunkSize, source.bytes - offset))
    if (!bytes.length) throw new Error('The source attachment changed during upload preparation.')
    chunks.push(bytes)
    offset += bytes.length
  }
  return Buffer.concat(chunks)
}

export type CachedBinaryEntry = {
  bytes: Buffer
  mimeType?: string
  name?: string
}

export function rememberBoundedBinaryCache(
  cache: Map<string, CachedBinaryEntry>,
  cacheKey: string,
  entry: CachedBinaryEntry,
  maxEntries = 48,
): void {
  cache.delete(cacheKey)
  cache.set(cacheKey, entry)
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export function resolveDotAttachmentCacheDir(): string {
  const home = process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME
  return path.join(home, 'chats', 'media', '.dot-cache')
}

export function readCachedBinaryEntry(
  memCache: Map<string, CachedBinaryEntry>,
  cacheKey: string,
  diskDir: string | null,
): CachedBinaryEntry | null {
  const mem = memCache.get(cacheKey)
  if (mem) {
    memCache.delete(cacheKey)
    memCache.set(cacheKey, mem)
    return mem
  }
  if (!diskDir) return null
  const binPath = path.join(diskDir, `${cacheKey}.bin`)
  const metaPath = path.join(diskDir, `${cacheKey}.json`)
  try {
    if (!fs.existsSync(binPath)) return null
    const bytes = fs.readFileSync(binPath)
    if (!bytes.length) return null
    let meta: { mimeType?: string; name?: string } = {}
    try {
      if (fs.existsSync(metaPath)) meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    } catch {
      // Ignore corrupt metadata file.
    }
    const entry: CachedBinaryEntry = {
      bytes,
      mimeType: detectImageMimeFromBytes(bytes) || meta.mimeType,
      name: meta.name,
    }
    rememberBoundedBinaryCache(memCache, cacheKey, entry)
    return entry
  } catch {
    return null
  }
}

export function writeCachedBinaryEntry(
  memCache: Map<string, CachedBinaryEntry>,
  cacheKey: string,
  entry: CachedBinaryEntry,
  diskDir: string | null,
): void {
  if (!entry.bytes.length) return
  rememberBoundedBinaryCache(memCache, cacheKey, entry)
  if (!diskDir) return
  try {
    fs.mkdirSync(diskDir, { recursive: true })
    const tmpBin = path.join(diskDir, `${cacheKey}.${process.pid}.tmp`)
    fs.writeFileSync(tmpBin, entry.bytes)
    fs.renameSync(tmpBin, path.join(diskDir, `${cacheKey}.bin`))
    fs.writeFileSync(
      path.join(diskDir, `${cacheKey}.json`),
      JSON.stringify({ mimeType: entry.mimeType, name: entry.name }),
    )
  } catch {
    // Cache write failure is non-fatal.
  }
}

export async function downloadBinaryWithCache(opts: {
  url: string
  cacheKey?: string
  memCache?: Map<string, CachedBinaryEntry>
  diskDir?: string | null
  headers?: Record<string, string>
  fetchImpl: typeof fetch
  signal?: AbortSignal
  fallbackName?: string
  fallbackMime?: string
}): Promise<{ bytes: Buffer; contentType?: string }> {
  const key = opts.cacheKey ?? createHash('sha256').update(opts.url).digest('hex')
  if (opts.memCache) {
    const cached = readCachedBinaryEntry(opts.memCache, key, opts.diskDir ?? null)
    if (cached) {
      return { bytes: cached.bytes, contentType: cached.mimeType }
    }
  }
  const response = await opts.fetchImpl(opts.url, {
    method: 'GET',
    headers: opts.headers,
    signal: opts.signal,
  })
  if (!response.ok) {
    throw Object.assign(new Error(`Binary download failed (HTTP ${response.status}).`), {
      status: response.status,
    })
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  const contentType = normalizeMimeType(response.headers.get('content-type') || undefined)
  if (opts.memCache && bytes.length > 0) {
    writeCachedBinaryEntry(
      opts.memCache,
      key,
      {
        bytes,
        mimeType: detectImageMimeFromBytes(bytes) || contentType || opts.fallbackMime,
        name: opts.fallbackName,
      },
      opts.diskDir ?? null,
    )
  }
  return { bytes, contentType }
}
