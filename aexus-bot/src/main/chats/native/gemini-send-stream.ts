import type {
  ChatCitation,
  ChatImageGenState,
  ChatInteractiveAction,
  ChatsResearchState,
  ChatToolCall,
} from '../../../shared/chats'
import { normalizeConnectorKey } from '../../../shared/chats-capabilities'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import { computeDelta } from '../adapters/base'
import { DOM_IS_VISIBLE_SNIPPET } from './dom-snippets'
import {
  createGeminiStreamGenerateParser,
  extractGeminiConversationId,
  GEMINI_AUTH_REQUIRED_MSG,
  GEMINI_ORIGIN,
  GEMINI_SIGNED_OUT_JS,
  GEMINI_STOP_BUTTON_SELECTORS,
  GEMINI_STREAM_ENDPOINT,
  GEMINI_TURN_SELECTORS,
} from './gemini-protocol'
import { buildViewIife, safeJsInt } from './js-eval'
import {
  extractDomain,
  stageNativeGeneratedImage,
  stageNativeGeneratedImageData,
  type NativeSendCallbacks,
} from './types'
import {
  createWakeSignal,
  detectInteractiveButtonsInNativeView,
} from './webview-helper'

export function createGeminiStreamTapController(opts: {
  host: NativeWebHost
  viewKey: string
  taskModeRequested: boolean
  deepResearchRequested: boolean
  callbacks: NativeSendCallbacks
  markChunk: () => void
  setStatus: (code: number) => void
}) {
  const { host, viewKey, taskModeRequested, callbacks } = opts
  let fullText = ''
  let thinkingText = ''
  const toolCalls: ChatToolCall[] = []
  const citationMap = new Map<string, ChatCitation>()
  let researchState: ChatsResearchState | undefined = opts.deepResearchRequested
    ? { stage: 'researching' }
    : undefined

  let streamCompletedSignal = false
  let receivedRpcText = false
  let lastRpcChunkAt = 0
  const wake = createWakeSignal()
  const generatedImageUrls = new Set<string>()
  const stagedByRawUrl = new Map<string, string>()
  const stagingInFlight = new Map<string, Promise<string | null>>()
  let imageGenActive = false
  let imageGenStartedAt = 0
  let lastEmittedImageGenSig = ''

  let activeRpcReqId: string | undefined
  let rpcRequestSeen = false
  let submitPhaseStarted = false
  let rpcErrorStatus: number | undefined
  const seenRpcMethods: string[] = []

  const emitGeminiImageGen = (state: ChatImageGenState) => {
    const sig = `${state.status}:${state.progress ?? ''}:${state.previewUrl ?? ''}`
    if (sig === lastEmittedImageGenSig) return
    lastEmittedImageGenSig = sig
    callbacks.onStatus('provider_creating_image', {
      ...(thinkingText ? { thinkingText } : {}),
      ...(researchState ? { researchState } : {}),
      imageGen: state,
    })
  }

  const stageGeminiImgOnce = (imgUrl: string): Promise<string | null> => {
    const existing = stagedByRawUrl.get(imgUrl)
    if (existing) return Promise.resolve(existing)
    const inflight = stagingInFlight.get(imgUrl)
    if (inflight) return inflight
    const task = (
      imgUrl.startsWith('data:image/')
        ? Promise.resolve(stageNativeGeneratedImageData('gemini', imgUrl))
        : stageNativeGeneratedImage(host, 'gemini', imgUrl, { Referer: `${GEMINI_ORIGIN}/` })
    )
      .then((staged) => {
        if (staged) {
          stagedByRawUrl.set(imgUrl, staged)
          emitGeminiImageGen({ status: 'partial', progress: 90, previewUrl: staged })
        }
        return staged
      })
      .catch(() => null)
      .finally(() => {
        stagingInFlight.delete(imgUrl)
      })
    stagingInFlight.set(imgUrl, task)
    return task
  }

  const rpcParser = createGeminiStreamGenerateParser(({ text, thinking, imageUrls }) => {
    if (thinking && thinking !== thinkingText) {
      lastRpcChunkAt = Date.now()
      thinkingText = thinking
      callbacks.onStatus('thinking', { thinkingText, ...(researchState ? { researchState } : {}) })
    }
    if (imageUrls?.length) {
      for (const imgUrl of imageUrls) {
        if (!generatedImageUrls.has(imgUrl)) {
          generatedImageUrls.add(imgUrl)
          imageGenActive = true
          if (!imageGenStartedAt) imageGenStartedAt = Date.now()
          lastRpcChunkAt = Date.now()
          void stageGeminiImgOnce(imgUrl)
        }
      }
    }
    if (text && text !== fullText) {
      receivedRpcText = true
      lastRpcChunkAt = Date.now()
      opts.markChunk()
      const delta = computeDelta(fullText, text)
      fullText = text
      callbacks.onChunk(delta, fullText, {
        ...(thinkingText ? { thinkingText } : {}),
        ...(researchState ? { researchState } : {}),
        ...(toolCalls.length ? { toolCalls: [...toolCalls] } : {}),
        ...(citationMap.size ? { citations: [...citationMap.values()] } : {}),
      })
    }
  })

  const recordRpcMethod = (rawUrl?: string) => {
    if (!rawUrl || seenRpcMethods.length >= 16) return
    try {
      const u = new URL(rawUrl)
      const rpcids = u.searchParams.get('rpcids')
      const tail = u.pathname.split('/').pop() || u.pathname
      const tag = rpcids ? `${tail}:${rpcids}` : tail
      if (!seenRpcMethods.includes(tag)) seenRpcMethods.push(tag)
    } catch {}
  }

  const installTap = async (): Promise<() => void> =>
    host.installNetworkTap(
      viewKey,
      {
        urlPatterns: taskModeRequested ? [GEMINI_STREAM_ENDPOINT, '/_/BardChatUi/data/'] : [GEMINI_STREAM_ENDPOINT],
        methods: ['POST'],
      },
      (ev) => {
        const isStreamGenerate = Boolean(ev.url?.includes('StreamGenerate'))
        if (submitPhaseStarted) recordRpcMethod(ev.url)
        const piece = ev.chunk || ev.bodySnippet
        if (ev.kind === 'request') {
          if (isStreamGenerate) rpcRequestSeen = true
        } else if (ev.kind === 'response' && ev.status) {
          if (isStreamGenerate) {
            rpcRequestSeen = true
            opts.setStatus(ev.status)
            if (ev.status >= 400) {
              rpcErrorStatus = ev.status
              wake.wake()
            }
          }
        } else if (ev.kind === 'chunk' && typeof piece === 'string' && piece) {
          if (!isStreamGenerate) return
          rpcRequestSeen = true
          if (ev.requestId) {
            if (ev.requestId.startsWith('cdp_') && activeRpcReqId && !activeRpcReqId.startsWith('cdp_')) return
            activeRpcReqId = ev.requestId
          }
          streamCompletedSignal = false
          lastRpcChunkAt = Date.now()
          rpcParser.push(piece)
        } else if (ev.kind === 'finished') {
          if (!isStreamGenerate) return
          if (activeRpcReqId) {
            if (ev.requestId && ev.requestId !== activeRpcReqId) return
          } else if (
            ev.requestId &&
            !ev.requestId.startsWith('ft_') &&
            !ev.requestId.startsWith('xhr_') &&
            !ev.requestId.startsWith('cdp_')
          ) {
            return
          }
          rpcParser.end()
          streamCompletedSignal = true
          wake.wake()
        }
      },
    )

  return {
    installTap,
    wake,
    emitGeminiImageGen,
    stageGeminiImgOnce,
    markSubmitPhaseStarted: () => {
      submitPhaseStarted = true
    },
    isRpcRequestSeen: () => rpcRequestSeen,
    getRpcErrorStatus: () => rpcErrorStatus,
    isStreamCompleted: () => streamCompletedSignal,
    hasReceivedRpcText: () => receivedRpcText,
    getLastRpcChunkAt: () => lastRpcChunkAt,
    getFullText: () => fullText,
    setFullText: (next: string) => {
      fullText = next
    },
    getThinkingText: () => thinkingText,
    setThinkingText: (next: string) => {
      thinkingText = next
    },
    getResearchState: () => researchState,
    setResearchState: (next: ChatsResearchState | undefined) => {
      researchState = next
    },
    isImageGenActive: () => imageGenActive,
    getImageGenStartedAt: () => imageGenStartedAt,
    markImageGenActive: () => {
      if (!imageGenActive) {
        imageGenActive = true
        imageGenStartedAt = Date.now()
      }
    },
    toolCalls,
    citationMap,
    generatedImageUrls,
    stagedByRawUrl,
    stagingInFlight,
    seenRpcMethods,
  }
}

export async function pollGeminiResponseStream(opts: {
  host: NativeWebHost
  viewKey: string
  targetUrl: string
  initialActiveUrl: string
  beforeCount: number
  beforeUserCount: number
  taskModeRequested: boolean
  deepResearchRequested: boolean
  taskModeDetail: string
  pickedHandles: readonly string[]
  requestedConnectors: readonly string[]
  signal: AbortSignal
  callbacks: NativeSendCallbacks
  markChunk: () => void
  setError: (code: string) => void
  ctrl: ReturnType<typeof createGeminiStreamTapController>
}): Promise<{
  fullText: string
  activeUrl: string
  thinkingText: string
  researchState?: ChatsResearchState
  interactiveActions: ChatInteractiveAction[]
  toolCalls: ChatToolCall[]
  citations: ChatCitation[]
}> {
  const {
    host,
    viewKey,
    targetUrl,
    taskModeRequested,
    deepResearchRequested,
    pickedHandles,
    requestedConnectors,
    signal,
    callbacks,
    ctrl,
  } = opts
  const beforeCount = safeJsInt(opts.beforeCount, 0, 0, 1_000_000)
  const beforeUserCount = safeJsInt(opts.beforeUserCount, 0, 0, 1_000_000)
  let activeUrl = opts.initialActiveUrl

  const pollScript = buildViewIife(
    `async (beforeCount, taskModeRequested, stopSelectors) => {
      const signedOut = Boolean(${GEMINI_SIGNED_OUT_JS});
      const isVis = ${DOM_IS_VISIBLE_SNIPPET};
      const responses = [...document.querySelectorAll('model-response')];
      const userCount = document.querySelectorAll('user-query').length;
      const last = responses[responses.length - 1];
      const stopBtnVis = [...document.querySelectorAll(stopSelectors)].some(isVis);
      const taskActive = Boolean(
        [...document.querySelectorAll('[data-test-id*="task-progress" i], [data-test-id*="task-running" i], [class*="task-running" i], [class*="step-running" i], [class*="task-status" i], [class*="agent-working" i]')].some(isVis)
      );
      const streamingNode = Boolean(
        taskActive ||
        last?.querySelector('.response-container-content.generating, .response-container-content[data-streaming="true"], message-content .pending, mat-progress-spinner, mat-progress-bar, [aria-busy="true"], [data-test-id*="running"], [class*="task-running"], [class*="step-running"]') ||
        ([...(last?.querySelectorAll('thinking-overlay') || [])].some(el => isVis(el) && (el.innerText || '').trim().length > 0))
      );
      const isNewResponse = responses.length > beforeCount;
      const imageGenerating = Boolean(
        isNewResponse && last && (
          last.querySelector('.image-generation-loading, [class*="image-generation"], [class*="image-loader"], generated-image .loading, generated-image mat-progress-spinner, single-image .loading') ||
          [...last.querySelectorAll('generated-image, single-image')].some(el => {
            const img = el.querySelector('img');
            return !img || !img.complete || img.naturalWidth === 0;
          })
        )
      );
      const generating = Boolean(stopBtnVis || streamingNode || imageGenerating);
      const thoughtSkipSel = 'model-thoughts, thinking-overlay, .thoughts-content, [data-test-id*="thought"]';
      const candidateNodes = [...(last?.querySelectorAll('message-content .markdown, message-content.model-response-text .markdown, .model-response-text, message-content') || [])]
        .filter(n => !n.closest(thoughtSkipSel));
      let extractedText = '';
      for (const cand of candidateNodes) {
        const t = (cand.innerText || '').trim();
        if (t.length > extractedText.length) extractedText = t;
      }
      if (!extractedText && last && !generating) {
        const clone = last.cloneNode(true);
        for (const skip of clone.querySelectorAll(thoughtSkipSel + ', button, mat-icon, .response-footer, message-actions, .cdk-visually-hidden')) {
          skip.remove();
        }
        extractedText = (clone.innerText || clone.textContent || '').trim();
      }
      if (!extractedText && taskModeRequested && !isNewResponse) {
        const taskPanels = [...document.querySelectorAll('[class*="task-result" i], [class*="task-output" i], [class*="task-response" i], [class*="agent-response" i], immersive-panel message-content, immersive-panel .markdown')]
          .filter(n => isVis(n) && !n.closest('nav, aside, input-area-v2, input-container, ' + thoughtSkipSel));
        for (const tp of taskPanels) {
          const t = (tp.innerText || '').trim();
          if (t.length > extractedText.length) extractedText = t;
        }
      }
      const thinkNode = last?.querySelector('model-thoughts, .thoughts-content, [data-test-id*="thought"]');
      const confirmBtns = [...(last || document).querySelectorAll('deep-research-confirmation-widget button, button[aria-label*="Start research" i], button[aria-label*="开始研究"]')];
      const planBtn = confirmBtns.find(b => !/edit|修改|编辑/i.test(b.innerText || b.getAttribute('aria-label') || ''));
      const citations = [];
      if (last) {
        for (const a of last.querySelectorAll('a[href^="http"]')) {
          const href = a.href;
          if (href && !href.includes('gemini.google.com')) {
            citations.push({ title: (a.innerText || a.hostname || href).trim().slice(0, 120), url: href });
          }
        }
      }
      const tools = [];
      if (last) {
        for (const chip of last.querySelectorAll('[data-test-id*="extension"], [data-test-id*="tool"], [data-test-id*="mcp"], .tool-use-chip, [class*="tool-call"], [class*="extension-chip"], tool-call-card')) {
          const name = (chip.innerText || chip.getAttribute('aria-label') || '').trim().split('\\n')[0];
          if (name && name.length <= 100) tools.push({ name: name.slice(0, 80), status: generating ? 'running' : 'done' });
        }
      }
      const imageUrls = [];
      if (isNewResponse && last) {
        for (const img of last.querySelectorAll('generated-image img, single-image img, message-content img, [class*="generated-image"] img, [class*="image-generation"] img')) {
          const src = (img.currentSrc || img.src || '').trim();
          if (!src) continue;
          if (img.closest('[class*="avatar" i], [class*="favicon" i], [class*="icon" i]')) continue;
          const nw = img.naturalWidth || 0;
          const nh = img.naturalHeight || 0;
          if (nw > 0 && nh > 0 && nw <= 48 && nh <= 48) continue;
          if (!img.complete && nw === 0) continue;
          if (src.startsWith('blob:')) {
            const frameKey = src + '@' + nw + 'x' + nh;
            if (img.__aexusLastBlobKey !== frameKey || !img.__aexusLastBlobData) {
              let dataUrl = '';
              try {
                if (nw >= 48 && nh >= 48) {
                  const canvas = document.createElement('canvas');
                  const maxDim = 1024;
                  const scale = Math.min(1, maxDim / Math.max(nw, nh));
                  canvas.width = Math.max(1, Math.round(nw * scale));
                  canvas.height = Math.max(1, Math.round(nh * scale));
                  const ctx = canvas.getContext('2d');
                  if (ctx) {
                    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                    dataUrl = canvas.toDataURL('image/png');
                  }
                }
              } catch {}
              if (!dataUrl) {
                try {
                  const resp = await fetch(src);
                  if (resp.ok) {
                    const blob = await resp.blob();
                    dataUrl = await new Promise((resolve) => {
                      const fr = new FileReader();
                      fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : '');
                      fr.onerror = () => resolve('');
                      fr.readAsDataURL(blob);
                    });
                  }
                } catch {}
              }
              if (dataUrl && dataUrl.startsWith('data:image/')) {
                img.__aexusLastBlobKey = frameKey;
                img.__aexusLastBlobData = dataUrl;
              }
            }
            if (img.__aexusLastBlobData && !imageUrls.includes(img.__aexusLastBlobData)) {
              imageUrls.push(img.__aexusLastBlobData);
            }
          } else if ((/^https?:\\/\\//i.test(src) || src.startsWith('data:image/')) && !imageUrls.includes(src)) {
            imageUrls.push(src);
          }
        }
      }
      const toasts = [...document.querySelectorAll('snack-bar-container, simple-snack-bar, [role="alert"], [role="dialog"]')]
        .filter(isVis)
        .map((n) => (n.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 120))
        .filter(Boolean)
        .slice(0, 3);
      const mainSnippet = (!extractedText && taskModeRequested)
        ? (document.querySelector('main')?.innerText || document.body?.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 220)
        : '';
      return {
        count: responses.length,
        userCount,
        signedOut,
        text: extractedText,
        thinking: (thinkNode?.innerText || '').trim(),
        generating,
        imageGenerating,
        planReady: Boolean(planBtn),
        taskActive,
        toasts,
        mainSnippet,
        url: location.href,
        citations: citations.slice(0, 30),
        tools: tools.slice(0, 10),
        imageUrls: imageUrls.slice(0, 8),
      };
    }`,
    beforeCount,
    Boolean(taskModeRequested),
    GEMINI_STOP_BUTTON_SELECTORS,
  )

  const pollStartedAt = Date.now()
  const deadline = pollStartedAt + (deepResearchRequested || taskModeRequested ? 900_000 : 240_000)
  let quietTicks = 0
  let lastFullLen = 0
  let consecutivePollErrors = 0

  while (!signal.aborted && Date.now() < deadline) {
    const rpcErr = ctrl.getRpcErrorStatus()
    if (!ctrl.getFullText() && (rpcErr === 401 || rpcErr === 403)) {
      opts.setError('NATIVE_AUTH_REQUIRED')
      throw Object.assign(new Error(GEMINI_AUTH_REQUIRED_MSG), {
        code: 'NATIVE_AUTH_REQUIRED',
        status: rpcErr,
      })
    }
    const rpcStreamingHot =
      ctrl.hasReceivedRpcText() &&
      !ctrl.isStreamCompleted() &&
      !taskModeRequested &&
      !deepResearchRequested &&
      Date.now() - ctrl.getLastRpcChunkAt() < 1_800
    await ctrl.wake.wait(rpcStreamingHot ? 500 : 180, signal)
    if (signal.aborted) break
    let snap:
      | {
          count: number
          userCount?: number
          signedOut?: boolean
          text: string
          thinking: string
          generating: boolean
          imageGenerating: boolean
          planReady: boolean
          taskActive?: boolean
          toasts?: string[]
          mainSnippet?: string
          url: string
          citations: Array<{ title: string; url: string }>
          tools: Array<{ name: string; status: 'running' | 'done' }>
          imageUrls?: string[]
        }
      | undefined
    try {
      snap = await host.executeInView(viewKey, pollScript)
      consecutivePollErrors = 0
    } catch (pollErr) {
      const code = (pollErr as { code?: string })?.code
      consecutivePollErrors += 1
      if (
        !signal.aborted &&
        (code === 'VIEW_NAVIGATED' || code === 'VIEW_EXEC_TIMEOUT') &&
        consecutivePollErrors <= 8
      ) {
        await new Promise((r) => setTimeout(r, 600))
        continue
      }
      throw pollErr
    }

    if (!ctrl.getFullText() && snap?.signedOut) {
      opts.setError('NATIVE_AUTH_REQUIRED')
      throw Object.assign(new Error(GEMINI_AUTH_REQUIRED_MSG), {
        code: 'NATIVE_AUTH_REQUIRED',
        status: 401,
      })
    }

    const navigatedToNewConv = Boolean(
      snap?.url &&
        (extractGeminiConversationId(snap.url) || /\/(?:task|tasks|work|agent)\/[a-zA-Z0-9_-]{6,}/i.test(snap.url)) &&
        snap.url !== targetUrl,
    )
    const noProgressTimeoutMs = taskModeRequested ? 65_000 : 45_000
    if (
      !ctrl.getFullText() &&
      !ctrl.getThinkingText() &&
      (!ctrl.isRpcRequestSeen() || taskModeRequested) &&
      !navigatedToNewConv &&
      !snap?.generating &&
      !snap?.taskActive &&
      !snap?.imageGenerating &&
      !ctrl.isImageGenActive() &&
      ctrl.generatedImageUrls.size === 0 &&
      !deepResearchRequested &&
      (snap?.count ?? 0) <= beforeCount &&
      (snap?.userCount ?? beforeUserCount) <= beforeUserCount &&
      Date.now() - pollStartedAt > noProgressTimeoutMs
    ) {
      throw new Error(
        `Gemini did not detect message submission or a reply. [url=${snap?.url || activeUrl}, task=${taskModeRequested}, taskDetail=${opts.taskModeDetail || ''}, chips=${JSON.stringify(pickedHandles)}, seenRpc=${JSON.stringify(ctrl.seenRpcMethods)}, toasts=${JSON.stringify(snap?.toasts || [])}, main=${JSON.stringify(snap?.mainSnippet || '')}]`,
      )
    }

    if (snap?.url && snap.url !== activeUrl) {
      activeUrl = snap.url
      callbacks.onConversationUrl?.(activeUrl, extractGeminiConversationId(activeUrl))
    }
    if (ctrl.getFullText().length > lastFullLen) {
      lastFullLen = ctrl.getFullText().length
      quietTicks = 0
    }
    if (snap?.imageGenerating) {
      ctrl.markImageGenActive()
      quietTicks = 0
      const latestPreview = [...ctrl.stagedByRawUrl.values()].at(-1)
      const estProgress = Math.min(82, Math.max(8, Math.round(((Date.now() - ctrl.getImageGenStartedAt()) / 14_000) * 80)))
      ctrl.emitGeminiImageGen({
        status: latestPreview ? 'partial' : 'generating',
        progress: latestPreview ? Math.max(85, estProgress) : estProgress,
        ...(latestPreview ? { previewUrl: latestPreview } : {}),
      })
    }
    if (snap?.imageUrls?.length) {
      for (const imgUrl of snap.imageUrls) {
        if (!ctrl.generatedImageUrls.has(imgUrl)) {
          ctrl.generatedImageUrls.add(imgUrl)
          ctrl.markImageGenActive()
          quietTicks = 0
          void ctrl.stageGeminiImgOnce(imgUrl)
        }
      }
    }
    if (
      ctrl.isStreamCompleted() &&
      (ctrl.hasReceivedRpcText() || ctrl.generatedImageUrls.size > 0) &&
      (ctrl.getFullText() || ctrl.generatedImageUrls.size > 0) &&
      !snap?.generating &&
      !snap?.imageGenerating &&
      !taskModeRequested
    ) {
      break
    }
    if (!ctrl.getThinkingText() && snap?.thinking && snap.thinking !== ctrl.getThinkingText()) {
      ctrl.setThinkingText(snap.thinking)
      const rs = ctrl.getResearchState()
      callbacks.onStatus('thinking', { thinkingText: snap.thinking, ...(rs ? { researchState: rs } : {}) })
    }
    if (snap?.citations?.length) {
      for (const c of snap.citations) {
        ctrl.citationMap.set(c.url, { title: c.title, url: c.url, domain: extractDomain(c.url) })
      }
      callbacks.onCitations?.([...ctrl.citationMap.values()])
    }
    if (snap?.tools?.length) {
      ctrl.toolCalls.length = 0
      for (const t of snap.tools) {
        const norm = normalizeConnectorKey(t.name)
        ctrl.toolCalls.push({
          id: `gemini-tool-${ctrl.toolCalls.length}`,
          name: t.name,
          ...(norm === 'djf-mac' || norm === 'djf-GPU' ? { connectorId: norm } : {}),
          status: t.status,
        })
      }
      callbacks.onToolCall?.([...ctrl.toolCalls])
    }
    if (snap && snap.count > beforeCount && snap.planReady) {
      const nextRs: ChatsResearchState = { stage: 'plan_ready', canConfirm: true, planSummary: snap.text.slice(0, 500) }
      ctrl.setResearchState(nextRs)
      callbacks.onStatus('plan_ready', { researchState: nextRs })
      if (snap.text) {
        const delta = computeDelta(ctrl.getFullText(), snap.text)
        ctrl.setFullText(snap.text)
        if (delta) callbacks.onChunk(delta, snap.text, { researchState: nextRs })
      }
      break
    }
    const curFull = ctrl.getFullText()
    const hasNewDomText = Boolean(snap && (snap.count > beforeCount || taskModeRequested) && snap.text)
    const snapText = snap?.text || ''
    const domHasMoreThanRpc = hasNewDomText && ctrl.isStreamCompleted() && snapText.length > curFull.length + 16
    if (
      ((!ctrl.hasReceivedRpcText() || !curFull) && hasNewDomText && snapText !== curFull) ||
      (domHasMoreThanRpc && snapText !== curFull)
    ) {
      opts.markChunk()
      const delta = computeDelta(curFull, snapText)
      ctrl.setFullText(snapText)
      quietTicks = 0
      const rs = ctrl.getResearchState()
      const tt = ctrl.getThinkingText()
      callbacks.onChunk(delta, snapText, {
        ...(tt ? { thinkingText: tt } : {}),
        ...(rs ? { researchState: rs } : {}),
        ...(ctrl.toolCalls.length ? { toolCalls: [...ctrl.toolCalls] } : {}),
        ...(ctrl.citationMap.size ? { citations: [...ctrl.citationMap.values()] } : {}),
      })
    } else if ((ctrl.getFullText() || ctrl.generatedImageUrls.size > 0) && !snap?.generating && !snap?.imageGenerating) {
      quietTicks += 1
      const requiredQuietTicks = taskModeRequested
        ? requestedConnectors.length > 0
          ? 36
          : 24
        : ctrl.isStreamCompleted()
          ? 3
          : requestedConnectors.length > 0
            ? 18
            : 10
      if (quietTicks >= requiredQuietTicks) break
    }
  }

  if (signal.aborted) throw new Error('Stopped by user')
  if (ctrl.stagingInFlight.size > 0) {
    await Promise.allSettled([...ctrl.stagingInFlight.values()])
  }
  let fullText = ctrl.getFullText()
  const thinkingText = ctrl.getThinkingText()
  let researchState = ctrl.getResearchState()
  if (ctrl.generatedImageUrls.size > 0) {
    const stagedMd: string[] = []
    let lastStaged: string | undefined
    for (const imgUrl of ctrl.generatedImageUrls) {
      const staged = ctrl.stagedByRawUrl.get(imgUrl) ?? (await ctrl.stageGeminiImgOnce(imgUrl))
      if (staged && !fullText.includes(staged)) {
        stagedMd.push(`![image](${staged})`)
        lastStaged = staged
      }
    }
    if (stagedMd.length) {
      const addition = `${fullText ? '\n\n' : ''}${stagedMd.join('\n\n')}`
      fullText += addition
      callbacks.onChunk(addition, fullText, {
        ...(thinkingText ? { thinkingText } : {}),
        ...(researchState ? { researchState } : {}),
        ...(lastStaged ? { imageGen: { status: 'done', progress: 100, previewUrl: lastStaged } } : {}),
        ...(ctrl.toolCalls.length ? { toolCalls: [...ctrl.toolCalls] } : {}),
        ...(ctrl.citationMap.size ? { citations: [...ctrl.citationMap.values()] } : {}),
      })
    }
  }
  if (!fullText && !researchState) {
    throw new Error('Gemini response timed out (no new reply detected).')
  }
  if (researchState?.stage === 'researching' && fullText) {
    researchState = { ...researchState, stage: 'completed', sourcesCount: ctrl.citationMap.size || undefined }
  }

  const interactiveActions = await detectInteractiveButtonsInNativeView(host, viewKey, {
    turnSelectors: GEMINI_TURN_SELECTORS,
    extraContainerSelectors: [
      'deep-research-confirmation-widget',
      '[data-test-id*="confirmation" i]',
      '[data-test-id*="approval" i]',
      '[class*="task-approval" i]',
    ],
  }).catch(() => [])

  return {
    fullText,
    activeUrl,
    thinkingText,
    researchState,
    interactiveActions,
    toolCalls: ctrl.toolCalls,
    citations: [...ctrl.citationMap.values()],
  }
}
