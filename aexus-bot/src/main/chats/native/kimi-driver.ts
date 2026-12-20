import type {
  ChatChromeConversation,
  ChatCitation,
  ChatComposerChoice,
  ChatComposerTrigger,
  ChatConnectorItem,
  ChatInteractiveAction,
  ChatProtocolMetrics,
} from '../../../shared/chats'
import type { NativeAuthStatus, NativeWebHost } from '../../bot-bridge/native-host'
import { withProviderSend } from '../../bot-bridge/provider-send'
import { runNativeInteractiveAction } from './interactive-action'
import {
  createMetricsTracker,
  createSseParser,
  type NativeConversationHistory,
  type NativeMetaAndModels,
  type NativeProtocolDiagnostics,
  type NativeProviderDriver,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import {
  appendStagedNativeImages,
  applySlashSelectionsToTools,
  applyToolsInNativeView,
  buildStaticToolList,
  clickStopInNativeView,
  createWakeSignal,
  detectInteractiveButtonsInNativeView,
  detectNativePageBlocker,
  listConversationsFromNativeView,
  readConversationFromNativeView,
  snapshotNativeViewResponse,
  submitPromptInNativeView,
  uploadAttachmentsInNativeView,
  waitForNativeSelector,
} from './webview-helper'
import {
  KIMI_AUTH_CACHE_TTL_MS,
  KIMI_AUTH_REQUIRED_MSG,
  KIMI_DEFAULT_MODELS,
  KIMI_INPUT_SELECTORS,
  KIMI_ORIGIN,
  KIMI_RESPONSE_SELECTORS,
  KIMI_SEND_SELECTORS,
  KIMI_STOP_SELECTORS,
  KIMI_STREAMING_SELECTORS,
  KIMI_TOOLS,
  KIMI_TOOL_LABELS,
  KIMI_UPLOAD_TRIGGERS,
  KIMI_USER_SELECTORS,
  buildKimiUrl,
  extractKimiChatId,
  parseKimiChatListResponse,
  parseKimiStreamPayload,
  tryKimiDirectHttpStream,
} from './kimi-protocol'

export {
  buildKimiUrl,
  extractKimiChatId,
  parseKimiStreamPayload,
} from './kimi-protocol'

/**
 * Native Electron WebContentsView + wire stream driver for Kimi (`https://www.kimi.com/`).
 */
export class KimiNativeDriver implements NativeProviderDriver {
  readonly providerId = 'kimi' as const
  private lastMetrics: ChatProtocolMetrics | undefined
  private lastUpdatedAt: string | undefined
  private activeStreams = 0
  private readonly activeStops = new Map<string, () => Promise<void>>()
  private cachedAuth: { at: number; status: NativeAuthStatus } | null = null

  clearAuthCache(): void {
    this.cachedAuth = null
  }

  private viewKey(characterId?: string): string {
    return characterId ? `kimi:${characterId}` : 'kimi:default'
  }

  private async getAuthBearer(host: NativeWebHost): Promise<string | null> {
    try {
      const cookies = await host.getCookies('kimi', `${KIMI_ORIGIN}/`)
      const tokenCookie = cookies.find((c) => c.name === 'kimi-auth' || c.name === 'access_token')
      if (tokenCookie?.value) return tokenCookie.value
    } catch {
      // ignore
    }
    return null
  }

  async checkAuth(host: NativeWebHost, opts?: { force?: boolean }): Promise<NativeAuthStatus> {
    if (!opts?.force && this.cachedAuth && Date.now() - this.cachedAuth.at < KIMI_AUTH_CACHE_TTL_MS) {
      return this.cachedAuth.status
    }
    const cacheAndReturn = (status: NativeAuthStatus): NativeAuthStatus => {
      this.cachedAuth = { at: Date.now(), status }
      return status
    }
    const bearer = await this.getAuthBearer(host)
    if (!bearer) {
      return cacheAndReturn({
        providerId: 'kimi',
        authenticated: false,
        state: 'login_required',
        url: `${KIMI_ORIGIN}/`,
        checkedAt: new Date().toISOString(),
        detail: KIMI_AUTH_REQUIRED_MSG,
      })
    }
    try {
      const res = await host.fetchInSession('kimi', `${KIMI_ORIGIN}/api/user`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${bearer}`,
          Origin: KIMI_ORIGIN,
          Referer: `${KIMI_ORIGIN}/`,
        },
        timeoutMs: 8000,
      })
      if (res.status === 401 || res.status === 403) {
        return cacheAndReturn({
          providerId: 'kimi',
          authenticated: false,
          state: 'login_required',
          url: `${KIMI_ORIGIN}/`,
          checkedAt: new Date().toISOString(),
          detail: KIMI_AUTH_REQUIRED_MSG,
        })
      }
      if (res.ok) {
        const parsed = JSON.parse(res.bodyText || '{}') as Record<string, any>
        const hasIdentity = Boolean(parsed?.id || parsed?.name || parsed?.nickname || parsed?.mobile || parsed?.email)
        if (!hasIdentity) {
          return cacheAndReturn({
            providerId: 'kimi',
            authenticated: false,
            state: 'login_required',
            url: `${KIMI_ORIGIN}/`,
            checkedAt: new Date().toISOString(),
            detail: KIMI_AUTH_REQUIRED_MSG,
          })
        }
        const label = parsed?.name || parsed?.nickname || parsed?.mobile || undefined
        return cacheAndReturn({
          providerId: 'kimi',
          authenticated: true,
          state: 'ready',
          ...(label ? { accountLabel: String(label) } : {}),
          url: `${KIMI_ORIGIN}/`,
          checkedAt: new Date().toISOString(),
          detail: label ? `${label} signed in` : 'Kimi native session signed in',
        })
      }
    } catch {
      // Network error: fall back to cookie check below
    }
    const base = await host.getAuthStatus('kimi')
    return cacheAndReturn(base.authenticated ? { ...base, detail: 'Kimi native session signed in' } : base)
  }

  async getMetaAndModels(
    _host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; fresh?: boolean },
  ): Promise<NativeMetaAndModels> {
    return {
      providerId: 'kimi',
      currentModel: KIMI_DEFAULT_MODELS[0].name,
      models: KIMI_DEFAULT_MODELS.map((m) => ({ ...m })),
      tools: buildStaticToolList(KIMI_TOOLS),
      toolsVerified: true,
      connectors: [],
      supportsUpload: true,
      supportsTempChat: false,
      currentUrl: opts?.sessionUrl || `${KIMI_ORIGIN}/`,
    }
  }

  async getConnectors(): Promise<ChatConnectorItem[]> {
    return []
  }

  async getComposerOptions(
    _host: NativeWebHost,
    opts: { trigger: ChatComposerTrigger; query: string },
  ): Promise<ChatComposerChoice[]> {
    if (opts.trigger !== '/') return []
    const q = opts.query.trim().toLowerCase()
    const items: ChatComposerChoice[] = KIMI_TOOLS.map((t) => ({
      trigger: '/',
      query: opts.query,
      label: t.name,
      description: `Kimi · ${t.name}`,
      kind: 'tool',
    }))
    return q ? items.filter((i) => i.label.toLowerCase().includes(q)) : items
  }

  async listConversations(
    host: NativeWebHost,
    opts?: { limit?: number; offset?: number; query?: string },
  ): Promise<ChatChromeConversation[]> {
    const limit = Math.max(1, Math.min(opts?.limit ?? 40, 100))
    const offset = Math.max(0, opts?.offset ?? 0)
    const q = (opts?.query || '').trim().toLowerCase()
    const bearer = await this.getAuthBearer(host)

    if (bearer) {
      try {
        const res = await host.fetchInSession('kimi', `${KIMI_ORIGIN}/api/chat/list`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bearer}`,
            Origin: KIMI_ORIGIN,
            Referer: `${KIMI_ORIGIN}/`,
          },
          body: JSON.stringify({ offset, size: limit, q: opts?.query || '' }),
          timeoutMs: 8000,
        })
        if (res.ok) {
          const items = parseKimiChatListResponse(res.bodyText)
          if (items) return items
        }
      } catch {
        // Fall back to warm WebView sidebar
      }
    }

    const key = this.viewKey('history')
    await host.ensureView(key, 'kimi', `${KIMI_ORIGIN}/`)
    await waitForNativeSelector(host, key, ['a[href*="/chat/"]', ...KIMI_INPUT_SELECTORS], 10_000)
    return listConversationsFromNativeView(host, key, {
      selectors: ['a[href*="/chat/"]', 'nav [class*="chat-item"]'],
      limit,
      offset,
      query: q,
    })
  }

  async readConversation(
    host: NativeWebHost,
    opts: { url?: string; remoteConversationId?: string; title?: string },
  ): Promise<NativeConversationHistory> {
    const cid = opts.remoteConversationId || extractKimiChatId(opts.url)
    const targetUrl = opts.url || buildKimiUrl(cid)
    const key = this.viewKey('history')
    await host.ensureView(key, 'kimi', targetUrl)
    await host.navigateView(key, targetUrl).catch(() => undefined)
    await waitForNativeSelector(host, key, [...KIMI_RESPONSE_SELECTORS, ...KIMI_INPUT_SELECTORS], 12_000)
    await new Promise((r) => setTimeout(r, 800))
    const dom = await readConversationFromNativeView(host, key, {
      userSelectors: KIMI_USER_SELECTORS,
      assistantSelectors: KIMI_RESPONSE_SELECTORS,
    })
    return {
      providerId: 'kimi',
      title: dom.title || opts.title || 'Kimi Chat',
      url: dom.url || targetUrl,
      remoteConversationId: extractKimiChatId(dom.url) || cid,
      messages: dom.messages,
    }
  }

  async sendPrompt(
    host: NativeWebHost,
    req: NativeSendRequest,
    callbacks: NativeSendCallbacks,
  ): Promise<NativeSendResult> {
    const tracker = createMetricsTracker('kimi-gateway-stream', '/completion/stream')
    const key = this.viewKey(req.characterId)
    this.activeStreams += 1

    const wake = createWakeSignal()
    const abortCtrl = new AbortController()
    const onParentAbort = () => {
      abortCtrl.abort(req.signal.reason)
      wake.wake()
    }
    if (req.signal.aborted) abortCtrl.abort(req.signal.reason)
    else req.signal.addEventListener('abort', onParentAbort, { once: true })

    let usingView = false
    const stopFn = async () => {
      abortCtrl.abort(new Error('Stopped by user'))
      wake.wake()
      if (usingView) {
        await clickStopInNativeView(host, key, KIMI_STOP_SELECTORS).catch(() => {})
      }
    }
    this.activeStops.set(req.characterId, stopFn)

    let tapCleanup: (() => void) | undefined
    try {
      if (abortCtrl.signal.aborted) {
        tracker.setError('ABORTED')
        throw new Error('Stopped by user')
      }

      const requestedTools = applySlashSelectionsToTools(req.tools, req.composerSelections)
      if ((req.model && /k1\.5|长思考|think/i.test(req.model)) || req.effort === 'high' || req.effort === 'Deep Think') {
        if (!requestedTools.includes('think')) requestedTools.push('think')
      }

      const streamState = {
        text: '',
        thinking: '',
        chatId: req.newChat ? undefined : req.remoteConversationId || extractKimiChatId(req.sessionUrl),
        citations: new Map<string, ChatCitation>(),
        imageUrls: new Set<string>(),
        done: false,
      }

      const emitParsed = (data: string) => {
        const { textDelta, thinkingDelta } = parseKimiStreamPayload(data, streamState)
        if (thinkingDelta && !textDelta) {
          callbacks.onStatus('thinking', { thinkingText: streamState.thinking })
        }
        if (textDelta) {
          tracker.markChunk()
          const cits = streamState.citations.size > 0 ? [...streamState.citations.values()] : undefined
          callbacks.onChunk(textDelta, streamState.text, {
            ...(streamState.thinking ? { thinkingText: streamState.thinking } : {}),
            ...(cits ? { citations: cits } : {}),
          })
          if (cits) callbacks.onCitations?.(cits)
        }
        if (streamState.chatId) {
          callbacks.onConversationUrl?.(buildKimiUrl(streamState.chatId), streamState.chatId)
        }
      }

      const bearer = await this.getAuthBearer(host)
      if (bearer && req.attachments.length === 0 && !requestedTools.includes('deep_research')) {
        try {
          const directResult = await tryKimiDirectHttpStream({
            host,
            bearer,
            prompt: req.prompt,
            requestedTools,
            streamState,
            emitParsed,
            callbacks,
            tracker,
            signal: abortCtrl.signal,
            onAuthInvalid: () => {
              this.cachedAuth = null
            },
          })
          if (directResult) {
            this.lastMetrics = directResult.protocolMetrics
            this.lastUpdatedAt = new Date().toISOString()
            return directResult
          }
        } catch (err) {
          if (
            abortCtrl.signal.aborted ||
            (err instanceof Error &&
              ((err as any).code === 'NATIVE_AUTH_REQUIRED' || /未登录|登录已过期|sign-in required|sign in|aborted|stopped by user/i.test(err.message)))
          ) {
            throw err
          }
          tracker.markFallback()
        }
      }

      usingView = true
      const targetUrl = req.newChat ? `${KIMI_ORIGIN}/` : req.sessionUrl || buildKimiUrl(req.remoteConversationId)
      callbacks.onStatus('Preparing…')
      await host.ensureView(key, 'kimi', targetUrl)
      if (abortCtrl.signal.aborted) throw new Error('Stopped by user')

      const currentPageUrl = await host.executeInView<string>(key, 'location.href').catch(() => '')
      const onFreshHome = /^https:\/\/www\.kimi\.com\/?(?:\?.*)?$/i.test(currentPageUrl)
      if ((req.newChat && !onFreshHome) || (targetUrl !== `${KIMI_ORIGIN}/` && currentPageUrl !== targetUrl)) {
        await host.navigateView(key, targetUrl).catch(() => undefined)
      }

      const ready = await waitForNativeSelector(host, key, KIMI_INPUT_SELECTORS, 15_000)
      if (!ready) {
        throw Object.assign(new Error(KIMI_AUTH_REQUIRED_MSG), { code: 'NATIVE_AUTH_REQUIRED', status: 401 })
      }

      const beforeSnap = await snapshotNativeViewResponse(host, key, {
        responseSelectors: KIMI_RESPONSE_SELECTORS,
        streamingSelectors: KIMI_STREAMING_SELECTORS,
        stopSelectors: KIMI_STOP_SELECTORS,
      })

      await applyToolsInNativeView(host, key, requestedTools, KIMI_TOOL_LABELS, {
        inputSelectors: KIMI_INPUT_SELECTORS,
      })

      if (req.attachments.length > 0) {
        callbacks.onStatus('Uploading attachments…')
        await uploadAttachmentsInNativeView(host, key, req.attachments, KIMI_UPLOAD_TRIGGERS)
      }

      let wireMatched = false
      let wireFinished = false
      let wireRequestId: string | undefined
      let authErrorStatus: number | undefined
      let lastWireChunkAt = 0

      const sseParser = createSseParser((data) => {
        emitParsed(data)
        if (streamState.text || streamState.thinking) lastWireChunkAt = Date.now()
        if (streamState.done) wake.wake()
      })

      tapCleanup = await host.installNetworkTap(
        key,
        { urlPatterns: ['/completion/stream', 'kimi.gateway.chat.v1.ChatService/Chat', '/api/chat/'] },
        (ev) => {
          if (ev.kind === 'response') {
            if (ev.status === 401 || ev.status === 403) {
              authErrorStatus = ev.status
              wake.wake()
              return
            }
            wireMatched = true
            wireRequestId = ev.requestId
            if (typeof ev.status === 'number') tracker.setStatus(ev.status)
          } else if (ev.kind === 'chunk' && ev.chunk) {
            wireMatched = true
            lastWireChunkAt = Date.now()
            if (ev.chunk.includes('data:')) {
              sseParser.push(ev.chunk)
            } else {
              for (const line of ev.chunk.split('\n')) {
                if (line.trim()) emitParsed(line)
              }
              if (streamState.done) wake.wake()
            }
          } else if (ev.kind === 'finished') {
            if (
              ev.requestId === wireRequestId ||
              (wireMatched && (streamState.done || !ev.requestId || ev.requestId.startsWith('ft_') || ev.requestId.startsWith('xhr_')))
            ) {
              sseParser.end()
              wireFinished = true
              wake.wake()
            }
          }
        },
      )

      callbacks.onStatus('Sending message…')
      const submit = await withProviderSend(
        'kimi',
        () =>
          submitPromptInNativeView(host, key, req.prompt, {
            inputSelectors: KIMI_INPUT_SELECTORS,
            sendSelectors: KIMI_SEND_SELECTORS,
            submitMode: 'enter_or_button',
          }),
        abortCtrl.signal,
      )
      if (!submit.ok) {
        throw new Error(`Kimi message submission failed: ${submit.reason || 'unknown'}`)
      }

      const submitDoneAt = Date.now()
      const deadline = submitDoneAt + 180_000
      let lastDomText = ''
      let stableTicks = 0
      let sawActivity = false
      let pollCount = 0

      while (Date.now() < deadline) {
        if (abortCtrl.signal.aborted) {
          await clickStopInNativeView(host, key, KIMI_STOP_SELECTORS).catch(() => {})
          throw new Error('Stopped by user')
        }
        if (authErrorStatus === 401 || authErrorStatus === 403) {
          this.cachedAuth = null
          throw Object.assign(new Error(KIMI_AUTH_REQUIRED_MSG), { code: 'NATIVE_AUTH_REQUIRED', status: 401 })
        }
        if (wireFinished && streamState.done) {
          break
        }
        if (streamState.text.length > 0 && Date.now() - lastWireChunkAt < 2_500) {
          sawActivity = true
          await wake.wait(350, abortCtrl.signal)
          continue
        }

        const snap = await snapshotNativeViewResponse(host, key, {
          responseSelectors: KIMI_RESPONSE_SELECTORS,
          streamingSelectors: KIMI_STREAMING_SELECTORS,
          stopSelectors: KIMI_STOP_SELECTORS,
        })

        const urlCid = extractKimiChatId(snap.url)
        if (urlCid && urlCid !== streamState.chatId) {
          streamState.chatId = urlCid
          callbacks.onConversationUrl?.(buildKimiUrl(urlCid), urlCid)
        }
        for (const imgUrl of snap.imageUrls) streamState.imageUrls.add(imgUrl)

        const isNewDomReply = snap.count > beforeSnap.count || (snap.text && snap.text !== beforeSnap.text)
        if (snap.streaming || isNewDomReply || wireMatched) sawActivity = true

        if (isNewDomReply && snap.text && snap.text !== lastDomText) {
          if (snap.text.length > streamState.text.length) {
            const prevBest = streamState.text.length >= lastDomText.length ? streamState.text : lastDomText
            const delta = snap.text.startsWith(prevBest) ? snap.text.slice(prevBest.length) : snap.text
            if (delta) {
              tracker.markChunk()
              callbacks.onChunk(delta, snap.text, streamState.thinking ? { thinkingText: streamState.thinking } : undefined)
            }
          }
          lastDomText = snap.text
          stableTicks = 0
        } else if (sawActivity && !snap.streaming && (streamState.done || (isNewDomReply && lastDomText.trim()))) {
          stableTicks += 1
          if (stableTicks >= 3) break
        } else if (snap.streaming) {
          stableTicks = 0
        }

        pollCount += 1
        if (!isNewDomReply && !streamState.text && pollCount % 4 === 0) {
          const blocker = await detectNativePageBlocker(host, key)
          if (blocker.kind === 'login') {
            this.cachedAuth = null
            throw Object.assign(new Error(KIMI_AUTH_REQUIRED_MSG), { code: 'NATIVE_AUTH_REQUIRED', status: 401 })
          }
          if (blocker.kind === 'challenge') {
            throw Object.assign(
              new Error('NATIVE_CHALLENGE_REQUIRED: Kimi security verification required. Click "Verify in App" to complete it and retry.'),
              { code: 'NATIVE_CHALLENGE_REQUIRED', status: 403 },
            )
          }
          if (Date.now() - submitDoneAt > 25_000 && !snap.streaming) {
            throw new Error('Kimi did not respond. Check sign-in status and try again.')
          }
        }

        await wake.wait(280, abortCtrl.signal)
      }

      if (abortCtrl.signal.aborted) {
        await clickStopInNativeView(host, key, KIMI_STOP_SELECTORS).catch(() => {})
        throw new Error('Stopped by user')
      }

      const finalSnap = await snapshotNativeViewResponse(host, key, {
        responseSelectors: KIMI_RESPONSE_SELECTORS,
        streamingSelectors: KIMI_STREAMING_SELECTORS,
        stopSelectors: KIMI_STOP_SELECTORS,
      })
      for (const imgUrl of finalSnap.imageUrls) streamState.imageUrls.add(imgUrl)

      const isFinalDomFresh = finalSnap.count > beforeSnap.count || finalSnap.text !== beforeSnap.text
      const domBest = (isFinalDomFresh ? finalSnap.text.trim() : '') || lastDomText.trim()
      let finalText = domBest.length >= streamState.text.trim().length && domBest ? domBest : streamState.text.trim()
      finalText = await appendStagedNativeImages(host, 'kimi', finalText, [...streamState.imageUrls])

      if (!finalText) {
        throw new Error('Kimi returned an empty reply. Check sign-in status and try again.')
      }

      const remoteConversationId =
        streamState.chatId || extractKimiChatId(finalSnap.url) || req.remoteConversationId
      const currentUrl = remoteConversationId ? buildKimiUrl(remoteConversationId) : finalSnap.url || `${KIMI_ORIGIN}/`
      const citations = streamState.citations.size > 0 ? [...streamState.citations.values()] : undefined
      const interactiveActions = await detectInteractiveButtonsInNativeView(host, key, {
        turnSelectors: KIMI_RESPONSE_SELECTORS,
      }).catch(() => [])
      const metrics = tracker.finish()
      this.lastMetrics = metrics
      this.lastUpdatedAt = new Date().toISOString()

      return {
        fullText: finalText,
        currentUrl,
        remoteConversationId,
        ...(streamState.thinking ? { thinkingText: streamState.thinking } : {}),
        ...(interactiveActions.length ? { interactiveActions } : {}),
        ...(citations ? { citations } : {}),
        protocolMetrics: metrics,
      }
    } catch (err) {
      tracker.setError(err instanceof Error ? err.message : String(err))
      this.lastMetrics = tracker.finish()
      this.lastUpdatedAt = new Date().toISOString()
      throw err
    } finally {
      tapCleanup?.()
      req.signal.removeEventListener('abort', onParentAbort)
      this.activeStreams = Math.max(0, this.activeStreams - 1)
      if (this.activeStops.get(req.characterId) === stopFn) {
        this.activeStops.delete(req.characterId)
      }
    }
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
      providerId: 'kimi',
      providerLabel: 'Kimi',
      protocolName: 'kimi-action',
      streamEndpoint: '/completion/stream',
      defaultUrl: `${KIMI_ORIGIN}/`,
      opts,
      callbacks,
      extractConvId: extractKimiChatId,
      turnSelectors: KIMI_RESPONSE_SELECTORS,
      responseSelectors: KIMI_RESPONSE_SELECTORS,
      streamingSelectors: KIMI_STREAMING_SELECTORS,
      stopSelectors: KIMI_STOP_SELECTORS,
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

  async stop(host: NativeWebHost, opts: { characterId: string }): Promise<void> {
    const fn = this.activeStops.get(opts.characterId)
    if (fn) {
      await fn().catch(() => {})
      return
    }
    await clickStopInNativeView(host, this.viewKey(opts.characterId), KIMI_STOP_SELECTORS)
  }

  getProtocolDiagnostics(host: NativeWebHost | null): NativeProtocolDiagnostics {
    return {
      providerId: 'kimi',
      transport: 'native_webview',
      available: Boolean(host?.isAvailable()),
      lastMetrics: this.lastMetrics,
      lastUpdatedAt: this.lastUpdatedAt,
      activeStreams: this.activeStreams,
    }
  }
}
