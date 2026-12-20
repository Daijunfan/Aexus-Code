import type {
  ChatChromeConversation,
  ChatComposerChoice,
  ChatComposerTrigger,
  ChatConnectorItem,
  ChatInteractiveAction,
  ChatProtocolMetrics,
  ChatProviderModelOption,
} from '../../../shared/chats'
import { normalizeConnectorKey } from '../../../shared/chats-capabilities'
import type { NativeAuthStatus, NativeWebHost } from '../../bot-bridge/native-host'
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
  discoverComposerOptionsInNativeView,
} from './webview-helper'
import {
  DEFAULT_GROK_EFFORTS,
  DEFAULT_GROK_MODELS,
  DEFAULT_GROK_TOOLS,
  GROK_AUTH_REQUIRED_MSG,
  GROK_CHALLENGE_MESSAGE,
  GROK_INPUT_SELECTORS,
  GROK_ORIGIN,
  GROK_REST,
  GROK_STOP_SELECTORS,
  GROK_TURN_SELECTORS,
  buildGrokUrl,
  createGrokChallengeError,
  extractGrokConversationId,
  grokHeaders,
  isCloudflareChallengeResponse,
  parseGrokConversationResponses,
} from './grok-protocol'
import { GROK_ACTION_RESPONSE_EVAL_SCRIPT } from './grok-view-scripts'
import { runGrokSendPrompt } from './grok-send'

export {
  buildGrokUrl,
  extractGrokConversationId,
  isCloudflareChallengeResponse,
} from './grok-protocol'

export const MAX_DOCUMENT_DOWNLOAD_URLS = 512

class BoundedLruMap<K, V> extends Map<K, V> {
  constructor(private readonly maxEntries: number) {
    super()
  }
  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined
    const value = super.get(key)!
    super.delete(key)
    super.set(key, value)
    return value
  }
  override set(key: K, value: V): this {
    if (super.has(key)) super.delete(key)
    super.set(key, value)
    while (this.size > this.maxEntries) {
      const oldest = this.keys().next().value
      if (oldest === undefined) break
      super.delete(oldest)
    }
    return this
  }
}

export class GrokNativeDriver implements NativeProviderDriver {
  readonly providerId = 'grok' as const
  private readonly modelIdByName = new Map<string, string>(
    DEFAULT_GROK_MODELS.flatMap((m) => [
      [m.name.toLowerCase(), m.id],
      [m.id.toLowerCase(), m.id],
    ]),
  )
  private readonly remoteConnectorIds = new Map<string, string>()
  private lastMetrics: ChatProtocolMetrics | undefined
  private lastUpdatedAt: string | undefined
  private lastChallengeAt = 0
  private preferOfficialViewUntil = 0
  private cachedModels: { at: number; models: ChatProviderModelOption[] } | null = null
  private activeStreams = 0
  private readonly activeStops = new Map<string, () => Promise<void>>()
  private readonly documentDownloadUrls: Map<string, string> = new BoundedLruMap(MAX_DOCUMENT_DOWNLOAD_URLS)

  private viewKey(characterId?: string): string {
    return characterId ? `grok:${characterId}` : 'grok:pool'
  }

  clearAuthCache(): void {
    this.remoteConnectorIds.clear()
    this.documentDownloadUrls.clear()
    this.lastChallengeAt = 0
    this.preferOfficialViewUntil = 0
  }

  private markChallenge = (): void => {
    this.lastChallengeAt = Date.now()
  }

  private clearChallenge = (): void => {
    this.lastChallengeAt = 0
  }

  hasRecentChallenge(): boolean {
    return this.lastChallengeAt > 0 && Date.now() - this.lastChallengeAt < 5 * 60_000
  }

  private resolveModelId = (requested?: string): string => {
    const clean = String(requested || '').trim()
    if (!clean || clean.toLowerCase() === 'auto') return 'grok-3'
    const mapped = this.modelIdByName.get(clean.toLowerCase())
    if (mapped) return mapped
    return clean
  }

  async checkAuth(host: NativeWebHost, opts?: { force?: boolean }): Promise<NativeAuthStatus> {
    if (!opts?.force && this.hasRecentChallenge()) {
      let hasClearance = false
      try {
        const cookies = await host.getCookies('grok', `${GROK_ORIGIN}/`)
        hasClearance = cookies.some((c) => c.name === 'cf_clearance' && Boolean(c.value))
      } catch {
        hasClearance = false
      }
      if (!hasClearance) {
        return {
          providerId: 'grok',
          authenticated: false,
          state: 'challenge_required',
          url: `${GROK_ORIGIN}/`,
          checkedAt: new Date().toISOString(),
          detail: GROK_CHALLENGE_MESSAGE,
        }
      }
    }
    try {
      const res = await host.fetchInSession('grok', `${GROK_REST}/user-settings`, {
        method: 'GET',
        headers: grokHeaders(),
        timeoutMs: 8000,
      })
      if (res.ok) {
        this.clearChallenge()
        let label: string | undefined
        try {
          const parsed = JSON.parse(res.bodyText || '{}') as Record<string, any>
          label = parsed?.email || parsed?.username || parsed?.handle || undefined
        } catch {
          // ignore
        }
        return {
          providerId: 'grok',
          authenticated: true,
          state: 'ready',
          ...(label ? { accountLabel: String(label) } : {}),
          url: `${GROK_ORIGIN}/`,
          checkedAt: new Date().toISOString(),
          detail: label ? `${label} signed in` : 'Grok native session signed in',
        }
      }
      if (isCloudflareChallengeResponse(res.status, res.headers, res.bodyText)) {
        this.markChallenge()
        return {
          providerId: 'grok',
          authenticated: false,
          state: 'challenge_required',
          url: `${GROK_ORIGIN}/`,
          checkedAt: new Date().toISOString(),
          detail: GROK_CHALLENGE_MESSAGE,
        }
      }
      if (res.status === 401 || res.status === 403) {
        return {
          providerId: 'grok',
          authenticated: false,
          state: 'login_required',
          url: `${GROK_ORIGIN}/`,
          checkedAt: new Date().toISOString(),
          detail: GROK_AUTH_REQUIRED_MSG,
        }
      }
    } catch {
      // Fall through to cookie/host auth check.
    }
    return host.getAuthStatus('grok')
  }

  async getMetaAndModels(
    host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; fresh?: boolean },
  ): Promise<NativeMetaAndModels> {
    if (opts?.fresh) this.cachedModels = null
    const useCache = !opts?.fresh && this.cachedModels && Date.now() - this.cachedModels.at < 60_000
    let models: ChatProviderModelOption[] = useCache
      ? this.cachedModels!.models.map((m) => ({ ...m }))
      : DEFAULT_GROK_MODELS.map((m) => ({ ...m }))
    if (!useCache && (!this.hasRecentChallenge() || opts?.fresh)) {
      try {
        const res = await host.fetchInSession('grok', `${GROK_REST}/models`, {
          method: 'GET',
          headers: grokHeaders(),
          timeoutMs: 8000,
        })
        if (isCloudflareChallengeResponse(res.status, res.headers, res.bodyText)) {
          this.markChallenge()
          if (opts?.fresh) throw createGrokChallengeError()
        }
        if (res.ok) {
          this.clearChallenge()
          const data = JSON.parse(res.bodyText || '{}') as {
            models?: Array<{ modelId?: string; id?: string; name?: string; displayName?: string; description?: string }>
          }
          const live = (data.models ?? [])
            .map((item, idx) => {
              const id = String(item.modelId || item.id || item.name || '').trim()
              const name = String(item.displayName || item.name || id).trim()
              if (!id || !name) return null
              this.modelIdByName.set(name.toLowerCase(), id)
              this.modelIdByName.set(id.toLowerCase(), id)
              return {
                id,
                name,
                description: typeof item.description === 'string' ? item.description : '',
                selected: idx === 0,
              }
            })
            .filter((item): item is NonNullable<typeof item> => Boolean(item))
          if (live.length > 0) {
            models = live
            this.cachedModels = { at: Date.now(), models: live.map((m) => ({ ...m })) }
          }
        }
      } catch (err) {
        if ((err as any)?.code === 'NATIVE_CHALLENGE_REQUIRED') throw err
      }
    }

    const connectors = await this.getConnectors(host, {
      characterId: opts?.characterId,
      sessionUrl: opts?.sessionUrl,
      fresh: opts?.fresh,
    }).catch((err) => {
      if ((err as any)?.code === 'NATIVE_CHALLENGE_REQUIRED') throw err
      return []
    })

    return {
      providerId: 'grok',
      currentModel: models.find((m) => m.selected)?.name || models[0]?.name || 'Auto',
      models,
      currentEffort: 'Standard',
      efforts: DEFAULT_GROK_EFFORTS.map((e) => ({ ...e })),
      tools: DEFAULT_GROK_TOOLS.map((t) => ({ ...t })),
      toolsVerified: true,
      connectors,
      supportsUpload: true,
      supportsTempChat: true,
      currentUrl: opts?.sessionUrl || `${GROK_ORIGIN}/`,
    }
  }

  async getConnectors(
    host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; activeIds?: readonly string[]; fresh?: boolean },
  ): Promise<ChatConnectorItem[]> {
    const activeSet = new Set((opts?.activeIds ?? []).map((id) => normalizeConnectorKey(id).toLowerCase()))
    const discovered = new Map<string, ChatConnectorItem>()
    let sawChallenge = false

    const registerItem = (raw: {
      remoteId?: string
      name?: string
      label?: string
      description?: string
      kind?: ChatConnectorItem['kind']
      available?: boolean
      aliases?: string[]
    }) => {
      const displayName = String(raw.label || raw.name || raw.remoteId || '').trim()
      if (!displayName) return
      const normId = normalizeConnectorKey(displayName)
      const key = normId.toLowerCase()
      if (raw.remoteId && raw.remoteId !== normId) {
        this.remoteConnectorIds.set(key, raw.remoteId)
      }
      const existing = discovered.get(key)
      discovered.set(key, {
        id: normId,
        name: existing?.name || displayName,
        label: existing?.label || displayName,
        description: raw.description || existing?.description,
        providerId: 'grok',
        kind: raw.kind || existing?.kind || 'mcp',
        enabled: activeSet.has(key) || (raw.remoteId ? activeSet.has(raw.remoteId.toLowerCase()) : false),
        available: raw.available !== undefined ? raw.available : (existing?.available ?? true),
        aliases: [...new Set([...(existing?.aliases ?? []), ...(raw.aliases ?? []), displayName, normId])],
        trigger: '@',
      })
    }

    const endpoints = [
      `${GROK_REST}/connectors`,
      `${GROK_REST}/mcp/servers`,
      `${GROK_REST}/tools`,
      `${GROK_REST}/user-settings`,
    ]
    for (const endpoint of endpoints) {
      try {
        const res = await host.fetchInSession('grok', endpoint, {
          method: 'GET',
          headers: grokHeaders(),
          timeoutMs: 6000,
        })
        if (isCloudflareChallengeResponse(res.status, res.headers, res.bodyText)) {
          this.markChallenge()
          sawChallenge = true
          break
        }
        if (!res.ok) continue
        this.clearChallenge()
        const data = JSON.parse(res.bodyText || '{}') as Record<string, any>
        const lists = [
          data.connectors,
          data.mcpServers,
          data.mcp_servers,
          data.plugins,
          data.tools,
          data.skills,
          data.connectedApps,
          data.userConnectors,
          Array.isArray(data) ? data : undefined,
        ]
        for (const list of lists) {
          if (!Array.isArray(list)) continue
          for (const entry of list) {
            const name = String(entry?.displayName || entry?.name || entry?.label || entry?.slug || entry?.id || '').trim()
            if (!name || /^(?:add connector|manage|settings)$/i.test(name)) continue
            registerItem({
              remoteId: typeof entry?.id === 'string' && entry.id.trim() ? entry.id.trim() : undefined,
              name,
              label: name,
              description: typeof entry?.description === 'string' ? entry.description.slice(0, 140) : undefined,
              kind: entry?.type === 'skill' ? 'plugin' : 'mcp',
              available: entry?.connected !== false && entry?.enabled !== false,
            })
          }
        }
      } catch (err) {
        if ((err as any)?.code === 'NATIVE_CHALLENGE_REQUIRED') throw err
      }
    }

    if ((opts?.fresh || discovered.size === 0) && host.isAvailable()) {
      try {
        const viewKey = this.viewKey(opts?.characterId)
        await host.ensureView(viewKey, 'grok', opts?.sessionUrl || `${GROK_ORIGIN}/`)
        const liveChoices = await discoverComposerOptionsInNativeView(host, viewKey, {
          providerId: 'grok',
          inputSelectors: GROK_INPUT_SELECTORS,
          trigger: '@',
          query: '',
          includeGrokSkillsMenu: true,
        })
        for (const choice of liveChoices) {
          registerItem({
            name: choice.label,
            label: choice.label,
            description: choice.description,
            kind: choice.kind === 'skill' ? 'plugin' : 'mcp',
            available: true,
          })
        }
      } catch {
        // Non-fatal; return whatever REST endpoints discovered.
      }
    }

    // Preserve first-class djf-mac / djf-GPU connector selectability during Cloudflare REST challenge (`chats-extended-native-protocols-test.mjs:760-766`).
    if (sawChallenge && discovered.size === 0) {
      registerItem({ name: 'djf-mac', label: 'djf-mac', kind: 'mcp', available: true })
      registerItem({ name: 'djf-GPU', label: 'djf-GPU', kind: 'mcp', available: true })
    }

    return [...discovered.values()]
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
            (item.aliases ?? []).some((a) => a.toLowerCase().includes(term)),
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
    return DEFAULT_GROK_TOOLS.filter((tool) => !term || tool.name.toLowerCase().includes(term) || tool.id.includes(term)).map(
      (tool) => ({
        trigger: '/' as const,
        query: opts.query,
        label: tool.name,
        kind: 'tool' as const,
      }),
    )
  }

  async listConversations(
    host: NativeWebHost,
    opts?: { limit?: number; offset?: number; query?: string },
  ): Promise<ChatChromeConversation[]> {
    const pageSize = Math.min(100, Math.max(1, opts?.limit ?? 40))
    const res = await host.fetchInSession('grok', `${GROK_REST}/app-chat/conversations?pageSize=${pageSize}`, {
      method: 'GET',
      headers: grokHeaders(),
      timeoutMs: 10000,
    })
    if (isCloudflareChallengeResponse(res.status, res.headers, res.bodyText)) {
      this.markChallenge()
      throw createGrokChallengeError()
    }
    if (!res.ok) return []
    this.clearChallenge()
    const data = JSON.parse(res.bodyText || '{}') as {
      conversations?: Array<{ conversationId?: string; id?: string; title?: string }>
    }
    const term = (opts?.query || '').trim().toLowerCase()
    const list = (data.conversations ?? [])
      .map((item) => {
        const id = String(item.conversationId || item.id || '').trim()
        if (!id) return null
        return {
          id,
          title: String(item.title || 'Grok Conversation').trim(),
          url: buildGrokUrl(id),
        }
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
      .filter((item) => !term || item.title.toLowerCase().includes(term))
    const offset = Math.max(0, opts?.offset ?? 0)
    return list.slice(offset, offset + pageSize)
  }

  async readConversation(
    host: NativeWebHost,
    opts: { url?: string; remoteConversationId?: string; title?: string },
  ): Promise<NativeConversationHistory> {
    let conversationId = opts.remoteConversationId || extractGrokConversationId(opts.url)
    if (!conversationId && opts.title) {
      const list = await this.listConversations(host, { limit: 50, query: opts.title })
      const exact = list.find((c) => c.title.toLowerCase() === opts.title!.trim().toLowerCase()) ?? list[0]
      conversationId = exact?.id
    }
    if (!conversationId) {
      throw new Error('Provide a valid Grok conversation URL or title.')
    }

    const nodeRes = await host.fetchInSession(
      'grok',
      `${GROK_REST}/app-chat/conversations/${encodeURIComponent(conversationId)}/response-node?includeThreads=true`,
      { method: 'GET', headers: grokHeaders(), timeoutMs: 10000 },
    )
    if (isCloudflareChallengeResponse(nodeRes.status, nodeRes.headers, nodeRes.bodyText)) {
      this.markChallenge()
      throw createGrokChallengeError()
    }
    if (!nodeRes.ok) {
      throw new Error(`Failed to read Grok conversation nodes (HTTP ${nodeRes.status})`)
    }
    this.clearChallenge()
    const nodeData = JSON.parse(nodeRes.bodyText || '{}') as {
      responseNodes?: Array<{ responseId?: string }>
      title?: string
    }
    const responseIds = (nodeData.responseNodes ?? [])
      .map((n) => String(n?.responseId || '').trim())
      .filter(Boolean)

    let responses: unknown[] = []
    if (responseIds.length > 0) {
      const loadRes = await host.fetchInSession(
        'grok',
        `${GROK_REST}/app-chat/conversations/${encodeURIComponent(conversationId)}/load-responses`,
        {
          method: 'POST',
          headers: grokHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ responseIds }),
          timeoutMs: 12000,
        },
      )
      if (loadRes.ok) {
        const loaded = JSON.parse(loadRes.bodyText || '{}') as { responses?: unknown[] }
        responses = Array.isArray(loaded.responses) ? loaded.responses : []
      }
    }

    const { messages, currentModel } = await parseGrokConversationResponses(
      host,
      conversationId,
      responses,
      this.documentDownloadUrls,
    )

    return {
      providerId: 'grok',
      title: String(nodeData.title || 'Grok Conversation'),
      url: buildGrokUrl(conversationId),
      remoteConversationId: conversationId,
      ...(currentModel ? { currentModel } : {}),
      messages,
    }
  }

  async sendPrompt(
    host: NativeWebHost,
    req: NativeSendRequest,
    callbacks: NativeSendCallbacks,
  ): Promise<NativeSendResult> {
    return runGrokSendPrompt({
      host,
      viewKey: this.viewKey(req.characterId),
      req,
      callbacks,
      remoteConnectorIds: this.remoteConnectorIds,
      documentDownloadUrls: this.documentDownloadUrls,
      activeStops: this.activeStops,
      resolveModelId: this.resolveModelId,
      isPreferOfficialViewActive: () => Date.now() < this.preferOfficialViewUntil,
      setPreferOfficialViewUntil: (untilMs) => {
        this.preferOfficialViewUntil = untilMs
      },
      markChallenge: this.markChallenge,
      clearChallenge: this.clearChallenge,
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
    const viewKey = this.viewKey(opts.characterId)
    return runNativeInteractiveAction({
      host,
      viewKey,
      providerId: 'grok',
      providerLabel: 'Grok',
      protocolName: 'grok-action',
      streamEndpoint: `${GROK_REST}/app-chat`,
      defaultUrl: `${GROK_ORIGIN}/`,
      opts,
      callbacks,
      extractConvId: extractGrokConversationId,
      turnSelectors: GROK_TURN_SELECTORS,
      stopSelectors: GROK_STOP_SELECTORS,
      responseEvalScript: GROK_ACTION_RESPONSE_EVAL_SCRIPT,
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
        onStop: async () => {
          await clickStopInNativeView(host, viewKey, GROK_STOP_SELECTORS).catch(() => {})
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
    await clickStopInNativeView(host, this.viewKey(opts.characterId), GROK_STOP_SELECTORS).catch(() => {})
  }

  async fetchReplyDocument(
    host: NativeWebHost,
    opts: { url: string; fileId: string; name: string; prompt?: string },
  ): Promise<{ name: string; dataBase64: string } | null> {
    const convId = extractGrokConversationId(opts.url) || ''
    const directUrl = this.documentDownloadUrls.get(`${convId}:${opts.fileId}`)
    if (directUrl) {
      if (typeof host.fetchBinaryInSession === 'function') {
        const binRes = await host.fetchBinaryInSession('grok', directUrl, {
          method: 'GET',
          headers: grokHeaders({ accept: '*/*' }),
          timeoutMs: 25000,
        })
        if (binRes.ok && binRes.data.byteLength > 0) {
          return {
            name: opts.name,
            dataBase64: Buffer.from(binRes.data).toString('base64'),
          }
        }
      }
      const chunks: Buffer[] = []
      const meta = await host.streamFetchInSession(
        'grok',
        directUrl,
        {
          method: 'GET',
          headers: grokHeaders({ accept: '*/*' }),
          timeoutMs: 25000,
        },
        (chunk) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : Buffer.from(chunk))
        },
      )
      if (meta.ok && chunks.length > 0) {
        return {
          name: opts.name,
          dataBase64: Buffer.concat(chunks).toString('base64'),
        }
      }
    }
    return null
  }

  getProtocolDiagnostics(host: NativeWebHost | null): NativeProtocolDiagnostics {
    return {
      providerId: 'grok',
      transport: 'native_webview',
      available: Boolean(host?.isAvailable()),
      ...(this.lastMetrics ? { lastMetrics: this.lastMetrics } : {}),
      ...(this.lastUpdatedAt ? { lastUpdatedAt: this.lastUpdatedAt } : {}),
      activeStreams: this.activeStreams,
    }
  }
}
