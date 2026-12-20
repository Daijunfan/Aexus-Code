import type { ChatInteractiveAction } from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import {
  CHATGPT_TURN_SELECTORS,
  extractChatGptConversationId,
  type ChatGptOfficialViewSink,
} from './chatgpt-wire-stream'
import { DOM_IS_VISIBLE_SNIPPET } from './dom-snippets'
import { buildViewIife, safeJsInt } from './js-eval'
import type { NativeConversationHistory } from './types'
import { detectInteractiveButtonsInNativeView } from './webview-helper'

export async function pollChatGptOfficialViewStream(opts: {
  host: NativeWebHost
  viewKey: string
  targetUrl: string
  conversationId: string | undefined
  beforeCount: number
  beforeLastText: string
  beforeArticleCount: number
  isHeavyTurn: boolean
  signal: AbortSignal
  sink: ChatGptOfficialViewSink
  getStreamState: () => {
    streamFinished: boolean
    sawExplicitDone: boolean
    streamFinishedAt: number
    receivedStreamChunks: boolean
  }
  readConversation: (remoteConversationId: string) => Promise<NativeConversationHistory>
}): Promise<{ interactiveActions: ChatInteractiveAction[]; imageUrls: string[] }> {
  const {
    host,
    viewKey,
    targetUrl,
    isHeavyTurn,
    signal,
    sink,
    beforeLastText,
  } = opts
  const beforeCount = safeJsInt(opts.beforeCount, 0, 0, 1_000_000)
  const beforeArticleCount = safeJsInt(opts.beforeArticleCount, 0, 0, 1_000_000)

  const pollStartedAt = Date.now()
  const deadline = pollStartedAt + (isHeavyTurn ? 360_000 : 180_000)
  const noActivityDeadline = pollStartedAt + (isHeavyTurn ? 120_000 : 35_000)
  const noOutputGeneratingDeadline = pollStartedAt + (isHeavyTurn ? 240_000 : 120_000)
  let quietTicks = 0
  let consecutivePollErrors = 0
  let lastObserved = ''
  let lastSinkLen = 0
  let hasLiveImage = false
  let imageGenStartedAt = 0
  let activeCid = opts.conversationId
  let lastBackendPollAt = 0
  let lastBackendText = ''
  let backendStableCount = 0
  const liveDomImages = new Set<string>()
  const seenLiveFrameKeys = new Set<string>()
  const hasAnyOutput = () => Boolean(lastObserved || sink.hasText() || hasLiveImage || sink.hasImage?.())

  const tryBackendSync = async (): Promise<boolean> => {
    if (!activeCid) return false
    const st = opts.getStreamState()
    if (st.receivedStreamChunks && sink.hasText()) return false
    lastBackendPollAt = Date.now()
    try {
      const hist = await opts.readConversation(activeCid)
      const assistants = hist.messages.filter((m) => m.role === 'assistant')
      const latest = assistants[assistants.length - 1]
      const isNewAssistant = Boolean(latest?.text && assistants.length > beforeCount)
      if (isNewAssistant && latest) {
        if (latest.thinkingText) sink.onThinking?.(latest.thinkingText)
        if (latest.toolCalls?.length) sink.onToolCalls?.(latest.toolCalls)
        if (latest.text !== lastObserved) {
          lastObserved = latest.text
          quietTicks = 0
          sink.onText(latest.text)
        }
        if (latest.text === lastBackendText) {
          backendStableCount += 1
        } else {
          lastBackendText = latest.text
          backendStableCount = 0
        }
        return true
      }
    } catch {
      // Best-effort backend snapshot fallback while stream/DOM continues.
    }
    return false
  }

  const pollScript = buildViewIife(
    `(beforeArticleCount, beforeCount) => {
      const isVisible = ${DOM_IS_VISIBLE_SNIPPET};
      const isInsideTurn = node => Boolean(
        node && node.closest('article[data-testid^="conversation-turn-"], section[data-turn], [data-message-author-role], [data-turn]')
      );
      const rawArticles = document.querySelectorAll('article[data-testid^="conversation-turn-"]');
      const articles = rawArticles.length > 0 ? [...rawArticles] : [...document.querySelectorAll('section[data-turn]')];
      const primary = document.querySelectorAll('article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"], section[data-turn="assistant"] [data-message-author-role="assistant"]');
      const byRole = primary.length > 0 ? primary : document.querySelectorAll('[data-message-author-role="assistant"]');
      const turns = byRole.length > 0 ? byRole : document.querySelectorAll('section[data-turn="assistant"], [data-turn="assistant"]');
      const last = turns[turns.length - 1];
      const hasNewTurnContainer = turns.length > beforeCount || articles.length > beforeArticleCount;
      const lastArticle = articles.length > beforeArticleCount ? articles[articles.length - 1] : null;
      const scope = last?.closest('article, section[data-turn]') || lastArticle || last;
      const mds = last ? [...last.querySelectorAll('.markdown')] : [];
      const turnText = mds.length > 0
        ? mds.map((m) => (m.innerText || '').trim()).filter(Boolean).join('\\n\\n').trim()
        : (last?.innerText || '').trim();
      const stopVisible = [...document.querySelectorAll('button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止" i]')]
        .some((b) => isVisible(b) && !isInsideTurn(b));
      const scopeText = hasNewTurnContainer ? (scope?.innerText || '').trim() : '';
      const imageGenShimmer = Boolean(
        hasNewTurnContainer && scope && (
          scope.querySelector(
            '[data-testid*="image-gen" i], [data-testid*="image" i] canvas, [data-testid*="image" i] [class*="shimmer" i], [data-testid*="image-gen" i] [class*="shimmer" i], [class*="image-gen" i], [aria-label*="Creating image" i], [aria-label*="Generating image" i], [aria-label*="正在创建图片"], [aria-label*="正在生成图片"]'
          ) ||
          /(?:^|\\n)\\s*(?:Creating|Generating)\\s+(?:an?\\s+)?image|正在(?:创建|生成)(?:您|你)?(?:的)?(?:图片|图像)/i.test(scopeText.slice(0, 240))
        )
      );
      const liveImages = [];
      if (scope && hasNewTurnContainer) {
        const imgNodes = scope.querySelectorAll('[data-testid*="image"] img, img[src*="backend-api/estuary"], img[src^="data:image"], img[src^="blob:"], img');
        const seenSrc = new Set();
        for (const img of imgNodes) {
          const rawSrc = (img.currentSrc || img.src || '').trim();
          if (!rawSrc || seenSrc.has(rawSrc)) continue;
          if (img.closest('[class*="avatar" i], [class*="favicon" i], [class*="icon" i]')) continue;
          const rect = img.getBoundingClientRect();
          const nw = img.naturalWidth || rect.width || 0;
          const nh = img.naturalHeight || rect.height || 0;
          if (nw < 96 || nh < 96) continue;
          seenSrc.add(rawSrc);
          const frameKey = rawSrc + '@' + Math.round(nw) + 'x' + Math.round(nh);
          if (rawSrc.startsWith('blob:')) {
            if (img.complete && img.naturalWidth >= 96 && img.__aexusLastBlobKey !== frameKey) {
              try {
                const canvas = document.createElement('canvas');
                const maxDim = 768;
                const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
                canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
                canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
                const ctx = canvas.getContext('2d');
                if (ctx) {
                  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                  const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
                  img.__aexusLastBlobKey = frameKey;
                  img.__aexusLastBlobData = dataUrl;
                }
              } catch {}
            }
            if (img.__aexusLastBlobData) {
              liveImages.push({ key: frameKey, src: img.__aexusLastBlobData });
            }
          } else if (/^https?:\\/\\//i.test(rawSrc) || rawSrc.startsWith('data:image/')) {
            liveImages.push({ key: frameKey, src: rawSrc });
          }
        }
        const canvasNodes = scope.querySelectorAll('[data-testid*="image" i] canvas, [data-testid*="image-gen" i] canvas, [class*="image-gen" i] canvas');
        for (const cvs of canvasNodes) {
          const rect = cvs.getBoundingClientRect();
          const cw = cvs.width || rect.width || 0;
          const ch = cvs.height || rect.height || 0;
          if (cw < 96 || ch < 96 || rect.width < 48 || rect.height < 48) continue;
          try {
            const tick = Math.floor(Date.now() / 600);
            if (cvs.__aexusLastCanvasTick !== tick) {
              const dataUrl = cvs.toDataURL('image/jpeg', 0.82);
              if (dataUrl && dataUrl.length > 256 && dataUrl !== cvs.__aexusLastCanvasData) {
                cvs.__aexusLastCanvasTick = tick;
                cvs.__aexusLastCanvasData = dataUrl;
                cvs.__aexusLastCanvasKey = 'canvas:' + Math.round(cw) + 'x' + Math.round(ch) + ':' + dataUrl.length + ':' + dataUrl.slice(-24);
              }
            }
            if (cvs.__aexusLastCanvasData && cvs.__aexusLastCanvasKey) {
              liveImages.push({ key: cvs.__aexusLastCanvasKey, src: cvs.__aexusLastCanvasData });
            }
          } catch {}
        }
      }
      return {
        count: turns.length,
        articleCount: articles.length,
        text: turnText,
        generating: stopVisible,
        imageGenerating: imageGenShimmer,
        liveImages: liveImages.slice(0, 4),
        url: location.href,
      };
    }`,
    beforeArticleCount,
    beforeCount,
  )

  while (!signal.aborted && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150))
    if (signal.aborted) break
    let snap:
      | {
          count: number
          articleCount: number
          text: string
          generating: boolean
          imageGenerating: boolean
          liveImages: Array<{ key: string; src: string }>
          url: string
        }
      | undefined
    const st = opts.getStreamState()
    try {
      snap = await host.executeInView(viewKey, pollScript)
      consecutivePollErrors = 0
    } catch (pollErr) {
      consecutivePollErrors += 1
      if (hasAnyOutput() && st.sawExplicitDone) break
      if (consecutivePollErrors >= 3) {
        throw pollErr
      }
      await new Promise((r) => setTimeout(r, 400))
      continue
    }
    if (snap?.url && snap.url !== targetUrl) {
      sink.onUrl(snap.url)
      const parsedCid = extractChatGptConversationId(snap.url)
      if (parsedCid) activeCid = parsedCid
    }

    const curState = opts.getStreamState()
    if (
      activeCid &&
      Date.now() - lastBackendPollAt >= 3_000 &&
      (!hasAnyOutput() || curState.streamFinished || !snap?.generating || Date.now() - pollStartedAt >= 8_000)
    ) {
      const gotBackend = await tryBackendSync()
      if (gotBackend && !snap?.generating && !snap?.imageGenerating && (backendStableCount >= 1 || curState.streamFinished)) {
        break
      }
    }

    const curSinkLen = sink.getTextLength()
    if (curSinkLen > lastSinkLen) {
      lastSinkLen = curSinkLen
      quietTicks = 0
    }

    if (snap?.imageGenerating) {
      if (!imageGenStartedAt) imageGenStartedAt = Date.now()
      const estProgress = Math.min(84, Math.max(10, Math.round(((Date.now() - imageGenStartedAt) / 22_000) * 80)))
      sink.onImageGen?.({ status: hasLiveImage ? 'partial' : 'generating', progress: estProgress })
      quietTicks = 0
    }

    if (snap?.liveImages?.length) {
      hasLiveImage = true
      for (const frame of snap.liveImages) {
        liveDomImages.add(frame.src)
        if (!seenLiveFrameKeys.has(frame.key)) {
          seenLiveFrameKeys.add(frame.key)
          quietTicks = 0
          sink.onLiveDomImage?.(frame.src, Boolean(snap.generating || snap.imageGenerating))
        }
      }
    }

    const latestSt = opts.getStreamState()
    if (latestSt.sawExplicitDone && latestSt.receivedStreamChunks && hasAnyOutput() && !snap?.generating && !snap?.imageGenerating) {
      break
    }

    const hasNewDomReply =
      Boolean(snap?.text) &&
      (snap!.count > beforeCount || (beforeCount > 0 && snap!.text !== beforeLastText))
    const domHasMoreThanStream =
      hasNewDomReply &&
      latestSt.streamFinished &&
      snap!.text.length > curSinkLen + 16
    if (((!latestSt.receivedStreamChunks || !sink.hasText()) && hasNewDomReply || domHasMoreThanStream) && snap!.text !== lastObserved) {
      lastObserved = snap!.text
      quietTicks = 0
      sink.onText(snap!.text)
    } else if (hasAnyOutput() && !snap?.generating && !snap?.imageGenerating) {
      quietTicks += 1
      if ((latestSt.streamFinished && quietTicks >= 2) || quietTicks >= 4) break
    } else if (
      !hasAnyOutput() &&
      (
        (!snap?.generating &&
          !snap?.imageGenerating &&
          ((latestSt.streamFinishedAt > 0 && Date.now() - latestSt.streamFinishedAt > (isHeavyTurn ? 45_000 : 8_000)) || Date.now() > noActivityDeadline)) ||
        Date.now() > noOutputGeneratingDeadline
      )
    ) {
      if (await tryBackendSync()) {
        break
      }
      throw new Error('ChatGPT did not start generating a reply (timed out). Please try again or check the web view.')
    }
  }
  if (signal.aborted) throw new Error('Stopped by user')

  const finalImgScript = buildViewIife(
    `(beforeArticleCount) => {
      const articles = [...document.querySelectorAll('article[data-testid^="conversation-turn-"]')];
      const primary = document.querySelectorAll('article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"]');
      const turns = primary.length > 0 ? primary : document.querySelectorAll('[data-message-author-role="assistant"], [data-turn="assistant"]');
      const last = turns[turns.length - 1];
      const lastArticle = articles.length > beforeArticleCount ? articles[articles.length - 1] : null;
      const scope = last?.closest('article') || lastArticle || last;
      if (!scope) return [];
      const urls = [];
      for (const img of scope.querySelectorAll('[data-testid*="image"] img, img[src*="backend-api/estuary"], img[src^="data:image"], img[src^="blob:"], img')) {
        const src = (img.currentSrc || img.src || '').trim();
        if (!src) continue;
        if (img.closest('[class*="avatar" i], [class*="favicon" i], [class*="icon" i]')) continue;
        const nw = img.naturalWidth || img.getBoundingClientRect().width || 0;
        const nh = img.naturalHeight || img.getBoundingClientRect().height || 0;
        if (nw < 120 || nh < 120) continue;
        if (src.startsWith('blob:')) {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth || Math.round(nw);
            canvas.height = img.naturalHeight || Math.round(nh);
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
              const dataUrl = canvas.toDataURL('image/png');
              if (dataUrl && !urls.includes(dataUrl)) urls.push(dataUrl);
            }
          } catch {}
        } else if ((/^https?:\\/\\//i.test(src) || src.startsWith('data:image/')) && !urls.includes(src)) {
          urls.push(src);
        }
      }
      return urls.slice(0, 6);
    }`,
    beforeArticleCount,
  )

  const [interactiveActions, domImageUrls] = await Promise.all([
    detectInteractiveButtonsInNativeView(host, viewKey, {
      turnSelectors: CHATGPT_TURN_SELECTORS,
      extraContainerSelectors: [
        '[data-testid*="research" i]',
        '[role="dialog"][aria-label*="permission" i]',
        '[role="dialog"][aria-label*="approve" i]',
        '[class*="tool-approval" i]',
      ],
    }),
    host.executeInView<string[]>(viewKey, finalImgScript).catch(() => []),
  ])
  const finalImageUrls = domImageUrls?.length ? domImageUrls : [...liveDomImages]
  if (!hasAnyOutput() && finalImageUrls.length === 0) {
    throw new Error('ChatGPT returned no reply. Check sign-in status and try again.')
  }
  return {
    interactiveActions: interactiveActions ?? [],
    imageUrls: finalImageUrls,
  }
}
