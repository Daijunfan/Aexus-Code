import { randomUUID } from 'node:crypto'
import type { ChatComposerChoice } from '../../shared/bot-skills'
import type { BotBinding, BotFile, BotProvider } from '../../shared/bot-workers'
import {
  BOT_SESSION_LOGIN_REQUIRED_MESSAGE,
  clearPersistedGrokBotSession,
  ConnectFrameDecoder,
  CURSOR_API_ORIGIN,
  decodeGrokBotEntryBody,
  DEFAULT_ONBOARDING_ORIGIN,
  DEFAULT_RPC_BASE,
  encodeConnectEnvelope,
  extractGrokAgentId,
  extractGrokEntryFiles,
  extractReplyText,
  getGrokBotSessionStorePath,
  GROKBOT_PARTITION_PROVIDER,
  grokDigest,
  inspectJwtClaims,
  isGrokAssistantEntry,
  isTokenExpired,
  MAX_KNOWN_IDS,
  readLocalGrokBotAppToken,
  readLocalGrokBotSecrets,
  readPersistedGrokBotSession,
  refreshGrokBotSessionToken,
  registerPkceSessionTokenListener,
  rememberKnownId,
  resolveGrokEntryAuthor,
  savePersistedGrokBotSession,
  SESSION_REQUIRED_METHODS,
  startGrokBotPkceLogin,
  type ConnectDecodedFrame,
  type GrokBotDecodedBody,
  type GrokBotEntryRaw,
  type GrokBotJwtClaims,
  type GrokBotPersistedSession,
  type GrokBotPkceLoginHandle,
  type GrokBotPkceLoginOptions,
} from './grok-bot-connect'
import {
  controlGrokBotEntity,
  createGrokBotEntity,
  fetchGrokAgentStatuses,
  listGrokBotComposerOptions,
  mapGrokAgentToDirectoryItem,
  readGrokBotAttachment,
  uploadGrokBotAttachment,
  type GrokBotAgentRaw,
  type GrokBotOpsContext,
} from './grok-bot-ops'
import { runGrokBotWatch } from './grok-bot-watch'
import { getNativeWebHost } from './native-host'
import { withProviderSend } from './provider-send'
import { proxyAwareFetch } from './proxy-fetch'
import type {
  BotTransport,
  BotTransportAgentLiveStatus,
  BotTransportConfigurePatch,
  BotTransportControlAction,
  BotTransportDirectoryItem,
  BotTransportMessage,
  BotTransportSendFile,
  BotTransportUploadSource,
  BotTransportWatchOptions,
} from './transport'

export {
  clearPersistedGrokBotSession,
  ConnectFrameDecoder,
  decodeGrokBotEntryBody,
  encodeConnectEnvelope,
  getGrokBotSessionStorePath,
  inspectJwtClaims,
  MAX_KNOWN_IDS,
  readLocalGrokBotAppToken,
  readLocalGrokBotSecrets,
  readPersistedGrokBotSession,
  refreshGrokBotSessionToken,
  rememberKnownId,
  savePersistedGrokBotSession,
  startGrokBotPkceLogin,
  type ConnectDecodedFrame,
  type GrokBotJwtClaims,
  type GrokBotPersistedSession,
  type GrokBotPkceLoginHandle,
  type GrokBotPkceLoginOptions,
}

const AGENTS_CACHE_TTL_MS = 10_000

export type GrokBotNativeOptions = {
  /** Override Connect RPC base URL for deterministic tests. */
  rpcBase?: string
  /** Explicit bearer token for isolated tests (NEVER reads third-party Keychain or sand-secrets.json). */
  accessToken?: string
  /** Optional custom fetch for isolated tests. */
  fetchImpl?: typeof fetch
  /** Force direct Node fetch instead of Electron NativeWebHost. */
  forceDirectNode?: boolean
}

export class GrokBotNativeTransport implements BotTransport {
  readonly id = 'grok-bot-native'

  private readonly options: GrokBotNativeOptions
  private cachedToken: string | null = null
  private agentsCache: { at: number; items: BotTransportDirectoryItem[] } | null = null
  private readonly recentlyCreated = new Map<string, { item: BotTransportDirectoryItem; expiresAt: number }>()
  private readonly skillsCacheByAgent = new Map<string, { at: number; items: ChatComposerChoice[] }>()
  private readonly recentSentAgentByRequestId = new Map<string, string>()
  private readonly opsCtx: GrokBotOpsContext

  private rememberSentRequest(requestId: string, agentId: string): void {
    if (!requestId || !agentId) return
    this.recentSentAgentByRequestId.set(requestId, agentId)
    if (this.recentSentAgentByRequestId.size > 500) {
      const oldest = this.recentSentAgentByRequestId.keys().next().value
      if (oldest) this.recentSentAgentByRequestId.delete(oldest)
    }
  }

  constructor(options: GrokBotNativeOptions = {}) {
    this.options = options
    this.opsCtx = {
      rpc: <T = any>(method: string, body: Record<string, unknown>, timeoutMs?: number) =>
        this.rpc<T>(method, body, timeoutMs),
      resolveAgentId: (binding: BotBinding) => this.resolveAgentId(binding),
      directory: (fresh?: boolean) => this.directory('grok', fresh ? { fresh: true } : undefined),
      stop: (binding: BotBinding) => this.stop(binding),
      getFetchImpl: () => this.options.fetchImpl ?? proxyAwareFetch,
      invalidateAgentsCache: () => {
        this.agentsCache = null
      },
      rememberCreated: (id: string, item: BotTransportDirectoryItem, ttlMs: number) => {
        this.recentlyCreated.set(id, { item, expiresAt: Date.now() + ttlMs })
      },
      skillsCacheByAgent: this.skillsCacheByAgent,
    }
  }

  supports(platform: BotProvider): boolean {
    return platform === 'grok'
  }

  private getRpcBase(): string {
    return (
      this.options.rpcBase ||
      process.env.AEXUS_BOT_GROK_RPC_BASE ||
      DEFAULT_RPC_BASE
    ).replace(/\/+$/, '')
  }

  private getExplicitToken(): string | undefined {
    const token =
      this.options.accessToken ||
      process.env.AEXUS_BOT_GROKBOT_TOKEN ||
      process.env.AEXUS_BOT_GROK_TOKEN
    return token?.trim() || undefined
  }

  private useNativeHost(): boolean {
    if (this.options.forceDirectNode || this.options.fetchImpl) return false
    if (this.getExplicitToken()) return false
    const host = getNativeWebHost()
    return Boolean(host?.isAvailable())
  }

  clearAuthCache(): void {
    this.cachedToken = null
    this.agentsCache = null
  }

  setSessionToken(token: string | null): void {
    this.cachedToken = token?.trim() || null
  }

  private readValidPersistedSessionToken(): string | null {
    const persisted = readPersistedGrokBotSession()
    if (!persisted?.accessToken) return null
    const claims = inspectJwtClaims(persisted.accessToken)
    if (isTokenExpired(claims)) return null
    if (claims?.type === 'web') return null
    return persisted.accessToken
  }

  private async tryChromeAuthSync(): Promise<boolean> {
    if (!this.useNativeHost() || this.getExplicitToken()) return false
    try {
      const { syncBotChromeAuth } = await import('./client')
      const res = await syncBotChromeAuth('grok')
      return Boolean(res.ok && (res.authenticated || res.imported > 0))
    } catch {
      return false
    }
  }

  private async resolveToken(forceRefresh = false, allowChromeSync = true): Promise<string> {
    const explicit = this.getExplicitToken()
    if (explicit) return explicit

    if (!forceRefresh && this.cachedToken) {
      const cachedClaims = inspectJwtClaims(this.cachedToken)
      if (!isTokenExpired(cachedClaims)) {
        if (cachedClaims?.type !== 'web') {
          return this.cachedToken
        }
        const persistedUpgrade = this.readValidPersistedSessionToken()
        if (persistedUpgrade) {
          this.cachedToken = persistedUpgrade
          return persistedUpgrade
        }
        return this.cachedToken
      }
      this.cachedToken = null
    }

    if (!forceRefresh) {
      const persistedToken = this.readValidPersistedSessionToken()
      if (persistedToken) {
        this.cachedToken = persistedToken
        return persistedToken
      }
    }

    if (!this.options.rpcBase && !this.options.fetchImpl) {
      const localAppToken = readLocalGrokBotAppToken(forceRefresh)
      if (localAppToken) {
        this.cachedToken = localAppToken
        return localAppToken
      }
    }

    if (!this.options.rpcBase || readPersistedGrokBotSession()?.refreshToken) {
      try {
        const refreshed = await refreshGrokBotSessionToken({
          fetchImpl: this.options.fetchImpl,
          force: forceRefresh,
        })
        if (refreshed?.accessToken) {
          this.cachedToken = refreshed.accessToken
          return refreshed.accessToken
        }
      } catch (err) {
        if (!this.useNativeHost() && (err as { code?: unknown })?.code === 'BOT_AUTH_REQUIRED') {
          throw err
        }
      }
    }

    if (this.useNativeHost()) {
      const host = getNativeWebHost()!
      const cookieUrls: Array<string | undefined> = [DEFAULT_ONBOARDING_ORIGIN, CURSOR_API_ORIGIN, undefined]
      for (const cookieUrl of cookieUrls) {
        try {
          const cookies = await host.getCookies(GROKBOT_PARTITION_PROVIDER, cookieUrl)
          const sessionCookie = cookies.find((c) =>
            /^(?:WorkosCursorSessionToken|cursor_access_token|cursor_session|access_token)$/i.test(c.name),
          )
          if (sessionCookie?.value) {
            let raw = sessionCookie.value
            try {
              raw = decodeURIComponent(sessionCookie.value)
            } catch {
              // Keep raw cookie value if it contains unescaped '%' sequences.
            }
            const token = raw.includes('::') ? raw.split('::').slice(1).join('::') : raw
            const trimmed = token.trim()
            if (trimmed && !isTokenExpired(inspectJwtClaims(trimmed))) {
              this.cachedToken = trimmed
              return this.cachedToken
            }
          }
        } catch {
          // Try next cookie lookup URL.
        }
      }
      if (allowChromeSync && (await this.tryChromeAuthSync())) {
        return await this.resolveToken(true, false)
      }
    }

    throw Object.assign(
      new Error('Grok Bot native session is not signed in. Sign in to Grok Bot to enable Grok Bot Connect RPC.'),
      { code: 'BOT_AUTH_REQUIRED', status: 401 },
    )
  }

  async isReady(platform: BotProvider): Promise<boolean> {
    if (platform !== 'grok') return false
    if (this.getExplicitToken()) return true
    if (this.cachedToken && !isTokenExpired(inspectJwtClaims(this.cachedToken))) return true
    if (this.readValidPersistedSessionToken()) return true
    if (!this.options.rpcBase && !this.options.fetchImpl && readLocalGrokBotAppToken(false)) return true
    const hasRefresh = Boolean(
      readPersistedGrokBotSession()?.refreshToken ||
        (!this.options.rpcBase && !this.options.fetchImpl && readLocalGrokBotSecrets(false)?.refreshToken),
    )
    if (!this.useNativeHost() && !hasRefresh) return false
    try {
      await this.resolveToken(false)
      return true
    } catch {
      return false
    }
  }

  private unaryHeaders(token: string): Record<string, string> {
    return {
      authorization: `Bearer ${token}`,
      'connect-protocol-version': '1',
      'connect-accept-encoding': 'identity',
      'content-type': 'application/json',
      accept: 'application/json',
    }
  }

  private streamHeaders(token: string): Record<string, string> {
    return {
      authorization: `Bearer ${token}`,
      'connect-protocol-version': '1',
      'connect-accept-encoding': 'identity',
      'content-type': 'application/connect+json',
      accept: 'application/connect+json',
    }
  }

  private async rpc<T = any>(
    method: string,
    body: Record<string, unknown>,
    timeoutMs = 45_000,
  ): Promise<T> {
    const run = async (forceRefresh: boolean, allowChromeSync = true) => {
      const token = await this.resolveToken(forceRefresh, allowChromeSync)
      const url = `${this.getRpcBase()}/${method}`
      const headers = this.unaryHeaders(token)
      const payload = JSON.stringify(body)

      if (this.useNativeHost()) {
        const host = getNativeWebHost()!
        let res
        try {
          res = await host.fetchInSession(GROKBOT_PARTITION_PROVIDER, url, {
            method: 'POST',
            headers,
            body: payload,
            timeoutMs,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (/ERR_CONNECTION_CLOSED|ERR_HTTP2|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg)) {
            await new Promise((r) => setTimeout(r, 300))
            res = await host.fetchInSession(GROKBOT_PARTITION_PROVIDER, url, {
              method: 'POST',
              headers,
              body: payload,
              timeoutMs,
            })
          } else {
            throw err
          }
        }
        return { res, token }
      }

      const fetchFn = this.options.fetchImpl ?? proxyAwareFetch
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      timer.unref?.()
      try {
        const response = await fetchFn(url, {
          method: 'POST',
          headers,
          body: payload,
          signal: controller.signal,
        })
        const bodyText = await response.text()
        const respHeaders: Record<string, string> = {}
        response.headers.forEach((v, k) => {
          respHeaders[k.toLowerCase()] = v
        })
        return {
          res: {
            ok: response.ok,
            status: response.status,
            statusText: response.statusText,
            headers: respHeaders,
            bodyText,
          },
          token,
        }
      } finally {
        clearTimeout(timer)
      }
    }

    let { res, token } = await run(false)
    if ((res.status === 401 || res.status === 403) && !this.getExplicitToken()) {
      this.cachedToken = null
      ;({ res, token } = await run(true, false))
    }

    const tokenClaims = inspectJwtClaims(token)
    if (
      (res.status === 401 || res.status === 403) &&
      SESSION_REQUIRED_METHODS.has(method) &&
      tokenClaims?.type === 'web'
    ) {
      throw Object.assign(new Error(BOT_SESSION_LOGIN_REQUIRED_MESSAGE), {
        code: 'BOT_SESSION_LOGIN_REQUIRED',
        status: res.status,
      })
    }

    if ((res.status === 401 || res.status === 403) && !this.getExplicitToken() && (await this.tryChromeAuthSync())) {
      this.cachedToken = null
      ;({ res, token } = await run(true, false))
    }

    if (res.status === 401 || res.status === 403) {
      if (SESSION_REQUIRED_METHODS.has(method) && inspectJwtClaims(token)?.type === 'web') {
        throw Object.assign(new Error(BOT_SESSION_LOGIN_REQUIRED_MESSAGE), {
          code: 'BOT_SESSION_LOGIN_REQUIRED',
          status: res.status,
        })
      }
      throw Object.assign(
        new Error(`Grok Bot RPC ${method} rejected session (${res.status}). Sign in again.`),
        { code: 'BOT_AUTH_REQUIRED', status: res.status },
      )
    }
    if (!res.ok) {
      throw Object.assign(
        new Error(`Grok Bot RPC ${method} failed (HTTP ${res.status}): ${res.bodyText.slice(0, 500)}`),
        { code: 'GROK_BOT_RPC_ERROR', status: res.status },
      )
    }
    if (!res.bodyText.trim()) return {} as T
    try {
      return JSON.parse(res.bodyText) as T
    } catch {
      return {} as T
    }
  }

  private async resolveAgentId(binding: BotBinding): Promise<string> {
    const candidate = binding.nativeId || binding.remoteId
    if (candidate && !candidate.startsWith('browser_')) return candidate
    const agents = await this.directory('grok')
    if (!agents.length) {
      throw new Error('No Grok Bot agents available for this account.')
    }
    return agents[0].nativeId
  }

  async directory(platform: BotProvider, opts?: { fresh?: boolean }): Promise<BotTransportDirectoryItem[]> {
    if (platform !== 'grok') return []
    if (!opts?.fresh && this.agentsCache && Date.now() - this.agentsCache.at < AGENTS_CACHE_TTL_MS) {
      return this.agentsCache.items
    }
    const data = await this.rpc<{ agents?: GrokBotAgentRaw[] }>('ListGrokBotAgents', {
      includeTeamAgents: true,
    })
    const all = Array.isArray(data?.agents) ? data.agents : []
    const items: BotTransportDirectoryItem[] = []
    for (const raw of all) {
      const mapped = mapGrokAgentToDirectoryItem(raw)
      if (mapped) items.push(mapped)
    }

    const now = Date.now()
    const seenIds = new Set(items.map((item) => item.nativeId))
    for (const [id, entry] of this.recentlyCreated) {
      if (entry.expiresAt <= now || seenIds.has(id)) {
        this.recentlyCreated.delete(id)
        continue
      }
      items.push(entry.item)
    }

    this.agentsCache = { at: now, items }
    return items
  }

  async statuses(platform: BotProvider, agentIds: string[]): Promise<BotTransportAgentLiveStatus[]> {
    if (platform !== 'grok' || !agentIds.length) return []
    return await fetchGrokAgentStatuses(this.opsCtx, agentIds)
  }

  async surface(binding: BotBinding): Promise<void> {
    await this.resolveToken(false)
    await this.resolveAgentId(binding)
  }

  private async listEntries(
    agentId: string,
    limitOrOpts: number | { limit?: number; paginate?: boolean; known?: Set<string> } = 50,
  ): Promise<Array<GrokBotEntryRaw & { decoded: GrokBotDecodedBody }>> {
    const opts = typeof limitOrOpts === 'number' ? { limit: limitOrOpts, paginate: false } : limitOrOpts
    const pageLimit = Math.min(50, Math.max(10, opts.limit ?? 50))
    const maxPages = opts.paginate ? 10 : 1
    const maxEntries = 500
    const dedup = new Map<string, GrokBotEntryRaw & { decoded: GrokBotDecodedBody }>()
    let beforeSeq: string | undefined
    let prevMinSeq: number | null = null

    for (let pageIdx = 0; pageIdx < maxPages && dedup.size < maxEntries; pageIdx += 1) {
      const data = await this.rpc<{ entries?: GrokBotEntryRaw[] }>('ListGrokBotTranscriptEntries', {
        agentId,
        generation: '0',
        ...(beforeSeq ? { beforeSeq } : {}),
        limit: pageLimit,
        sessionId: '',
      })
      const entries = Array.isArray(data?.entries) ? data.entries : []
      if (!entries.length) break

      let pageMinSeq: number | null = null
      let allKnownOnPage = Boolean(opts.known && opts.known.size > 0)
      for (const entry of entries) {
        const seqNum = Number(entry.seq)
        if (Number.isFinite(seqNum) && seqNum > 0 && (pageMinSeq === null || seqNum < pageMinSeq)) {
          pageMinSeq = seqNum
        }
        const key = entry.entryId || `seq-${entry.seq ?? ''}`
        if (opts.known && !opts.known.has(key)) {
          allKnownOnPage = false
        }
        const decoded = decodeGrokBotEntryBody(entry)
        if (decoded && !dedup.has(key)) {
          dedup.set(key, { ...entry, decoded })
        }
      }

      if (!opts.paginate) break
      if (entries.length < pageLimit) break
      if (allKnownOnPage) break
      if (pageMinSeq === null || pageMinSeq <= 1) break
      if (prevMinSeq !== null && pageMinSeq >= prevMinSeq) break
      prevMinSeq = pageMinSeq
      beforeSeq = String(pageMinSeq)
    }

    return [...dedup.values()]
  }

  async history(binding: BotBinding, known?: Set<string>, _reuseOnly?: boolean): Promise<BotTransportMessage[]> {
    const agentId = await this.resolveAgentId(binding)
    const isGroup = binding.kind === 'group' || Boolean(binding.participantIds?.length)
    const entries = await this.listEntries(agentId, { limit: 50, paginate: true, known })
    const asc = [...entries].sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))

    const messages: BotTransportMessage[] = []
    for (const entry of asc) {
      const entryAgentId = extractGrokAgentId(entry) || extractGrokAgentId(entry.decoded)
      if (!isGroup && entryAgentId && entryAgentId !== agentId) continue
      const body = entry.decoded
      const id = entry.entryId || `seq-${entry.seq ?? 0}`
      const createdAt = Number.isFinite(Number(body.timestampMs)) ? Number(body.timestampMs) : Date.now()
      const cursor = String(entry.updatedSeq || entry.seq || id)
      const files = extractGrokEntryFiles(body)

      if (entry.entryKind === 'message' && body.role === 'user') {
        const text = typeof body.content === 'string' ? body.content : ''
        if (!text.trim() && files.length === 0) continue
        messages.push({
          id,
          revision: grokDigest([text, files.map((f) => f.remotePath).join(',')]),
          cursor,
          role: 'user',
          text,
          createdAt,
          visibleTimestamp: Boolean(body.timestampMs),
          ...(body.clientNonce || body.requestId ? { requestId: body.clientNonce || body.requestId } : {}),
          files,
        })
      } else if (isGrokAssistantEntry(entry.entryKind, body, isGroup)) {
        const text = extractReplyText(body)
        if (!text.trim() && files.length === 0) continue
        const meta = resolveGrokEntryAuthor(body, entryAgentId, agentId)
        messages.push({
          id,
          revision: grokDigest([
            text,
            files.map((f) => f.remotePath).join(','),
            meta.authorAgentId || '',
            meta.authorName || '',
            meta.toAgent || '',
            meta.fromAgent || '',
          ]),
          cursor,
          role: 'assistant',
          text,
          createdAt,
          visibleTimestamp: Boolean(body.timestampMs),
          ...meta,
          ...(body.requestId ? { requestId: body.requestId } : {}),
          files,
        })
      }
    }

    messages.sort((a, b) => a.createdAt - b.createdAt)
    return messages
  }

  async send(
    binding: BotBinding,
    text: string,
    requestId: string,
    files: BotTransportSendFile[],
    replyTo?: string,
    selections?: ChatComposerChoice[],
  ): Promise<{ id: string; accepted: true }> {
    const agentId = await this.resolveAgentId(binding)
    const messageId = requestId?.trim() || randomUUID()
    this.rememberSentRequest(messageId, agentId)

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

    const attachmentPaths = (files ?? []).map((f) => f.path).filter(Boolean)
    const attachmentNames = (files ?? []).map((f) => f.name).filter(Boolean)

    const sent = await withProviderSend('grokbot', () =>
      this.rpc<{
        messageId?: string
        dispatched?: boolean
        refusal?: { message?: string; failureCode?: string }
      }>('SendGrokBotUserMessage', {
        agentId,
        messageId,
        text: finalText,
        sentAtMs: Date.now(),
        sessionId: '',
        ...(replyTo ? { replyToId: replyTo } : {}),
        ...(attachmentPaths.length ? { attachmentPaths, attachmentNames } : {}),
      }),
    )

    if (sent?.refusal) {
      const detail = sent.refusal.message || sent.refusal.failureCode || 'unknown refusal'
      throw new Error(`Grok Bot refused message: ${detail}`)
    }
    if (sent?.dispatched === false) {
      throw new Error('Grok Bot did not dispatch the message. Verify the agent is active.')
    }

    return {
      id: sent?.messageId || messageId,
      accepted: true,
    }
  }

  async stop(binding: BotBinding): Promise<{ stopped: boolean }> {
    const agentId = await this.resolveAgentId(binding)
    try {
      const res = await this.rpc<{ hadActiveRun?: boolean }>('InterruptGrokBotAgentRun', {
        agentId,
        reason: 'user_interrupt',
        sessionId: '',
      })
      return { stopped: Boolean(res?.hadActiveRun ?? true) }
    } catch {
      return { stopped: false }
    }
  }

  async upload(binding: BotBinding, source: BotTransportUploadSource): Promise<string> {
    return await uploadGrokBotAttachment(this.opsCtx, binding, source)
  }

  async readAttachment(
    _binding: BotBinding,
    file: BotFile,
  ): Promise<{ bytes: Buffer; mimeType?: string; name?: string }> {
    return await readGrokBotAttachment(this.opsCtx, file)
  }

  async composerOptions(
    binding: BotBinding,
    trigger: '@' | '/',
    query = '',
    refresh?: boolean,
  ): Promise<ChatComposerChoice[]> {
    return await listGrokBotComposerOptions(this.opsCtx, binding, trigger, query, refresh)
  }

  supportedActions(_platform: BotProvider, item: BotTransportDirectoryItem): BotTransportControlAction[] {
    return item.kind === 'group'
      ? ['interrupt', 'new-conversation']
      : ['interrupt', 'primary', 'new-conversation', 'duplicate']
  }

  async create(
    _platform: BotProvider,
    input: {
      name: string
      description: string
      kind: 'private' | 'group'
      members: string[]
      requestId: string
      title?: string
      grokShape?: string
      grokColor?: string
    },
  ): Promise<BotTransportDirectoryItem> {
    return await createGrokBotEntity(this.opsCtx, input)
  }

  async delete(binding: BotBinding): Promise<void> {
    const id = await this.resolveAgentId(binding)
    await this.rpc('DeleteGrokBotAgent', { id })
    this.recentlyCreated.delete(id)
    this.agentsCache = null
  }

  async configure(binding: BotBinding, patch: BotTransportConfigurePatch): Promise<void> {
    const id = await this.resolveAgentId(binding)
    await this.rpc('UpdateGrokBotAgent', {
      id,
      partialUpdate: true,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.grokShape !== undefined ? { avatarShape: patch.grokShape } : {}),
      ...(patch.grokColor !== undefined ? { avatarColor: patch.grokColor } : {}),
    })
    const cached = this.recentlyCreated.get(id)
    if (cached) {
      cached.item = {
        ...cached.item,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.grokShape !== undefined ? { grokShape: patch.grokShape } : {}),
        ...(patch.grokColor !== undefined ? { grokColor: patch.grokColor } : {}),
      }
    }
    this.agentsCache = null
  }

  async setMembers(binding: BotBinding, members: string[]): Promise<void> {
    const agentId = await this.resolveAgentId(binding)
    await this.rpc('SetGrokBotRoomMembers', { agentId, memberAgentIds: members })
    const cached = this.recentlyCreated.get(agentId)
    if (cached) {
      cached.item = { ...cached.item, members: [...members] }
    }
    this.agentsCache = null
  }

  async control(
    binding: BotBinding,
    action: BotTransportControlAction,
    _requestId: string,
  ): Promise<BotTransportDirectoryItem | void> {
    return await controlGrokBotEntity(this.opsCtx, binding, action)
  }

  async watch(binding: BotBinding, options: BotTransportWatchOptions): Promise<() => void> {
    return await runGrokBotWatch(
      {
        getRpcBase: () => this.getRpcBase(),
        getExplicitToken: () => this.getExplicitToken(),
        useNativeHost: () => this.useNativeHost(),
        getFetchImpl: () => this.options.fetchImpl ?? proxyAwareFetch,
        resolveToken: (forceRefresh) => this.resolveToken(forceRefresh),
        invalidateCachedToken: () => {
          this.cachedToken = null
        },
        resolveAgentId: (b) => this.resolveAgentId(b),
        listEntries: (agentId, limit) => this.listEntries(agentId, limit),
        streamHeaders: (token) => this.streamHeaders(token),
        getSentOwner: (reqId) => this.recentSentAgentByRequestId.get(reqId),
      },
      binding,
      options,
    )
  }
}

export const grokBotNativeTransport = new GrokBotNativeTransport()
registerPkceSessionTokenListener((token) => grokBotNativeTransport.setSessionToken(token))

export function clearAuthCache(): void {
  grokBotNativeTransport.clearAuthCache()
}
