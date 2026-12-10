import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { DEFAULT_APP_HOME } from '../../shared/core-paths'
import type { BotBinding, BotFile, BotProvider } from '../../shared/bot-workers'
import type { ChatComposerChoice } from '../../shared/bot-skills'
import { getNativeWebHost, type NativeWebSocketHandle } from './native-host'
import { beginVendorSendSlot } from './provider-send'
import type {
  BotStreamEvent,
  BotTransport,
  BotTransportConfigurePatch,
  BotTransportControlAction,
  BotTransportDirectoryItem,
  BotTransportMessage,
  BotTransportSendFile,
  BotTransportUploadSource,
  BotTransportWatchOptions,
} from './transport'

const DEFAULT_ORIGIN = 'https://chatgpt.com'
const ROOM_CACHE_TTL_MS = 10 * 60_000
const SESSION_EXPIRY_BUFFER_MS = 60_000
const MAX_HISTORY_LIMIT = 32
const FILE_LIMIT = 20 * 1024 * 1024
const POLL_RAPID_MS = 600
const POLL_IDLE_MS = 3_000
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 30_000
const WS_CONNECT_TIMEOUT_MS = 15_000

export type DotNativeOptions = {
  /** Override origin for isolated/deterministic tests (default: https://chatgpt.com). */
  origin?: string
  /** Override backend-api base URL (default: `${origin}/backend-api`). */
  apiBase?: string
  /** Explicit bearer token for isolated tests (NEVER reads ~/.codex/auth.json or Keychain). */
  accessToken?: string
  /** Optional explicit user ID for isolated tests. */
  userId?: string
  /** Optional explicit ChatGPT account ID for isolated tests. */
  accountId?: string
  /** Optional custom fetch for isolated tests. */
  fetchImpl?: typeof fetch
  /** Force direct Node fetch/ws instead of Electron NativeWebHost (for headless/tests). */
  forceDirectNode?: boolean
}

type DotSession = {
  accessToken: string
  userId?: string
  accountId?: string
  expiresAtMs: number
}

type DotRawFileLike = {
  id?: string
  attachment_id?: string
  file_id?: string
  asset_pointer?: string
  name?: string
  file_name?: string
  mime_type?: string
  mimeType?: string
  size?: number
  size_bytes?: number
  url?: string
  download_url?: string
  image_metadata?: { width?: number; height?: number } | null
}

type DotRawAttachment = DotRawFileLike & {
  type?: string
  file?: DotRawFileLike | null
  image?: DotRawFileLike | null
  media?: DotRawFileLike | null
}

type DotRawMessage = {
  id: string
  account_user_id?: string
  created_at?: string
  request_id?: string
  reply_to?: string
  author_name?: string
  content?: {
    text?: string
    parts?: Array<string | (DotRawAttachment & { text?: string })>
    attachments?: DotRawAttachment[]
  }
  attachments?: DotRawAttachment[]
  metadata?: {
    attachments?: DotRawAttachment[]
  }
}

type DotWsFrame = {
  type?: string
  id?: string | number
  topic_id?: string
  reply?: unknown
  payload?: {
    type?: string
    payload?: {
      room_id?: string
      typing?: boolean
      source?: { role?: string }
      threads?: Array<{ is_active?: boolean; turn_status?: string; stream_state?: string }>
      message?: DotRawMessage
    }
  }
}

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function isDotAssistantMessage(msg: DotRawMessage | undefined | null): boolean {
  return typeof msg?.account_user_id === 'string' && msg.account_user_id.startsWith('calpico-member-')
}

export function isDotUserMessage(msg: DotRawMessage | undefined | null, userId?: string): boolean {
  if (!msg?.account_user_id) return false
  if (userId && msg.account_user_id === userId) return true
  return msg.account_user_id.startsWith('user-')
}

export function extractDotMessageText(msg: DotRawMessage | undefined | null): string {
  const content = msg?.content
  if (!content) return ''
  if (typeof content.text === 'string') return content.text
  if (Array.isArray(content.parts)) {
    return content.parts
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

function inferMimeFromFilename(name?: string): string | undefined {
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

function detectImageMimeFromBytes(bytes: Buffer): string | undefined {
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

function normalizeMimeType(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const clean = raw.split(';')[0]?.trim().toLowerCase()
  return clean || undefined
}

function defaultImageName(mimeType?: string): string {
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

export function extractDotMessageFiles(msg: DotRawMessage): BotFile[] {
  const files: BotFile[] = []
  const seen = new Set<string>()
  const pushFile = (raw: DotRawAttachment) => {
    // OpenAI Dots / Calpico wraps attachment metadata inside `item.file` (or `image`/`media`),
    // e.g. `{ attachment_id, type: "file", file_id: "CalpicoFile_...", file: { download_url, mime_type, name, asset_pointer } }`.
    const nested =
      (raw.file && typeof raw.file === 'object' ? raw.file : undefined) ??
      (raw.image && typeof raw.image === 'object' ? raw.image : undefined) ??
      (raw.media && typeof raw.media === 'object' ? raw.media : undefined)

    const assetPointer = nested?.asset_pointer || raw.asset_pointer
    const downloadUrl = nested?.download_url || nested?.url || raw.download_url || raw.url
    const rawName = nested?.name || nested?.file_name || raw.name || raw.file_name
    const rawMime = normalizeMimeType(nested?.mime_type || nested?.mimeType || raw.mime_type || raw.mimeType)
    const sizeCandidates = [nested?.size_bytes, nested?.size, raw.size_bytes, raw.size]
    const positiveSize = sizeCandidates.find((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)

    // Ignore non-file Calpico metadata/card entries that lack any file pointer, URL, name, MIME type, or byte size.
    const hasFileMetadata = Boolean(
      raw.file_id ||
        nested?.file_id ||
        nested?.id ||
        assetPointer ||
        downloadUrl ||
        rawName ||
        rawMime ||
        positiveSize,
    )
    if (!hasFileMetadata) return

    const fileId =
      raw.file_id || nested?.file_id || nested?.id || raw.id || raw.attachment_id || assetPointer || ''
    if (!fileId || seen.has(fileId)) return
    seen.add(fileId)

    const mimeType =
      rawMime && rawMime !== 'application/octet-stream'
        ? rawMime
        : inferMimeFromFilename(rawName) || rawMime
    const name = rawName || (mimeType?.startsWith('image/') ? defaultImageName(mimeType) : 'attachment')
    const bytes = positiveSize ?? 0
    files.push({
      id: fileId,
      name,
      bytes: Math.max(0, bytes),
      ...(mimeType ? { mimeType } : {}),
      remotePath: JSON.stringify({
        messageId: msg.id,
        fileId,
        ...(assetPointer ? { assetPointer } : {}),
        ...(downloadUrl ? { downloadUrl } : {}),
      }),
    })
  }

  for (const list of [msg.content?.attachments, msg.attachments, msg.metadata?.attachments]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === 'object') pushFile(item)
      }
    }
  }
  if (Array.isArray(msg.content?.parts)) {
    for (const part of msg.content.parts) {
      if (part && typeof part === 'object' && (part.asset_pointer || part.file_id || part.file || part.image || part.media)) {
        pushFile(part)
      }
    }
  }
  return files
}

function normalizeDotMessage(msg: DotRawMessage, userId?: string): BotTransportMessage | null {
  if (!msg?.id) return null
  const text = extractDotMessageText(msg)
  const files = extractDotMessageFiles(msg)
  if (!text.trim() && !files.length) return null

  const dot = isDotAssistantMessage(msg)
  const self = isDotUserMessage(msg, userId)
  if (!dot && !self) return null

  const parsedCreated = msg.created_at ? Date.parse(msg.created_at) : Number.NaN
  const createdAt = Number.isFinite(parsedCreated) ? parsedCreated : Date.now()
  return {
    id: msg.id,
    revision: digest([text, files]),
    cursor: msg.id,
    role: dot ? 'assistant' : 'user',
    text,
    createdAt,
    visibleTimestamp: Number.isFinite(parsedCreated),
    ...(msg.author_name ? { authorName: msg.author_name } : {}),
    ...(msg.request_id ? { requestId: msg.request_id } : {}),
    files,
  }
}

function isUsingIsolatedTestHome(): boolean {
  const envHome = process.env.AEXUS_BOT_HOME?.trim()
  if (!envHome) return false
  try {
    return path.resolve(envHome) !== path.resolve(DEFAULT_APP_HOME)
  } catch {
    return true
  }
}

function readLocalCodexSession(): DotSession | null {
  if (isUsingIsolatedTestHome() || process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS === '1') return null
  try {
    const codexRoot = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex')
    const authPath = path.join(codexRoot, 'auth.json')
    if (!fs.existsSync(authPath)) return null
    const data = JSON.parse(fs.readFileSync(authPath, 'utf8')) as Record<string, any>
    const tokens = data?.tokens && typeof data.tokens === 'object' ? data.tokens : {}
    const accessToken = typeof tokens.access_token === 'string' ? tokens.access_token.trim() : ''
    if (!accessToken || accessToken.split('.').length !== 3) return null
    const payloadRaw = accessToken.split('.')[1]
    const padded = payloadRaw + '='.repeat((4 - (payloadRaw.length % 4)) % 4)
    const claims = JSON.parse(Buffer.from(padded, 'base64url').toString('utf8')) as Record<string, any>
    const expiresAtMs = typeof claims.exp === 'number' ? claims.exp * 1000 : Date.now() + 30 * 60_000
    if (expiresAtMs <= Date.now() + SESSION_EXPIRY_BUFFER_MS) return null
    const authClaims = claims['https://api.openai.com/auth'] && typeof claims['https://api.openai.com/auth'] === 'object'
      ? (claims['https://api.openai.com/auth'] as Record<string, any>)
      : {}
    const accountId =
      (typeof tokens.account_id === 'string' && tokens.account_id.trim()) ||
      (typeof authClaims.chatgpt_account_id === 'string' && authClaims.chatgpt_account_id.trim()) ||
      undefined
    const userId =
      (typeof authClaims.chatgpt_user_id === 'string' && authClaims.chatgpt_user_id.trim()) ||
      (typeof authClaims.user_id === 'string' && authClaims.user_id.trim()) ||
      undefined
    return { accessToken, accountId, userId, expiresAtMs }
  } catch {
    return null
  }
}

function isValidDotRoomId(value: string | undefined | null): value is string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return Boolean(trimmed) && !trimmed.startsWith('browser_') && !trimmed.includes('~')
}

export class DotNativeTransport implements BotTransport {
  readonly id = 'dot-native'

  private readonly options: DotNativeOptions
  private sessionCache: DotSession | null = null
  private roomCache: { roomId: string; name: string; at: number } | null = null
  private failedAttachmentUntil = new Map<string, number>()
  private attachmentMemCache = new Map<string, { bytes: Buffer; mimeType?: string; name?: string }>()

  constructor(options: DotNativeOptions = {}) {
    this.options = options
  }

  supports(platform: BotProvider): boolean {
    return platform === 'dots'
  }

  private getOrigin(): string {
    return (
      this.options.origin ||
      process.env.AEXUS_BOT_DOT_ORIGIN ||
      DEFAULT_ORIGIN
    ).replace(/\/+$/, '')
  }

  private getApiBase(): string {
    return (
      this.options.apiBase ||
      process.env.AEXUS_BOT_DOT_API_BASE ||
      `${this.getOrigin()}/backend-api`
    ).replace(/\/+$/, '')
  }

  private getExplicitToken(): string | undefined {
    const token = this.options.accessToken || process.env.AEXUS_BOT_DOT_TOKEN
    return token?.trim() || undefined
  }

  private useNativeHost(): boolean {
    if (this.options.forceDirectNode || this.options.fetchImpl) return false
    if (this.getExplicitToken()) return false
    const host = getNativeWebHost()
    return Boolean(host?.isAvailable())
  }

  private async tryChromeAuthSync(): Promise<boolean> {
    if (!this.useNativeHost() || this.getExplicitToken()) return false
    try {
      const { syncBotChromeAuth } = await import('./client')
      const res = await syncBotChromeAuth('dots')
      return Boolean(res.ok && (res.authenticated || res.imported > 0))
    } catch {
      return false
    }
  }

  async isReady(platform: BotProvider): Promise<boolean> {
    if (platform !== 'dots') return false
    if (this.getExplicitToken()) return true
    if (!this.options.origin && !this.options.apiBase && !this.options.fetchImpl && readLocalCodexSession()) {
      return true
    }
    if (!this.useNativeHost()) return false
    const host = getNativeWebHost()
    if (!host?.isAvailable()) return false
    try {
      const status = await host.getAuthStatus('chatgpt')
      if (status.authenticated) return true
    } catch {
      // Fall through to session probe.
    }
    try {
      await this.getSession(false, false)
      return true
    } catch {
      // Auto-sync Chrome cookies once before reporting not ready.
    }
    if (await this.tryChromeAuthSync()) {
      try {
        const status = await host.getAuthStatus('chatgpt')
        if (status.authenticated) return true
      } catch {
        // Fall through to session probe.
      }
      try {
        await this.getSession(true, false)
        return true
      } catch {
        return false
      }
    }
    return false
  }

  clearAuthCache(): void {
    this.sessionCache = null
    this.roomCache = null
  }

  invalidateSession(): void {
    this.sessionCache = null
  }

  invalidateRoomCache(): void {
    this.roomCache = null
  }

  private async httpRequest(
    url: string,
    init: {
      method?: string
      headers?: Record<string, string>
      body?: string | Uint8Array
      credentials?: 'include' | 'same-origin' | 'omit'
      timeoutMs?: number
      onResponseHeaders?: () => void
    } = {},
  ): Promise<{ ok: boolean; status: number; statusText: string; headers: Record<string, string>; bodyText: string }> {
    const credentials = init.credentials ?? (this.isSameOrigin(url) ? 'include' : 'omit')
    if (this.useNativeHost()) {
      const host = getNativeWebHost()!
      return await host.fetchInSession('chatgpt', url, {
        method: init.method ?? 'GET',
        headers: init.headers,
        body: init.body,
        credentials,
        timeoutMs: init.timeoutMs ?? 45_000,
        onResponseHeaders: init.onResponseHeaders,
      })
    }

    const fetchFn = this.options.fetchImpl ?? globalThis.fetch
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 45_000)
    timer.unref?.()
    try {
      const response = await fetchFn(url, {
        method: init.method ?? 'GET',
        headers: init.headers,
        body: init.body as any,
        signal: controller.signal,
      })
      try { init.onResponseHeaders?.() } catch { /* non-fatal */ }
      const bodyText = await response.text()
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        headers,
        bodyText,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private isSameOrigin(url: string): boolean {
    try {
      return new URL(url).origin === new URL(this.getOrigin()).origin
    } catch {
      return false
    }
  }

  private async getSession(forceRefresh = false, allowChromeSync = true): Promise<DotSession> {
    const explicitToken = this.getExplicitToken()
    if (explicitToken) {
      return {
        accessToken: explicitToken,
        userId: this.options.userId,
        accountId: this.options.accountId,
        expiresAtMs: Date.now() + 60 * 60_000,
      }
    }

    if (!forceRefresh && this.sessionCache && Date.now() < this.sessionCache.expiresAtMs - SESSION_EXPIRY_BUFFER_MS) {
      return this.sessionCache
    }

    // Prefer the local signed-in ChatGPT/Codex OAuth session (~/.codex/auth.json) directly — zero browser needed.
    if (!forceRefresh && !this.options.origin && !this.options.apiBase && !this.options.fetchImpl) {
      const localCodex = readLocalCodexSession()
      if (localCodex) {
        this.sessionCache = localCodex
        return localCodex
      }
    }

    const res = await this.httpRequest(`${this.getOrigin()}/api/auth/session`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        origin: this.getOrigin(),
        referer: `${this.getOrigin()}/`,
      },
      timeoutMs: 15_000,
    })

    if (!res.ok) {
      if (allowChromeSync && (await this.tryChromeAuthSync())) {
        return await this.getSession(true, false)
      }
      throw Object.assign(
        new Error(`ChatGPT session check failed (HTTP ${res.status}). Sign in to ChatGPT in Aexus Bot.`),
        { code: 'BOT_AUTH_REQUIRED', status: res.status },
      )
    }

    let parsed: any
    try {
      parsed = JSON.parse(res.bodyText)
    } catch {
      parsed = null
    }

    const accessToken = typeof parsed?.accessToken === 'string' ? parsed.accessToken.trim() : ''
    if (!accessToken) {
      if (allowChromeSync && (await this.tryChromeAuthSync())) {
        return await this.getSession(true, false)
      }
      throw Object.assign(
        new Error('ChatGPT session has no active access token. Sign in to ChatGPT in Aexus Bot.'),
        { code: 'BOT_AUTH_REQUIRED', status: 401 },
      )
    }

    const parsedExp = typeof parsed?.expires === 'string' ? Date.parse(parsed.expires) : Number.NaN
    const session: DotSession = {
      accessToken,
      userId: typeof parsed?.user?.id === 'string' ? parsed.user.id : undefined,
      accountId: typeof parsed?.account?.id === 'string' ? parsed.account.id : undefined,
      expiresAtMs: Number.isFinite(parsedExp) ? parsedExp : Date.now() + 30 * 60_000,
    }
    this.sessionCache = session
    return session
  }

  private buildHeaders(session: DotSession, hasBody = false): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${session.accessToken}`,
      origin: this.getOrigin(),
      referer: `${this.getOrigin()}/`,
      'oai-language': 'zh-CN',
      accept: 'application/json',
    }
    if (session.accountId) headers['chatgpt-account-id'] = session.accountId
    if (hasBody) headers['content-type'] = 'application/json'
    return headers
  }

  private async apiJson<T = any>(
    endpointPath: string,
    opts: { method?: string; body?: unknown; timeoutMs?: number; onResponseHeaders?: () => void } = {},
  ): Promise<{ data: T; session: DotSession }> {
    const run = async (forceRefresh: boolean) => {
      const session = await this.getSession(forceRefresh)
      const hasBody = opts.body !== undefined
      const res = await this.httpRequest(`${this.getApiBase()}${endpointPath}`, {
        method: opts.method ?? 'GET',
        headers: this.buildHeaders(session, hasBody),
        body: hasBody ? JSON.stringify(opts.body) : undefined,
        timeoutMs: opts.timeoutMs ?? 45_000,
        onResponseHeaders: opts.onResponseHeaders,
      })
      return { res, session }
    }

    let { res, session } = await run(false)
    if (res.status === 401 && !this.getExplicitToken()) {
      this.invalidateSession()
      ;({ res, session } = await run(true))
    }

    if (!res.ok) {
      const detail = res.bodyText.slice(0, 400)
      if (res.status === 401) {
        throw Object.assign(
          new Error(`ChatGPT Dots authentication rejected (401). Sign in again. ${detail}`),
          { code: 'BOT_AUTH_REQUIRED', status: 401 },
        )
      }
      throw Object.assign(
        new Error(`Dots API ${opts.method ?? 'GET'} ${endpointPath} failed (HTTP ${res.status}): ${detail}`),
        { code: 'DOT_API_ERROR', status: res.status },
      )
    }

    let data: any = {}
    if (res.bodyText.trim()) {
      try {
        data = JSON.parse(res.bodyText)
      } catch {
        data = {}
      }
    }
    return { data: data as T, session }
  }

  private async getPrimaryRoom(force = false): Promise<{ roomId: string; name: string }> {
    if (!force && this.roomCache && Date.now() - this.roomCache.at < ROOM_CACHE_TTL_MS) {
      return { roomId: this.roomCache.roomId, name: this.roomCache.name }
    }
    try {
      const { data } = await this.apiJson<{ selection?: { messaging_room_id?: string; name?: string } }>('/tbo/primary')
      const roomId = data?.selection?.messaging_room_id?.trim()
      if (!roomId) {
        throw new Error('No primary Dot room found (/tbo/primary returned no messaging_room_id).')
      }
      const name = data?.selection?.name?.trim() || 'Dot'
      this.roomCache = { roomId, name, at: Date.now() }
      return { roomId, name }
    } catch (error) {
      this.invalidateRoomCache()
      throw error
    }
  }

  private async resolveRoomId(binding?: BotBinding): Promise<string> {
    if (binding) {
      // Prefer remoteId first; reject browser_* placeholders and aeon_id strings containing '~'.
      if (isValidDotRoomId(binding.remoteId)) {
        return binding.remoteId.trim()
      }
      if (isValidDotRoomId(binding.nativeId)) {
        return binding.nativeId.trim()
      }
      if (binding.browserUrl) {
        try {
          const parsed = new URL(binding.browserUrl)
          const match = parsed.pathname.match(/\/dots\/([^/?#]+)/)
          if (match?.[1] && match[1] !== 'home') {
            const decoded = decodeURIComponent(match[1])
            if (isValidDotRoomId(decoded)) {
              return decoded.trim()
            }
          }
        } catch {
          // Ignore invalid URL and fall back to /tbo/primary.
        }
      }
    }
    const primary = await this.getPrimaryRoom(false)
    return primary.roomId
  }

  async directory(platform: BotProvider): Promise<BotTransportDirectoryItem[]> {
    if (platform !== 'dots') return []
    const primary = await this.getPrimaryRoom(true)
    const browserUrl = `${this.getOrigin()}/dots/home`
    const item: BotTransportDirectoryItem & { remoteId: string; primary: boolean; browserUrl: string } = {
      nativeId: primary.roomId,
      messagingId: primary.roomId,
      remoteId: primary.roomId,
      name: primary.name || 'Dot',
      kind: 'private',
      primary: true,
      url: browserUrl,
      browserUrl,
    }
    return [item]
  }

  async surface(binding: BotBinding): Promise<void> {
    await this.getSession(false)
    await this.resolveRoomId(binding)
  }

  private getAttachmentCacheDir(): string | null {
    // Custom mock origins/fetch implementations run in-memory without touching disk cache.
    if (this.options.fetchImpl || this.options.origin || this.options.apiBase) return null
    const home = process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME
    return path.join(home, 'chats', 'media', '.dot-cache')
  }

  private readCachedAttachment(cacheKey: string): { bytes: Buffer; mimeType?: string; name?: string } | null {
    const mem = this.attachmentMemCache.get(cacheKey)
    if (mem) {
      this.attachmentMemCache.delete(cacheKey)
      this.attachmentMemCache.set(cacheKey, mem)
      return mem
    }
    const dir = this.getAttachmentCacheDir()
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
      } catch {}
      const entry = {
        bytes,
        mimeType: detectImageMimeFromBytes(bytes) || meta.mimeType,
        name: meta.name,
      }
      this.rememberAttachmentMem(cacheKey, entry)
      return entry
    } catch {
      return null
    }
  }

  private rememberAttachmentMem(cacheKey: string, entry: { bytes: Buffer; mimeType?: string; name?: string }): void {
    this.attachmentMemCache.delete(cacheKey)
    this.attachmentMemCache.set(cacheKey, entry)
    if (this.attachmentMemCache.size > 48) {
      const oldest = this.attachmentMemCache.keys().next().value
      if (oldest) this.attachmentMemCache.delete(oldest)
    }
  }

  private writeCachedAttachment(cacheKey: string, entry: { bytes: Buffer; mimeType?: string; name?: string }): void {
    if (!entry.bytes.length) return
    this.rememberAttachmentMem(cacheKey, entry)
    const dir = this.getAttachmentCacheDir()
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

  private async fetchMessagesPage(
    roomId: string,
    beforeId?: string,
  ): Promise<{ data: { items?: DotRawMessage[] } | DotRawMessage[]; session: DotSession }> {
    const query = beforeId
      ? `limit=${MAX_HISTORY_LIMIT}&before=${encodeURIComponent(beforeId)}`
      : `limit=${MAX_HISTORY_LIMIT}`
    return await this.apiJson<{ items?: DotRawMessage[] } | DotRawMessage[]>(
      `/messaging/rooms/${encodeURIComponent(roomId)}/messages?${query}`,
    )
  }

  async history(
    binding: BotBinding,
    _known?: Set<string>,
    _reuseOnly?: boolean,
    repairIds?: Set<string>,
  ): Promise<BotTransportMessage[]> {
    let roomId = await this.resolveRoomId(binding)
    let res: { data: { items?: DotRawMessage[] } | DotRawMessage[]; session: DotSession }
    try {
      res = await this.fetchMessagesPage(roomId)
    } catch (err) {
      if ((err as any)?.status === 404) {
        this.roomCache = null
        const primary = await this.getPrimaryRoom(true)
        roomId = primary.roomId
        res = await this.fetchMessagesPage(roomId)
      } else {
        throw err
      }
    }
    const { session } = res
    const rawById = new Map<string, DotRawMessage>()
    const addPage = (payload: { items?: DotRawMessage[] } | DotRawMessage[], onlyIds?: Set<string>): DotRawMessage[] => {
      const page = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : []
      for (const item of page) {
        if (item?.id && (!onlyIds || onlyIds.has(item.id))) rawById.set(item.id, item)
      }
      return page
    }

    let lastPage = addPage(res.data)
    // When repairing older historical messages that were stored with broken 0-byte placeholder attachments,
    // walk backwards via `?before=<oldestId>` (max 6 pages = 192 messages) and ONLY collect matching `repairIds`
    // so older unrequested messages never append out of chronological order.
    if (repairIds && repairIds.size > 0) {
      const remaining = new Set([...repairIds].filter((rid) => !rawById.has(rid)))
      for (let pageIdx = 0; pageIdx < 6 && remaining.size > 0 && lastPage.length > 0; pageIdx += 1) {
        const oldest = lastPage.reduce<DotRawMessage | null>((best, item) => {
          if (!item?.id) return best
          if (!best) return item
          return (item.created_at || '') < (best.created_at || '') ? item : best
        }, null)
        if (!oldest?.id) break
        try {
          const nextRes = await this.fetchMessagesPage(roomId, oldest.id)
          const nextPage = addPage(nextRes.data, repairIds)
          let progressed = false
          for (const item of nextPage) {
            if (item?.id && remaining.delete(item.id)) progressed = true
          }
          if (!nextPage.length || nextPage.every((item) => item?.id === oldest.id)) break
          lastPage = nextPage
          if (!progressed && nextPage.length < MAX_HISTORY_LIMIT) break
        } catch {
          break
        }
      }
    }

    const normalized: BotTransportMessage[] = []
    for (const item of rawById.values()) {
      const msg = normalizeDotMessage(item, session.userId)
      if (msg) normalized.push(msg)
    }
    normalized.sort((a, b) => a.createdAt - b.createdAt)
    return normalized
  }

  async upload(_binding: BotBinding, source: BotTransportUploadSource): Promise<string> {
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

    // Register and upload attachment via official ChatGPT /backend-api/files flow.
    // Fail explicitly rather than silently dropping the attachment on send.
    const { data: meta } = await this.apiJson<{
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
    const putSameOrigin = this.isSameOrigin(meta.upload_url)
    const putRes = await this.httpRequest(meta.upload_url, {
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
    const uploadedRes = await this.apiJson(`/files/${encodeURIComponent(fileId)}/uploaded`, {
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

  async send(
    binding: BotBinding,
    text: string,
    requestId: string,
    files: BotTransportSendFile[],
    replyTo?: string,
    selections?: ChatComposerChoice[],
  ): Promise<{ id: string; accepted: true }> {
    const roomId = await this.resolveRoomId(binding)
    const stableRequestId = requestId?.trim() || randomUUID()

    let finalText = text
    if (Array.isArray(selections) && selections.length > 0) {
      const prefixes: string[] = []
      for (const sel of selections) {
        const label = sel?.label?.trim()
        if (!label) continue
        const token = `${sel.trigger || '@'}${label}`
        if (!finalText.includes(token)) prefixes.push(token)
      }
      if (prefixes.length > 0) {
        finalText = `${prefixes.join(' ')} ${finalText}`.trim()
      }
    }

    const attachments: Array<Record<string, unknown>> = []
    for (const file of files) {
      try {
        const parsed = JSON.parse(file.path)
        if (parsed?.fileId) {
          attachments.push({
            id: parsed.fileId,
            name: file.name || parsed.name,
            mime_type: parsed.mimeType,
            size: parsed.size,
          })
        }
      } catch {
        // Ignore unparseable legacy file path.
      }
    }

    const body: Record<string, unknown> = {
      content: {
        text: finalText,
        ...(attachments.length ? { attachments } : {}),
      },
      request_id: stableRequestId,
      ...(replyTo ? { reply_to: replyTo } : {}),
    }

    const postMessage = async (targetRoomId: string) => {
      const slot = await beginVendorSendSlot('dots')
      try {
        return await this.apiJson<{ id?: string }>(`/messaging/rooms/${encodeURIComponent(targetRoomId)}/messages`, {
          method: 'POST',
          body,
          timeoutMs: 25_000,
          onResponseHeaders: () => slot.release(),
        })
      } finally {
        slot.release()
      }
    }

    let data: { id?: string }
    try {
      ;({ data } = await postMessage(roomId))
    } catch (err) {
      if ((err as any)?.status === 404) {
        this.roomCache = null
        const primary = await this.getPrimaryRoom(true)
        ;({ data } = await postMessage(primary.roomId))
      } else {
        throw err
      }
    }

    return {
      id: data?.id || stableRequestId,
      accepted: true,
    }
  }

  async stop(binding: BotBinding): Promise<{ stopped: boolean }> {
    try {
      const roomId = await this.resolveRoomId(binding)
      await this.apiJson('/stop_conversation', {
        method: 'POST',
        body: { conversation_id: roomId },
        timeoutMs: 5000,
      })
      return { stopped: true }
    } catch {
      return { stopped: false }
    }
  }

  private async downloadBinaryUrl(
    downloadUrl: string,
  ): Promise<{ bytes: Buffer; contentType?: string }> {
    const sameOrigin = this.isSameOrigin(downloadUrl)
    const downloadHeaders: Record<string, string> = {}
    if (sameOrigin) {
      const session = await this.getSession(false)
      downloadHeaders.authorization = `Bearer ${session.accessToken}`
      downloadHeaders.origin = this.getOrigin()
      if (session.accountId) downloadHeaders['chatgpt-account-id'] = session.accountId
    }

    if (this.useNativeHost()) {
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

    const fetchFn = this.options.fetchImpl ?? globalThis.fetch
    const response = await fetchFn(downloadUrl, {
      method: 'GET',
      headers: downloadHeaders,
    })
    if (!response.ok) {
      throw Object.assign(new Error(`Dot attachment download failed (HTTP ${response.status}).`), { status: response.status })
    }
    const bytes = Buffer.from(await response.arrayBuffer())
    return {
      bytes,
      contentType: normalizeMimeType(response.headers.get('content-type') || undefined),
    }
  }

  private async resolveViaFilesEndpoint(
    rawId: string,
  ): Promise<{ downloadUrl?: string; fileName?: string } | null> {
    const normalizedId = rawId.replace(/^(?:sediment|file-service):\/\//i, '').trim()
    if (!normalizedId) return null
    const failedUntil = this.failedAttachmentUntil.get(normalizedId)
    if (failedUntil && Date.now() < failedUntil) return null
    try {
      const { data } = await this.apiJson<{ download_url?: string; url?: string; file_name?: string; name?: string }>(
        `/files/${encodeURIComponent(normalizedId)}/download`,
        { timeoutMs: 8_000 },
      )
      return {
        downloadUrl: data?.download_url || data?.url,
        fileName: data?.file_name || data?.name,
      }
    } catch (err) {
      if ((err as any)?.status === 404 || (err as any)?.status === 400) {
        this.failedAttachmentUntil.set(normalizedId, Date.now() + 2 * 60_000)
      }
      return null
    }
  }

  async readAttachment(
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
    const cached = this.readCachedAttachment(cacheKey)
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
      this.writeCachedAttachment(cacheKey, out)
      return out
    }

    // Tier 1: Direct download via embedded signed download_url (estuary/public_content/enc/...).
    if (ref.downloadUrl) {
      try {
        const dl = await this.downloadBinaryUrl(ref.downloadUrl)
        if (dl.bytes.length > 0) return finalize(dl.bytes, dl.contentType, resolvedName)
      } catch {
        // Signed estuary URL may have expired; fall through to Tier 2/3 refresh.
      }
    }

    // Tier 2: Mint a fresh signed download_url via /backend-api/files/<sedimentId>/download.
    // Prefer `assetPointer` (sediment://file_...) because CalpicoFile_* IDs return 404 on /files/*/download.
    const fileEndpointCandidates = [
      ref.assetPointer,
      ref.fileId && !/^CalpicoFile_/i.test(ref.fileId) ? ref.fileId : undefined,
    ].filter((v): v is string => Boolean(v))

    for (const candidateId of fileEndpointCandidates) {
      const resolved = await this.resolveViaFilesEndpoint(candidateId)
      if (resolved?.fileName && (!resolvedName || resolvedName === 'attachment')) {
        resolvedName = resolved.fileName
      }
      if (resolved?.downloadUrl) {
        try {
          const dl = await this.downloadBinaryUrl(resolved.downloadUrl)
          if (dl.bytes.length > 0) return finalize(dl.bytes, dl.contentType, resolved.fileName || resolvedName)
        } catch {
          // Try next candidate or room-history lookup.
        }
      }
    }

    // Tier 3: Legacy stored CalpicoFile_* reference without downloadUrl/assetPointer — refresh from room history.
    if (ref.messageId) {
      try {
        const repairedMessages = await this.history(binding, undefined, false, new Set([ref.messageId]))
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
              const dl = await this.downloadBinaryUrl(refreshedRef.downloadUrl)
              if (dl.bytes.length > 0) return finalize(dl.bytes, dl.contentType, resolvedName)
            } catch {
              // Fall through to refreshed assetPointer.
            }
          }
          if (refreshedRef.assetPointer) {
            const resolved = await this.resolveViaFilesEndpoint(refreshedRef.assetPointer)
            if (resolved?.downloadUrl) {
              const dl = await this.downloadBinaryUrl(resolved.downloadUrl)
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

  async composerOptions(
    _binding: BotBinding,
    trigger: '@' | '/',
    query = '',
    _refresh?: boolean,
  ): Promise<ChatComposerChoice[]> {
    const q = query.trim().toLowerCase()
    const items: ChatComposerChoice[] = []
    try {
      if (trigger === '@') {
        const { data } = await this.apiJson<{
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
        const { data } = await this.apiJson<{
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

  supportedActions(): BotTransportControlAction[] {
    return ['interrupt', 'primary', 'new-conversation']
  }

  async create(
    _platform: BotProvider,
    input: { name: string; description: string; kind: 'private' | 'group'; members: string[]; requestId: string },
  ): Promise<BotTransportDirectoryItem> {
    const { data } = await this.apiJson<{
      id?: string
      messaging_room_id?: string
      messaging_room?: { id?: string }
    }>('/tbo/create_personal_dot', { method: 'POST', timeoutMs: 30_000 })
    const dotId = String(data?.id || '').trim()
    const roomId = String(data?.messaging_room_id || data?.messaging_room?.id || dotId).trim()
    if (!dotId) throw new Error('Dot creation returned no identifier.')
    await this.apiJson(`/tbo/start_dot_thread/${encodeURIComponent(dotId)}`, {
      method: 'POST',
      timeoutMs: 30_000,
    }).catch(() => undefined)
    if (input.name.trim()) {
      await this.apiJson(`/cloud-aeons/${encodeURIComponent(dotId)}`, {
        method: 'PATCH',
        body: { name: input.name.trim(), ...(input.description ? { description: input.description } : {}) },
        timeoutMs: 10_000,
      }).catch(() => undefined)
    }
    this.roomCache = null
    return {
      nativeId: dotId,
      messagingId: roomId,
      name: input.name.trim() || 'Dot',
      kind: 'private',
      url: `${this.getOrigin()}/dots/home`,
    }
  }

  async configure(binding: BotBinding, patch: BotTransportConfigurePatch): Promise<void> {
    const targetId = binding.nativeId || binding.remoteId
    const body: Record<string, unknown> = {}
    if (patch.name !== undefined) body.name = patch.name
    if (patch.description !== undefined) body.description = patch.description
    if (Object.keys(body).length === 0) return
    try {
      await this.apiJson(`/cloud-aeons/${encodeURIComponent(targetId)}`, {
        method: 'PATCH',
        body,
        timeoutMs: 10_000,
      })
    } catch {
      await this.apiJson(`/tbo/${encodeURIComponent(targetId)}`, {
        method: 'PATCH',
        body,
        timeoutMs: 10_000,
      })
    }
    this.roomCache = null
  }

  async control(
    binding: BotBinding,
    action: BotTransportControlAction,
    _requestId: string,
  ): Promise<void> {
    const targetId = binding.nativeId || binding.remoteId
    if (action === 'interrupt') {
      await this.stop(binding)
      return
    }
    if (action === 'primary') {
      await this.apiJson('/cloud-aeons/primary', {
        method: 'PUT',
        body: { thread_id: targetId },
        timeoutMs: 10_000,
      })
      this.roomCache = null
      return
    }
    if (action === 'new-conversation') {
      await this.apiJson(`/tbo/start_dot_thread/${encodeURIComponent(targetId)}`, {
        method: 'POST',
        timeoutMs: 15_000,
      })
      return
    }
    throw new Error(`Dot native API does not support action: ${action}`)
  }

  async watch(binding: BotBinding, options: BotTransportWatchOptions): Promise<() => void> {
    const botId = binding.nativeId || binding.remoteId
    const seenRevisions = new Map<string, string>()
    if (options.knownIds) {
      for (const id of options.knownIds) seenRevisions.set(id, '__known__')
    }

    let stopped = false
    let wsHandle: NativeWebSocketHandle | null = null
    let nodeWs: WebSocket | null = null
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    let attempt = 0
    let wsFailures = 0
    let firstConnect = true
    let viewEnsured = false
    let rapidUntil = 0
    let resolveReady!: () => void
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve
    })

    const emitStream = (ev: Omit<BotStreamEvent, 'botId' | 'timestamp'>) => {
      if (stopped) return
      options.onStream?.({
        botId,
        timestamp: Date.now(),
        ...ev,
      })
    }

    const closeSocket = () => {
      if (wsHandle) {
        const handle = wsHandle
        wsHandle = null
        void handle.close().catch(() => {})
      }
      if (nodeWs) {
        const sock = nodeWs
        nodeWs = null
        try {
          sock.removeAllListeners()
          sock.close()
        } catch {
          // Ignore close race.
        }
      }
    }

    const deliverMessages = (messages: BotTransportMessage[]) => {
      if (stopped || !messages.length) return
      const fresh: BotTransportMessage[] = []
      for (const msg of messages) {
        if (seenRevisions.get(msg.id) === msg.revision) continue
        seenRevisions.set(msg.id, msg.revision)
        if (seenRevisions.size > 1_000) {
          const oldest = seenRevisions.keys().next().value
          if (oldest) seenRevisions.delete(oldest)
        }
        fresh.push(msg)
      }
      if (fresh.length) {
        options.onMessages?.(fresh)
      }
    }

    const catchUp = async () => {
      if (stopped) return
      try {
        const rows = await this.history(binding)
        deliverMessages(rows)
      } catch (err) {
        if (!stopped) options.onError?.(err as Error)
      }
    }

    const stopFallbackPolling = () => {
      if (pollTimer) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
    }

    const scheduleFallbackPoll = () => {
      if (stopped || pollTimer) return
      const delay = Date.now() < rapidUntil ? POLL_RAPID_MS : POLL_IDLE_MS
      pollTimer = setTimeout(async () => {
        pollTimer = null
        if (stopped) return
        await catchUp()
        if (!stopped && !wsHandle && !nodeWs) {
          scheduleFallbackPoll()
        }
      }, delay)
      pollTimer.unref?.()
    }

    const scheduleReconnect = (delayOverride?: number) => {
      if (stopped || retryTimer) return
      const delay = delayOverride ?? Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 5))
      attempt += 1
      retryTimer = setTimeout(() => {
        retryTimer = null
        void connect()
      }, delay)
      retryTimer.unref?.()
    }

    let wsThinking = false

    const handleRawFrame = (raw: string, roomId: string, userId?: string) => {
      if (stopped) return
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return
      }
      const frames: DotWsFrame[] = Array.isArray(parsed) ? parsed : [parsed as DotWsFrame]
      for (const frame of frames) {
        if (!frame || typeof frame !== 'object' || frame.type !== 'message' || !frame.payload) continue
        const event = frame.payload
        const payload = event.payload || {}

        if (event.type === 'calpico-is-responding-heartbeat') {
          if (payload.room_id === roomId && payload.typing) {
            wsThinking = true
            rapidUntil = Date.now() + 60_000
            emitStream({ kind: 'thinking', status: 'thinking' })
          } else if (payload.room_id === roomId && payload.typing === false && wsThinking) {
            wsThinking = false
            emitStream({ kind: 'done' })
          }
          continue
        }

        if (event.type === 'calpico-room-live') {
          const threads = Array.isArray(payload.threads) ? payload.threads : []
          const active = threads.find((t) => t.is_active) || threads[0]
          if (payload.room_id === roomId && active?.turn_status === 'in_progress') {
            wsThinking = true
            rapidUntil = Date.now() + 60_000
            emitStream({ kind: 'thinking', status: 'thinking' })
          } else if (payload.room_id === roomId && wsThinking && active?.turn_status && active.turn_status !== 'in_progress') {
            wsThinking = false
            emitStream({ kind: 'done' })
          }
          continue
        }

        if (event.type === 'calpico-message-add') {
          if (payload.room_id !== roomId || !payload.message) continue
          const normalized = normalizeDotMessage(payload.message, userId)
          if (!normalized) continue
          if (normalized.role === 'assistant') wsThinking = false
          deliverMessages([normalized])
        }
      }
    }

    const sendSubscriptions = async (
      roomId: string,
      sendText: (data: string) => Promise<void> | void,
    ) => {
      await sendText(
        JSON.stringify([
          { command: { type: 'connect', presence: { type: 'presence', state: 'foreground' } }, id: 1 },
        ]),
      )
      await sendText(
        JSON.stringify([
          { command: { type: 'subscribe', topic_id: 'calpico-chatgpt-messaging' }, id: 2 },
        ]),
      )
      await sendText(
        JSON.stringify([
          { command: { type: 'subscribe', topic_id: `calpico-room-live:${roomId}` }, id: 3 },
        ]),
      )
    }

    const connect = async () => {
      if (stopped) return
      closeSocket()
      try {
        const roomId = await this.resolveRoomId(binding)
        const { data: wsData, session } = await this.apiJson<{ websocket_url?: string }>('/celsius/ws/user')
        const wsUrl = wsData?.websocket_url
        if (!wsUrl) throw new Error('Dots /celsius/ws/user did not return websocket_url.')

        const origin = this.getOrigin()
        if (this.useNativeHost()) {
          const host = getNativeWebHost()!
          const viewKey = 'bot:dots'
          if (!viewEnsured) {
            // Load lightweight same-origin robots.txt instead of the full /dots/home React SPA (saves ~15s on first watch).
            await host.ensureView(viewKey, 'chatgpt', `${origin}/robots.txt`)
            viewEnsured = true
          }
          let opened = false
          let subscribed = false
          let localHandle: NativeWebSocketHandle | null = null

          const ensureSubscribed = () => {
            if (stopped || !opened || subscribed || !localHandle) return
            subscribed = true
            attempt = 0
            wsFailures = 0
            stopFallbackPolling()
            emitStream({ kind: 'status', status: 'connected' })
            const target = localHandle
            void sendSubscriptions(roomId, (data) => target.send(data)).catch(() => {})
            firstConnect = false
            // Resolve ready immediately on WS open; run catchUp() asynchronously in background so bot.refresh never stalls on a duplicate history fetch.
            resolveReady()
            void catchUp()
          }

          localHandle = await host.openWebSocketInView(
            viewKey,
            wsUrl,
            { headers: { origin } },
            {
              onOpen: () => {
                if (stopped) return
                opened = true
                ensureSubscribed()
              },
              onMessage: (data) => handleRawFrame(data, roomId, session.userId),
              onError: (errMsg) => {
                if (!stopped) options.onError?.(new Error(errMsg))
              },
              onClose: () => {
                if (wsHandle === localHandle) wsHandle = null
                localHandle = null
                if (stopped) return
                if (!opened) {
                  wsFailures += 1
                  if (wsFailures >= 2) scheduleFallbackPoll()
                }
                emitStream({ kind: 'status', status: 'reconnecting' })
                scheduleReconnect()
              },
            },
          )
          if (stopped) {
            void localHandle.close().catch(() => {})
            return
          }
          wsHandle = localHandle
          // If onOpen already fired before openWebSocketInView resolved, subscribe now.
          if (opened) ensureSubscribed()
          return
        }

        // Direct Node WebSocket (used in headless mode & deterministic mock-server tests).
        await new Promise<void>((resolve, reject) => {
          const sock = new WebSocket(wsUrl, {
            headers: { origin },
            handshakeTimeout: WS_CONNECT_TIMEOUT_MS,
          })
          nodeWs = sock
          let settled = false
          const onFail = (err: Error) => {
            if (settled) return
            settled = true
            reject(err)
          }
          sock.once('open', () => {
            if (stopped) {
              sock.close()
              onFail(new Error('Watch closed'))
              return
            }
            settled = true
            attempt = 0
            wsFailures = 0
            stopFallbackPolling()
            emitStream({ kind: 'status', status: 'connected' })
            void sendSubscriptions(roomId, (data) => sock.send(data))
            firstConnect = false
            resolveReady()
            void catchUp()
            resolve()
          })
          sock.on('message', (data) => {
            handleRawFrame(typeof data === 'string' ? data : data.toString('utf8'), roomId, session.userId)
          })
          sock.on('error', (err) => {
            if (!settled) {
              onFail(err)
            } else if (!stopped) {
              options.onError?.(err)
            }
          })
          sock.once('close', () => {
            if (nodeWs === sock) nodeWs = null
            if (!settled) {
              onFail(new Error('Dots WebSocket closed before open'))
              return
            }
            if (stopped) return
            emitStream({ kind: 'status', status: 'reconnecting' })
            scheduleReconnect()
          })
        })
      } catch (err) {
        resolveReady()
        if (stopped) return
        wsFailures += 1
        options.onError?.(err as Error)
        emitStream({ kind: 'status', status: 'reconnecting', error: (err as Error).message })
        if (wsFailures >= 2) {
          scheduleFallbackPoll()
        }
        const authFailure = (err as any)?.code === 'BOT_AUTH_REQUIRED' || (err as any)?.status === 401
        scheduleReconnect(authFailure ? 60_000 : undefined)
      }
    }

    const wake = () => {
      if (stopped) return
      rapidUntil = Date.now() + 90_000
      // If WebSocket is still connecting or down during an active send, start rapid fallback polling immediately.
      if (!wsHandle && !nodeWs) {
        scheduleFallbackPoll()
      }
    }

    const cleanup = Object.assign(
      () => {
        resolveReady()
        if (stopped) return
        stopped = true
        if (retryTimer) {
          clearTimeout(retryTimer)
          retryTimer = null
        }
        stopFallbackPolling()
        closeSocket()
      },
      { ready, wake },
    )

    if (options.signal) {
      if (options.signal.aborted) {
        cleanup()
        return cleanup
      }
      options.signal.addEventListener('abort', cleanup, { once: true })
    }

    void connect()
    return cleanup
  }
}

export const dotNativeTransport = new DotNativeTransport()

export function clearAuthCache(): void {
  dotNativeTransport.clearAuthCache()
}
