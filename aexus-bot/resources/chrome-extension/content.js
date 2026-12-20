/**
 * Aexus Bot Chats Relay Content Script — 100% CSP-safe (zero eval/new Function) DOM coordinator
 * running natively inside logged-in Chrome AI web pages.
 */

(() => {
  const embedded = globalThis.__AEXUS_EMBEDDED_CHATS__ === true;
  const implementation = embedded ? 'desktop' : (chrome.runtime?.getManifest?.()?.version || '1.2.81');
  if (window.__AEXUS_CHATS_CONTENT_IMPLEMENTATION__ === implementation) return;
  window.__AEXUS_CHATS_CONTENT_IMPLEMENTATION__ = implementation;
  window.__AEXUS_CHATS_CONTENT_INSTALLED__ = true;
  if (window.__AEXUS_CHATS_CONTENT_LISTENER__) {
    try {
      chrome.runtime.onMessage.removeListener(window.__AEXUS_CHATS_CONTENT_LISTENER__);
    } catch {}
  }

  let ns = globalThis.__aexusContent;
  if (!ns || Object.isFrozen(ns)) {
    ns = globalThis.__aexusContent = { ...(ns || {}), implementation };
  }

  const relayDom = ns.dom?.relayDom || globalThis.aexusRelayDom;
  const isVisible =
    ns.dom?.isVisible ||
    relayDom?.isVisible ||
    ((el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
    });

  const realisticClick = ns.dom?.realisticClick || relayDom?.realisticClick || ((el) => el?.click?.());

  const domToMarkdown =
    ns.dom?.domToMarkdown ||
    ((node) =>
      typeof globalThis.aexusRelayMarkdown === 'function'
        ? globalThis.aexusRelayMarkdown(node, true)
        : String(node?.innerText ?? node?.textContent ?? '').trim());

  const findFirstVisible =
    ns.dom?.findFirstVisible ||
    relayDom?.findFirstVisible ||
    ((selectors = []) => {
      if (!Array.isArray(selectors)) return null;
      for (const sel of selectors) {
        try {
          for (const el of document.querySelectorAll(sel)) {
            if (isVisible(el)) return { el, selector: sel };
          }
        } catch {}
      }
      return null;
    });

  const readInputText =
    ns.dom?.readInputText ||
    relayDom?.readInputText ||
    ((el) => String(el?.innerText ?? el?.textContent ?? el?.value ?? '').replace(/\u200b|\ufeff/g, '').trim());

  const makeDeepQuery =
    ns.dom?.makeDeepQuery ||
    (() => (root, selector) => {
      try {
        return Array.from((root || document).querySelectorAll(selector));
      } catch {
        return [];
      }
    });

  const queryAllDeep = ns.dom?.queryAllDeep || ((root, selector) => makeDeepQuery()(root, selector));

  const inspectPage = (rawAdapter) => {
    const adapter = rawAdapter && typeof rawAdapter === 'object' ? rawAdapter : {};
    const url = location.href;
    const title = document.title || '';
    const bodyText = (document.body?.innerText || '').slice(0, 3000);
    const hasTurnstile = Boolean(
      document.querySelector(
        'iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], .cf-turnstile, #challenge-running, #challenge-stage'
      )
    );
    const matchedInput = findFirstVisible(adapter.inputSelectors)?.selector || null;
    const matchedLogin = findFirstVisible(adapter.loginSelectors)?.selector || null;
    const matchedLoggedIn = findFirstVisible(adapter.loggedInSelectors)?.selector || null;
    const urlLooksLikeLogin = (adapter.loginUrlPatterns || []).some((pat) => url.toLowerCase().includes(pat.toLowerCase()));
    let hasLocalStorageAuth = false;
    if (adapter.localStorageAuthKey) {
      try {
        hasLocalStorageAuth = Boolean(localStorage.getItem(adapter.localStorageAuthKey));
      } catch {}
    }
    let currentModel = '', currentEffort = '';
    try {
      const trig = ns.picker?.findTrigger?.(adapter.modelTriggerSelectors, adapter.modelTriggerTextRegex, adapter);
      if (trig) {
        currentModel = ns.picker?.extractModelLabel?.(trig) || '';
        currentEffort = ns.picker?.extractEffortLabel?.(trig) || '';
      }
      if (!currentEffort) {
        const effTrig = ns.picker?.findEffortTrigger?.(adapter);
        if (effTrig) currentEffort = ns.picker?.extractEffortLabel?.(effTrig) || '';
      }
    } catch {}
    return {
      url,
      title,
      bodyText,
      singleSubmit: true,
      hasTurnstile,
      hasInput: Boolean(matchedInput),
      matchedInput,
      hasLoginPrompt:
        Boolean(matchedLogin) ||
        urlLooksLikeLogin ||
        (['chatgpt', 'grok'].includes(adapter.id) &&
          [...document.querySelectorAll('button,a')].some(
            (el) => isVisible(el) && /^(log in|sign in|登录|登入)$/i.test(el.innerText.trim())
          )),
      matchedLogin,
      hasLoggedInMarker: Boolean(matchedLoggedIn),
      hasLocalStorageAuth,
      currentModel,
      currentEffort,
      surfaceMode: ns.composer?.surfaceMode?.(adapter),
      readyState: document.readyState,
    };
  };

  const previewCache = new WeakMap();
  function imagePreview(img) {
    if (!img?.complete || img.naturalWidth <= 1 || img.naturalHeight <= 1) return;
    const src = img.currentSrc || img.src;
    if (/^data:image\/(png|jpe?g|webp|gif|avif);base64,/i.test(src) && src.length <= 384 * 1024) return src;
    const previous = previewCache.get(img);
    if (previous?.src === src) return previous.preview;
    let preview;
    try {
      const factor = Math.min(1, 512 / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * factor));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * factor));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      preview = canvas.toDataURL('image/webp', 0.84);
    } catch {}
    previewCache.set(img, { src, preview });
    return preview;
  }

  function imageProgress(container) {
    const progress = container?.querySelector('progress,[role="progressbar"][aria-valuenow]');
    if (!progress || !isVisible(progress)) return;
    const native = progress.tagName === 'PROGRESS';
    if (native && !progress.hasAttribute('value')) return;
    const value = native ? progress.value : Number(progress.getAttribute('aria-valuenow'));
    const min = native ? 0 : Number(progress.getAttribute('aria-valuemin') || 0);
    const max = native ? progress.max : Number(progress.getAttribute('aria-valuemax') || 100);
    if (max > min && value >= min && value <= max) return Math.floor((100 * (value - min)) / (max - min));
  }

  const hasLoadingContentImage = (root) => {
    if (!root) return false;
    const isContentImg = globalThis.aexusRelayIsContentImage || (() => true);
    for (const img of queryAllDeep(root, 'img')) {
      if (!isContentImg(img)) continue;
      if (img.closest?.('[aria-hidden="true"]') && !img.closest?.('generated-image, single-image')) continue;
      const rect = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
      const isLarge = Boolean(rect && (rect.width >= 96 || rect.height >= 96));
      const inMediaContainer = Boolean(
        img.closest?.(
          'generated-image, single-image, [data-testid*="image" i], [data-testid*="dalle" i], [class*="generated-image" i], [class*="image-gen" i], figure'
        )
      );
      if (!img.complete && (isLarge || inMediaContainer || isVisible(img))) return true;
      if (img.complete && img.naturalWidth === 0 && (isLarge || inMediaContainer)) {
        const src = img.currentSrc || img.src || '';
        if (src && !src.startsWith('data:')) return true;
      }
    }
    return false;
  };

  const responseSnapshot = (rawAdapter, readNode = domToMarkdown, initialText, rawOpts = {}) => {
    const adapter = rawAdapter && typeof rawAdapter === 'object' ? rawAdapter : {};
    const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
    const findDeep = makeDeepQuery();
    const research = ns.research;
    const hist = ns.history;
    const preparingPlan = research?.preparingPlan || (() => false);
    const preparingImage = research?.preparingImage || (() => false);

    let messages = [];
    let matchedSelector = null;
    for (const sel of adapter.responseSelectors || []) {
      try {
        const found = Array.from(document.querySelectorAll(sel));
        if (found.length) {
          messages = found;
          matchedSelector = sel;
          break;
        }
      } catch {}
    }

    const HEADING_CHROME_ONLY_RE = /^(?:ChatGPT\s*(?:said|说)[：:]?|Gemini\s*(?:said|说)[：:]?)$/i;
    if (messages.length === 0 && (adapter.assistantHeadingPatterns || []).length > 0) {
      try {
        const candidates = document.querySelectorAll('h1,h2,h3,h4,h5,h6,[class*="sr-only"],[role="heading"]');
        const containers = [];
        const userHeadingRe = /(你说：|你说:|You said:)/i;
        for (const h of candidates) {
          if (h.parentElement?.closest('h1,h2,h3,h4,h5,h6,[role="heading"]')) continue;
          const txt = (h.textContent || '').trim();
          if (!txt || txt.length > 40) continue;
          if (!adapter.assistantHeadingPatterns.some((pat) => txt.toLowerCase().startsWith(pat.toLowerCase()))) continue;
          let best = h.closest('article, section, [data-turn="assistant"], [data-testid*="conversation-turn"]');
          if (!best || (best.textContent || '').trim().length <= txt.length + 1) {
            let cur = h.parentElement;
            for (let d = 0; d < 7 && cur && cur !== document.body; d++, cur = cur.parentElement) {
              const ct = (cur.textContent || '').trim();
              if (userHeadingRe.test(ct)) break;
              best = cur;
              if (ct.length > txt.length + 2) break;
            }
          }
          if (best && (best.textContent || '').trim().length <= txt.length + 1) {
            const sib = best.nextElementSibling || h.nextElementSibling;
            if (sib && !userHeadingRe.test(sib.textContent || '') && (sib.textContent || '').trim().length > 0) best = sib;
          }
          if (!best) continue;
          const inner = best.querySelector('.markdown, .prose, [class*="markdown"], [class*="prose"]') || best;
          if (!containers.includes(inner)) containers.push(inner);
        }
        if (containers.length > 0) {
          const extracted = containers.map(readNode).filter((t) => t && !HEADING_CHROME_ONLY_RE.test(t.trim()));
          if (extracted.length > 0) {
            messages = containers;
            matchedSelector = '__heading_fallback__';
          }
        }
      } catch {}
    }

    const latest = messages.at(-1);
    const limit = [...document.querySelectorAll('[role="alert"],[data-testid*="rate-limit"]')].find(
      (el) => isVisible(el) && /rate limit|too many requests|usage limit|请求过于频繁|达到.*上限|已限流/i.test(el.innerText)
    );
    const providerError = limit
      ? '网页提示达到使用限制，已停止。'
      : adapter.id === 'claude_code' && latest?.matches('.message-error')
        ? latest.innerText.trim()
        : '';
    const replyBody = providerError
      ? latest.closest('article.message.assistant')?.querySelector('.message-text')
      : adapter.id === 'grok' && hist?.grokReplyBody
        ? hist.grokReplyBody(latest)
        : latest;
    const richResult =
      replyBody && globalThis.aexusRelayExtractRich
        ? (opts.readRich || globalThis.aexusRelayExtractRich)(replyBody)
        : { markdown: replyBody ? readNode(replyBody) : '', thinkingText: '', imageUrls: [] };
    let lastText = richResult.markdown || (replyBody ? readNode(replyBody) : '');
    const grokDocumentPending =
      adapter.id === 'grok' &&
      hist &&
      (hist.hasGrokDocumentMarker(lastText) || hist.hasGrokAttachmentCard(latest)) &&
      !hist.grokDocumentNames(latest).length;
    if (adapter.id === 'grok' && hist?.addGrokDocumentReferences) {
      lastText = hist.addGrokDocumentReferences(latest, lastText);
    }
    let thinkingText = richResult.thinkingText || '';
    const imageUrls = Array.isArray(richResult.imageUrls) ? [...richResult.imageUrls] : [];
    let galleryLoading = false;
    const galleries = adapter.id === 'chatgpt' && hist?.chatGptReplyGalleries ? hist.chatGptReplyGalleries(latest) : [];
    for (const gallery of galleries) {
      const media = (opts.readRich || globalThis.aexusRelayExtractRich)(gallery);
      if (!media.markdown.includes('![')) galleryLoading = true;
      else if (!lastText.includes(media.markdown)) lastText = [lastText, media.markdown].filter(Boolean).join('\n\n');
      imageUrls.push(...(media.imageUrls || []));
    }
    if (!thinkingText && adapter.id === 'grok') {
      const pending = [...document.querySelectorAll('[aria-label="Waiting for reply"]')].find(isVisible);
      thinkingText = pending?.innerText?.trim().slice(0, 700) || '';
    }
    const overlayText = adapter.id === 'gemini' ? latest?.querySelector('thinking-overlay')?.innerText?.trim() || '' : '';
    if (!thinkingText && overlayText && !preparingPlan(overlayText) && !preparingImage(overlayText)) {
      thinkingText = overlayText;
    }

    let isGenerating = false;
    for (const sel of [...(adapter.stopSelectors || []), ...(adapter.streamingSelectors || [])]) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          const disabled =
            Boolean(el.disabled) ||
            el.getAttribute('aria-disabled') === 'true' ||
            /(?:^|\s)(?:ds-button--disabled|is-disabled|disabled)(?:\s|$)/i.test(String(el.className || ''));
          if (
            el.closest?.('[hidden], [inert], [aria-hidden="true"]') ||
            (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
          )
            continue;
          if (adapter.id === 'gemini' && adapter.streamingSelectors?.includes(sel) && !latest?.contains(el)) continue;
          if (adapter.id === 'gemini' && el.localName === 'thinking-overlay' && !el.innerText.trim()) continue;
          if (isVisible(el) && !disabled) {
            isGenerating = true;
            break;
          }
        }
        if (isGenerating) break;
      } catch {}
    }

    const providerGenerating = isGenerating;
    let livePhase = grokDocumentPending ? 'provider_document_preparing' : '';
    let researchActive = false;
    let researchState;
    let planStart = null;
    let scopedPlan = false;
    let question = '';

    if (research) {
      const clarificationSelector =
        '[data-testid*="clarif" i], [data-testid*="research-question" i], [role="dialog"][aria-label*="research" i], [role="dialog"][aria-label*="研究"]';
      const clarification = findDeep(document, clarificationSelector)
        .reverse()
        .find((el) => {
          if (!isVisible(el)) return false;
          const owner = el.closest?.('model-response, [data-turn="assistant"], [data-message-author-role="assistant"]');
          return (
            (!owner || owner === latest || latest?.contains?.(owner)) &&
            (el.querySelector('input, textarea, [role="radio"], [role="option"]') || /[?？]/.test(el.innerText || ''))
          );
        });
      question = clarification ? readNode(clarification) : '';
      planStart = !question ? research.findResearchPlanStartButton(latest, findDeep) : null;
      scopedPlan = Boolean(
        planStart &&
          (planStart.card.matches('deep-research-confirmation-widget,[data-testid*="research-plan" i]') ||
            /deep research|research plan|研究计划|深度研究/i.test(planStart.card.innerText)) &&
          /research|研究/i.test(planStart.label) &&
          !/purchase|upgrade|authorize|payment|subscribe|sign in|购买|升级|支付|授权|登录|订阅/i.test(planStart.card.innerText)
      );

      if (question) {
        if (!lastText.includes(question)) lastText = [lastText, question].filter(Boolean).join('\n\n');
        if (!messages.length) messages = [clarification];
        isGenerating = false;
        livePhase = '等待补充研究信息';
        const qList = research.extractQuestionsFromText(question);
        researchState = {
          stage: 'clarifying',
          title: (clarification.querySelector('h1, h2, h3, [class*="title" i]')?.textContent || '').trim() || '深度研究需要补充信息',
          questions: qList.length ? qList : [question.slice(0, 300)],
        };
      } else if (planStart) {
        researchActive = true;
        const meta = research.extractPlanMeta(planStart.card);
        if (opts.autoConfirmResearch && scopedPlan && !research.confirmedResearchButtons.has(planStart.btn)) {
          research.confirmedResearchButtons.add(planStart.btn);
          planStart.btn.click();
        }
        isGenerating = true;
        const started = research.confirmedResearchButtons.has(planStart.btn);
        livePhase = started ? '正在启动深度研究…' : '等待确认研究计划';
        researchState = {
          stage: started ? 'researching' : 'plan_ready',
          title: meta.title || '研究计划已就绪',
          planSummary: meta.planSummary || undefined,
          canConfirm: !started,
          steps: meta.steps.length ? meta.steps : undefined,
        };
      } else {
        const runningInfo = research.detectResearchRunning(latest, opts, findDeep);
        if (runningInfo.running) {
          researchActive = true;
          isGenerating = true;
          livePhase = runningInfo.phase;
          researchState = {
            stage: 'researching',
            title: runningInfo.title || '深度研究进行中',
            ...(typeof runningInfo.sourcesCount === 'number' ? { sourcesCount: runningInfo.sourcesCount } : {}),
            ...(runningInfo.steps.length ? { steps: runningInfo.steps } : {}),
          };
        }
      }

      const completedCard = latest?.closest?.('model-response')?.querySelector('immersive-entry-chip gem-processing-card.completed');
      const reportObj = !question ? research.extractDeepResearchReport(readNode, latest, findDeep) : null;
      const report = reportObj?.text || '';
      if (
        report &&
        (completedCard || !lastText || preparingPlan(lastText) || research.RESEARCH_STUB_TEXT_RE.test(lastText) || report.length > lastText.length + 120)
      ) {
        lastText = report;
        if (!messages.length) messages = [report];
        if (!planStart) {
          const panelStillRunning = findDeep(
            document,
            'deep-research-immersive-panel [role="progressbar"], [data-testid*="deep-research-report" i] [role="progressbar"]'
          ).some(isVisible);
          researchActive = providerGenerating || panelStillRunning;
          isGenerating = researchActive;
          researchState = {
            stage: researchActive ? 'researching' : 'completed',
            title: reportObj?.title || '深度研究报告',
            ...(typeof reportObj?.sourcesCount === 'number' ? { sourcesCount: reportObj.sourcesCount } : {}),
          };
        }
      } else if (!question && completedCard && !report) {
        researchActive = true;
        isGenerating = true;
        livePhase = '正在读取研究报告…';
        lastText = '';
        researchState = {
          stage: 'researching',
          title: completedCard.querySelector('.card-title')?.textContent?.trim() || '正在读取研究报告',
        };
        if (opts.autoConfirmResearch || opts.openResearchReport) research.openCompletedResearchReport(completedCard);
      }

      if (!question && !report && !planStart && (preparingPlan(lastText) || (!lastText && preparingPlan(overlayText)))) {
        researchActive = true;
        isGenerating = true;
        livePhase = '正在生成研究计划…';
        lastText = '';
        researchState = { stage: 'researching', title: '正在生成研究计划' };
      }

      if (!researchState && !isGenerating && opts.deepResearchEnabled && lastText && lastText.length < 2200) {
        const qs = research.extractQuestionsFromText(lastText);
        if (
          qs.length >= 1 &&
          /(?:clarif|before\s+(?:i\s+)?(?:start|begin)|could\s+you\s+(?:specify|clarify|tell|share)|let\s+me\s+know|确认|补充|细化|开始研究前|请问|您希望|你想)/i.test(
            lastText
          )
        ) {
          livePhase = '等待补充研究信息';
          researchState = { stage: 'clarifying', title: '深度研究需要补充信息', questions: qs };
        }
      }
    }

    const imageStatus = preparingImage(overlayText) || preparingImage(lastText);
    const generatedMedia =
      galleries[0] ||
      latest?.querySelector?.(
        'generated-image, single-image, [data-testid*="generated-image" i], [data-testid*="dalle" i], [class*="generated-image" i], [class*="image-gen" i]'
      );
    const progress = imageProgress(generatedMedia || (opts.imageGenerationEnabled ? latest : null));
    const imageLoading =
      galleryLoading ||
      hasLoadingContentImage(latest) ||
      Boolean(generatedMedia && !lastText.includes('![') && generatedMedia.querySelector('img,canvas')) ||
      (progress !== undefined && progress < 100) ||
      generatedMedia?.getAttribute('aria-busy') === 'true';
    let imageGen;
    if (imageStatus || imageLoading || (isGenerating && generatedMedia)) {
      isGenerating = true;
      livePhase = 'provider_creating_image';
      const previewUrl = imagePreview(generatedMedia?.querySelector('img'));
      imageGen = { status: previewUrl ? 'partial' : 'generating', progress, previewUrl };
      lastText = lastText.replace(/!\[[^\]\n]*\]\((?:data:image\/|blob:|https?:\/\/)[^\s)]*\)/gi, '').trim();
      if (preparingImage(lastText)) lastText = '';
    }

    if (!livePhase && (!lastText || isGenerating) && (initialText === undefined || lastText === initialText)) {
      const tail = (document.body?.innerText || '').slice(-900);
      if (
        adapter.id === 'gemini' &&
        /正在重新连接以生成回答|正在从上次中断的位置继续生成回答|reconnecting to (?:generate|resume)|resuming (?:your |the )?response/i.test(tail)
      ) {
        livePhase = 'provider_reconnecting';
        isGenerating = true;
      } else if (/Searching X|正在搜索\s*X|Searching posts/i.test(tail)) livePhase = '正在实时检索 X 帖子…';
      else if (/Searching the web|正在联网搜索|正在搜索|网页搜索中/i.test(tail)) livePhase = '正在联网检索资料…';
      else if (/Thinking|正在思考|深度思考|Reasoning|Formulating/i.test(tail)) livePhase = '正在深度推理思考…';
      else if (/Analyzing|Reading|正在分析|正在读取/i.test(tail)) livePhase = '正在解析内容…';
    }

    return {
      count: messages.length,
      matchedSelector,
      lastText,
      ...(thinkingText ? { thinkingText } : {}),
      ...(researchState ? { researchState } : {}),
      ...(imageUrls.length ? { imageUrls } : {}),
      ...(imageGen ? { imageGen } : {}),
      ...(providerError ? { providerError } : {}),
      isGenerating,
      researchActive,
      researchPlanReady: Boolean(planStart && research && !research.confirmedResearchButtons.has(planStart.btn)),
      researchPlanId: research?.planId?.(planStart),
      researchCanAutoStart: Boolean(scopedPlan),
      awaitingResearchInput: Boolean(question || researchState?.stage === 'clarifying'),
      livePhase,
      url: location.href,
    };
  };

  const stopGenerating = (adapter, expectedPageUrl) => {
    if (ns.composer?.abortPendingIfUndispatched?.()) {
      return { stopped: true, beforeDispatch: true };
    }
    if (expectedPageUrl && expectedPageUrl !== location.href) return { stopped: false };
    ns.composer?.cancelCurrentResponseWait?.();
    for (const sel of adapter?.stopSelectors || []) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          const disabled =
            Boolean(el.disabled) ||
            el.getAttribute('aria-disabled') === 'true' ||
            /(?:^|\s)(?:ds-button--disabled|is-disabled|disabled)(?:\s|$)/i.test(String(el.className || ''));
          if (isVisible(el) && !disabled) {
            realisticClick(el);
            return { stopped: true, selector: sel };
          }
        }
      } catch {}
    }
    const cancelRe = ns.research?.RESEARCH_CANCEL_BTN_RE || /^(?:cancel|stop\s+research|cancel\s+research|取消研究|停止研究)$/i;
    for (const btn of document.querySelectorAll('main button, [role="main"] button, article button, section button')) {
      if (!isVisible(btn) || btn.disabled || btn.closest('nav, aside, header, form, [role="navigation"]')) continue;
      const txt = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
      if (cancelRe.test(txt)) {
        realisticClick(btn);
        return { stopped: true, selector: '__research_cancel__' };
      }
    }
    return { stopped: false };
  };

  ns.inspectPage = inspectPage;
  ns.responseSnapshot = responseSnapshot;
  Object.freeze(ns);

  const buildComposerStatus = ({ adapter = {}, match } = {}) => {
    const extractLines = ns.picker?.extractVisibleTextLines || ((el) => [(el?.innerText || '').trim()].filter(Boolean));
    const visibleControls = [...document.querySelectorAll('button,[role="button"]')].filter(isVisible);
    const knownApproval = /^(?:allow(?:\s+(?:once|always))?|authorize|approve|sign in|connect|continue|允许(?:一次|始终)?|授权|批准|登录|连接|继续)$/i;
    const composer = findFirstVisible(adapter.inputSelectors);
    const messages = (adapter.userMessageSelectors || []).flatMap((selector) => [...document.querySelectorAll(selector)]).filter(isVisible);
    const snap = responseSnapshot(adapter, domToMarkdown, undefined, { deepResearchEnabled: true, imageGenerationEnabled: true, autoConfirmResearch: false });
    const researchControls = visibleControls.filter(
      (button) => /研究|research|report|计划|plan/i.test((button.getAttribute('aria-label') || button.innerText || '').trim()) && !button.closest('nav,[role="navigation"],form')
    );
    const turn = [...document.querySelectorAll('model-response, [data-turn="assistant"]')].at(-1);
    const researchLayout = {
      turn: turn ? [...new Set([turn, ...turn.querySelectorAll('*')].map((el) => el.tagName.toLowerCase()))].slice(0, 90) : [],
      panels: [...document.querySelectorAll('iframe,[role="complementary"],[role="dialog"],[aria-label*="研究"],[data-test-id*="research"]')]
        .filter((el) => isVisible(el) && !el.closest('nav,[role="navigation"]'))
        .slice(-18)
        .map((el) => ({
          tag: el.tagName,
          label: (el.getAttribute('aria-label') || el.title || '').slice(0, 70),
          testId: el.getAttribute('data-test-id') || el.getAttribute('data-testid'),
          cls: String(el.className).slice(0, 120),
          parent: el.parentElement?.tagName,
          ...(el.tagName === 'IFRAME' ? { origin: new URL(el.src || location.href, location.href).origin, readable: !!el.contentDocument } : {}),
        })),
    };
    const generatedImages = [...(turn?.querySelectorAll('generated-image img, single-image img') || [])].map((img) => {
      const src = img.currentSrc || img.src || '';
      return {
        width: img.naturalWidth,
        height: img.naturalHeight,
        complete: img.complete,
        sourceType: src.split(':', 1)[0],
        origin: /^(?:https?:|blob:)/.test(src) ? new URL(src).origin : '',
        mediaRead: globalThis.aexusRelayMediaState?.(img),
        serializedLength: domToMarkdown(img).length,
        visible: isVisible(img),
        accessibilityHidden: !!img.closest('[aria-hidden="true"]'),
      };
    });
    const msgSkip = 'article, model-response, user-query, [data-message-author-role], .markdown, .prose, nav, aside, [role="navigation"]';
    const describeControl = (b) => ({
      label: (b.getAttribute('aria-label') || '').trim().slice(0, 60),
      text: (extractLines(b)[0] || '').trim().slice(0, 48),
      testId: b.getAttribute('data-testid') || b.getAttribute('data-test-id') || null,
      haspopup: b.getAttribute('aria-haspopup') || null,
      cls: String(b.className || '').slice(0, 50),
    });
    const headerControls = visibleControls
      .filter((b) => !b.closest(msgSkip) && (b.closest('header, #page-header') || b.matches('[data-testid*="model"], [data-test-id*="mode"], bard-mode-switcher button')))
      .slice(0, 12)
      .map(describeControl);
    const composerRoot = composer?.el?.closest('form') || composer?.el?.closest('input-container, [class*="input-area"], [class*="composer"], footer');
    const composerControls = (composerRoot ? [...composerRoot.querySelectorAll('button,[role="button"]')].filter(isVisible) : [])
      .filter((b) => !b.closest(msgSkip))
      .slice(0, 18)
      .map(describeControl);

    return {
      hasWarmTab: true,
      hasComposer: Boolean(composer?.el),
      hasDraft: Boolean(composer?.el && readInputText(composer.el)),
      userMessageCount: new Set(messages).size,
      replyCount: snap.count,
      matchedResponseSelector: snap.matchedSelector || null,
      lastReplyLen: (snap.lastText || '').length,
      generating: snap.isGenerating,
      researchLayout,
      generatedImages,
      livePhase: snap.livePhase,
      researchActive: snap.researchActive,
      awaitingResearchInput: snap.awaitingResearchInput,
      researchControls: researchControls.map((b) => ({
        label: (b.getAttribute('aria-label') || b.innerText).trim(),
        disabled: b.disabled || b.getAttribute('aria-disabled') === 'true',
        inTurn: !!b.closest('article,model-response,[data-turn="assistant"]'),
      })),
      approvalControls: [...new Set(visibleControls.map((b) => (b.getAttribute('aria-label') || b.innerText || '').trim()).filter((l) => knownApproval.test(l)))],
      appMenuControls: visibleControls
        .filter((b) => /^(?:plugins|apps|more|add files and more|插件|应用|更多|添加文件等内容)$/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()) || b.getAttribute('data-testid') === 'composer-plus-btn')
        .slice(0, 6)
        .map((b) => ({ label: (b.getAttribute('aria-label') || b.innerText || '').trim(), testId: b.getAttribute('data-testid'), expanded: b.getAttribute('aria-expanded'), inComposer: Boolean(b.closest('form,input-container,rich-textarea')) })),
      sendControls: visibleControls
        .filter((b) => /^(?:send(?: message| prompt)?|submit|发送(?:消息|提示)?|提交)$/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()) || b.closest('.send-button-container'))
        .slice(0, 6)
        .map((b) => ({ label: (b.getAttribute('aria-label') || b.innerText || '').trim(), disabled: Boolean(b.disabled) || b.getAttribute('aria-disabled') === 'true' })),
      headerControls,
      composerControls,
      lastToolMenuLabels: Array.isArray(window.__aexusLastToolMenuLabels) ? window.__aexusLastToolMenuLabels : [],
      lastModelMenuLabels: Array.isArray(window.__aexusLastModelMenuLabels) ? window.__aexusLastModelMenuLabels : [],
      lastEffortState: window.__aexusLastEfforts || null,
      lastEffortDebug: Array.isArray(window.__aexusLastEffortDebug) ? window.__aexusLastEffortDebug : [],
      ...(typeof match === 'string'
        ? {
            draftMatches: Boolean(composer?.el && readInputText(composer.el).includes(match)),
            anyUserMessageMatches: messages.some((el) => (el.innerText || '').includes(match)),
            lastReplyMatches: (snap.lastText || '').includes(match),
          }
        : {}),
    };
  };

  const buildDebugTab = (params = {}) => {
    const safeAdapter = params.adapter && typeof params.adapter === 'object' ? params.adapter : {};
    const inp = findFirstVisible(safeAdapter.inputSelectors);
    const snd = findFirstVisible(safeAdapter.sendSelectors);
    const fileInputs = Array.from(document.querySelectorAll('input[type="file"]')).map((i) => ({
      id: i.id || '',
      name: i.name || '',
      accept: i.accept || '',
      multiple: Boolean(i.multiple),
      inForm: Boolean(i.closest('form')),
      cls: String(i.className || '').slice(0, 60),
    }));
    const extraInspect = {
      qwenModelEl: (() => {
        for (const el of document.querySelectorAll('button, [role="button"], div, span')) {
          const t = (el.innerText || '').trim();
          if (/^Qwen-[\u4e00-\u9fa5A-Za-z0-9.]+$/.test(t) && el.children.length <= 2) {
            return {
              tag: el.tagName, cls: String(el.className || '').slice(0, 60), role: el.getAttribute('role') || '',
              aria: el.getAttribute('aria-label') || '', text: t,
              parentTag: el.parentElement?.tagName, parentCls: String(el.parentElement?.className || '').slice(0, 60),
            };
          }
        }
        return null;
      })(),
      qwenHistorySample: (() => {
        const sc = document.querySelector('.sider-scrollbar');
        if (!sc) return [];
        return Array.from(sc.querySelectorAll('a, li, div'))
          .filter((el) => {
            const r = el.getBoundingClientRect();
            const t = (el.innerText || '').trim();
            return r.width > 40 && r.height > 15 && r.height < 60 && t.length >= 2 && t.length <= 45 && !t.includes('\n') && el.children.length <= 2;
          })
          .slice(0, 20)
          .map((el) => ({ tag: el.tagName, cls: String(el.className || '').slice(0, 70), href: el.getAttribute('href') || '', text: (el.innerText || '').trim(), parentCls: String(el.parentElement?.className || '').slice(0, 70) }));
      })(),
      chatgptHeaderBtns: Array.from(document.querySelectorAll('header button, main button, [data-testid*="model"]'))
        .filter(isVisible)
        .slice(0, 12)
        .map((b) => ({ tag: b.tagName, aria: b.getAttribute('aria-label') || '', testId: b.getAttribute('data-testid') || '', text: (b.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 50) })),
      aistudioTurns: Array.from(document.querySelectorAll('ms-chat-turn')).map((t) => ({
        role: t.getAttribute('data-turn-role') || '',
        cls: String(t.className || '').slice(0, 60),
        text: (t.innerText || '').trim().slice(0, 200),
        cmarkCount: t.querySelectorAll('ms-cmark-node').length,
      })),
    };
    const visibleButtons = Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter(isVisible)
      .slice(0, 25)
      .map((b) => ({
        id: b.id || '',
        aria: b.getAttribute('aria-label') || '',
        testId: b.getAttribute('data-testid') || '',
        text: (b.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40),
        cls: String(b.className || '').slice(0, 50),
        disabled: Boolean(b.disabled) || b.getAttribute('aria-disabled') === 'true',
      }));
    return {
      url: location.href,
      title: document.title,
      input: inp ? { selector: inp.selector, text: readInputText(inp.el) } : null,
      sendButton: snd ? { selector: snd.selector } : null,
      snap: responseSnapshot(safeAdapter),
      fileInputs,
      extraInspect,
      visibleButtons,
      bodyTail: (document.body?.innerText || '').slice(-700),
    };
  };

  const onMessage = (msg, sender, sendResponse) => {
    const op = msg && typeof msg === 'object' ? msg.op : undefined;
    const params = msg && typeof msg === 'object' && msg.params && typeof msg.params === 'object' ? msg.params : {};
    if (!op || (!embedded && sender?.id !== chrome?.runtime?.id)) return false;
    (async () => {
      try {
        switch (op) {
          case 'copilotConversation':
            return sendResponse({ ok: true, data: await globalThis.aexusCopilotConversation(params) });
          case 'inspectPage':
            return sendResponse({ ok: true, data: inspectPage(params.adapter) });
          case 'responseSnapshot':
            ns.composer?.cancelCurrentResponseWait?.();
            return sendResponse({ ok: true, data: responseSnapshot(params.adapter, domToMarkdown, undefined, params) });
          case 'waitForResponse':
            return sendResponse({ ok: true, data: await ns.composer.waitForResponse(params) });
          case 'startResponseWatch':
            return sendResponse({ ok: true, data: ns.composer.startResponseWatch(params) });
          case 'stopResponseWatch':
            ns.composer?.stopResponseWatch?.(params.watchId);
            return sendResponse({ ok: true });
          case 'composerOptions':
            return sendResponse({ ok: true, data: await globalThis.aexusNativeComposer.query(params) });
          case 'composerStatus':
            return sendResponse({ ok: true, data: buildComposerStatus(params) });
          case 'stopGenerating':
            return sendResponse({ ok: true, data: stopGenerating(params.adapter, params.expectedPageUrl) });
          case 'confirmResearch':
            return sendResponse({ ok: true, data: ns.research.confirmResearch(params) });
          case 'injectAndSubmit':
            return sendResponse({ ok: true, data: await ns.composer.runInjectAndSubmit(params) });
          case 'extractMeta':
            return sendResponse({ ok: true, data: await ns.composer.extractMeta(params.adapter, params) });
          case 'readModels':
            return sendResponse({ ok: true, data: await ns.picker.readModels(params.adapter) });
          case 'switchModel':
            return sendResponse({ ok: true, data: await ns.picker.switchModel(params) });
          case 'readEfforts':
            return sendResponse({ ok: true, data: await ns.picker.readEfforts(params) });
          case 'switchEffort':
            return sendResponse({ ok: true, data: await ns.picker.switchEffort(params) });
          case 'toggleTool':
            return sendResponse({ ok: true, data: await ns.composer.toggleTool(params) });
          case 'clickConversation':
            return sendResponse({ ok: true, data: ns.history.clickConversation(params) });
          case 'extractHistory':
            await globalThis.aexusRelayPrepareMedia?.(document);
            return sendResponse({ ok: true, data: await ns.history.extractHistory(params.adapter, params.expectLatestImage) });
          case 'debugTab':
            return sendResponse({ ok: true, data: buildDebugTab(params) });
          case 'getUrl':
            return sendResponse({ ok: true, data: location.href });
          default:
            return sendResponse({ ok: false, error: `Unknown op: ${op}` });
        }
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  };
  window.__AEXUS_CHATS_CONTENT_LISTENER__ = onMessage;
  if (!embedded) chrome.runtime.onMessage.addListener(onMessage);
})();
