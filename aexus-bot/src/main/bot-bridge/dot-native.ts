import { randomUUID } from 'node:crypto'
import type { ChatComposerChoice } from '../../shared/bot-skills'
import type { BotBinding, BotFile, BotProvider } from '../../shared/bot-workers'
import {
  configureDotEntity,
  controlDotEntity,
  createDotEntity,
  FailedAttachmentTtlMap,
  FAILED_ATTACHMENT_TTL_MS,
  listDotComposerOptions,
  MAX_FAILED_ATTACHMENT_ENTRIES,
  pruneFailedAttachments,
  readDotAttachment,
  uploadDotAttachment,
  type DotAttachmentsContext,
} from './dot-native-attachments'
import {
  clearPersistedDotSession,
  extractDotMessageFiles,
  extractDotMessageText,
  isDotAssistantMessage,
  isDotUserMessage,
  isValidDotRoomId,
  normalizeDotMessage,
  readLocalCodexSession,
  readPersistedDotSession,
  savePersistedDotSession,
  SESSION_EXPIRY_BUFFER_MS,
  type DotRawMessage,
  type DotSession,
} from './dot-native-codec'
import { runDotNativeWatch } from './dot-native-watch'
import { getNativeWebHost } from './native-host'
import { beginVendorSendSlot } from './provider-send'
import { proxyAwareFetch } from './proxy-fetch'
import type {
  BotTransport,
  BotTransportConfigurePatch,
  BotTransportControlAction,
  BotTransportDirectoryItem,
  BotTransportMessage,
  BotTransportSendFile,
  BotTransportUploadSource,
  BotTransportWatchOptions,
} from './transport'

export {
  extractDotMessageFiles,
  extractDotMessageText,
  FAILED_ATTACHMENT_TTL_MS,
  isDotAssistantMessage,
  isDotUserMessage,
  MAX_FAILED_ATTACHMENT_ENTRIES,
  pruneFailedAttachments,
}

const DEFAULT_ORIGIN = 'https://chatgpt.com'
const ROOM_CACHE_TTL_MS = 10 * 60_000
const MAX_HISTORY_LIMIT = 32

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

export class DotNativeTransport implements BotTransport {
  readonly id = 'dot-native'

  private readonly options: DotNativeOptions
  private sessionCache: DotSession | null = null
  private roomCache: { roomId: string; name: string; at: number } | null = null
  private readonly failedAttachmentUntil: Map<string, number> = new FailedAttachmentTtlMap()
  private readonly attachmentMemCache = new Map<string, { bytes: Buffer; mimeType?: string; name?: string }>()
  private readonly attachmentsCtx: DotAttachmentsContext

  constructor(options: DotNativeOptions = {}) {
    this.options = options
    this.attachmentsCtx = {
      getOrigin: () => this.getOrigin(),
      getApiBase: () => this.getApiBase(),
      isSameOrigin: (url: string) => this.isSameOrigin(url),
      useNativeHost: () => this.useNativeHost(),
      getFetchImpl: () => this.options.fetchImpl ?? proxyAwareFetch,
      hasCustomMocks: () => Boolean(this.options.fetchImpl || this.options.origin || this.options.apiBase),
      getSession: (forceRefresh?: boolean) => this.getSession(forceRefresh),
      invalidateSession: () => this.invalidateSession(),
      resolveRoomId: (binding?: BotBinding) => this.resolveRoomId(binding),
      httpRequest: (url, init) => this.httpRequest(url, init),
      apiJson: <T = any>(endpointPath: string, opts?: Record<string, any>) =>
        this.apiJson<T>(endpointPath, opts),
      history: (binding, known, reuseOnly, repairIds) =>
        this.history(binding, known, reuseOnly, repairIds),
      stop: (binding) => this.stop(binding),
      invalidateRoomCache: () => this.invalidateRoomCache(),
      failedAttachmentUntil: this.failedAttachmentUntil,
      attachmentMemCache: this.attachmentMemCache,
    }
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
    if (
      !this.options.origin &&
      !this.options.apiBase &&
      !this.options.fetchImpl &&
      (readLocalCodexSession() || readPersistedDotSession())
    ) {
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
    this.failedAttachmentUntil.clear()
    this.attachmentMemCache.clear()
  }

  close(): void {
    this.clearAuthCache()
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

    const fetchFn = this.options.fetchImpl ?? proxyAwareFetch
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
      try {
        init.onResponseHeaders?.()
      } catch {
        /* non-fatal */
      }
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

    if (!forceRefresh && !this.options.origin && !this.options.apiBase && !this.options.fetchImpl) {
      const localCodex = readLocalCodexSession()
      if (localCodex) {
        this.sessionCache = localCodex
        return localCodex
      }
      const persisted = readPersistedDotSession()
      if (persisted) {
        this.sessionCache = persisted
        return persisted
      }
    }

    if (!this.useNativeHost() && !this.options.origin && !this.options.apiBase && !this.options.fetchImpl) {
      throw Object.assign(
        new Error('OpenAI Dot session is unavailable or expired. Sign in via Codex (~/.codex/auth.json) or https://chatgpt.com.'),
        { code: 'BOT_AUTH_REQUIRED', status: 401 },
      )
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
        new Error(`ChatGPT session check failed (HTTP ${res.status}). Sign in to OpenAI Dot to continue.`),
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
        new Error('ChatGPT session has no active access token. Sign in to OpenAI Dot to continue.'),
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
    if (!this.options.origin && !this.options.apiBase && !this.options.fetchImpl) {
      try {
        savePersistedDotSession(session)
      } catch {
        // Non-fatal cache write error.
      }
    }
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
        if (!this.options.origin && !this.options.apiBase && !this.options.fetchImpl) {
          clearPersistedDotSession()
        }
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

  async upload(binding: BotBinding, source: BotTransportUploadSource): Promise<string> {
    return await uploadDotAttachment(this.attachmentsCtx, binding, source)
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
            type: 'file',
            file_id: parsed.fileId,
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

  async readAttachment(
    binding: BotBinding,
    file: BotFile,
  ): Promise<{ bytes: Buffer; mimeType?: string; name?: string }> {
    return await readDotAttachment(this.attachmentsCtx, binding, file)
  }

  async composerOptions(
    _binding: BotBinding,
    trigger: '@' | '/',
    query = '',
    _refresh?: boolean,
  ): Promise<ChatComposerChoice[]> {
    return await listDotComposerOptions(this.attachmentsCtx, trigger, query)
  }

  supportedActions(): BotTransportControlAction[] {
    return ['interrupt', 'primary', 'new-conversation']
  }

  async create(
    _platform: BotProvider,
    input: { name: string; description: string; kind: 'private' | 'group'; members: string[]; requestId: string },
  ): Promise<BotTransportDirectoryItem> {
    return await createDotEntity(this.attachmentsCtx, input)
  }

  async configure(binding: BotBinding, patch: BotTransportConfigurePatch): Promise<void> {
    await configureDotEntity(this.attachmentsCtx, binding, patch)
  }

  async control(
    binding: BotBinding,
    action: BotTransportControlAction,
    _requestId: string,
  ): Promise<void> {
    await controlDotEntity(this.attachmentsCtx, binding, action)
  }

  async watch(binding: BotBinding, options: BotTransportWatchOptions): Promise<() => void> {
    const stopWatch = (await runDotNativeWatch(
      {
        getOrigin: () => this.getOrigin(),
        useNativeHost: () => this.useNativeHost(),
        resolveRoomId: (b) => this.resolveRoomId(b),
        fetchWsEndpoint: async () => {
          const { data, session } = await this.apiJson<{ websocket_url?: string }>('/celsius/ws/user')
          return { wsUrl: data?.websocket_url, session }
        },
        history: (b) => this.history(b),
      },
      binding,
      options,
    )) as (() => void) & { ready?: Promise<void>; wake?: (sentId: string) => void }
    const wrapped = (() => {
      this.failedAttachmentUntil.clear()
      stopWatch()
    }) as (() => void) & { ready?: Promise<void>; wake?: (sentId: string) => void }
    if (stopWatch.ready) wrapped.ready = stopWatch.ready
    if (typeof stopWatch.wake === 'function') wrapped.wake = stopWatch.wake
    return wrapped
  }
}

export const dotNativeTransport = new DotNativeTransport()

export function clearAuthCache(): void {
  dotNativeTransport.clearAuthCache()
}
