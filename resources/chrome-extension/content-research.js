/**
 * Aexus Bot Chats Relay — Deep Research Detection, Confirmation & Conversation History Helpers.
 */

(() => {
  const embedded = globalThis.__AEXUS_EMBEDDED_CHATS__ === true;
  const implementation = embedded ? 'desktop' : chrome.runtime?.getManifest?.()?.version || 'ext';
  let ns = globalThis.__aexusContent;
  if (!ns || Object.isFrozen(ns)) {
    if (ns?.implementation === implementation && ns?.research) return;
    ns = globalThis.__aexusContent = { implementation };
  } else {
    ns.implementation = implementation;
  }

  const relayDom = globalThis.aexusRelayDom;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const isVisible =
    relayDom?.isVisible ||
    ((el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
    });

  const waitForCondition = (check, maxMs = 600, signal) =>
    relayDom?.waitForDomCondition
      ? relayDom.waitForDomCondition(check, maxMs, signal)
      : Promise.resolve(check() || null);

  const realisticClick = relayDom?.realisticClick || ((el) => el?.click?.());

  const pressEscape = () => {
    const ev = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    (document.activeElement || document.body)?.dispatchEvent(new KeyboardEvent('keydown', ev));
    (document.activeElement || document.body)?.dispatchEvent(new KeyboardEvent('keyup', ev));
    document.dispatchEvent(new KeyboardEvent('keydown', ev));
  };

  const domToMarkdown = (node) =>
    typeof globalThis.aexusRelayMarkdown === 'function'
      ? globalThis.aexusRelayMarkdown(node, true)
      : String(node?.innerText ?? node?.textContent ?? '').trim();

  const findFirstVisible =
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
    relayDom?.readInputText ||
    ((el) => String(el?.innerText ?? el?.textContent ?? el?.value ?? '').replace(/\u200b|\ufeff/g, '').trim());

  const makeDeepQuery = () => {
    const childrenByScope = new WeakMap();
    const childrenOf = (scope) => {
      if (childrenByScope.has(scope)) return childrenByScope.get(scope);
      const children = [];
      for (const el of scope.querySelectorAll('*')) {
        if (el.shadowRoot) children.push(el.shadowRoot);
        if (el.tagName === 'IFRAME') {
          try {
            if (el.contentDocument) children.push(el.contentDocument);
          } catch {}
        }
      }
      childrenByScope.set(scope, children);
      return children;
    };
    return (root, selector, maxDepth = 4) => {
      const results = new Set();
      const seen = new Set();
      const visit = (scope, depth) => {
        if (!scope || seen.has(scope)) return;
        seen.add(scope);
        try {
          for (const el of scope.querySelectorAll(selector)) results.add(el);
        } catch {}
        if (depth < maxDepth) for (const nested of childrenOf(scope)) visit(nested, depth + 1);
      };
      visit(root || document, 0);
      return [...results];
    };
  };

  const queryAllDeep = (root, selector, depth) => makeDeepQuery()(root, selector, depth);

  ns.dom = {
    relayDom,
    sleep,
    isVisible,
    waitForCondition,
    realisticClick,
    pressEscape,
    domToMarkdown,
    findFirstVisible,
    readInputText,
    makeDeepQuery,
    queryAllDeep,
  };

  // --- Deep Research Detection & Confirmation ---
  const researchPlans = new WeakMap();
  const confirmedResearchButtons = new WeakSet();
  const planId = (plan) => {
    if (!plan?.btn) return undefined;
    const signature = plan.card.innerText.trim();
    const prior = researchPlans.get(plan.btn);
    if (prior?.signature === signature) return prior.id;
    const id = crypto.randomUUID();
    researchPlans.set(plan.btn, { id, signature });
    return id;
  };

  const RESEARCH_START_BTN_RE =
    /^(?:start(?:\s+research)?(?:\s*\(?\d+\)?)?|begin(?:\s+research)?|开始研究|启动研究|确认并开始研究|确认研究计划|confirm(?:\s+(?:and\s+start|research))?\s*plan)$/i;
  const RESEARCH_SIBLING_RE = /^(?:edit|cancel|edit\s+plan|编辑|取消|修改计划)$/i;
  const RESEARCH_CANCEL_BTN_RE = /^(?:cancel|stop\s+research|cancel\s+research|取消研究|停止研究)$/i;
  const RESEARCH_RUNNING_TEXT_RE =
    /(?:^|\n)\s*(?:Researching|Starting research|Searching(?:\s+the\s+web)?|Gathering sources|Reading sources|Analyzing sources|Creating report|Updating report|Working on|Worked for \d|Deep research in progress|已启动\s*\*{0,2}\s*Deep\s*Research|已启动深度研究|正在研究|正在启动深度研究|正在检索|正在收集资料|正在阅读资料|正在整理报告|正在撰写报告)/i;
  const RESEARCH_STUB_TEXT_RE =
    /(?:已启动\s*\*{0,2}\s*Deep\s*Research|已启动深度研究|Started\s+Deep\s*Research|研究面板中调整研究方向|完成后将在该面板中呈现完整报告|I['’]ll start researching|Starting Deep Research)/i;

  const preparingPlan = (text) =>
    /^(?:(?:正在)?(?:生成|制定|拟定|准备)研究计划|(?:generating|creating|preparing)(?: a| your)? research plan)[.。…\s]*$/i.test(
      (text || '').trim()
    );

  const preparingImage = (text) =>
    /^(?:(?:正在|开始)(?:创建|生成|绘制|制作)(?:您|你)?(?:的)?(?:图片|图像)|(?:creating|generating|drawing)(?: an?| your| the)? (?:image|picture))[.。…\s]*$/i.test(
      (text || '').trim()
    );

  const extractQuestionsFromText = (text) => {
    if (!text) return [];
    const lines = String(text)
      .split('\n')
      .map((l) => l.replace(/^[\s\-*•\d.)、]+/, '').trim())
      .filter((l) => l.length >= 6 && l.length <= 240 && /[?？]$/.test(l));
    return [...new Set(lines)].slice(0, 8);
  };

  const extractPlanMeta = (card) => {
    if (!card) return { title: '', planSummary: '', steps: [] };
    const heading = card.querySelector('h1, h2, h3, h4, [class*="title" i], [data-test-id*="title" i]');
    const title = (heading?.innerText || heading?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const stepNodes = [...card.querySelectorAll('li, [class*="step" i], [data-test-id*="step" i]')].filter(isVisible);
    const steps = [
      ...new Set(
        stepNodes
          .map((n) => (n.innerText || n.textContent || '').replace(/\s+/g, ' ').trim())
          .filter((s) => s.length >= 4 && s.length <= 220 && !RESEARCH_START_BTN_RE.test(s) && !RESEARCH_SIBLING_RE.test(s))
      ),
    ].slice(0, 12);
    const rawText = (card.innerText || card.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    return { title, planSummary: rawText.slice(0, 1200), steps };
  };

  const parseSourcesCount = (text) => {
    if (!text) return undefined;
    const m =
      String(text).match(/(\d+)\s*(?:sources?|websites?|pages?|results?)\b/i) ||
      String(text).match(/(?:查阅|搜索|检索|浏览|引用|参考|找到)[了过]?\s*(\d+)\s*(?:个)?(?:来源|网页|网站|篇|条)/);
    if (!m) return undefined;
    const n = Number(m[1]);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };

  const findResearchPlanStartButton = (latest, findDeep = queryAllDeep) => {
    const skip = 'nav, aside, header, form, [role="navigation"]';
    const scanScope = (scope) => {
      if (!scope) return null;
      for (const btn of findDeep(scope, 'button, [role="button"]')) {
        if (!isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
        if (btn.closest && btn.closest(skip)) continue;
        const raw = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
        const aria = (btn.getAttribute('aria-label') || '').trim();
        if (!RESEARCH_START_BTN_RE.test(raw) && !RESEARCH_START_BTN_RE.test(aria)) continue;
        const card =
          btn.closest?.(
            'deep-research-confirmation-widget, article, section, [class*="card"], [class*="research"], [class*="plan"], div.rounded-2xl, div.rounded-xl, div.border'
          ) || btn.parentElement?.parentElement;
        if (!card) continue;
        const siblingBtns = [...card.querySelectorAll('button, [role="button"]')].filter((b) => b !== btn && isVisible(b));
        const hasPlanSibling = siblingBtns.some((b) =>
          RESEARCH_SIBLING_RE.test((b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim())
        );
        const cardText = (card.innerText || '').slice(0, 1000);
        const looksLikeResearchCard =
          card.tagName === 'DEEP-RESEARCH-CONFIRMATION-WIDGET' ||
          hasPlanSibling ||
          /deep\s*research|深度研究|研究计划|research\s+plan|开始研究|start\s+research/i.test(cardText);
        if (looksLikeResearchCard) return { btn, card, label: raw || aria || 'Start research' };
      }
      return null;
    };
    const turn = latest?.closest?.('model-response') || latest;
    if (turn) {
      const widget = findDeep(turn, 'deep-research-confirmation-widget')[0];
      const confirm = widget?.querySelector('[data-test-id="confirm-button"] button, button[data-test-id="confirm-button"]');
      if (confirm && isVisible(confirm) && !confirm.disabled && confirm.getAttribute('aria-disabled') !== 'true') {
        const label = (confirm.innerText || confirm.textContent || confirm.getAttribute('aria-label') || 'Start research').trim();
        return { btn: confirm, card: widget, label };
      }
      const direct = scanScope(turn);
      if (direct) return direct;
    }
    for (const widget of findDeep(
      document,
      'deep-research-confirmation-widget, [data-testid*="research-plan" i], [role="dialog"][aria-label*="research" i], [role="dialog"][aria-label*="研究"]'
    )) {
      if (!isVisible(widget)) continue;
      const found = scanScope(widget);
      if (found) return found;
    }
    return null;
  };

  const confirmResearch = (params = {}) => {
    const adapter = params.adapter || {};
    let latest = null;
    for (const sel of adapter.responseSelectors || []) {
      try {
        const found = Array.from(document.querySelectorAll(sel));
        if (found.length) {
          latest = found.at(-1);
          break;
        }
      } catch {}
    }
    const planStart = findResearchPlanStartButton(latest);
    if (params.expectedPageUrl !== location.href || !params.planId || planId(planStart) !== params.planId) {
      throw Error('研究计划已变化，请查看当前网页。');
    }
    if (confirmedResearchButtons.has(planStart.btn)) throw Error('本次研究计划已经确认。');
    const state = ns.inspectPage ? ns.inspectPage(adapter) : { hasTurnstile: false, hasLoginPrompt: false };
    if (state.hasTurnstile || state.hasLoginPrompt) throw Error('请在原网页完成登录或验证。');
    if (!planStart?.btn) {
      return { ok: true, confirmed: false, error: '未找到待确认的研究计划按钮' };
    }
    confirmedResearchButtons.add(planStart.btn);
    planStart.btn.click();
    return { ok: true, confirmed: true, label: planStart.label || 'Start research' };
  };

  const detectResearchRunning = (latest, _opts, findDeep = queryAllDeep) => {
    if (!latest) return { running: false, phase: '', title: '', sourcesCount: undefined, steps: [] };
    const turn = latest.closest?.('model-response') || latest;
    const progress = findDeep(turn, 'immersive-entry-chip gem-processing-card.processing, gem-processing-card.processing')[0];
    if (progress) {
      const step = progress.querySelector('.current-step')?.textContent?.trim() || '';
      const title = progress.querySelector('.card-title')?.textContent?.trim() || '';
      const pText = (progress.innerText || '').slice(0, 1000);
      const steps = [...progress.querySelectorAll('.step-item, li, .current-step')]
        .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 10);
      return { running: true, phase: step || '深度研究进行中…', title, sourcesCount: parseSourcesCount(pText), steps };
    }
    const skip = 'nav, aside, header, form, [role="navigation"]';
    const progressEl = findDeep(turn, '[role="progressbar"]').find(isVisible);
    if (progressEl) {
      const container = progressEl.closest?.('article, section, [class*="research" i], [class*="card" i]') || turn;
      return {
        running: true,
        phase: '深度研究进行中，正在检索与整理报告…',
        title: '',
        sourcesCount: parseSourcesCount((container?.innerText || '').slice(0, 1200)),
        steps: [],
      };
    }
    for (const btn of findDeep(turn, 'button, [role="button"]')) {
      if (!isVisible(btn) || btn.disabled || btn.closest?.(skip)) continue;
      const txt = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
      if (RESEARCH_CANCEL_BTN_RE.test(txt)) {
        const container = btn.closest?.('article, section, [class*="research"], [data-testid*="research"], div') || btn.parentElement;
        const cText = (container?.innerText || '').slice(0, 1000);
        if (/deep\s*research|深度研究|research|searching|sources|worked\s+for|研究/i.test(cText)) {
          return {
            running: true,
            phase: '深度研究进行中，正在检索资料与生成报告…',
            title: '',
            sourcesCount: parseSourcesCount(cText),
            steps: [],
          };
        }
      }
    }
    const snippet = (latest.innerText || '').slice(0, 1200);
    const hasRunningProgress = RESEARCH_RUNNING_TEXT_RE.test(snippet);
    const isLaunchStub = snippet.length < 700 && RESEARCH_STUB_TEXT_RE.test(snippet);
    if (hasRunningProgress || isLaunchStub) {
      const hasFinishedActions = Boolean(
        latest.querySelector('button[aria-label*="Copy" i], button[aria-label*="复制"], button[data-testid="copy-turn-action-button"]')
      );
      const isShortStub = snippet.length < 700 && (/deep\s*research|深度研究/i.test(snippet) || isLaunchStub);
      if (!hasFinishedActions || isShortStub) {
        return {
          running: true,
          phase: isLaunchStub ? '深度研究已启动，正在等待研究面板与完整报告…' : '深度研究进行中…',
          title: '',
          sourcesCount: parseSourcesCount(snippet),
          steps: [],
        };
      }
    }
    return { running: false, phase: '', title: '', sourcesCount: undefined, steps: [] };
  };

  const openedResearchCards = new WeakSet();
  const openCompletedResearchReport = (card) => {
    const opener = card?.querySelector('.open-button button') || card;
    if (!opener || !isVisible(opener) || openedResearchCards.has(opener)) return;
    openedResearchCards.add(opener);
    opener.click();
  };

  const extractDeepResearchReport = (readNode, latest, findDeep = queryAllDeep) => {
    const owner = latest?.closest?.('model-response');
    const title = owner?.querySelector('immersive-entry-chip .card-title')?.textContent?.trim() || '';
    for (const panel of findDeep(document, 'deep-research-immersive-panel')) {
      const content = panel.querySelector('.markdown') || panel.querySelector('message-content');
      if (!content || !isVisible(content)) continue;
      const panelTitle = panel.querySelector('h2.title-text')?.textContent?.trim() || '';
      if (panelTitle && owner && title && panelTitle !== title) continue;
      const body = readNode(content).trim();
      if (!body) continue;
      const sources = new Map();
      for (const link of panel.querySelectorAll('.used-sources a[href]')) {
        if (!/^https?:\/\//i.test(link.href)) continue;
        const label = link.querySelector('.sub-title')?.textContent?.trim() || link.hostname;
        sources.set(link.href, label.replace(/[\\[\]]/g, '\\$&'));
      }
      const heading = document.documentElement.lang.startsWith('zh') ? '报告中使用的来源' : 'Sources used in this report';
      const links = [...sources].map(([url, label]) => `- [${label}](<${url}>)`);
      const text = links.length ? `${body}\n\n### ${heading}\n\n${links.join('\n')}` : body;
      return { text, title: panelTitle || title, sourcesCount: sources.size || parseSourcesCount(body) };
    }
    const reportSelectors = [
      '[data-testid*="deep-research-report" i]',
      '[data-testid*="research-report" i]',
      'extended-response-panel .markdown',
      '[class*="deep-research-report" i]',
    ];
    let best = '',
      bestTitle = title,
      bestSources;
    for (const sel of reportSelectors) {
      try {
        for (const el of findDeep(document, sel)) {
          if (!isVisible(el)) continue;
          const elOwner = el.closest?.('model-response, [data-turn="assistant"], [data-message-author-role="assistant"]');
          if (elOwner && latest && elOwner !== latest && !elOwner.contains(latest) && !latest.contains(elOwner)) continue;
          const md = readNode(el);
          if (md && md.length > best.length) {
            best = md;
            bestTitle = el.querySelector('h1, h2')?.textContent?.trim() || bestTitle;
            bestSources = el.querySelectorAll('a[href^="http"]').length || parseSourcesCount(md);
          }
        }
      } catch {}
    }
    for (const frame of findDeep(
      document,
      'deep-research-immersive-panel iframe, [data-testid*="deep-research-report" i] iframe, extended-response-panel iframe'
    )) {
      if (!isVisible(frame)) continue;
      const elOwner = frame.closest?.('model-response, [data-turn="assistant"], [data-message-author-role="assistant"]');
      if (elOwner && latest && elOwner !== latest && !latest.contains(elOwner) && !elOwner.contains(latest)) continue;
      try {
        const body = frame.contentDocument?.querySelector('.markdown, .prose, article, main');
        if (body) {
          const text = domToMarkdown(body);
          if (text.length > best.length) {
            best = text;
            bestTitle = body.querySelector('h1, h2')?.textContent?.trim() || bestTitle;
            bestSources = body.querySelectorAll('a[href^="http"]').length || parseSourcesCount(text);
          }
        }
      } catch {}
    }
    return best ? { text: best, title: bestTitle, sourcesCount: bestSources } : null;
  };

  ns.research = {
    confirmedResearchButtons,
    planId,
    RESEARCH_CANCEL_BTN_RE,
    RESEARCH_STUB_TEXT_RE,
    preparingPlan,
    preparingImage,
    extractQuestionsFromText,
    extractPlanMeta,
    findResearchPlanStartButton,
    confirmResearch,
    detectResearchRunning,
    openCompletedResearchReport,
    extractDeepResearchReport,
  };

  // --- Turn Normalization, Sidebar Click & History Extraction ---
  const grokReplyBody = (turn) => turn?.querySelector('[data-response-markdown="true"]') || turn;
  const grokUserText = (turn) => {
    const bubble = turn.matches('[data-bubble-text]') ? turn : turn.querySelector('[data-bubble-text]');
    if (bubble) return (bubble.innerText || bubble.textContent || '').trim();
    const text = (turn.innerText || turn.textContent || '').trim();
    const author = turn.querySelector('h2[data-no-copy="true"]')?.textContent?.trim();
    return author && text.startsWith(author) ? text.slice(author.length).trimStart() : text;
  };
  const chatGptUserText = (turn) => {
    const selector =
      '[data-prompt-link-href="chatgpt-system-hint://picture_v2"],[data-prompt-link-href="app://connector_openai_deep_research"]';
    if (!turn.querySelector(selector)) return (turn.innerText || turn.textContent || '').trim();
    const copy = turn.cloneNode(true);
    copy.querySelectorAll(selector).forEach((chip) => chip.remove());
    copy.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    copy.querySelectorAll('p').forEach((p) => p.append('\n'));
    return (copy.textContent || '').trim();
  };
  const chatGptReplyGalleries = (reply) => {
    const turn = reply?.closest('[data-virtualized-turn]');
    return [...(turn?.querySelectorAll('[data-response-body] [data-testid="generated-image-gallery"]') || [])].filter(
      (gallery) => !reply.contains(gallery) && isVisible(gallery)
    );
  };
  const grokDocumentMarker = /<grok:render\b[^>]*\b(?:card_type="rendered_file_card"|type="render_file")[^>]*>(?:\s*<\/grok:render>)?/gi;
  const hasGrokDocumentMarker = (body) => /<grok:render\b[^>]*\b(?:card_type="rendered_file_card"|type="render_file")/i.test(body);
  const hasGrokAttachmentCard = (turn) =>
    Boolean(turn?.querySelector('[data-attachment][data-variant="file"], [data-artifact-card="docs"]'));
  const grokDocumentNames = (turn) => {
    const names = new Set();
    for (const control of turn?.querySelectorAll('button[aria-label]') || []) {
      const match = /^(?:(?:Open|Hide)\s+|(?:打开|隐藏)\s*)(.{1,160}\.(?:docx|xlsx|pptx|pdf))$/i.exec(
        control.getAttribute('aria-label') || ''
      );
      if (match) names.add(match[1].trim().replace(/[\\[\]\r\n]/g, ' '));
    }
    return [...names];
  };
  const addGrokDocumentReferences = (turn, body) => {
    if (!turn?.matches('[data-testid="assistant-message"]')) return body;
    const thread = new URL(location.href);
    if (!/^\/c\/[^/]+\/?$/.test(thread.pathname)) return body;
    thread.search = '';
    thread.hash = '';
    const names = grokDocumentNames(turn);
    const hasMarker = hasGrokDocumentMarker(body) || hasGrokAttachmentCard(turn);
    if (!names.length && !hasMarker) return body;
    const isZh = document.documentElement.lang.startsWith('zh');
    const label = isZh ? '在 Grok 中打开' : 'Open in Grok';
    const links = names.length
      ? names.map((name) => `- ${name} · [${label}](<${thread.href}>)`)
      : [`- [${isZh ? '在 Grok 中查看文档' : 'View the document in Grok'}](<${thread.href}>)`];
    return [body.replace(grokDocumentMarker, '').trim(), ...links].filter(Boolean).join('\n\n');
  };

  const clickConversation = ({ adapter, title, exact = false }) => {
    const needle = String(title || '').trim().toLowerCase();
    const matchingTargets = new Set();
    for (const sel of adapter.conversationSelectors || []) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          let txt = (el.getAttribute('title') || el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          let clickTarget = el;
          if (adapter.id === 'gemini') {
            const aria = el.getAttribute('aria-label') || '';
            const m = aria.match(/^[“"](.+)[”"]的更多选项$/) || aria.match(/^More options for (.+)$/i);
            if (m?.[1]) {
              txt = m[1].trim();
              const row = el.closest('[data-test-id="conversation"], .conversation-items-container, li, div');
              clickTarget = row?.querySelector('a, [role="button"], .conversation-title') || row || el;
            }
          }
          if (adapter.id === 'grok') {
            const aria = el.getAttribute('aria-label') || '';
            const m = aria.match(/^Actions for (.+)$/i);
            if (m?.[1]) {
              txt = m[1].trim();
              let cur = el.parentElement;
              for (let d = 0; d < 5 && cur; d++, cur = cur.parentElement) {
                const link = cur.tagName === 'A' ? cur : cur.querySelector('a[href*="/c/"], a[href*="/chat/"], [role="link"]');
                if (link) { clickTarget = link; break; }
                const sib = Array.from(cur.children).find(
                  (c) => c !== el && !c.contains(el) && (c.innerText || '').trim().toLowerCase().includes(txt.toLowerCase())
                );
                if (sib) { clickTarget = sib; break; }
              }
            }
          }
          if (adapter.id === 'qwen') clickTarget = el.closest('.cursor-pointer, [class*="cursor-pointer"]') || el;
          if (adapter.id === 'claude_code') clickTarget = el.closest('button.chat-item') || el;
          if (exact) {
            if (txt.toLowerCase() === needle && isVisible(clickTarget)) matchingTargets.add(clickTarget);
          } else if (txt && (txt.toLowerCase() === needle || txt.toLowerCase().includes(needle))) {
            realisticClick(clickTarget);
            return { clicked: true };
          }
        }
      } catch {}
    }
    if (exact && matchingTargets.size > 0) {
      if (matchingTargets.size !== 1) return { clicked: false };
      realisticClick(matchingTargets.values().next().value);
      return { clicked: true };
    }
    for (const el of document.querySelectorAll('nav a, aside a, nav li, aside li, [role="navigation"] a, [role="navigation"] button, [role="navigation"] div')) {
      const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t && t.length <= 120 && t.toLowerCase() === needle) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.left < 420) {
          if (exact) { matchingTargets.add(el.closest('a[href], button, [role="link"], [role="button"]') || el); continue; }
          realisticClick(el);
          return { clicked: true };
        }
      }
    }
    if (matchingTargets.size === 1) {
      realisticClick(matchingTargets.values().next().value);
      return { clicked: true };
    }
    return { clicked: false };
  };

  const extractHistory = async (adapter, expectLatestImage = false) => {
    const found = [];
    const collect = (selectors, role) => {
      for (const sel of selectors || []) {
        try {
          const list = Array.from(document.querySelectorAll(sel));
          if (list.length > 0) {
            for (const el of list) {
              const queryLines =
                adapter.id === 'gemini' && role === 'user' && el.querySelector('.screen-reader-user-query-label')
                  ? [...el.querySelectorAll('.query-text-line')].map((line) => line.textContent.trim()).join('\n').trim()
                  : '';
              const body = adapter.id === 'grok' && role === 'assistant' ? grokReplyBody(el) : el;
              let text =
                role === 'assistant'
                  ? domToMarkdown(body)
                  : adapter.id === 'grok'
                    ? grokUserText(el)
                    : adapter.id === 'chatgpt'
                      ? chatGptUserText(el)
                      : queryLines || (el.innerText || el.textContent || '').trim();
              if (role === 'assistant' && adapter.id === 'grok') text = addGrokDocumentReferences(el, text);
              if (text) found.push({ el, role, text });
            }
            return true;
          }
        } catch {}
      }
      return false;
    };

    const gotUsers = collect(adapter.userMessageSelectors, 'user');
    const gotAssistants = collect(adapter.responseSelectors, 'assistant');

    if (!gotAssistants && (adapter.assistantHeadingPatterns || []).length > 0) {
      const userHeadingRe = /(你说：|你说:|You said:)/i;
      const chromeOnlyRe = /^(?:ChatGPT\s*(?:said|说)[：:]?|Gemini\s*(?:said|说)[：:]?)$/i;
      for (const h of document.querySelectorAll('h1,h2,h3,h4,h5,h6,[class*="sr-only"],[role="heading"]')) {
        if (h.parentElement?.closest('h1,h2,h3,h4,h5,h6,[role="heading"]')) continue;
        const txt = (h.textContent || '').trim();
        if (!txt || txt.length > 40) continue;
        const isAssistant = adapter.assistantHeadingPatterns.some((p) => txt.toLowerCase().startsWith(p.toLowerCase()));
        const isUser = !gotUsers && userHeadingRe.test(txt);
        if (!isAssistant && !isUser) continue;
        let best = h.closest('article, section, [data-turn], [data-testid*="conversation-turn"]');
        if (!best || (best.textContent || '').trim().length <= txt.length + 1) {
          let cur = h.parentElement;
          for (let d = 0; d < 7 && cur && cur !== document.body; d++, cur = cur.parentElement) {
            const ct = (cur.innerText || '').trim();
            if (isAssistant && userHeadingRe.test(ct)) break;
            best = cur;
            if (ct.length > txt.length + 2) break;
          }
        }
        if (best && (best.textContent || '').trim().length <= txt.length + 1) {
          const sib = best.nextElementSibling || h.nextElementSibling;
          if (sib && !userHeadingRe.test(sib.textContent || '') && (sib.textContent || '').trim().length > 0) best = sib;
        }
        if (best) {
          const inner = isAssistant
            ? best.querySelector('[data-response-body], [data-markdown-copy="contents"], .markdown, .prose, [class*="markdown"], [class*="prose"]') || best
            : best;
          const text = isAssistant ? domToMarkdown(inner) : (best.innerText || '').trim();
          if (text && (!isAssistant || !chromeOnlyRe.test(text.trim()))) {
            found.push({ el: inner, role: isAssistant ? 'assistant' : 'user', text });
          }
        }
      }
    }

    found.sort((a, b) => {
      if (a.el === b.el) return 0;
      const pos = a.el.compareDocumentPosition(b.el);
      return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : pos & Node.DOCUMENT_POSITION_PRECEDING ? 1 : 0;
    });

    const deduped = [];
    for (const item of found) {
      const prev = deduped[deduped.length - 1];
      if (prev && (prev.el.contains(item.el) || item.el.contains(prev.el))) continue;
      deduped.push(item);
    }

    if (adapter.id === 'grok') {
      const replies = deduped.filter((item) => item.role === 'assistant' && item.el.matches('[data-testid="assistant-message"]'));
      const pending = replies.filter((item) => hasGrokAttachmentCard(item.el) || hasGrokDocumentMarker(item.text));
      if (pending.some((item) => !grokDocumentNames(item.el).length)) {
        await waitForCondition(() => pending.every((item) => grokDocumentNames(item.el).length > 0), 4000);
      } else if (replies.length && !replies.some((item) => grokDocumentNames(item.el).length)) {
        await waitForCondition(() => replies.some((item) => grokDocumentNames(item.el).length > 0), 1400);
      }
      const mounted = [...document.querySelectorAll('[data-testid="assistant-message"]')];
      if (mounted.length === replies.length) {
        replies.forEach((item, i) => {
          const turn = mounted[i];
          if (turn.getAttribute('aria-labelledby') === item.el.getAttribute('aria-labelledby')) {
            item.text = addGrokDocumentReferences(turn, domToMarkdown(grokReplyBody(turn))) || item.text;
          }
        });
      }
      for (const item of deduped) if (item.role === 'user' && item.el.isConnected) item.text = grokUserText(item.el);
    }
    if (adapter.id === 'chatgpt') {
      const answers = deduped.filter((item) => item.role === 'assistant');
      await Promise.all(
        answers.map(async (item) => {
          const requested = item.el.closest('[data-virtualized-turn]')?.querySelector('[data-prompt-link-href="chatgpt-system-hint://picture_v2"]');
          const hydrated = () => {
            const galleries = chatGptReplyGalleries(item.el);
            return galleries.some((g) => [...g.querySelectorAll('img')].some((img) => img.naturalWidth > 1)) ? galleries : null;
          };
          const galleries = requested || (expectLatestImage && item === answers.at(-1))
            ? await waitForCondition(hydrated, 5500)
            : chatGptReplyGalleries(item.el);
          for (const gallery of galleries || []) {
            await globalThis.aexusRelayPrepareMedia?.(gallery);
            const markdown = domToMarkdown(gallery);
            if (markdown.includes('![') && !item.text.includes(markdown)) {
              item.text = [item.text, markdown].filter(Boolean).join('\n\n');
            }
          }
        })
      );
    }
    const lastTurn = [...document.querySelectorAll('model-response')].at(-1);
    const card = lastTurn?.querySelector('immersive-entry-chip gem-processing-card.completed');
    if (adapter.id === 'gemini' && card) {
      const panelForCard = () =>
        [...document.querySelectorAll('deep-research-immersive-panel')].find(
          (panel) =>
            panel.querySelector('h2.title-text')?.textContent?.trim() === card.querySelector('.card-title')?.textContent?.trim() &&
            panel.querySelector('.markdown h1, .markdown h2')
        );
      if (!panelForCard()) openCompletedResearchReport(card);
      if (await waitForCondition(panelForCard, 4000)) {
        await waitForCondition(() => panelForCard()?.querySelector('.used-sources a[href]'), 3500);
      }
    }
    const deepReport = extractDeepResearchReport(domToMarkdown, lastTurn)?.text || '';
    const messages = deduped.map(({ role, text }) => ({
      role,
      text: role === 'user' ? text.replace(/^(?:你说[：:\s]*|You said[：:\s]*|You(?:\n+|\s+|(?=[\u4e00-\u9fa5])))/i, '').trim() : text,
    }));
    if (deepReport) {
      const lastAssistantIdx = [...messages].reverse().findIndex((m) => m.role === 'assistant');
      if (lastAssistantIdx < 0) messages.push({ role: 'assistant', text: deepReport });
      else {
        const idx = messages.length - 1 - lastAssistantIdx;
        if (card || deepReport.length > messages[idx].text.length + 120) messages[idx] = { role: 'assistant', text: deepReport };
      }
    }
    return messages;
  };

  ns.history = {
    grokReplyBody,
    grokUserText,
    chatGptUserText,
    chatGptReplyGalleries,
    hasGrokDocumentMarker,
    hasGrokAttachmentCard,
    grokDocumentNames,
    addGrokDocumentReferences,
    clickConversation,
    extractHistory,
  };
})();
