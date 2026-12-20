import type {
  ChatAttachmentDescriptor,
  ChatChromeConversation,
  ChatComposerChoice,
  ChatComposerTrigger,
  ChatConnectorItem,
  ChatInteractiveAction,
  ChatProtocolMetrics,
  ChatProviderModelOption,
} from '../../../shared/chats'
import { normalizeConnectorKey } from '../../../shared/chats-capabilities'
import type { NativeAuthStatus, NativeFetchInit, NativeFetchResponse, NativeWebHost } from '../../bot-bridge/native-host'
import {
  absorbChatGptConnectorPayload,
  fetchChatGptJsonViaWarmView,
  parseChatGptConversationData,
  parseChatGptModelsResponse,
  readLocalCodexFallbackSession,
  resolveChatGptFileServiceImages,
  uploadChatGptAttachments,
} from './chatgpt-conversations'
import { runChatGptOfficialViewSend } from './chatgpt-official-view'
import {
  buildChatGptUrl,
  CHATGPT_AUTH_REQUIRED_MSG,
  CHATGPT_BACKEND,
  CHATGPT_INPUT_SELECTORS,
  CHATGPT_ORIGIN,
  CHATGPT_STOP_SELECTORS,
  CHATGPT_TURN_SELECTORS,
  DEFAULT_CHATGPT_EFFORTS,
  DEFAULT_CHATGPT_TOOLS,
  extractChatGptConversationId,
  runChatGptWireSend,
  type ChatGptOfficialViewSink,
  type ChatGptSessionCache,
} from './chatgpt-protocol'
import { DOM_IS_VISIBLE_SNIPPET } from './dom-snippets'
import { runNativeInteractiveAction, type NativeDriverStreamState } from './interactive-action'
import { buildViewIife } from './js-eval'
import {
  stageNativeGeneratedImage,
  stageNativeGeneratedImageData,
  type NativeConversationHistory,
  type NativeMetaAndModels,
  type NativeProtocolDiagnostics,
  type NativeProviderDriver,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import { discoverComposerOptionsInNativeView } from './webview-helper'

export class ChatGptNativeDriver implements NativeProviderDriver {
  readonly providerId = 'chatgpt' as const
  private sessionCache: ChatGptSessionCache | null = null
  private cachedModels: { at: number; models: ChatProviderModelOption[]; currentModel: string } | null = null
  private cachedConnectors: { at: number; items: ChatConnectorItem[] } | null = null
  private readonly gizmoIdByName = new Map<string, string>()
  private readonly connectorIdByName = new Map<string, string>()
  private readonly lastNodeByConversation = new Map<string, string>()
  private preferOfficialViewUntil = 0
  private readonly modelSlugByName = new Map<string, string>()
  private lastMetrics: ChatProtocolMetrics | undefined
  private lastUpdatedAt: string | undefined
  private activeStreams = 0
  private readonly activeStops = new Map<string, () => Promise<void>>()

  private viewKey(characterId?: string): string {
    return characterId ? `chatgpt:${characterId}` : 'chatgpt:pool'
  }

  clearAuthCache(): void {
    this.sessionCache = null
    this.cachedModels = null
    this.cachedConnectors = null
    this.preferOfficialViewUntil = 0
  }

  private resolveModelSlug(requested?: string): string {
    const clean = String(requested || '').trim()
    if (!clean) return 'auto'
    const mapped = this.modelSlugByName.get(clean.toLowerCase())
    if (mapped) return mapped
    if (/^[a-z0-9._-]+$/i.test(clean) && !/\s/.test(clean)) return clean
    return 'auto'
  }

  private async resolveSession(host: NativeWebHost, force = false): Promise<ChatGptSessionCache | null> {
    if (!force && this.sessionCache && Date.now() < this.sessionCache.expiresAt) {
      return this.sessionCache
    }
    try {
      const res = await host.fetchInSession('chatgpt', `${CHATGPT_ORIGIN}/api/auth/session`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeoutMs: 8000,
      })
      if (res.ok) {
        const parsed = JSON.parse(res.bodyText || '{}') as Record<string, any>
        const accessToken = typeof parsed?.accessToken === 'string' ? parsed.accessToken.trim() : ''
        if (accessToken) {
          const accountId =
            typeof parsed?.account?.id === 'string'
              ? parsed.account.id
              : typeof parsed?.user?.account_id === 'string'
                ? parsed.user.account_id
                : undefined
          const email = typeof parsed?.user?.email === 'string' ? parsed.user.email : undefined
          this.sessionCache = {
            accessToken,
            accountId,
            email,
            expiresAt: Date.now() + 4 * 60 * 1000,
          }
          return this.sessionCache
        }
      }
      if (
        (res.status === 403 || res.status === 503) &&
        (/challenge/i.test(res.headers['cf-mitigated'] || '') ||
          /Just a moment|Performing security verification|cf-browser-verification|challenges\.cloudflare\.com/i.test(
            res.bodyText || '',
          ))
      ) {
        throw Object.assign(
          new Error(
            'NATIVE_CHALLENGE_REQUIRED: ChatGPT security verification required. Click "Verify in App" to complete it and retry.',
          ),
          { code: 'NATIVE_CHALLENGE_REQUIRED', status: res.status },
        )
      }
    } catch (err) {
      if ((err as { code?: string })?.code === 'NATIVE_CHALLENGE_REQUIRED') throw err
      // Fall through to local Codex OAuth fallback.
    }
    const localCodex = readLocalCodexFallbackSession()
    if (localCodex) {
      this.sessionCache = localCodex
      return localCodex
    }
    return null
  }

  private authHeaders(session: ChatGptSessionCache, extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Bearer ${session.accessToken}`,
      origin: CHATGPT_ORIGIN,
      referer: `${CHATGPT_ORIGIN}/`,
      'oai-language': 'zh-CN',
      ...(session.accountId ? { 'chatgpt-account-id': session.accountId } : {}),
      ...extra,
    }
  }

  private async fetchWithAuthRetry(
    host: NativeWebHost,
    url: string,
    init: Omit<NativeFetchInit, 'headers'> & { headers?: Record<string, string> } = {},
  ): Promise<{ res: NativeFetchResponse; session: ChatGptSessionCache }> {
    let session = await this.resolveSession(host, false)
    if (!session) {
      throw Object.assign(new Error(CHATGPT_AUTH_REQUIRED_MSG), {
        code: 'NATIVE_AUTH_REQUIRED',
        status: 401,
      })
    }
    const doFetch = async (sess: ChatGptSessionCache): Promise<NativeFetchResponse> => {
      try {
        return await host.fetchInSession('chatgpt', url, {
          ...init,
          headers: this.authHeaders(sess, init.headers),
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/ERR_CONNECTION_CLOSED|ERR_HTTP2|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 300))
          return await host.fetchInSession('chatgpt', url, {
            ...init,
            headers: this.authHeaders(sess, init.headers),
          })
        }
        throw err
      }
    }
    let res = await doFetch(session)
    if (res.status === 401) {
      this.sessionCache = null
      const refreshed = await this.resolveSession(host, true)
      if (!refreshed) {
        throw Object.assign(new Error(CHATGPT_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }
      session = refreshed
      res = await doFetch(session)
    }
    return { res, session }
  }

  private async stageChatGptImage(
    host: NativeWebHost,
    imageUrl: string,
    session?: ChatGptSessionCache | null,
  ): Promise<string | null> {
    const clean = String(imageUrl || '').trim()
    if (!clean) return null
    if (clean.startsWith('data:image/')) {
      return stageNativeGeneratedImageData('chatgpt', clean)
    }
    let headers: Record<string, string> | undefined
    if (/^https:\/\/(?:www\.)?chatgpt\.com\//i.test(clean)) {
      const sess = session ?? (await this.resolveSession(host, false).catch(() => null))
      if (sess) {
        headers = this.authHeaders(sess, { accept: 'image/*,*/*' })
      }
    }
    return stageNativeGeneratedImage(host, 'chatgpt', clean, headers)
  }

  private async fetchJsonViaWarmView<T = Record<string, any>>(
    host: NativeWebHost,
    url: string,
    viewKey?: string,
  ): Promise<T | null> {
    return fetchChatGptJsonViaWarmView<T>(host, url, viewKey || this.viewKey())
  }

  async checkAuth(host: NativeWebHost): Promise<NativeAuthStatus> {
    try {
      const session = await this.resolveSession(host, true)
      if (session) {
        return {
          providerId: 'chatgpt',
          authenticated: true,
          state: 'ready',
          ...(session.email ? { email: session.email, accountLabel: session.email } : {}),
          url: `${CHATGPT_ORIGIN}/`,
          checkedAt: new Date().toISOString(),
          detail: session.email ? `${session.email} signed in` : 'ChatGPT native session signed in',
        }
      }
    } catch (err) {
      if ((err as { code?: string })?.code === 'NATIVE_CHALLENGE_REQUIRED') {
        return {
          providerId: 'chatgpt',
          authenticated: false,
          state: 'challenge_required',
          url: `${CHATGPT_ORIGIN}/`,
          checkedAt: new Date().toISOString(),
          detail: 'ChatGPT security verification required. Click "Verify in App" to complete it.',
        }
      }
    }
    return host.getAuthStatus('chatgpt')
  }

  async getMetaAndModels(
    host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; fresh?: boolean },
  ): Promise<NativeMetaAndModels> {
    if (opts?.fresh) {
      this.sessionCache = null
      this.cachedModels = null
    }
    const cacheFresh = !opts?.fresh && this.cachedModels && Date.now() - this.cachedModels.at < 60_000
    const models: ChatProviderModelOption[] = cacheFresh
      ? this.cachedModels!.models.map((m) => ({ ...m }))
      : []
    let currentModel = cacheFresh ? this.cachedModels!.currentModel : ''

    if (!cacheFresh) {
      const { res } = await this.fetchWithAuthRetry(host, `${CHATGPT_BACKEND}/models`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeoutMs: 10000,
      })

      if (res.ok) {
        try {
          const parsed = parseChatGptModelsResponse(res.bodyText || '{}', this.modelSlugByName)
          models.push(...parsed.models)
          currentModel = parsed.currentModel
          if (models.length > 0) {
            this.cachedModels = { at: Date.now(), models: models.map((m) => ({ ...m })), currentModel }
          }
        } catch {
          // Non-fatal; preserve empty/fallback models.
        }
      }
    }

    const connectors = await this.getConnectors(host, {
      characterId: opts?.characterId,
      sessionUrl: opts?.sessionUrl,
      fresh: opts?.fresh,
    }).catch(() => [])

    return {
      providerId: 'chatgpt',
      currentModel,
      models,
      currentEffort: 'Medium',
      efforts: DEFAULT_CHATGPT_EFFORTS.map((e) => ({ ...e })),
      tools: DEFAULT_CHATGPT_TOOLS.map((t) => ({ ...t })),
      toolsVerified: true,
      connectors,
      supportsUpload: true,
      supportsTempChat: true,
      currentUrl: opts?.sessionUrl || `${CHATGPT_ORIGIN}/`,
    }
  }

  async getConnectors(
    host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; activeIds?: readonly string[]; fresh?: boolean },
  ): Promise<ChatConnectorItem[]> {
    const activeSet = new Set((opts?.activeIds ?? []).map((id) => normalizeConnectorKey(id).toLowerCase()))
    const applyActive = (items: ChatConnectorItem[]) =>
      items.map((item) => {
        const rawId =
          this.connectorIdByName.get(item.id.toLowerCase()) || this.gizmoIdByName.get(item.id.toLowerCase()) || ''
        return {
          ...item,
          enabled: activeSet.has(item.id.toLowerCase()) || (rawId ? activeSet.has(rawId.toLowerCase()) : false),
        }
      })

    if (
      !opts?.fresh &&
      this.cachedConnectors &&
      Date.now() - this.cachedConnectors.at < 60_000 &&
      this.cachedConnectors.items.length > 0
    ) {
      return applyActive(this.cachedConnectors.items)
    }

    const discovered = new Map<string, ChatConnectorItem>()
    const registerItem = (raw: {
      remoteId?: string
      name?: string
      description?: string
      kind?: ChatConnectorItem['kind']
    }) => {
      const rawName = String(raw.name || '').trim()
      if (!rawName || rawName.length > 100) return
      const normId = normalizeConnectorKey(rawName)
      const key = normId.toLowerCase()
      const remoteId = String(raw.remoteId || '').trim()
      if (!rawName || /^(?:icon|avatar|logo|image|menu|button|send|stop|attach|voice|more)$/i.test(rawName)) return
      if (remoteId.startsWith('g-')) this.gizmoIdByName.set(key, remoteId)
      else if (remoteId) this.connectorIdByName.set(key, remoteId)
      const existing = discovered.get(key)
      discovered.set(key, {
        id: normId,
        name: existing?.name || rawName,
        label: existing?.label || rawName,
        description: raw.description || existing?.description,
        providerId: 'chatgpt',
        kind: raw.kind || existing?.kind || (remoteId.startsWith('g-') ? 'app' : 'connector'),
        enabled: activeSet.has(key) || (remoteId ? activeSet.has(remoteId.toLowerCase()) : false),
        available: true,
        trigger: '@',
      })
    }

    const endpoints = [
      `${CHATGPT_BACKEND}/gizmos/bootstrap`,
      `${CHATGPT_BACKEND}/gizmos/snorlax/sidebar`,
      `${CHATGPT_BACKEND}/gizmos/discovery/mine`,
      `${CHATGPT_BACKEND}/aip/connectors/links`,
      `${CHATGPT_BACKEND}/aip/connectors`,
      `${CHATGPT_BACKEND}/connectors/links`,
      `${CHATGPT_BACKEND}/connectors`,
    ]
    let anyNetworkError = false
    await Promise.all(
      endpoints.map(async (url) => {
        try {
          const { res } = await this.fetchWithAuthRetry(host, url, {
            method: 'GET',
            headers: { accept: 'application/json' },
            timeoutMs: 6000,
          })
          if (!res.ok) return
          const data = JSON.parse(res.bodyText || '{}') as Record<string, any>
          absorbChatGptConnectorPayload(data, registerItem)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (/ERR_CONNECTION_CLOSED|ERR_HTTP2|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg)) {
            anyNetworkError = true
          }
        }
      }),
    )

    if (discovered.size === 0 && anyNetworkError && host.isAvailable()) {
      const viewKey = this.viewKey()
      for (const relUrl of [
        '/backend-api/gizmos/bootstrap',
        '/backend-api/aip/connectors/links',
        '/backend-api/connectors/links',
      ]) {
        const data = await this.fetchJsonViaWarmView<Record<string, any>>(host, relUrl, viewKey)
        absorbChatGptConnectorPayload(data, registerItem)
      }
    }

    if ((discovered.size === 0 || opts?.fresh) && host.isAvailable()) {
      try {
        const probeViewKey = this.viewKey()
        await host.ensureView(probeViewKey, 'chatgpt', `${CHATGPT_ORIGIN}/`)
        const liveChoices = await discoverComposerOptionsInNativeView(host, probeViewKey, {
          providerId: 'chatgpt',
          inputSelectors: CHATGPT_INPUT_SELECTORS,
          trigger: '@',
          query: '',
          includeAppsMenu: true,
        })
        for (const choice of liveChoices) {
          registerItem({
            name: choice.label,
            description: choice.description,
            kind: choice.kind === 'skill' ? 'plugin' : 'app',
          })
        }
      } catch {
        // Non-fatal: keep whatever backend endpoints returned.
      }
    }

    const items = [...discovered.values()]
    if (items.length > 0) {
      this.cachedConnectors = { at: Date.now(), items }
    }
    return applyActive(items)
  }

  async getComposerOptions(
    host: NativeWebHost,
    opts: {
      characterId: string
      sessionUrl?: string | null
      trigger: ChatComposerTrigger
      query: string
      refresh?: boolean
    },
  ): Promise<ChatComposerChoice[]> {
    const term = opts.query.trim().toLowerCase()
    if (opts.trigger === '@') {
      const connectors = await this.getConnectors(host, {
        characterId: opts.characterId,
        sessionUrl: opts.sessionUrl,
        fresh: opts.refresh,
      })
      return connectors
        .filter(
          (item) =>
            !term ||
            item.name.toLowerCase().includes(term) ||
            (item.description || '').toLowerCase().includes(term),
        )
        .map((item) => ({
          trigger: '@' as const,
          query: opts.query,
          label: item.label || item.name,
          description: item.description,
          kind: item.kind === 'plugin' ? ('skill' as const) : ('app' as const),
          origin: 'apps-menu' as const,
        }))
    }
    return DEFAULT_CHATGPT_TOOLS
      .filter((tool) => !term || tool.name.toLowerCase().includes(term) || tool.id.includes(term))
      .map((tool) => ({
        trigger: '/' as const,
        query: opts.query,
        label: tool.name,
        kind: 'tool' as const,
      }))
  }

  async listConversations(
    host: NativeWebHost,
    opts?: { limit?: number; offset?: number; query?: string },
  ): Promise<ChatChromeConversation[]> {
    const limit = Math.min(100, Math.max(1, opts?.limit ?? 40))
    const offset = Math.max(0, opts?.offset ?? 0)
    const term = (opts?.query || '').trim().toLowerCase()
    const mapItems = (data: { items?: Array<{ id?: string; title?: string }> } | null) =>
      (data?.items ?? [])
        .filter((item) => item?.id)
        .map((item) => ({
          id: String(item.id),
          title: String(item.title || 'ChatGPT Conversation').trim(),
          url: buildChatGptUrl(String(item.id)),
        }))
        .filter((item) => !term || item.title.toLowerCase().includes(term))
    try {
      const { res } = await this.fetchWithAuthRetry(
        host,
        `${CHATGPT_BACKEND}/conversations?offset=${offset}&limit=${limit}&order=updated`,
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          timeoutMs: 10000,
        },
      )
      if (res.ok) {
        const data = JSON.parse(res.bodyText || '{}') as { items?: Array<{ id?: string; title?: string }> }
        return mapItems(data)
      }
    } catch {
      // Fall through to warm-WebView in-page fetch below.
    }
    const viaView = await this.fetchJsonViaWarmView<{ items?: Array<{ id?: string; title?: string }> }>(
      host,
      `/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`,
    )
    return mapItems(viaView)
  }

  async readConversation(
    host: NativeWebHost,
    opts: { url?: string; remoteConversationId?: string; title?: string },
  ): Promise<NativeConversationHistory> {
    let conversationId = opts.remoteConversationId || extractChatGptConversationId(opts.url)
    if (!conversationId && opts.title) {
      const list = await this.listConversations(host, { limit: 50, query: opts.title })
      const exact = list.find((c) => c.title.toLowerCase() === opts.title!.trim().toLowerCase()) ?? list[0]
      conversationId = exact?.id
    }
    if (!conversationId) {
      throw new Error('Provide a valid ChatGPT conversation URL or title.')
    }

    let data: Record<string, any> | null = null
    let lastStatus = 0
    try {
      const { res } = await this.fetchWithAuthRetry(
        host,
        `${CHATGPT_BACKEND}/conversation/${encodeURIComponent(conversationId)}`,
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          timeoutMs: 12000,
        },
      )
      lastStatus = res.status
      if (res.ok) {
        data = JSON.parse(res.bodyText || '{}') as Record<string, any>
      }
    } catch {
      // Fall through to warm-WebView in-page fetch below.
    }
    if (!data) {
      data = await this.fetchJsonViaWarmView<Record<string, any>>(
        host,
        `/backend-api/conversation/${encodeURIComponent(conversationId)}`,
      )
    }
    if (!data || typeof data !== 'object') {
      throw new Error(`Failed to read ChatGPT conversation${lastStatus ? ` (HTTP ${lastStatus})` : ''}`)
    }
    return parseChatGptConversationData({
      host,
      conversationId,
      data,
      lastNodeByConversation: this.lastNodeByConversation,
      resolveFileServiceImages: (h, rawText) => this.resolveFileServiceImages(h, rawText),
    })
  }

  private async resolveFileServiceImages(
    host: NativeWebHost,
    rawText: string,
    opts?: {
      fallbackDomImageUrls?: string[]
      stagedPointerMap?: Map<string, string>
      session?: ChatGptSessionCache | null
    },
  ): Promise<string> {
    return resolveChatGptFileServiceImages({
      host,
      rawText,
      fallbackDomImageUrls: opts?.fallbackDomImageUrls,
      stagedPointerMap: opts?.stagedPointerMap,
      session: opts?.session,
      fetchWithAuthRetry: (h, url, init) => this.fetchWithAuthRetry(h, url, init),
      stageChatGptImage: (h, imageUrl, session) => this.stageChatGptImage(h, imageUrl, session),
    })
  }

  private streamState(host: NativeWebHost, viewKey: string, sessionUrl?: string | null): NativeDriverStreamState {
    return {
      incrementActiveStreams: () => {
        this.activeStreams += 1
      },
      decrementActiveStreams: () => {
        this.activeStreams = Math.max(0, this.activeStreams - 1)
      },
      activeStops: this.activeStops,
      onMetrics: (metrics) => {
        this.lastMetrics = metrics
        this.lastUpdatedAt = new Date().toISOString()
      },
      onStop: async () => {
        const conversationId = extractChatGptConversationId(sessionUrl)
        const session = await this.resolveSession(host).catch(() => null)
        if (session && conversationId) {
          await host
            .fetchInSession('chatgpt', `${CHATGPT_BACKEND}/stop_conversation`, {
              method: 'POST',
              headers: this.authHeaders(session, { 'content-type': 'application/json' }),
              body: JSON.stringify({ conversation_id: conversationId }),
              timeoutMs: 5000,
            })
            .catch(() => {})
        }
        await host
          .executeInView(
            viewKey,
            buildViewIife(
              `(stopSel) => {
                const btn = document.querySelector(stopSel);
                btn?.click();
              }`,
              CHATGPT_STOP_SELECTORS.join(', '),
            ),
          )
          .catch(() => {})
      },
    }
  }

  async sendPrompt(
    host: NativeWebHost,
    req: NativeSendRequest,
    callbacks: NativeSendCallbacks,
  ): Promise<NativeSendResult> {
    const viewKey = this.viewKey(req.characterId)
    return runChatGptWireSend({
      host,
      viewKey,
      req,
      callbacks,
      driverState: this.streamState(host, viewKey, req.sessionUrl),
      gizmoIdByName: this.gizmoIdByName,
      lastNodeByConversation: this.lastNodeByConversation,
      getPreferOfficialViewUntil: () => this.preferOfficialViewUntil,
      setPreferOfficialViewUntil: (until) => {
        this.preferOfficialViewUntil = until
      },
      clearSessionCache: () => {
        this.sessionCache = null
      },
      resolveSession: (h, force) => this.resolveSession(h, force),
      authHeaders: (session, extra) => this.authHeaders(session, extra),
      fetchWithAuthRetry: (h, url, init) => this.fetchWithAuthRetry(h, url, init),
      uploadAttachments: (h, attachments: readonly ChatAttachmentDescriptor[]) =>
        uploadChatGptAttachments({
          host: h,
          attachments: attachments as ChatAttachmentDescriptor[],
          fetchWithAuthRetry: (innerHost, url, init) => this.fetchWithAuthRetry(innerHost, url, init),
        }),
      resolveModelSlug: (requested) => this.resolveModelSlug(requested),
      stageChatGptImage: (h, imageUrl, session) => this.stageChatGptImage(h, imageUrl, session ?? undefined),
      resolveFileServiceImages: (h, markdown, opts) =>
        this.resolveFileServiceImages(h, markdown, {
          fallbackDomImageUrls: opts?.fallbackDomImageUrls ? [...opts.fallbackDomImageUrls] : undefined,
          stagedPointerMap: opts?.stagedPointerMap as Map<string, string> | undefined,
          session: opts?.session ?? undefined,
        }),
      sendViaOfficialView: (h, vk, r, cid, mentions, sig, onSse, sink: ChatGptOfficialViewSink) =>
        runChatGptOfficialViewSend({
          host: h,
          viewKey: vk,
          req: r,
          conversationId: cid,
          requestedMentions: mentions,
          signal: sig,
          onSseData: onSse,
          sink,
          cachedModels: this.cachedModels?.models,
          readConversation: (remoteConversationId) => this.readConversation(h, { remoteConversationId }),
        }),
    })
  }

  async confirmResearch(
    host: NativeWebHost,
    opts: { characterId: string; sessionUrl?: string | null; signal: AbortSignal },
    callbacks: NativeSendCallbacks,
  ): Promise<{ confirmed: boolean; aborted?: boolean; result?: NativeSendResult; error?: string }> {
    return this.triggerInteractiveAction(
      host,
      {
        characterId: opts.characterId,
        sessionUrl: opts.sessionUrl,
        action: { id: 'confirm_research', label: 'Start research', nativeLabel: '开始研究', kind: 'confirm_research' },
        signal: opts.signal,
      },
      callbacks,
    ).then((res) => ({
      confirmed: res.triggered,
      ...(res.aborted ? { aborted: true } : {}),
      ...(res.result ? { result: res.result } : {}),
      ...(res.error ? { error: res.error } : {}),
    }))
  }

  async triggerInteractiveAction(
    host: NativeWebHost,
    opts: {
      characterId: string
      sessionUrl?: string | null
      action: ChatInteractiveAction
      signal: AbortSignal
    },
    callbacks: NativeSendCallbacks,
  ): Promise<{ triggered: boolean; aborted?: boolean; result?: NativeSendResult; error?: string }> {
    const viewKey = this.viewKey(opts.characterId)
    return runNativeInteractiveAction({
      host,
      viewKey,
      providerId: 'chatgpt',
      providerLabel: 'ChatGPT',
      protocolName: 'chatgpt-action',
      streamEndpoint: `${CHATGPT_BACKEND}/conversation`,
      defaultUrl: `${CHATGPT_ORIGIN}/`,
      opts,
      callbacks,
      extractConvId: extractChatGptConversationId,
      reuseWarmViewIfSameConv: true,
      turnSelectors: CHATGPT_TURN_SELECTORS,
      extraContainerSelectors: ['[data-testid*="research" i]', '[role="dialog"]'],
      stopSelectors: CHATGPT_STOP_SELECTORS,
      responseEvalScript: `(() => {
        const isVis = ${DOM_IS_VISIBLE_SNIPPET};
        const turns = document.querySelectorAll('article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"], [data-message-author-role="assistant"]');
        const last = turns[turns.length - 1];
        const md = last?.querySelector('.markdown') || last;
        const stopVis = Array.from(document.querySelectorAll('button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止" i]')).some(isVis);
        return { text: (md?.innerText || '').trim(), generating: stopVis, url: location.href };
      })()`,
      driverState: this.streamState(host, viewKey, opts.sessionUrl),
    })
  }

  async stop(
    host: NativeWebHost,
    opts: { characterId: string; sessionUrl?: string | null; remoteConversationId?: string },
  ): Promise<void> {
    const fn = this.activeStops.get(opts.characterId)
    if (fn) {
      await fn().catch(() => {})
      return
    }
    const conversationId = opts.remoteConversationId || extractChatGptConversationId(opts.sessionUrl)
    const session = await this.resolveSession(host)
    if (session && conversationId) {
      await host
        .fetchInSession('chatgpt', `${CHATGPT_BACKEND}/stop_conversation`, {
          method: 'POST',
          headers: this.authHeaders(session, { 'content-type': 'application/json' }),
          body: JSON.stringify({ conversation_id: conversationId }),
          timeoutMs: 5000,
        })
        .catch(() => {})
    }
  }

  getProtocolDiagnostics(host: NativeWebHost | null): NativeProtocolDiagnostics {
    return {
      providerId: 'chatgpt',
      transport: 'native_webview',
      available: Boolean(host?.isAvailable()),
      ...(this.lastMetrics ? { lastMetrics: this.lastMetrics } : {}),
      ...(this.lastUpdatedAt ? { lastUpdatedAt: this.lastUpdatedAt } : {}),
      activeStreams: this.activeStreams,
    }
  }
}
