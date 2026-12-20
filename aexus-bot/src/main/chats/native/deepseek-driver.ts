import type {
  ChatChromeConversation,
  ChatComposerChoice,
  ChatComposerTrigger,
  ChatConnectorItem,
  ChatInteractiveAction,
  ChatProtocolMetrics,
} from '../../../shared/chats'
import type { NativeAuthStatus, NativeWebHost } from '../../bot-bridge/native-host'
import { buildViewIife } from './js-eval'
import {
  type NativeConversationHistory,
  type NativeMetaAndModels,
  type NativeProtocolDiagnostics,
  type NativeProviderDriver,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import { runNativeInteractiveAction } from './interactive-action'
import {
  clickStopInNativeView,
  listConversationsFromNativeView,
  readConversationFromNativeView,
  waitForNativeSelector,
} from './webview-helper'
import {
  DEEPSEEK_API,
  DEEPSEEK_AUTH_REQUIRED_MSG,
  DEEPSEEK_INPUT_SELECTORS,
  DEEPSEEK_ORIGIN,
  DEEPSEEK_RESPONSE_SELECTORS,
  DEEPSEEK_STOP_SELECTORS,
  DEEPSEEK_STREAMING_SELECTORS,
  DEEPSEEK_USER_SELECTORS,
  DEFAULT_DEEPSEEK_MODELS,
  DEFAULT_DEEPSEEK_TOOLS,
  buildDeepSeekUrl,
  deepSeekApiHeaders,
  extractDeepSeekSessionId,
  parseDeepSeekHistoryMessages,
  parseDeepSeekUserToken,
} from './deepseek-protocol'
import { runDeepSeekSendPrompt } from './deepseek-send'

export {
  buildDeepSeekUrl,
  createDeepSeekSseStateParser,
  extractDeepSeekSessionId,
  parseDeepSeekUserToken,
} from './deepseek-protocol'

const DEEPSEEK_READ_TOKEN_SCRIPT = buildViewIife(`() => {
  try {
    const direct = localStorage.getItem('userToken') || localStorage.getItem('ds_token') || localStorage.getItem('token');
    if (direct) return direct;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && /token|auth/i.test(k)) {
        const v = localStorage.getItem(k);
        if (v && v.length > 20) return v;
      }
    }
  } catch {}
  return null;
}`)

const DEEPSEEK_DOM_AUTH_SCRIPT = buildViewIife(
  `(composerSelector) => {
    const href = location.href || '';
    if (/\\/sign_in|\\/login/i.test(href)) return { signedIn: false, chatCount: 0 };
    const chats = document.querySelectorAll('a[href*="/a/chat/s/"]').length;
    const hasComposer = Boolean(document.querySelector(String(composerSelector || 'textarea')));
    const loginBtn = [...document.querySelectorAll('button, a')].some((el) =>
      /^(?:log\\s*in|sign\\s*in|登录|注册)$/i.test((el.innerText || '').trim()),
    );
    return { signedIn: chats > 0 || (hasComposer && !loginBtn), chatCount: chats };
  }`,
  DEEPSEEK_INPUT_SELECTORS.join(', '),
)

/**
 * DeepSeek Native Driver (`chat.deepseek.com`, `persist:chats-deepseek`).
 */
export class DeepSeekNativeDriver implements NativeProviderDriver {
  readonly providerId = 'deepseek' as const
  private cachedToken: { token: string; at: number } | null = null
  private cachedAuth: { at: number; status: NativeAuthStatus } | null = null
  private lastMetrics: ChatProtocolMetrics | undefined
  private lastUpdatedAt: string | undefined
  private activeStreams = 0
  private readonly activeStops = new Map<string, () => Promise<void>>()

  private viewKey(characterId?: string): string {
    return characterId ? `deepseek:${characterId}` : 'deepseek:pool'
  }

  clearAuthCache(): void {
    this.cachedToken = null
    this.cachedAuth = null
  }

  setSyncedToken(rawToken: string | null | undefined): void {
    const parsed = parseDeepSeekUserToken(rawToken)
    if (parsed) {
      this.cachedToken = { token: parsed, at: Date.now() }
      this.cachedAuth = null
    }
  }

  private resolveBearerToken = async (
    host: NativeWebHost,
    opts?: { ensureView?: boolean },
  ): Promise<string | null> => {
    if (this.cachedToken && Date.now() - this.cachedToken.at < 3 * 60_000) {
      return this.cachedToken.token
    }
    const readFromView = async (): Promise<string | null> => {
      try {
        const raw = await host.executeInView<string | null>(this.viewKey(), DEEPSEEK_READ_TOKEN_SCRIPT)
        const parsed = parseDeepSeekUserToken(raw)
        if (parsed) {
          this.cachedToken = { token: parsed, at: Date.now() }
          return parsed
        }
      } catch {
        // View may not be created yet.
      }
      return null
    }

    const fromExisting = await readFromView()
    if (fromExisting) return fromExisting

    if (opts?.ensureView && host.isAvailable()) {
      try {
        await host.ensureView(this.viewKey(), 'deepseek', `${DEEPSEEK_ORIGIN}/`)
        return await readFromView()
      } catch {
        return null
      }
    }
    return null
  }

  async checkAuth(host: NativeWebHost, opts?: { force?: boolean }): Promise<NativeAuthStatus> {
    if (!opts?.force && this.cachedAuth && Date.now() - this.cachedAuth.at < 20_000) {
      return this.cachedAuth.status
    }
    const now = new Date().toISOString()
    if (opts?.force) {
      this.cachedToken = null
      this.cachedAuth = null
    }
    const cacheAndReturn = (status: NativeAuthStatus): NativeAuthStatus => {
      this.cachedAuth = { at: Date.now(), status }
      return status
    }

    const verifyWithToken = async (tok: string): Promise<NativeAuthStatus | null> => {
      try {
        const res = await host.fetchInSession('deepseek', `${DEEPSEEK_API}/users/current`, {
          method: 'GET',
          headers: deepSeekApiHeaders(tok),
          timeoutMs: 8000,
        })
        if (res.ok) {
          const parsed = JSON.parse(res.bodyText || '{}') as Record<string, any>
          const user = parsed?.data?.biz_data || parsed?.data || parsed
          const label = user?.email || user?.mobile_number || user?.id_profile?.name || user?.id
          if (parsed?.code === 0 || label) {
            return {
              providerId: 'deepseek',
              authenticated: true,
              state: 'ready',
              ...(label ? { accountLabel: String(label) } : {}),
              url: `${DEEPSEEK_ORIGIN}/`,
              checkedAt: now,
              detail: label ? `${String(label)} signed in` : 'DeepSeek native session signed in',
            }
          }
        }
        if (res.status === 401 || res.status === 403) {
          this.cachedToken = null
          return {
            providerId: 'deepseek',
            authenticated: false,
            state: 'login_required',
            url: `${DEEPSEEK_ORIGIN}/`,
            checkedAt: now,
            detail: DEEPSEEK_AUTH_REQUIRED_MSG,
          }
        }
      } catch {
        // Fall through to cookie / WebView status.
      }
      return null
    }

    const token = await this.resolveBearerToken(host, { ensureView: Boolean(opts?.force) })
    if (token) {
      const verified = await verifyWithToken(token)
      if (verified) return cacheAndReturn(verified)
    }

    const base = await host.getAuthStatus('deepseek')
    if (base.authenticated || host.isAvailable()) {
      const probedToken = await this.resolveBearerToken(host, { ensureView: Boolean(base.authenticated || opts?.force) })
      if (probedToken) {
        const verified = await verifyWithToken(probedToken)
        if (verified?.authenticated) return cacheAndReturn(verified)
      }
      if (host.isAvailable()) {
        try {
          const viewKey = this.viewKey()
          if (base.authenticated) {
            await host.ensureView(viewKey, 'deepseek', `${DEEPSEEK_ORIGIN}/`)
          }
          const domAuth = await host.executeInView<{ signedIn: boolean; chatCount: number }>(
            viewKey,
            DEEPSEEK_DOM_AUTH_SCRIPT,
          )
          if (domAuth?.signedIn) {
            return cacheAndReturn({
              providerId: 'deepseek',
              authenticated: true,
              state: 'ready',
              url: `${DEEPSEEK_ORIGIN}/`,
              checkedAt: now,
              detail:
                domAuth.chatCount > 0
                  ? `DeepSeek native session signed in (${domAuth.chatCount} chats)`
                  : 'DeepSeek native session signed in',
            })
          }
        } catch {
          // Ignore unmounted view probe.
        }
      }
      return cacheAndReturn({
        providerId: 'deepseek',
        authenticated: false,
        state: 'login_required',
        url: `${DEEPSEEK_ORIGIN}/`,
        checkedAt: now,
        detail: DEEPSEEK_AUTH_REQUIRED_MSG,
      })
    }
    return cacheAndReturn(base)
  }

  async getMetaAndModels(
    _host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; fresh?: boolean },
  ): Promise<NativeMetaAndModels> {
    return {
      providerId: 'deepseek',
      currentModel: 'DeepSeek V3',
      models: DEFAULT_DEEPSEEK_MODELS.map((m) => ({ ...m })),
      tools: DEFAULT_DEEPSEEK_TOOLS.map((t) => ({ ...t })),
      toolsVerified: true,
      supportsUpload: true,
      supportsTempChat: false,
      currentUrl: opts?.sessionUrl || `${DEEPSEEK_ORIGIN}/`,
    }
  }

  async getConnectors(): Promise<ChatConnectorItem[]> {
    return []
  }

  async getComposerOptions(
    _host: NativeWebHost,
    opts: {
      characterId: string
      sessionUrl?: string | null
      trigger: ChatComposerTrigger
      query: string
      refresh?: boolean
    },
  ): Promise<ChatComposerChoice[]> {
    if (opts.trigger === '@') return []
    const q = opts.query.trim().toLowerCase()
    return DEFAULT_DEEPSEEK_TOOLS.filter((t) => !q || t.name.toLowerCase().includes(q) || t.id.includes(q)).map((t) => ({
      trigger: '/' as const,
      query: opts.query,
      label: t.name,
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

    const token = await this.resolveBearerToken(host, { ensureView: true })
    if (token) {
      try {
        const res = await host.fetchInSession(
          'deepseek',
          `${DEEPSEEK_API}/chat_session/fetch_page?lte_cursor.pinned=false`,
          {
            method: 'GET',
            headers: deepSeekApiHeaders(token),
            timeoutMs: 10_000,
          },
        )
        if (res.ok) {
          const parsed = JSON.parse(res.bodyText || '{}') as Record<string, any>
          const list =
            parsed?.data?.biz_data?.chat_sessions ||
            parsed?.data?.chat_sessions ||
            parsed?.chat_sessions ||
            []
          if (Array.isArray(list) && list.length > 0) {
            return list
              .map((item: any) => {
                const id = String(item?.id || item?.chat_session_id || '').trim()
                if (!id) return null
                return {
                  id,
                  title: String(item?.title || 'DeepSeek Chat').trim(),
                  url: buildDeepSeekUrl(id),
                  active: false,
                }
              })
              .filter((x): x is NonNullable<typeof x> => Boolean(x))
              .filter((item) => !term || item.title.toLowerCase().includes(term))
              .slice(offset, offset + limit)
          }
        }
      } catch {
        // Fall through to WebView DOM sidebar listing.
      }
    }

    const viewKey = this.viewKey()
    await host.ensureView(viewKey, 'deepseek', `${DEEPSEEK_ORIGIN}/`)
    await waitForNativeSelector(host, viewKey, DEEPSEEK_INPUT_SELECTORS, 6000)
    return listConversationsFromNativeView(host, viewKey, {
      selectors: ['a[href*="/a/chat/s/"]', 'nav a[href*="/chat/"]'],
      hrefPattern: '/a/chat/s/',
      limit,
      offset,
      query: opts?.query,
    })
  }

  async readConversation(
    host: NativeWebHost,
    opts: { url?: string; remoteConversationId?: string; title?: string },
  ): Promise<NativeConversationHistory> {
    let sessionId = opts.remoteConversationId || extractDeepSeekSessionId(opts.url)
    let targetUrl = opts.url || (sessionId ? buildDeepSeekUrl(sessionId) : undefined)
    if (!sessionId && opts.title) {
      const list = await this.listConversations(host, { limit: 50, query: opts.title })
      const exact = list.find((c) => c.title.toLowerCase() === opts.title!.trim().toLowerCase()) ?? list[0]
      sessionId = exact ? extractDeepSeekSessionId(exact.url) || exact.id : undefined
      targetUrl = exact?.url
    }
    if (!targetUrl) {
      throw new Error('Provide a valid DeepSeek conversation URL or title.')
    }

    const token = await this.resolveBearerToken(host, { ensureView: true })
    if (token && sessionId) {
      try {
        const res = await host.fetchInSession(
          'deepseek',
          `${DEEPSEEK_API}/chat/history_messages?chat_session_id=${encodeURIComponent(sessionId)}`,
          {
            method: 'GET',
            headers: deepSeekApiHeaders(token),
            timeoutMs: 12_000,
          },
        )
        if (res.ok) {
          const parsed = JSON.parse(res.bodyText || '{}') as Record<string, any>
          const biz = parsed?.data?.biz_data || parsed?.data || parsed
          const rawMsgs = Array.isArray(biz?.chat_messages) ? biz.chat_messages : []
          const messages = parseDeepSeekHistoryMessages(rawMsgs)
          if (messages.length > 0) {
            return {
              providerId: 'deepseek',
              title: String(biz?.chat_session?.title || opts.title || 'DeepSeek Chat').trim(),
              url: buildDeepSeekUrl(sessionId),
              remoteConversationId: sessionId,
              messages,
            }
          }
        }
      } catch {
        // Fall back to DOM reading below.
      }
    }

    const viewKey = this.viewKey()
    await host.ensureView(viewKey, 'deepseek', targetUrl)
    await waitForNativeSelector(host, viewKey, DEEPSEEK_RESPONSE_SELECTORS, 8000)
    const dom = await readConversationFromNativeView(host, viewKey, {
      userSelectors: DEEPSEEK_USER_SELECTORS,
      assistantSelectors: DEEPSEEK_RESPONSE_SELECTORS,
    })
    const resolvedId = extractDeepSeekSessionId(dom.url || targetUrl) || sessionId
    return {
      providerId: 'deepseek',
      title: dom.title || opts.title || 'DeepSeek Chat',
      url: dom.url || targetUrl,
      ...(resolvedId ? { remoteConversationId: resolvedId } : {}),
      messages: dom.messages,
    }
  }

  async sendPrompt(
    host: NativeWebHost,
    req: NativeSendRequest,
    callbacks: NativeSendCallbacks,
  ): Promise<NativeSendResult> {
    return runDeepSeekSendPrompt({
      host,
      viewKey: this.viewKey(req.characterId),
      req,
      callbacks,
      resolveBearerToken: this.resolveBearerToken,
      activeStops: this.activeStops,
      incrementActiveStreams: () => {
        this.activeStreams += 1
      },
      decrementActiveStreams: () => {
        this.activeStreams = Math.max(0, this.activeStreams - 1)
      },
      recordMetrics: (metrics) => {
        this.lastMetrics = metrics
        this.lastUpdatedAt = new Date().toISOString()
      },
    })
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
  ): Promise<{ triggered: boolean; result?: NativeSendResult; error?: string }> {
    return runNativeInteractiveAction({
      host,
      viewKey: this.viewKey(opts.characterId),
      providerId: 'deepseek',
      providerLabel: 'DeepSeek',
      protocolName: 'deepseek-action',
      streamEndpoint: `${DEEPSEEK_API}/chat/completion`,
      defaultUrl: `${DEEPSEEK_ORIGIN}/`,
      opts,
      callbacks,
      extractConvId: extractDeepSeekSessionId,
      turnSelectors: DEEPSEEK_RESPONSE_SELECTORS,
      responseSelectors: DEEPSEEK_RESPONSE_SELECTORS,
      streamingSelectors: DEEPSEEK_STREAMING_SELECTORS,
      stopSelectors: DEEPSEEK_STOP_SELECTORS,
      driverState: {
        incrementActiveStreams: () => {
          this.activeStreams += 1
        },
        decrementActiveStreams: () => {
          this.activeStreams = Math.max(0, this.activeStreams - 1)
        },
        activeStops: this.activeStops,
        onMetrics: (m) => {
          this.lastMetrics = m
          this.lastUpdatedAt = new Date().toISOString()
        },
      },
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
    await clickStopInNativeView(host, this.viewKey(opts.characterId), DEEPSEEK_STOP_SELECTORS).catch(() => {})
  }

  getProtocolDiagnostics(host: NativeWebHost | null): NativeProtocolDiagnostics {
    return {
      providerId: 'deepseek',
      transport: 'native_webview',
      available: Boolean(host?.isAvailable()),
      ...(this.lastMetrics ? { lastMetrics: this.lastMetrics } : {}),
      ...(this.lastUpdatedAt ? { lastUpdatedAt: this.lastUpdatedAt } : {}),
      activeStreams: this.activeStreams,
    }
  }
}
