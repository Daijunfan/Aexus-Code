import type {
  ChatCitation,
  ChatProtocolMetrics,
} from '../../../shared/chats'
import { computeDelta } from '../adapters/base'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import { withProviderSend } from '../../bot-bridge/provider-send'
import { buildViewIife } from './js-eval'
import {
  createMetricsTracker,
  createSseParser,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import {
  appendStagedNativeImages,
  applySlashSelectionsToTools,
  clickStopInNativeView,
  createWakeSignal,
  detectInteractiveButtonsInNativeView,
  detectNativePageBlocker,
  snapshotNativeViewResponse,
  submitPromptInNativeView,
  uploadAttachmentsInNativeView,
  waitForNativeSelector,
} from './webview-helper'
import {
  DEEPSEEK_API,
  DEEPSEEK_AUTH_REQUIRED_MSG,
  DEEPSEEK_INPUT_SELECTORS,
  DEEPSEEK_ORIGIN,
  DEEPSEEK_RESPONSE_SELECTORS,
  DEEPSEEK_SEND_SELECTORS,
  DEEPSEEK_STOP_SELECTORS,
  DEEPSEEK_STREAMING_SELECTORS,
  DEEPSEEK_UPLOAD_TRIGGERS,
  buildDeepSeekUrl,
  createDeepSeekSseStateParser,
  deepSeekApiHeaders,
  extractDeepSeekSessionId,
} from './deepseek-protocol'

const DEEPSEEK_SIGNED_OUT_SCRIPT = buildViewIife(
  `() => Boolean(location.pathname.includes('sign_in') || document.querySelector('input[type="password"]'))`,
)

export function buildDeepSeekToggleToolsScript(wantThink: boolean, wantSearch: boolean): string {
  return buildViewIife(
    `async (wantThinkFlag, wantSearchFlag) => {
      const wantThink = Boolean(wantThinkFlag);
      const wantSearch = Boolean(wantSearchFlag);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const cs = typeof getComputedStyle === 'function'
        ? getComputedStyle
        : (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle : null);
      const toggleBtn = async (labels, wantOn) => {
        const btns = Array.from(document.querySelectorAll('button, div[role="button"]'));
        for (const btn of btns) {
          if (typeof btn.closest === 'function' && btn.closest('nav, aside, [role="navigation"]')) continue;
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const txt = ((btn.innerText || btn.getAttribute('aria-label') || '').trim()).toLowerCase();
          if (!txt || txt.length > 28) continue;
          if (!labels.some((l) => txt === l || txt.includes(l))) continue;
          const cls = String(btn.className || '');
          const style = cs ? cs(btn) : null;
          const isActive =
            btn.getAttribute('aria-pressed') === 'true' ||
            btn.getAttribute('aria-checked') === 'true' ||
            btn.getAttribute('data-state') === 'on' ||
            /ds-toggle-button--selected|selected|active/i.test(cls) ||
            /rgb\\(77,\\s*107,\\s*254\\)|rgba\\(77,\\s*107,\\s*254/i.test(style?.color || '') ||
            /rgb\\(219,\\s*234,\\s*254\\)|rgba\\(77,\\s*107,\\s*254/i.test(style?.backgroundColor || '');
          if (isActive !== wantOn) {
            btn.click();
            await sleep(160);
          }
          return true;
        }
        return false;
      };
      await toggleBtn(['深度思考', 'deepthink', 'r1'], wantThink);
      await toggleBtn(['联网搜索', 'search'], wantSearch);
    }`,
    Boolean(wantThink),
    Boolean(wantSearch),
  )
}

export type DeepSeekSendContext = {
  host: NativeWebHost
  viewKey: string
  req: NativeSendRequest
  callbacks: NativeSendCallbacks
  resolveBearerToken: (host: NativeWebHost, opts?: { ensureView?: boolean }) => Promise<string | null>
  activeStops: Map<string, () => Promise<void>>
  incrementActiveStreams: () => void
  decrementActiveStreams: () => void
  recordMetrics: (metrics: ChatProtocolMetrics) => void
}

export async function runDeepSeekSendPrompt(ctx: DeepSeekSendContext): Promise<NativeSendResult> {
  const { host, viewKey, req, callbacks } = ctx
  const tracker = createMetricsTracker('deepseek-webview-sse', `${DEEPSEEK_API}/chat/completion`)
  ctx.incrementActiveStreams()

  let activeSessionId = req.newChat
    ? undefined
    : req.remoteConversationId || extractDeepSeekSessionId(req.sessionUrl)
  let activeMessageId: string | undefined
  const targetUrl = req.newChat ? `${DEEPSEEK_ORIGIN}/` : req.sessionUrl || buildDeepSeekUrl(activeSessionId)

  const tools = applySlashSelectionsToTools(req.tools, req.composerSelections)
  const effortLower = (req.effort || '').toLowerCase()
  const modelLower = (req.model || '').toLowerCase()
  const explicitToolsList = Array.isArray(req.tools)
  const wantThink =
    tools.includes('think') ||
    effortLower === 'high' ||
    effortLower === 'deep think' ||
    effortLower === '深度思考' ||
    (!explicitToolsList && (modelLower.includes('r1') || modelLower.includes('reasoner')))
  const wantSearch = tools.includes('web_search') || tools.includes('deep_research')

  let fullText = ''
  let thinkingText = ''
  let activeUrl = targetUrl
  const citationMap = new Map<string, ChatCitation>()
  const generatedImages = new Set<string>()
  let wireCompleted = false
  let receivedWireText = false
  let lastWireAt = 0
  const wake = createWakeSignal()

  const abortController = new AbortController()
  const onParentAbort = () => {
    abortController.abort(req.signal.reason)
    wake.wake()
  }
  if (req.signal.aborted) abortController.abort(req.signal.reason)
  else req.signal.addEventListener('abort', onParentAbort, { once: true })

  const stopFn = async () => {
    abortController.abort(new Error('Stopped by user'))
    wake.wake()
    const token = await ctx.resolveBearerToken(host).catch(() => null)
    if (token && activeSessionId) {
      await host
        .fetchInSession('deepseek', `${DEEPSEEK_API}/chat/stop_generation`, {
          method: 'POST',
          headers: deepSeekApiHeaders(token, { 'content-type': 'application/json' }),
          body: JSON.stringify({
            chat_session_id: activeSessionId,
            ...(activeMessageId ? { message_id: Number(activeMessageId) || activeMessageId } : {}),
          }),
          timeoutMs: 5000,
        })
        .catch(() => {})
    }
    await clickStopInNativeView(host, viewKey, DEEPSEEK_STOP_SELECTORS).catch(() => {})
  }
  ctx.activeStops.set(req.characterId, stopFn)

  let removeTap: (() => void) | undefined
  try {
    if (abortController.signal.aborted) {
      tracker.setError('ABORTED')
      throw new Error('Stopped by user')
    }

    await host.ensureView(viewKey, 'deepseek', targetUrl)
    if (abortController.signal.aborted) throw new Error('Stopped by user')

    const ready = await waitForNativeSelector(host, viewKey, DEEPSEEK_INPUT_SELECTORS, 12_000)
    if (!ready) {
      const blocker = await detectNativePageBlocker(host, viewKey)
      const signedOut = await host
        .executeInView<boolean>(viewKey, DEEPSEEK_SIGNED_OUT_SCRIPT)
        .catch(() => false)
      if (signedOut || blocker.kind === 'login') {
        tracker.setError('NATIVE_AUTH_REQUIRED')
        throw Object.assign(new Error(DEEPSEEK_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }
      if (blocker.kind === 'challenge') {
        tracker.setError('NATIVE_CHALLENGE_REQUIRED')
        throw Object.assign(
          new Error('NATIVE_CHALLENGE_REQUIRED: DeepSeek security verification required. Click "Verify in App" to complete it and retry.'),
          {
            code: 'NATIVE_CHALLENGE_REQUIRED',
            status: 403,
          },
        )
      }
      throw new Error('DeepSeek input is not ready. Check sign-in status and try again.')
    }

    await ctx.resolveBearerToken(host).catch(() => null)
    await host
      .executeInView(viewKey, buildDeepSeekToggleToolsScript(wantThink, wantSearch))
      .catch(() => {})

    if (req.attachments.length > 0) {
      await uploadAttachmentsInNativeView(host, viewKey, req.attachments, DEEPSEEK_UPLOAD_TRIGGERS)
    }
    if (abortController.signal.aborted) throw new Error('Stopped by user')

    const beforeSnap = await snapshotNativeViewResponse(host, viewKey, {
      responseSelectors: DEEPSEEK_RESPONSE_SELECTORS,
      streamingSelectors: DEEPSEEK_STREAMING_SELECTORS,
      stopSelectors: DEEPSEEK_STOP_SELECTORS,
    })

    const stateParser = createDeepSeekSseStateParser({
      onAnswerDelta: (delta) => {
        if (!delta) return
        receivedWireText = true
        lastWireAt = Date.now()
        tracker.markChunk()
        fullText += delta
        callbacks.onChunk(delta, fullText, {
          ...(thinkingText ? { thinkingText } : {}),
          ...(citationMap.size ? { citations: [...citationMap.values()] } : {}),
        })
      },
      onThinkingDelta: (delta) => {
        if (!delta) return
        lastWireAt = Date.now()
        thinkingText += delta
        callbacks.onStatus('thinking', { thinkingText })
      },
      onCitations: (cites) => {
        for (const c of cites) citationMap.set(c.url, c)
        if (citationMap.size) callbacks.onCitations?.([...citationMap.values()])
      },
      onSessionId: (sid) => {
        if (sid && sid !== activeSessionId) {
          activeSessionId = sid
          activeUrl = buildDeepSeekUrl(sid)
          callbacks.onConversationUrl?.(activeUrl, sid)
        }
      },
      onMessageId: (mid) => {
        activeMessageId = mid
      },
    })

    const sseParser = createSseParser((data) => {
      if (data === '[DONE]') {
        wireCompleted = true
        wake.wake()
        return
      }
      stateParser.pushPayload(data)
    })

    let activeReqId: string | undefined
    removeTap = await host.installNetworkTap(
      viewKey,
      { urlPatterns: ['/api/v0/chat/completion', '/api/v0/chat/regenerate'], methods: ['POST'] },
      (ev) => {
        const piece = ev.chunk || ev.bodySnippet
        if (ev.kind === 'response' && ev.status) {
          tracker.setStatus(ev.status)
        } else if (ev.kind === 'chunk' && typeof piece === 'string' && piece) {
          if (ev.requestId) activeReqId = ev.requestId
          wireCompleted = false
          lastWireAt = Date.now()
          sseParser.push(piece)
        } else if (ev.kind === 'finished' || ev.kind === 'failed' || ev.kind === 'error') {
          if (activeReqId && ev.requestId && ev.requestId !== activeReqId) return
          sseParser.end()
          wireCompleted = true
          wake.wake()
        }
      },
    )

    callbacks.onStatus('waiting_reply')
    const submitted = await withProviderSend(
      'deepseek',
      () =>
        submitPromptInNativeView(host, viewKey, req.prompt, {
          inputSelectors: DEEPSEEK_INPUT_SELECTORS,
          sendSelectors: DEEPSEEK_SEND_SELECTORS,
          submitMode: 'button_or_enter',
        }),
      abortController.signal,
    )
    if (!submitted.ok) {
      throw new Error(`DeepSeek send failed (${submitted.reason || 'submit_failed'})`)
    }

    const deadline = Date.now() + 240_000
    const noActivityDeadline = Date.now() + 30_000
    let quietTicks = 0
    let lastObservedDom = ''
    let lastTextLen = 0
    while (!abortController.signal.aborted && Date.now() < deadline) {
      const wireHot = receivedWireText && !wireCompleted && Date.now() - lastWireAt < 1_800
      await wake.wait(wireHot ? 450 : 180, abortController.signal)
      if (abortController.signal.aborted) break

      const snap = await snapshotNativeViewResponse(host, viewKey, {
        responseSelectors: DEEPSEEK_RESPONSE_SELECTORS,
        streamingSelectors: DEEPSEEK_STREAMING_SELECTORS,
        stopSelectors: DEEPSEEK_STOP_SELECTORS,
      })
      if (snap.url && snap.url !== activeUrl) {
        activeUrl = snap.url
        const sid = extractDeepSeekSessionId(activeUrl)
        if (sid) activeSessionId = sid
        callbacks.onConversationUrl?.(activeUrl, activeSessionId)
      }
      for (const imgUrl of snap.imageUrls) generatedImages.add(imgUrl)

      if (fullText.length > lastTextLen) {
        lastTextLen = fullText.length
        quietTicks = 0
      }
      if (wireCompleted && receivedWireText && fullText && !snap.streaming) {
        break
      }
      const hasNewDom =
        Boolean(snap.text) &&
        (snap.count > beforeSnap.count || (beforeSnap.count > 0 && snap.text !== beforeSnap.text))
      const domHasMore = hasNewDom && wireCompleted && snap.text.length > fullText.length + 16
      if (((!receivedWireText || !fullText) && hasNewDom && snap.text !== lastObservedDom) || (domHasMore && snap.text !== fullText)) {
        lastObservedDom = snap.text
        tracker.markChunk()
        const delta = computeDelta(fullText, snap.text)
        fullText = snap.text
        quietTicks = 0
        callbacks.onChunk(delta, fullText, {
          ...(thinkingText ? { thinkingText } : {}),
          ...(citationMap.size ? { citations: [...citationMap.values()] } : {}),
        })
      } else if (fullText && !snap.streaming) {
        quietTicks += 1
        if ((wireCompleted && quietTicks >= 2) || quietTicks >= 5) break
      } else if (!fullText && !thinkingText && !snap.streaming && Date.now() > noActivityDeadline) {
        const blocker = await detectNativePageBlocker(host, viewKey)
        if (blocker.kind === 'login') {
          tracker.setError('NATIVE_AUTH_REQUIRED')
          throw Object.assign(new Error(DEEPSEEK_AUTH_REQUIRED_MSG), {
            code: 'NATIVE_AUTH_REQUIRED',
            status: 401,
          })
        }
        if (blocker.kind === 'challenge') {
          tracker.setError('NATIVE_CHALLENGE_REQUIRED')
          throw Object.assign(
            new Error('NATIVE_CHALLENGE_REQUIRED: DeepSeek security verification required. Click "Verify in App" to complete it and retry.'),
            {
              code: 'NATIVE_CHALLENGE_REQUIRED',
              status: 403,
            },
          )
        }
        throw new Error('DeepSeek response timed out (no new reply detected).')
      }
    }

    if (abortController.signal.aborted) throw new Error('Stopped by user')
    if (generatedImages.size > 0) {
      fullText = await appendStagedNativeImages(host, 'deepseek', fullText, [...generatedImages])
    }
    if (!fullText) {
      throw new Error('DeepSeek returned an empty reply.')
    }

    const interactiveActions = await detectInteractiveButtonsInNativeView(host, viewKey, {
      turnSelectors: DEEPSEEK_RESPONSE_SELECTORS,
    }).catch(() => [])

    const metrics = tracker.finish()
    ctx.recordMetrics(metrics)

    return {
      fullText,
      currentUrl: activeUrl,
      ...(activeSessionId ? { remoteConversationId: activeSessionId } : {}),
      ...(thinkingText ? { thinkingText } : {}),
      ...(interactiveActions.length ? { interactiveActions } : {}),
      ...(citationMap.size ? { citations: [...citationMap.values()] } : {}),
      protocolMetrics: metrics,
    }
  } catch (err) {
    tracker.setError(err instanceof Error ? err.message : String(err))
    ctx.recordMetrics(tracker.finish())
    throw err
  } finally {
    removeTap?.()
    req.signal.removeEventListener('abort', onParentAbort)
    ctx.decrementActiveStreams()
    if (ctx.activeStops.get(req.characterId) === stopFn) {
      ctx.activeStops.delete(req.characterId)
    }
  }
}
