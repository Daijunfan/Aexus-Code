import crypto from 'node:crypto'
import type {
  ChatChromeConversation,
  ChatCitation,
  ChatComposerChoice,
  ChatComposerTrigger,
  ChatConnectorItem,
  ChatInteractiveAction,
  ChatProtocolMetrics,
  ChatProviderModelOption,
} from '../../../shared/chats'
import type { NativeAuthStatus, NativeWebHost } from '../../bot-bridge/native-host'
import { withProviderSend } from '../../bot-bridge/provider-send'
import { runNativeInteractiveAction, sleepWithSignal } from './interactive-action'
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
  selectModelInNativeView,
  snapshotNativeViewResponse,
  submitPromptInNativeView,
  uploadAttachmentsInNativeView,
  waitForNativeSelector,
} from './webview-helper'
import {
  QWEN_AUTH_CACHE_TTL_MS,
  QWEN_AUTH_REQUIRED_MSG,
  QWEN_CHALLENGE_TTL_MS,
  QWEN_DEFAULT_MODELS,
  QWEN_INPUT_SELECTORS,
  QWEN_MODEL_TRIGGER_SELECTORS,
  QWEN_ORIGIN,
  QWEN_RESPONSE_SELECTORS,
  QWEN_SEND_SELECTORS,
  QWEN_STOP_SELECTORS,
  QWEN_STREAMING_SELECTORS,
  QWEN_TOOLS,
  QWEN_TOOL_LABELS,
  QWEN_UPLOAD_TRIGGERS,
  QWEN_USER_SELECTORS,
  buildQwenApiHeaders,
  buildQwenApiUrlWithUt,
  buildQwenUrl,
  extractQwenSessionId,
  parseQwenLiveModels,
  parseQwenSessionPageItems,
  parseQwenSsePayload,
  resolveQwenModelAliases,
} from './qwen-protocol'

export {
  buildQwenUrl,
  extractQwenSessionId,
  parseQwenSsePayload,
} from './qwen-protocol'

/**
 * Native hybrid REST + signed-WebView SSE driver for 通义千问 Qwen (`https://www.qianwen.com/`).
 */
export class QwenNativeDriver implements NativeProviderDriver {
  readonly providerId = 'qwen' as const
  private lastMetrics: ChatProtocolMetrics | undefined
  private lastUpdatedAt: string | undefined
  private activeStreams = 0
  private readonly activeStops = new Map<string, () => Promise<void>>()
  private lastChallengeAt = 0
  private cachedAuth: { at: number; status: NativeAuthStatus } | null = null
  private cachedModels: { at: number; models: ChatProviderModelOption[] } | null = null
  private hydratedViews = new Set<string>()
  private deviceUt = crypto.randomUUID()

  hasRecentChallenge(): boolean {
    return this.lastChallengeAt > 0 && Date.now() - this.lastChallengeAt < QWEN_CHALLENGE_TTL_MS
  }

  clearAuthCache(): void {
    this.cachedAuth = null
    this.cachedModels = null
    this.lastChallengeAt = 0
  }

  private viewKey(characterId?: string): string {
    return characterId ? `qwen:${characterId}` : 'qwen:default'
  }

  private buildQwenApiUrl(host: NativeWebHost, apiPath: string): Promise<string> {
    return buildQwenApiUrlWithUt(host, apiPath, this.deviceUt)
  }

  async checkAuth(host: NativeWebHost, opts?: { force?: boolean }): Promise<NativeAuthStatus> {
    if (!opts?.force && this.hasRecentChallenge()) {
      return {
        providerId: 'qwen',
        authenticated: false,
        state: 'challenge_required',
        url: `${QWEN_ORIGIN}/`,
        checkedAt: new Date().toISOString(),
        detail: 'Qwen security verification required. Click "Verify in App" to complete it.',
      }
    }
    if (!opts?.force && this.cachedAuth && Date.now() - this.cachedAuth.at < QWEN_AUTH_CACHE_TTL_MS) {
      return this.cachedAuth.status
    }
    const cacheAndReturn = (status: NativeAuthStatus): NativeAuthStatus => {
      this.cachedAuth = { at: Date.now(), status }
      return status
    }
    const base = await host.getAuthStatus('qwen')
    if (!base.authenticated) return cacheAndReturn(base)
    try {
      const url = await this.buildQwenApiUrl(host, '/api/v2/session/page/list')
      const res = await host.fetchInSession('qwen', url, {
        method: 'POST',
        headers: await buildQwenApiHeaders(host, true),
        body: JSON.stringify({ pageSize: 1, pageNo: 1 }),
        timeoutMs: 8000,
      })
      if (res.status === 401 || res.status === 403) {
        return cacheAndReturn({
          providerId: 'qwen',
          authenticated: false,
          state: 'login_required',
          url: `${QWEN_ORIGIN}/`,
          checkedAt: new Date().toISOString(),
          detail: QWEN_AUTH_REQUIRED_MSG,
        })
      }
      if (res.ok) {
        const parsed = JSON.parse(res.bodyText || '{}') as Record<string, any>
        const errCode = String(parsed?.errorCode || parsed?.code || '')
        const errMsg = String(parsed?.errorMsg || parsed?.msg || '')
        if (parsed?.success === false && (/login|unauth|401|token/i.test(errCode) || /登录|未授权/.test(errMsg))) {
          return cacheAndReturn({
            providerId: 'qwen',
            authenticated: false,
            state: 'login_required',
            url: `${QWEN_ORIGIN}/`,
            checkedAt: new Date().toISOString(),
            detail: QWEN_AUTH_REQUIRED_MSG,
          })
        }
        if (parsed?.success === true || parsed?.data?.list || Array.isArray(parsed?.data)) {
          this.lastChallengeAt = 0
          return cacheAndReturn({
            providerId: 'qwen',
            authenticated: true,
            state: 'ready',
            url: `${QWEN_ORIGIN}/`,
            checkedAt: new Date().toISOString(),
            detail: 'Qwen native session signed in',
          })
        }
      }
    } catch {
      // Fall through to cookie check
    }
    return cacheAndReturn(base.authenticated ? { ...base, detail: 'Qwen native session signed in' } : base)
  }

  async getMetaAndModels(
    host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; fresh?: boolean },
  ): Promise<NativeMetaAndModels> {
    let models =
      !opts?.fresh && this.cachedModels && Date.now() - this.cachedModels.at < 60_000
        ? this.cachedModels.models.map((m) => ({ ...m }))
        : QWEN_DEFAULT_MODELS.map((m) => ({ ...m }))
    if (opts?.fresh || !this.cachedModels || Date.now() - this.cachedModels.at >= 60_000) {
      try {
        const url = await this.buildQwenApiUrl(host, '/api/v1/model/list')
        const res = await host.fetchInSession('qwen', url, {
          method: 'GET',
          headers: await buildQwenApiHeaders(host, false),
          timeoutMs: 6000,
        })
        if (res.ok) {
          const live = parseQwenLiveModels(res.bodyText)
          if (live.length > 0) {
            models = live
            this.cachedModels = { at: Date.now(), models: live.map((m) => ({ ...m })) }
          }
        }
      } catch {
        // Keep defaults
      }
    }

    return {
      providerId: 'qwen',
      currentModel: models[0]?.name || 'Qwen Fast',
      models,
      tools: buildStaticToolList(QWEN_TOOLS),
      toolsVerified: true,
      connectors: [],
      supportsUpload: true,
      supportsTempChat: false,
      currentUrl: opts?.sessionUrl || `${QWEN_ORIGIN}/`,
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
    const items: ChatComposerChoice[] = QWEN_TOOLS.map((t) => ({
      trigger: '/',
      query: opts.query,
      label: t.name,
      description: `Qwen · ${t.name}`,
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

    try {
      const url = await this.buildQwenApiUrl(host, '/api/v2/session/page/list')
      const res = await host.fetchInSession('qwen', url, {
        method: 'POST',
        headers: await buildQwenApiHeaders(host, true),
        body: JSON.stringify({ pageSize: Math.min(limit + offset, 100), pageNo: 1 }),
        timeoutMs: 8000,
      })
      if (res.ok) {
        const mapped = parseQwenSessionPageItems(res.bodyText)
        if (mapped) {
          const filtered = q ? mapped.filter((c) => c.title.toLowerCase().includes(q)) : mapped
          return filtered.slice(offset, offset + limit)
        }
      }
    } catch {
      // Fall back to warm WebView sidebar
    }

    const key = this.viewKey('history')
    await host.ensureView(key, 'qwen', `${QWEN_ORIGIN}/`)
    await waitForNativeSelector(host, key, ['.sider-scrollbar .text-ellipsis', '.sider-scrollbar a'], 8_000)
    await new Promise((r) => setTimeout(r, 700))
    return listConversationsFromNativeView(host, key, {
      selectors: ['.sider-scrollbar a[href*="/chat/"]', '.sider-scrollbar .text-ellipsis', 'a[href*="/chat/"]'],
      limit,
      offset,
      query: opts?.query,
    })
  }

  async readConversation(
    host: NativeWebHost,
    opts: { url?: string; remoteConversationId?: string; title?: string },
  ): Promise<NativeConversationHistory> {
    const sid = opts.remoteConversationId || extractQwenSessionId(opts.url)
    const targetUrl = opts.url || buildQwenUrl(sid)
    const key = this.viewKey('history')
    await host.ensureView(key, 'qwen', targetUrl)
    await host.navigateView(key, targetUrl).catch(() => undefined)
    await waitForNativeSelector(host, key, [...QWEN_RESPONSE_SELECTORS, ...QWEN_INPUT_SELECTORS], 12_000)
    await new Promise((r) => setTimeout(r, 800))
    const dom = await readConversationFromNativeView(host, key, {
      userSelectors: QWEN_USER_SELECTORS,
      assistantSelectors: QWEN_RESPONSE_SELECTORS,
    })
    return {
      providerId: 'qwen',
      title: dom.title || opts.title || 'Qwen Chat',
      url: dom.url || targetUrl,
      remoteConversationId: extractQwenSessionId(dom.url) || sid,
      messages: dom.messages,
    }
  }

  async sendPrompt(
    host: NativeWebHost,
    req: NativeSendRequest,
    callbacks: NativeSendCallbacks,
  ): Promise<NativeSendResult> {
    const tracker = createMetricsTracker('qwen-v2-chat-sse', '/api/v2/chat')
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

    const stopFn = async () => {
      abortCtrl.abort(new Error('Stopped by user'))
      wake.wake()
      await clickStopInNativeView(host, key, QWEN_STOP_SELECTORS).catch(() => {})
    }
    this.activeStops.set(req.characterId, stopFn)

    let tapCleanup: (() => void) | undefined
    try {
      if (abortCtrl.signal.aborted) {
        tracker.setError('ABORTED')
        throw new Error('Stopped by user')
      }

      const targetUrl = req.newChat ? `${QWEN_ORIGIN}/` : req.sessionUrl || buildQwenUrl(req.remoteConversationId)
      callbacks.onStatus('Preparing…')
      await host.ensureView(key, 'qwen', targetUrl)
      if (abortCtrl.signal.aborted) throw new Error('Stopped by user')

      const currentPageUrl = await host.executeInView<string>(key, 'location.href').catch(() => '')
      const onFreshHome = /^https:\/\/www\.qianwen\.com\/?(?:\?.*)?$/i.test(currentPageUrl)
      const needsNav = req.newChat
        ? !onFreshHome
        : targetUrl !== `${QWEN_ORIGIN}/` && currentPageUrl !== targetUrl
      if (needsNav) {
        this.hydratedViews.delete(key)
        await host.navigateView(key, targetUrl).catch(() => undefined)
      }

      const ready = await waitForNativeSelector(host, key, QWEN_INPUT_SELECTORS, 15_000)
      if (!ready) {
        const auth = await host.getAuthStatus('qwen')
        if (!auth.authenticated) {
          throw Object.assign(new Error(QWEN_AUTH_REQUIRED_MSG), { code: 'NATIVE_AUTH_REQUIRED', status: 401 })
        }
        throw new Error('Qwen input is not ready. Please try again.')
      }
      const wasHydrated = this.hydratedViews.has(key)
      await waitForNativeSelector(host, key, ['button[aria-label="发送消息"]', 'button[aria-label*="发送"]'], 8_000)
      if (!wasHydrated) {
        if (await sleepWithSignal(450, abortCtrl.signal)) throw new Error('Stopped by user')
        this.hydratedViews.add(key)
      }
      if (abortCtrl.signal.aborted) throw new Error('Stopped by user')

      const beforeSnap = await snapshotNativeViewResponse(host, key, {
        responseSelectors: QWEN_RESPONSE_SELECTORS,
        streamingSelectors: QWEN_STREAMING_SELECTORS,
        stopSelectors: QWEN_STOP_SELECTORS,
      })

      if (req.model) {
        await selectModelInNativeView(host, key, req.model, {
          triggerSelectors: QWEN_MODEL_TRIGGER_SELECTORS,
          labelAliases: resolveQwenModelAliases(req.model, this.cachedModels?.models),
        })
      }

      const requestedTools = applySlashSelectionsToTools(req.tools, req.composerSelections)
      if (
        ((req.model && /思考|think/i.test(req.model)) || req.effort === 'high' || req.effort === 'Deep Think') &&
        !requestedTools.includes('think')
      ) {
        requestedTools.push('think')
      }
      await applyToolsInNativeView(host, key, requestedTools, QWEN_TOOL_LABELS, {
        inputSelectors: QWEN_INPUT_SELECTORS,
      })

      if (req.attachments.length > 0) {
        callbacks.onStatus('Uploading attachments…')
        await uploadAttachmentsInNativeView(host, key, req.attachments, QWEN_UPLOAD_TRIGGERS)
      }

      const streamState = {
        text: '',
        thinking: '',
        sessionId: req.remoteConversationId || extractQwenSessionId(targetUrl),
        citations: new Map<string, ChatCitation>(),
        imageUrls: new Set<string>(),
        done: false,
      }
      let wireMatched = false
      let wireFinished = false
      let wireRequestId: string | undefined
      let wafChallenge = false
      let authErrorStatus: number | undefined
      let lastWireChunkAt = 0

      const sseParser = createSseParser((data) => {
        if (data.includes('_____tmd_____') || data.includes('x5secdata') || data.includes('rgv587_flag')) {
          wafChallenge = true
          this.lastChallengeAt = Date.now()
          wake.wake()
          return
        }
        const { textDelta, thinkingDelta } = parseQwenSsePayload(data, streamState)
        if (thinkingDelta && !textDelta) {
          lastWireChunkAt = Date.now()
          callbacks.onStatus('thinking', { thinkingText: streamState.thinking })
        }
        if (textDelta) {
          lastWireChunkAt = Date.now()
          tracker.markChunk()
          const cits = streamState.citations.size > 0 ? [...streamState.citations.values()] : undefined
          callbacks.onChunk(textDelta, streamState.text, {
            ...(streamState.thinking ? { thinkingText: streamState.thinking } : {}),
            ...(cits ? { citations: cits } : {}),
          })
          if (cits) callbacks.onCitations?.(cits)
        }
        if (streamState.sessionId) {
          callbacks.onConversationUrl?.(buildQwenUrl(streamState.sessionId), streamState.sessionId)
        }
        if (streamState.done) wake.wake()
      })

      tapCleanup = await host.installNetworkTap(
        key,
        { urlPatterns: ['/api/v2/chat', '/dialog/conversation', '/api/v1/chat/completions', '/api/chat/completions'] },
        (ev) => {
          const evUrl = String(ev.url || '')
          if (evUrl.includes('_____tmd_____') || evUrl.includes('punish')) {
            wafChallenge = true
            this.lastChallengeAt = Date.now()
            wake.wake()
            return
          }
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
            if (ev.chunk.includes('_____tmd_____') || ev.chunk.includes('rgv587_flag')) {
              wafChallenge = true
              this.lastChallengeAt = Date.now()
              wake.wake()
              return
            }
            wireMatched = true
            lastWireChunkAt = Date.now()
            sseParser.push(ev.chunk)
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
        'qwen',
        () =>
          submitPromptInNativeView(host, key, req.prompt, {
            inputSelectors: QWEN_INPUT_SELECTORS,
            sendSelectors: QWEN_SEND_SELECTORS,
            submitMode: 'button_or_enter',
          }),
        abortCtrl.signal,
      )
      if (!submit.ok) {
        throw new Error(`Qwen message submission failed: ${submit.reason || 'unknown'}`)
      }

      const submitDoneAt = Date.now()
      const deadline = submitDoneAt + 180_000
      let lastDomText = ''
      let stableTicks = 0
      let sawActivity = false
      let pollCount = 0

      while (Date.now() < deadline) {
        if (abortCtrl.signal.aborted) {
          await clickStopInNativeView(host, key, QWEN_STOP_SELECTORS).catch(() => {})
          throw new Error('Stopped by user')
        }
        if (wafChallenge) {
          throw Object.assign(
            new Error('NATIVE_CHALLENGE_REQUIRED: Qwen security verification required. Click "Verify in App" to complete it and retry.'),
            { code: 'NATIVE_CHALLENGE_REQUIRED', status: 403 },
          )
        }
        if (authErrorStatus === 401 || authErrorStatus === 403) {
          throw Object.assign(new Error(QWEN_AUTH_REQUIRED_MSG), { code: 'NATIVE_AUTH_REQUIRED', status: 401 })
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
          responseSelectors: QWEN_RESPONSE_SELECTORS,
          streamingSelectors: QWEN_STREAMING_SELECTORS,
          stopSelectors: QWEN_STOP_SELECTORS,
        })

        const urlSid = extractQwenSessionId(snap.url)
        if (urlSid && urlSid !== streamState.sessionId) {
          streamState.sessionId = urlSid
          callbacks.onConversationUrl?.(buildQwenUrl(urlSid), urlSid)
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
          if (blocker.kind === 'challenge') {
            this.lastChallengeAt = Date.now()
            throw Object.assign(
              new Error('NATIVE_CHALLENGE_REQUIRED: Qwen security verification required. Click "Verify in App" to complete it and retry.'),
              { code: 'NATIVE_CHALLENGE_REQUIRED', status: 403 },
            )
          }
          if (blocker.kind === 'login') {
            throw Object.assign(new Error(QWEN_AUTH_REQUIRED_MSG), { code: 'NATIVE_AUTH_REQUIRED', status: 401 })
          }
          if (Date.now() - submitDoneAt > 25_000 && !snap.streaming) {
            throw new Error('Qwen did not respond. Check sign-in or verification status and try again.')
          }
        }

        await wake.wait(280, abortCtrl.signal)
      }

      if (abortCtrl.signal.aborted) {
        await clickStopInNativeView(host, key, QWEN_STOP_SELECTORS).catch(() => {})
        throw new Error('Stopped by user')
      }

      const finalSnap = await snapshotNativeViewResponse(host, key, {
        responseSelectors: QWEN_RESPONSE_SELECTORS,
        streamingSelectors: QWEN_STREAMING_SELECTORS,
        stopSelectors: QWEN_STOP_SELECTORS,
      })
      for (const imgUrl of finalSnap.imageUrls) streamState.imageUrls.add(imgUrl)

      const isFinalDomFresh = finalSnap.count > beforeSnap.count || finalSnap.text !== beforeSnap.text
      const domBest = (isFinalDomFresh ? finalSnap.text.trim() : '') || lastDomText.trim()
      let finalText = domBest.length >= streamState.text.trim().length && domBest ? domBest : streamState.text.trim()
      finalText = await appendStagedNativeImages(host, 'qwen', finalText, [...streamState.imageUrls])

      if (!finalText) {
        throw new Error('Qwen returned an empty reply. Check sign-in status and try again.')
      }
      this.lastChallengeAt = 0

      const remoteConversationId =
        streamState.sessionId || extractQwenSessionId(finalSnap.url) || req.remoteConversationId
      const currentUrl = remoteConversationId ? buildQwenUrl(remoteConversationId) : finalSnap.url || `${QWEN_ORIGIN}/`
      const citations = streamState.citations.size > 0 ? [...streamState.citations.values()] : undefined
      const interactiveActions = await detectInteractiveButtonsInNativeView(host, key, {
        turnSelectors: QWEN_RESPONSE_SELECTORS,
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
      providerId: 'qwen',
      providerLabel: 'Qwen',
      protocolName: 'qwen-action',
      streamEndpoint: '/api/v2/chat',
      defaultUrl: `${QWEN_ORIGIN}/`,
      opts,
      callbacks,
      extractConvId: extractQwenSessionId,
      turnSelectors: QWEN_RESPONSE_SELECTORS,
      responseSelectors: QWEN_RESPONSE_SELECTORS,
      streamingSelectors: QWEN_STREAMING_SELECTORS,
      stopSelectors: QWEN_STOP_SELECTORS,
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
    await clickStopInNativeView(host, this.viewKey(opts.characterId), QWEN_STOP_SELECTORS)
  }

  getProtocolDiagnostics(host: NativeWebHost | null): NativeProtocolDiagnostics {
    return {
      providerId: 'qwen',
      transport: 'native_webview',
      available: Boolean(host?.isAvailable()),
      lastMetrics: this.lastMetrics,
      lastUpdatedAt: this.lastUpdatedAt,
      activeStreams: this.activeStreams,
    }
  }
}
