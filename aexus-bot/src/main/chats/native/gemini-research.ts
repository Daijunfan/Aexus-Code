import type { ChatCitation, ChatsResearchState } from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import { withProviderSend } from '../../bot-bridge/provider-send'
import { computeDelta } from '../adapters/base'
import { DOM_IS_VISIBLE_SNIPPET } from './dom-snippets'
import {
  extractGeminiConversationId,
  GEMINI_APP_URL,
  GEMINI_ORIGIN,
  GEMINI_STOP_BUTTON_SELECTORS,
  GEMINI_STREAM_ENDPOINT,
} from './gemini-protocol'
import { sleepWithSignal, type NativeDriverStreamState } from './interactive-action'
import { buildViewIife } from './js-eval'
import {
  createMetricsTracker,
  extractDomain,
  type NativeSendCallbacks,
  type NativeSendResult,
} from './types'

export type GeminiConfirmResearchResult = {
  confirmed: boolean
  aborted?: boolean
  result?: NativeSendResult
  error?: string
}

/**
 * Execute Gemini Deep Research confirmation ("Start research") and monitor research progress
 * until completion or abort (`CAT6-01`).
 */
export async function runGeminiConfirmResearch(ctx: {
  host: NativeWebHost
  viewKey: string
  opts: { characterId: string; sessionUrl?: string | null; signal: AbortSignal }
  callbacks: NativeSendCallbacks
  driverState: NativeDriverStreamState
}): Promise<GeminiConfirmResearchResult> {
  const { host, viewKey, opts, callbacks, driverState } = ctx
  if (opts.signal.aborted) {
    return { confirmed: false, aborted: true, error: 'Aborted' }
  }

  const stopCtrl = new AbortController()
  const onExternalAbort = () => stopCtrl.abort()
  opts.signal.addEventListener('abort', onExternalAbort, { once: true })
  const isAborted = () => opts.signal.aborted || stopCtrl.signal.aborted

  const stopFn = async () => {
    stopCtrl.abort()
    if (driverState.onStop) {
      await driverState.onStop().catch(() => {})
    } else {
      await host
        .executeInView(
          viewKey,
          buildViewIife(
            `(stopSel) => {
              const btn = document.querySelector(stopSel);
              btn?.click();
            }`,
            GEMINI_STOP_BUTTON_SELECTORS,
          ),
        )
        .catch(() => {})
    }
  }

  const tracker = createMetricsTracker('gemini-deep-research', `${GEMINI_ORIGIN}${GEMINI_STREAM_ENDPOINT}`)
  driverState.incrementActiveStreams()
  driverState.activeStops.set(opts.characterId, stopFn)

  try {
    const targetUrl = opts.sessionUrl || GEMINI_APP_URL
    const targetConvId = extractGeminiConversationId(targetUrl)
    let currentHref = ''
    try {
      currentHref = (await host.executeInView<string>(viewKey, 'location.href')) || ''
    } catch {
      currentHref = ''
    }
    if (!currentHref || (targetConvId && extractGeminiConversationId(currentHref) !== targetConvId)) {
      await host.ensureView(viewKey, 'gemini', targetUrl)
    }

    if (isAborted()) {
      tracker.setError('ABORTED')
      return { confirmed: false, aborted: true, error: 'Aborted' }
    }

    let clicked:
      | {
          confirmed: boolean
          error?: string
          beforeCount?: number
          initialPlanText?: string
          hadPanel?: boolean
        }
      | null = null
    try {
      clicked = await withProviderSend(
        'gemini',
        () =>
          host.executeInView<{
            confirmed: boolean
            error?: string
            beforeCount?: number
            initialPlanText?: string
            hadPanel?: boolean
          }>(
            viewKey,
            buildViewIife(`() => {
              const btns = [...document.querySelectorAll('deep-research-confirmation-widget button, button[aria-label*="Start research" i], button[aria-label*="开始研究"]')];
              const btn = btns.find(b => !/edit|修改|编辑/i.test(b.innerText || b.getAttribute('aria-label') || ''));
              if (!btn) return { confirmed: false, error: 'Could not find the "Start research" button on the Gemini page.' };
              const responses = [...document.querySelectorAll('model-response')];
              const panel = document.querySelector('deep-research-immersive-panel, [data-testid*="deep-research-report" i]');
              const last = panel || responses[responses.length - 1];
              const textNode = last?.querySelector('message-content .markdown, .model-response-text, message-content') || last;
              const beforeCount = responses.length;
              const initialPlanText = (textNode?.innerText || '').trim();
              const hadPanel = Boolean(panel);
              btn.click();
              return { confirmed: true, beforeCount, initialPlanText, hadPanel };
            }`),
          ),
        stopCtrl.signal,
      )
    } catch (err) {
      if (isAborted()) {
        tracker.setError('ABORTED')
        return { confirmed: false, aborted: true, error: 'Aborted' }
      }
      throw err
    }

    if (isAborted()) {
      tracker.setError('ABORTED')
      return { confirmed: false, aborted: true, error: 'Aborted' }
    }

    if (!clicked?.confirmed) {
      tracker.setError('CONFIRM_FAILED')
      return { confirmed: false, error: clicked?.error || 'Failed to confirm the research plan.' }
    }

    const beforeCount = clicked.beforeCount ?? 0
    const initialPlanText = clicked.initialPlanText ?? ''
    const hadPanel = Boolean(clicked.hadPanel)

    let fullText = ''
    let activeUrl = targetUrl
    let lastStepText = ''
    const citationMap = new Map<string, ChatCitation>()
    const deadline = Date.now() + 900_000
    let quietTicks = 0
    let nullCount = 0
    let researchStarted = false

    while (!isAborted() && Date.now() < deadline) {
      const abortedInSleep = await sleepWithSignal(400, stopCtrl.signal)
      if (abortedInSleep || isAborted()) break

      const snap = await host
        .executeInView<{
          count: number
          hasPanel: boolean
          processing?: boolean
          stepText?: string
          text: string
          generating: boolean
          url: string
          citations: Array<{ title: string; url: string }>
        }>(
          viewKey,
          buildViewIife(`() => {
            const isVis = ${DOM_IS_VISIBLE_SNIPPET};
            const panel = document.querySelector('deep-research-immersive-panel, [data-testid*="deep-research-report" i]');
            const responses = [...document.querySelectorAll('model-response')];
            const last = panel || responses[responses.length - 1];
            const textNode = last?.querySelector('message-content .markdown, .model-response-text, message-content') || last;
            const stop = Array.from(document.querySelectorAll('button[aria-label="Stop response" i], button[aria-label="Stop generating" i], button[aria-label="停止生成"], button[aria-label="停止回答"]')).some(isVis);
            const procCard = document.querySelector('gem-processing-card.processing, immersive-entry-chip gem-processing-card.processing, [class*="processing-card"].processing');
            const stepText = (procCard?.querySelector('.current-step')?.textContent || '').replace(/\\s+/g, ' ').trim();
            const citations = [];
            if (last) {
              for (const a of last.querySelectorAll('a[href^="http"]')) {
                const href = a.href;
                if (href && !href.includes('gemini.google.com')) {
                  citations.push({ title: (a.innerText || a.hostname || href).trim().slice(0, 120), url: href });
                }
              }
            }
            return {
              count: responses.length,
              hasPanel: Boolean(panel),
              processing: Boolean(procCard),
              stepText,
              text: (textNode?.innerText || '').trim(),
              generating: Boolean(stop || procCard),
              url: location.href,
              citations: citations.slice(0, 40),
            };
          }`),
        )
        .catch(() => null)

      if (isAborted()) break

      if (!snap || typeof snap !== 'object') {
        nullCount += 1
        if (nullCount >= 5) break
        continue
      }
      nullCount = 0

      if (snap.url && snap.url !== activeUrl) activeUrl = snap.url
      if (
        !researchStarted &&
        ((snap.hasPanel && !hadPanel) ||
          snap.count > beforeCount ||
          snap.generating ||
          snap.processing ||
          (snap.text && snap.text !== initialPlanText && snap.text.length > 20))
      ) {
        researchStarted = true
      }

      if (snap.stepText && snap.stepText !== lastStepText) {
        lastStepText = snap.stepText
        callbacks.onStatus(snap.stepText, {
          researchState: {
            stage: 'researching',
            canConfirm: false,
            sourcesCount: citationMap.size || undefined,
          },
        })
      }

      if (!researchStarted) continue

      if (snap.citations?.length) {
        for (const c of snap.citations) {
          citationMap.set(c.url, { title: c.title, url: c.url, domain: extractDomain(c.url) })
        }
        callbacks.onCitations?.([...citationMap.values()])
      }
      if (snap.text && snap.text !== fullText && snap.text !== initialPlanText) {
        tracker.markChunk()
        const delta = computeDelta(fullText, snap.text)
        fullText = snap.text
        quietTicks = 0
        callbacks.onChunk(delta, fullText, {
          researchState: {
            stage: 'researching',
            canConfirm: false,
            sourcesCount: citationMap.size || undefined,
          },
          ...(citationMap.size ? { citations: [...citationMap.values()] } : {}),
        })
      } else if (fullText && !snap.generating && !snap.processing) {
        quietTicks += 1
        if (quietTicks >= 4) break
      }
    }

    if (isAborted()) {
      tracker.setError('ABORTED')
      return { confirmed: false, aborted: true, error: 'Aborted' }
    }

    if (nullCount >= 5 && !fullText) {
      tracker.setError('VIEW_UNAVAILABLE')
      return {
        confirmed: false,
        error: 'Lost connection to Gemini research view before research report completed.',
      }
    }

    if (!researchStarted && !fullText) {
      tracker.setError('TIMEOUT')
      return {
        confirmed: false,
        error: 'Timed out waiting for Gemini Deep Research to start.',
      }
    }

    const researchState: ChatsResearchState = {
      stage: 'completed',
      canConfirm: false,
      sourcesCount: citationMap.size || undefined,
    }
    return {
      confirmed: true,
      result: {
        fullText,
        currentUrl: activeUrl,
        ...(extractGeminiConversationId(activeUrl)
          ? { remoteConversationId: extractGeminiConversationId(activeUrl) }
          : {}),
        researchState,
        ...(citationMap.size ? { citations: [...citationMap.values()] } : {}),
        protocolMetrics: tracker.finish(),
      },
    }
  } finally {
    opts.signal.removeEventListener('abort', onExternalAbort)
    driverState.decrementActiveStreams()
    if (driverState.activeStops.get(opts.characterId) === stopFn) {
      driverState.activeStops.delete(opts.characterId)
    }
    driverState.onMetrics(tracker.finish())
  }
}
