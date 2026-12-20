import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_APP_HOME } from '../../shared/core-paths'
import type { ChatComposerChoice } from '../../shared/bot-skills'
import type { BotBinding, BotFile } from '../../shared/bot-workers'
import {
  defaultImageName,
  detectImageMimeFromBytes,
  inferMimeFromFilename,
  normalizeMimeType,
  type DotSession,
} from './dot-native-codec'
import { getNativeWebHost } from './native-host'
import type {
  BotTransportConfigurePatch,
  BotTransportControlAction,
  BotTransportDirectoryItem,
  BotTransportMessage,
  BotTransportUploadSource,
} from './transport'

const FILE_LIMIT = 20 * 1024 * 1024
export const MAX_FAILED_ATTACHMENT_ENTRIES = 256
export const FAILED_ATTACHMENT_TTL_MS = 2 * 60_000

export function pruneFailedAttachments(
  map: Map<string, number>,
  now = Date.now(),
  maxEntries = MAX_FAILED_ATTACHMENT_ENTRIES,
): void {
  for (const [key, until] of map.entries()) {
    if (until <= now) map.delete(key)
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export class FailedAttachmentTtlMap extends Map<string, number> {
  constructor(private readonly maxEntries = MAX_FAILED_ATTACHMENT_ENTRIES) {
    super()
  }
  prune(now = Date.now()): void {
    for (const [key, until] of super.entries()) {
      if (until <= now) super.delete(key)
    }
    while (this.size > this.maxEntries) {
      const oldest = super.keys().next().value
      if (oldest === undefined) break
      super.delete(oldest)
    }
  }
  override get(key: string): number | undefined {
    const now = Date.now()
    this.prune(now)
    const until = super.get(key)
    if (until === undefined) return undefined
    if (until <= now) {
      super.delete(key)
      return undefined
    }
    return until
  }
  override has(key: string): boolean {
    return this.get(key) !== undefined
  }
  override set(key: string, until: number): this {
    const now = Date.now()
    for (const [k, exp] of super.entries()) {
      if (k !== key && exp <= now) super.delete(k)
    }
    if (super.has(key)) super.delete(key)
    super.set(key, until)
    while (this.size > this.maxEntries) {
      const oldest = super.keys().next().value
      if (oldest === undefined) break
      super.delete(oldest)
    }
    return this
  }
}

export interface DotAttachmentsContext {
  getOrigin(): string
  isSameOrigin(url: string): boolean
  useNativeHost(): boolean
  getFetchImpl(): typeof fetch
  hasCustomMocks(): boolean
  getSession(forceRefresh?: boolean): Promise<DotSession>
  httpRequest(
    url: string,
    init?: {
      method?: string
      headers?: Record<string, string>
      body?: string | Uint8Array
      credentials?: 'include' | 'same-origin' | 'omit'
      timeoutMs?: number
      onResponseHeaders?: () => void
    },
  ): Promise<{ ok: boolean; status: number; statusText: string; headers: Record<string, string>; bodyText: string }>
  apiJson<T = any>(
    endpointPath: string,
    opts?: { method?: string; body?: unknown; timeoutMs?: number; onResponseHeaders?: () => void },
  ): Promise<{ data: T; session: DotSession }>
  history(
    binding: BotBinding,
    known?: Set<string>,
    reuseOnly?: boolean,
    repairIds?: Set<string>,
  ): Promise<BotTransportMessage[]>
  stop(binding: BotBinding): Promise<{ stopped: boolean }>
  invalidateRoomCache(): void
  readonly failedAttachmentUntil: Map<string, number>
  readonly attachmentMemCache: Map<string, { bytes: Buffer; mimeType?: string; name?: string }>
}

function getAttachmentCacheDir(ctx: DotAttachmentsContext): string | null {
  if (ctx.hasCustomMocks()) return null
  const home = process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME
  return path.join(home, 'chats', 'media', '.dot-cache')
}

function rememberAttachmentMem(
  ctx: DotAttachmentsContext,
  cacheKey: string,
  entry: { bytes: Buffer; mimeType?: string; name?: string },
): void {
  ctx.attachmentMemCache.delete(cacheKey)
  ctx.attachmentMemCache.set(cacheKey, entry)
  if (ctx.attachmentMemCache.size > 48) {
    const oldest = ctx.attachmentMemCache.keys().next().value
    if (oldest) ctx.attachmentMemCache.delete(oldest)
  }
}

function readCachedAttachment(
  ctx: DotAttachmentsContext,
  cacheKey: string,
): { bytes: Buffer; mimeType?: string; name?: string } | null {
  const mem = ctx.attachmentMemCache.get(cacheKey)
  if (mem) {
    ctx.attachmentMemCache.delete(cacheKey)
    ctx.attachmentMemCache.set(cacheKey, mem)
    return mem
  }
  const dir = getAttachmentCacheDir(ctx)
  if (!dir) return null
  const binPath = path.join(dir, `${cacheKey}.bin`)
  const metaPath = path.join(dir, `${cacheKey}.json`)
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
    const entry = {
      bytes,
      mimeType: detectImageMimeFromBytes(bytes) || meta.mimeType,
      name: meta.name,
    }
    rememberAttachmentMem(ctx, cacheKey, entry)
    return entry
  } catch {
    return null
  }
}

function writeCachedAttachment(
  ctx: DotAttachmentsContext,
  cacheKey: string,
  entry: { bytes: Buffer; mimeType?: string; name?: string },
): void {
  if (!entry.bytes.length) return
  rememberAttachmentMem(ctx, cacheKey, entry)
  const dir = getAttachmentCacheDir(ctx)
  if (!dir) return
  try {
    fs.mkdirSync(dir, { recursive: true })
    const tmpBin = path.join(dir, `${cacheKey}.${process.pid}.tmp`)
    fs.writeFileSync(tmpBin, entry.bytes)
    fs.renameSync(tmpBin, path.join(dir, `${cacheKey}.bin`))
    fs.writeFileSync(
      path.join(dir, `${cacheKey}.json`),
      JSON.stringify({ mimeType: entry.mimeType, name: entry.name }),
    )
  } catch {
    // Cache write failure is non-fatal.
  }
}

async function downloadBinaryUrl(
  ctx: DotAttachmentsContext,
  downloadUrl: string,
): Promise<{ bytes: Buffer; contentType?: string }> {
  const sameOrigin = ctx.isSameOrigin(downloadUrl)
  const downloadHeaders: Record<string, string> = {}
  if (sameOrigin) {
    const session = await ctx.getSession(false)
    downloadHeaders.authorization = `Bearer ${session.accessToken}`
    downloadHeaders.origin = ctx.getOrigin()
    if (session.accountId) downloadHeaders['chatgpt-account-id'] = session.accountId
  }

  if (ctx.useNativeHost()) {
    const host = getNativeWebHost()!
    const res = await host.fetchBinaryInSession('chatgpt', downloadUrl, {
      method: 'GET',
      credentials: sameOrigin ? 'include' : 'omit',
      headers: downloadHeaders,
      timeoutMs: 60_000,
    })
    if (!res.ok) {
      throw Object.assign(new Error(`Dot attachment download failed (HTTP ${res.status}).`), { status: res.status })
    }
    return {
      bytes: Buffer.from(res.data.buffer, res.data.byteOffset, res.data.byteLength),
      contentType: normalizeMimeType(res.headers['content-type']),
    }
  }

  const fetchFn = ctx.getFetchImpl()
  const response = await fetchFn(downloadUrl, {
    method: 'GET',
    headers: downloadHeaders,
  })
  if (!response.ok) {
    throw Object.assign(new Error(`Dot attachment download failed (HTTP ${response.status}).`), {
      status: response.status,
    })
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  return {
    bytes,
    contentType: normalizeMimeType(response.headers.get('content-type') || undefined),
  }
}

async function resolveViaFilesEndpoint(
  ctx: DotAttachmentsContext,
  rawId: string,
): Promise<{ downloadUrl?: string; fileName?: string } | null> {
  const normalizedId = rawId.replace(/^(?:sediment|file-service):\/\//i, '').trim()
  if (!normalizedId) return null
  const now = Date.now()
  pruneFailedAttachments(ctx.failedAttachmentUntil, now)
  const failedUntil = ctx.failedAttachmentUntil.get(normalizedId)
  if (failedUntil !== undefined && now < failedUntil) return null
  try {
    const { data } = await ctx.apiJson<{ download_url?: string; url?: string; file_name?: string; name?: string }>(
      `/files/${encodeURIComponent(normalizedId)}/download`,
      { timeoutMs: 8_000 },
    )
    ctx.failedAttachmentUntil.delete(normalizedId)
    return {
      downloadUrl: data?.download_url || data?.url,
      fileName: data?.file_name || data?.name,
    }
  } catch (err) {
    if ((err as any)?.status === 404 || (err as any)?.status === 400) {
      const failNow = Date.now()
      ctx.failedAttachmentUntil.delete(normalizedId)
      ctx.failedAttachmentUntil.set(normalizedId, failNow + FAILED_ATTACHMENT_TTL_MS)
      pruneFailedAttachments(ctx.failedAttachmentUntil, failNow)
    }
    return null
  }
}

export async function uploadDotAttachment(
  ctx: DotAttachmentsContext,
  source: BotTransportUploadSource,
): Promise<string> {
  if (source.bytes > FILE_LIMIT) {
    throw new Error('Dot attachments are limited to 20 MiB per file.')
  }
  const chunks: Buffer[] = []
  for (let offset = 0; offset < source.bytes; ) {
    const bytes = await source.read(offset, Math.min(256 * 1024, source.bytes - offset))
    if (!bytes.length) throw new Error('The source attachment changed during upload preparation.')
    chunks.push(bytes)
    offset += bytes.length
  }
  const payload = Buffer.concat(chunks)

  const { data: meta } = await ctx.apiJson<{
    file_id?: string
    id?: string
    upload_url?: string
  }>('/files', {
    method: 'POST',
    body: {
      file_name: source.name,
      file_size: payload.length,
      use_case: 'multimodal',
      ...(source.mimeType ? { mime_type: source.mimeType } : {}),
    },
  })
  const fileId = meta?.file_id || meta?.id
  if (!fileId || !meta?.upload_url) {
    throw new Error('Dot file upload registration did not return file_id and upload_url.')
  }
  const putSameOrigin = ctx.isSameOrigin(meta.upload_url)
  const putRes = await ctx.httpRequest(meta.upload_url, {
    method: 'PUT',
    credentials: putSameOrigin ? 'include' : 'omit',
    headers: {
      'content-type': source.mimeType || 'application/octet-stream',
      'x-ms-blob-type': 'BlockBlob',
    },
    body: payload,
    timeoutMs: 60_000,
  })
  if (!putRes.ok) {
    throw new Error(`Dot attachment upload PUT failed (HTTP ${putRes.status}).`)
  }
  const uploadedRes = await ctx.apiJson(`/files/${encodeURIComponent(fileId)}/uploaded`, {
    method: 'POST',
    body: {},
  })
  if (!uploadedRes) {
    throw new Error('Dot attachment upload confirmation failed.')
  }
  return JSON.stringify({
    fileId,
    name: source.name,
    size: payload.length,
    mimeType: source.mimeType || 'application/octet-stream',
  })
}

export async function readDotAttachment(
  ctx: DotAttachmentsContext,
  binding: BotBinding,
  file: BotFile,
): Promise<{ bytes: Buffer; mimeType?: string; name?: string }> {
  let ref: { messageId?: string; fileId?: string; assetPointer?: string; downloadUrl?: string } = {}
  try {
    ref = JSON.parse(file.remotePath)
  } catch {
    throw new Error('Attachment has no readable Dot native reference.')
  }

  const cacheKey = createHash('sha256')
    .update(ref.assetPointer || ref.fileId || ref.downloadUrl || file.id)
    .digest('hex')
  const cached = readCachedAttachment(ctx, cacheKey)
  if (cached) {
    return {
      bytes: cached.bytes,
      mimeType: cached.mimeType || file.mimeType,
      name: (file.name && file.name !== 'attachment' ? file.name : cached.name) || file.name,
    }
  }

  let resolvedName = file.name
  const finalize = (bytes: Buffer, contentType?: string, candidateName?: string) => {
    const sniffed = detectImageMimeFromBytes(bytes)
    const headerMime = contentType && contentType !== 'application/octet-stream' ? contentType : undefined
    const fallbackMime =
      normalizeMimeType(file.mimeType) && normalizeMimeType(file.mimeType) !== 'application/octet-stream'
        ? normalizeMimeType(file.mimeType)
        : inferMimeFromFilename(candidateName || resolvedName)
    const mimeType = sniffed || headerMime || fallbackMime || 'application/octet-stream'
    const name =
      (candidateName && candidateName !== 'attachment' ? candidateName : undefined) ||
      (resolvedName && resolvedName !== 'attachment' ? resolvedName : undefined) ||
      (mimeType.startsWith('image/') ? defaultImageName(mimeType) : 'attachment')
    const out = { bytes, mimeType, name }
    writeCachedAttachment(ctx, cacheKey, out)
    return out
  }

  if (ref.downloadUrl) {
    try {
      const dl = await downloadBinaryUrl(ctx, ref.downloadUrl)
      if (dl.bytes.length > 0) return finalize(dl.bytes, dl.contentType, resolvedName)
    } catch {
      // Signed estuary URL may have expired; fall through to Tier 2/3 refresh.
    }
  }

  const fileEndpointCandidates = [
    ref.assetPointer,
    ref.fileId && !/^CalpicoFile_/i.test(ref.fileId) ? ref.fileId : undefined,
  ].filter((v): v is string => Boolean(v))

  for (const candidateId of fileEndpointCandidates) {
    const resolved = await resolveViaFilesEndpoint(ctx, candidateId)
    if (resolved?.fileName && (!resolvedName || resolvedName === 'attachment')) {
      resolvedName = resolved.fileName
    }
    if (resolved?.downloadUrl) {
      try {
        const dl = await downloadBinaryUrl(ctx, resolved.downloadUrl)
        if (dl.bytes.length > 0) return finalize(dl.bytes, dl.contentType, resolved.fileName || resolvedName)
      } catch {
        // Try next candidate or room-history lookup.
      }
    }
  }

  if (ref.messageId) {
    try {
      const repairedMessages = await ctx.history(binding, undefined, false, new Set([ref.messageId]))
      const refreshedMsg = repairedMessages.find((m) => m.id === ref.messageId)
      const refreshedFile = refreshedMsg?.files.find((f) => f.id === (ref.fileId || file.id)) ?? refreshedMsg?.files[0]
      if (refreshedFile?.remotePath) {
        const refreshedRef = JSON.parse(refreshedFile.remotePath) as {
          downloadUrl?: string
          assetPointer?: string
        }
        if (refreshedFile.name && refreshedFile.name !== 'attachment') resolvedName = refreshedFile.name
        if (refreshedRef.downloadUrl) {
          try {
            const dl = await downloadBinaryUrl(ctx, refreshedRef.downloadUrl)
            if (dl.bytes.length > 0) return finalize(dl.bytes, dl.contentType, resolvedName)
          } catch {
            // Fall through to refreshed assetPointer.
          }
        }
        if (refreshedRef.assetPointer) {
          const resolved = await resolveViaFilesEndpoint(ctx, refreshedRef.assetPointer)
          if (resolved?.downloadUrl) {
            const dl = await downloadBinaryUrl(ctx, resolved.downloadUrl)
            if (dl.bytes.length > 0) return finalize(dl.bytes, dl.contentType, resolved.fileName || resolvedName)
          }
        }
      }
    } catch {
      // Fall through to explicit error.
    }
  }

  throw new Error('Dot attachment download URL is unavailable.')
}

export async function listDotComposerOptions(
  ctx: DotAttachmentsContext,
  trigger: '@' | '/',
  query = '',
): Promise<ChatComposerChoice[]> {
  const q = query.trim().toLowerCase()
  const items: ChatComposerChoice[] = []
  try {
    if (trigger === '@') {
      const { data } = await ctx.apiJson<{
        items?: Array<{ id?: string; name?: string; title?: string; description?: string }>
        links?: Array<{ id?: string; name?: string; title?: string; description?: string }>
      }>('/aip/connectors/links', { timeoutMs: 5000 })
      const list = data?.items ?? data?.links ?? []
      for (const item of list) {
        const label = String(item?.name || item?.title || item?.id || '').trim()
        if (!label) continue
        items.push({
          trigger: '@',
          label,
          kind: 'app',
          description: String(item?.description || 'Dot connector').trim(),
          query: '',
        })
      }
    } else if (trigger === '/') {
      const { data } = await ctx.apiJson<{
        items?: Array<{ id?: string; name?: string; description?: string }>
        agents?: Array<{ id?: string; name?: string; description?: string }>
      }>('/hermes/agents', { timeoutMs: 5000 })
      const list = data?.items ?? data?.agents ?? []
      for (const item of list) {
        const label = String(item?.name || item?.id || '').trim()
        if (!label) continue
        items.push({
          trigger: '/',
          label,
          kind: 'skill',
          description: String(item?.description || 'Dot skill').trim(),
          query: '',
        })
      }
    }
  } catch {
    // Return empty gracefully if backend endpoint is unavailable for this account.
  }
  return q
    ? items.filter((i) => i.label.toLowerCase().includes(q) || (i.description ?? '').toLowerCase().includes(q))
    : items
}

export async function createDotEntity(
  ctx: DotAttachmentsContext,
  input: { name: string; description: string; kind: 'private' | 'group'; members: string[]; requestId: string },
): Promise<BotTransportDirectoryItem> {
  const { data } = await ctx.apiJson<{
    id?: string
    messaging_room_id?: string
    messaging_room?: { id?: string }
  }>('/tbo/create_personal_dot', { method: 'POST', timeoutMs: 30_000 })
  const dotId = String(data?.id || '').trim()
  const roomId = String(data?.messaging_room_id || data?.messaging_room?.id || dotId).trim()
  if (!dotId) throw new Error('Dot creation returned no identifier.')
  await ctx
    .apiJson(`/tbo/start_dot_thread/${encodeURIComponent(dotId)}`, {
      method: 'POST',
      timeoutMs: 30_000,
    })
    .catch(() => undefined)
  if (input.name.trim()) {
    await ctx
      .apiJson(`/cloud-aeons/${encodeURIComponent(dotId)}`, {
        method: 'PATCH',
        body: { name: input.name.trim(), ...(input.description ? { description: input.description } : {}) },
        timeoutMs: 10_000,
      })
      .catch(() => undefined)
  }
  ctx.invalidateRoomCache()
  return {
    nativeId: dotId,
    messagingId: roomId,
    name: input.name.trim() || 'Dot',
    kind: 'private',
    url: `${ctx.getOrigin()}/dots/home`,
  }
}

export async function configureDotEntity(
  ctx: DotAttachmentsContext,
  binding: BotBinding,
  patch: BotTransportConfigurePatch,
): Promise<void> {
  const targetId = binding.nativeId || binding.remoteId
  const body: Record<string, unknown> = {}
  if (patch.name !== undefined) body.name = patch.name
  if (patch.description !== undefined) body.description = patch.description
  if (Object.keys(body).length === 0) return
  try {
    await ctx.apiJson(`/cloud-aeons/${encodeURIComponent(targetId)}`, {
      method: 'PATCH',
      body,
      timeoutMs: 10_000,
    })
  } catch {
    await ctx.apiJson(`/tbo/${encodeURIComponent(targetId)}`, {
      method: 'PATCH',
      body,
      timeoutMs: 10_000,
    })
  }
  ctx.invalidateRoomCache()
}

export async function controlDotEntity(
  ctx: DotAttachmentsContext,
  binding: BotBinding,
  action: BotTransportControlAction,
): Promise<void> {
  const targetId = binding.nativeId || binding.remoteId
  if (action === 'interrupt') {
    await ctx.stop(binding)
    return
  }
  if (action === 'primary') {
    await ctx.apiJson('/cloud-aeons/primary', {
      method: 'PUT',
      body: { thread_id: targetId },
      timeoutMs: 10_000,
    })
    ctx.invalidateRoomCache()
    return
  }
  if (action === 'new-conversation') {
    await ctx.apiJson(`/tbo/start_dot_thread/${encodeURIComponent(targetId)}`, {
      method: 'POST',
      timeoutMs: 15_000,
    })
    return
  }
  throw new Error(`Dot native API does not support action: ${action}`)
}
