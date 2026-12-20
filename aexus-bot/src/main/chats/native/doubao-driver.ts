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
import { runNativeInteractiveAction, sleepWithSignal } from './interactive-action'
import { buildViewIife } from './js-eval'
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
  DOUBAO_AUTH_REQUIRED_MSG,
  DOUBAO_CHAT_URL,
  DOUBAO_DEFAULT_MODELS,
  DOUBAO_INPUT_SELECTORS,
  DOUBAO_RESPONSE_SELECTORS,
  DOUBAO_SEND_SELECTORS,
  DOUBAO_STOP_SELECTORS,
  DOUBAO_STREAMING_SELECTORS,
  DOUBAO_TOOLS,
  DOUBAO_TOOL_LABELS,
  DOUBAO_UPLOAD_TRIGGERS,
  DOUBAO_USER_SELECTORS,
  buildDoubaoUrl,
  extractDoubaoConversationId,
  parseDoubaoSsePayload,
} from './doubao-protocol'

export {
  buildDoubaoUrl,
  extractDoubaoConversationId,
  parseDoubaoSsePayload,
} from './doubao-protocol'

const DOUBAO_READ_MODE_TEXT_SCRIPT = buildViewIife(`() => {
  const btn = document.querySelector('button[data-testid="chat_input_action_model"], button[data-testid="chat_input_action_mode"]');
  return btn ? (btn.innerText || '').trim() : '';
}`)

/**
 * Native Electron WebContentsView + wire SSE stream driver for 豆包 Doubao (`https://www.doubao.com/chat/`).
 */
export class DoubaoNativeDriver implements NativeProviderDriver {
  readonly providerId = 'doubao' as const
  private lastMetrics: ChatProtocolMetrics | undefined
  private lastUpdatedAt: string | undefined
  private activeStreams = 0
  private readonly activeStops = new Map<string, () => Promise<void>>()

  private viewKey(characterId?: string): string {
    return characterId ? `doubao:${characterId}` : 'doubao:default'
  }

  async checkAuth(host: NativeWebHost): Promise<NativeAuthStatus> {
    const base = await host.getAuthStatus('doubao')
    if (base.authenticated) {
      return { ...base, detail: 'Doubao native session signed in' }
    }
    return base
  }

  async getMetaAndModels(
    host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; fresh?: boolean },
  ): Promise<NativeMetaAndModels> {
    let currentModel = 'Fast'
    const models = DOUBAO_DEFAULT_MODELS.map((m) => ({ ...m }))
    if (opts?.fresh) {
      try {
        const key = this.viewKey(opts.characterId)
        await host.ensureView(key, 'doubao', opts.sessionUrl || DOUBAO_CHAT_URL)
        const modeText = await host
          .executeInView<string>(key, DOUBAO_READ_MODE_TEXT_SCRIPT)
          .catch(() => '')
        if (modeText) {
          if (/思考|think/i.test(modeText)) currentModel = 'Think'
          else if (/自动|auto/i.test(modeText)) currentModel = 'Auto'
          else if (/快速|fast/i.test(modeText)) currentModel = 'Fast'
          else currentModel = modeText
        }
      } catch {
        // Keep defaults
      }
    }
    return {
      providerId: 'doubao',
      currentModel,
      models: models.map((m) => ({ ...m, selected: m.name === currentModel })),
      tools: buildStaticToolList(DOUBAO_TOOLS),
      toolsVerified: true,
      connectors: [],
      supportsUpload: true,
      supportsTempChat: false,
      currentUrl: opts?.sessionUrl || DOUBAO_CHAT_URL,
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
    const items: ChatComposerChoice[] = DOUBAO_TOOLS.map((t) => ({
      trigger: '/',
      query: opts.query,
      label: t.name,
      description: `Doubao · ${t.name}`,
      kind: 'tool',
    }))
    return q ? items.filter((i) => i.label.toLowerCase().includes(q) || (i.description || '').toLowerCase().includes(q)) : items
  }

  async listConversations(
    host: NativeWebHost,
    opts?: { limit?: number; offset?: number; query?: string },
  ): Promise<ChatChromeConversation[]> {
    const key = this.viewKey('history')
    await host.ensureView(key, 'doubao', DOUBAO_CHAT_URL)
    await waitForNativeSelector(host, key, ['[data-testid*="conversation-list"] a[href*="/chat/"]', 'a[href*="/chat/"]'], 10_000)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await new Promise((r) => setTimeout(r, 700))
      const items = await listConversationsFromNativeView(host, key, {
        selectors: ['[data-testid*="conversation-list"] a[href*="/chat/"]', 'a[href*="/chat/"]'],
        hrefPattern: '/chat/\\d+',
        limit: opts?.limit,
        offset: opts?.offset,
        query: opts?.query,
      })
      if (items.length > 0) return items
    }
    return []
  }

  async readConversation(
    host: NativeWebHost,
    opts: { url?: string; remoteConversationId?: string; title?: string },
  ): Promise<NativeConversationHistory> {
    const cid = opts.remoteConversationId || extractDoubaoConversationId(opts.url)
    const targetUrl = opts.url || buildDoubaoUrl(cid)
    const key = this.viewKey('history')
    await host.ensureView(key, 'doubao', targetUrl)
    await host.navigateView(key, targetUrl).catch(() => undefined)
    await waitForNativeSelector(host, key, [...DOUBAO_RESPONSE_SELECTORS, ...DOUBAO_INPUT_SELECTORS], 12_000)
    await new Promise((r) => setTimeout(r, 800))
    const dom = await readConversationFromNativeView(host, key, {
      userSelectors: DOUBAO_USER_SELECTORS,
      assistantSelectors: DOUBAO_RESPONSE_SELECTORS,
    })
    return {
      providerId: 'doubao',
      title: dom.title || opts.title || 'Doubao Chat',
      url: dom.url || targetUrl,
      remoteConversationId: extractDoubaoConversationId(dom.url) || cid,
      messages: dom.messages,
    }
  }

  async sendPrompt(
    host: NativeWebHost,
    req: NativeSendRequest,
    callbacks: NativeSendCallbacks,
  ): Promise<NativeSendResult> {
    const tracker = createMetricsTracker('doubao-samantha-sse', '/samantha/chat/completion')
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
      await clickStopInNativeView(host, key, DOUBAO_STOP_SELECTORS).catch(() => {})
    }
    this.activeStops.set(req.characterId, stopFn)

    let tapCleanup: (() => void) | undefined
    try {
      if (abortCtrl.signal.aborted) {
        tracker.setError('ABORTED')
        throw new Error('Stopped by user')
      }

      const targetUrl = req.newChat ? DOUBAO_CHAT_URL : req.sessionUrl || buildDoubaoUrl(req.remoteConversationId)
      callbacks.onStatus('Preparing Doubao…')
      await host.ensureView(key, 'doubao', targetUrl)
      if (abortCtrl.signal.aborted) throw new Error('Stopped by user')

      const currentPageUrl = await host.executeInView<string>(key, 'location.href').catch(() => '')
      const onFreshHome = /^https:\/\/www\.doubao\.com\/chat\/?(?:\?.*)?$/i.test(currentPageUrl)
      const needsNav = req.newChat
        ? !onFreshHome
        : targetUrl !== DOUBAO_CHAT_URL && currentPageUrl !== targetUrl
      if (needsNav) {
        await host.navigateView(key, targetUrl).catch(() => undefined)
      }

      const ready = await waitForNativeSelector(host, key, DOUBAO_INPUT_SELECTORS, 15_000)
      if (!ready) {
        const auth = await host.getAuthStatus('doubao')
        if (!auth.authenticated) {
          throw Object.assign(new Error(DOUBAO_AUTH_REQUIRED_MSG), { code: 'NATIVE_AUTH_REQUIRED', status: 401 })
        }
        throw new Error('Doubao input is not ready. Please try again.')
      }

      const beforeSnap = await snapshotNativeViewResponse(host, key, {
        responseSelectors: DOUBAO_RESPONSE_SELECTORS,
        streamingSelectors: DOUBAO_STREAMING_SELECTORS,
        stopSelectors: DOUBAO_STOP_SELECTORS,
      })
      if (req.newChat && beforeSnap.count > 0) {
        await host.navigateView(key, DOUBAO_CHAT_URL).catch(() => undefined)
        await waitForNativeSelector(host, key, DOUBAO_INPUT_SELECTORS, 10_000)
      }

      if (req.model) {
        const normM = req.model.trim().toLowerCase()
        const aliases =
          normM === 'fast' || normM === '快速'
            ? ['快速', 'fast']
            : normM === 'auto' || normM === '自动'
              ? ['自动', 'auto']
              : normM === 'think' || normM === '思考' || normM === '深度思考'
                ? ['思考', '深度思考', 'think']
                : [req.model]
        await selectModelInNativeView(host, key, req.model, {
          triggerSelectors: [
            'button[data-testid="chat_input_action_model"]',
            'button[data-testid="chat_input_action_mode"]',
            'button[data-testid*="model" i]',
            'button[data-testid*="mode" i]',
            'button[aria-label*="模型"]',
          ],
          labelAliases: aliases,
        })
      }

      const requestedTools = applySlashSelectionsToTools(req.tools, req.composerSelections)
      if ((req.model && /思考|think/i.test(req.model)) || req.effort === 'high' || req.effort === 'Deep Think') {
        if (!requestedTools.includes('think')) requestedTools.push('think')
      }
      await applyToolsInNativeView(host, key, requestedTools, DOUBAO_TOOL_LABELS, {
        inputSelectors: DOUBAO_INPUT_SELECTORS,
      })

      if (req.attachments.length > 0) {
        callbacks.onStatus('Uploading attachments…')
        await uploadAttachmentsInNativeView(host, key, req.attachments, DOUBAO_UPLOAD_TRIGGERS)
      }

      const streamState = {
        text: '',
        thinking: '',
        conversationId: req.remoteConversationId || extractDoubaoConversationId(targetUrl),
        citations: new Map<string, ChatCitation>(),
        imageUrls: new Set<string>(),
        done: false,
      }
      let wireMatched = false
      let wireFinished = false
      let wireRequestId: string | undefined
      let lastWireChunkAt = 0

      const sseParser = createSseParser((data) => {
        const { textDelta, thinkingDelta } = parseDoubaoSsePayload(data, streamState)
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
        if (streamState.conversationId) {
          callbacks.onConversationUrl?.(buildDoubaoUrl(streamState.conversationId), streamState.conversationId)
        }
        if (streamState.done) wake.wake()
      })

      tapCleanup = await host.installNetworkTap(
        key,
        { urlPatterns: ['/samantha/chat/completion', '/chat/completion', '/chat/async/chunk_stream'] },
        (ev) => {
          if (ev.kind === 'response') {
            wireMatched = true
            wireRequestId = ev.requestId
            if (typeof ev.status === 'number') tracker.setStatus(ev.status)
          } else if (ev.kind === 'chunk' && ev.chunk) {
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
        'doubao',
        () =>
          submitPromptInNativeView(host, key, req.prompt, {
            inputSelectors: DOUBAO_INPUT_SELECTORS,
            sendSelectors: DOUBAO_SEND_SELECTORS,
            submitMode: 'button_or_enter',
          }),
        abortCtrl.signal,
      )
      if (!submit.ok) {
        throw new Error(`Doubao message submission failed: ${submit.reason || 'unknown'}`)
      }

      const submitDoneAt = Date.now()
      const deadline = submitDoneAt + 180_000
      let lastDomText = ''
      let stableTicks = 0
      let sawActivity = false
      let pollCount = 0

      while (Date.now() < deadline) {
        if (abortCtrl.signal.aborted) {
          await clickStopInNativeView(host, key, DOUBAO_STOP_SELECTORS).catch(() => {})
          throw new Error('Stopped by user')
        }

        if (wireFinished && streamState.done) {
          if (streamState.text.trim().startsWith('.')) {
            if (await sleepWithSignal(80, abortCtrl.signal)) throw new Error('Stopped by user')
          }
          break
        }

        if (streamState.text.length > 0 && Date.now() - lastWireChunkAt < 2_500) {
          sawActivity = true
          await wake.wait(350, abortCtrl.signal)
          continue
        }

        const snap = await snapshotNativeViewResponse(host, key, {
          responseSelectors: DOUBAO_RESPONSE_SELECTORS,
          streamingSelectors: DOUBAO_STREAMING_SELECTORS,
          stopSelectors: DOUBAO_STOP_SELECTORS,
        })

        const urlCid = extractDoubaoConversationId(snap.url)
        if (urlCid && urlCid !== streamState.conversationId) {
          streamState.conversationId = urlCid
          callbacks.onConversationUrl?.(buildDoubaoUrl(urlCid), urlCid)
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
            throw Object.assign(new Error(DOUBAO_AUTH_REQUIRED_MSG), { code: 'NATIVE_AUTH_REQUIRED', status: 401 })
          }
          if (blocker.kind === 'challenge') {
            throw Object.assign(
              new Error('NATIVE_CHALLENGE_REQUIRED: Doubao security verification required. Click "Verify in App" to complete it and retry.'),
              { code: 'NATIVE_CHALLENGE_REQUIRED', status: 403 },
            )
          }
          if (Date.now() - submitDoneAt > 25_000 && !snap.streaming && !wireMatched) {
            throw new Error('Doubao did not respond. Check sign-in status and try again.')
          }
        }

        await wake.wait(280, abortCtrl.signal)
      }

      if (abortCtrl.signal.aborted) {
        await clickStopInNativeView(host, key, DOUBAO_STOP_SELECTORS).catch(() => {})
        throw new Error('Stopped by user')
      }

      const finalSnap = await snapshotNativeViewResponse(host, key, {
        responseSelectors: DOUBAO_RESPONSE_SELECTORS,
        streamingSelectors: DOUBAO_STREAMING_SELECTORS,
        stopSelectors: DOUBAO_STOP_SELECTORS,
      })
      for (const imgUrl of finalSnap.imageUrls) streamState.imageUrls.add(imgUrl)

      const isFinalDomFresh = finalSnap.count > beforeSnap.count || finalSnap.text !== beforeSnap.text
      const domBest = (isFinalDomFresh ? finalSnap.text.trim() : '') || lastDomText.trim()
      const sseBest = streamState.text.trim()
      let finalText =
        domBest && (domBest.length >= sseBest.length || (sseBest.startsWith('.') && /^\d+\./.test(domBest)))
          ? domBest
          : sseBest
      finalText = await appendStagedNativeImages(host, 'doubao', finalText, [...streamState.imageUrls])

      if (!finalText) {
        throw new Error('Doubao returned an empty reply. Check sign-in status and try again.')
      }

      const remoteConversationId =
        streamState.conversationId || extractDoubaoConversationId(finalSnap.url) || req.remoteConversationId
      const currentUrl = remoteConversationId ? buildDoubaoUrl(remoteConversationId) : finalSnap.url || DOUBAO_CHAT_URL
      const citations = streamState.citations.size > 0 ? [...streamState.citations.values()] : undefined
      if (await sleepWithSignal(60, abortCtrl.signal)) throw new Error('Stopped by user')
      const interactiveActions = await detectInteractiveButtonsInNativeView(host, key, {
        turnSelectors: DOUBAO_RESPONSE_SELECTORS,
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
      providerId: 'doubao',
      providerLabel: 'Doubao',
      protocolName: 'doubao-action',
      streamEndpoint: '/samantha/chat/completion',
      defaultUrl: DOUBAO_CHAT_URL,
      opts,
      callbacks,
      extractConvId: extractDoubaoConversationId,
      turnSelectors: DOUBAO_RESPONSE_SELECTORS,
      responseSelectors: DOUBAO_RESPONSE_SELECTORS,
      streamingSelectors: DOUBAO_STREAMING_SELECTORS,
      stopSelectors: DOUBAO_STOP_SELECTORS,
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
    await clickStopInNativeView(host, this.viewKey(opts.characterId), DOUBAO_STOP_SELECTORS)
  }

  getProtocolDiagnostics(host: NativeWebHost | null): NativeProtocolDiagnostics {
    return {
      providerId: 'doubao',
      transport: 'native_webview',
      available: Boolean(host?.isAvailable()),
      lastMetrics: this.lastMetrics,
      lastUpdatedAt: this.lastUpdatedAt,
      activeStreams: this.activeStreams,
    }
  }
}
