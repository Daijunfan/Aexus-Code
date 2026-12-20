/**
 * Aexus Bot Chats Relay — Model, Reasoning Effort & Overlay Menu Picker Engine.
 */

(() => {
  const embedded = globalThis.__AEXUS_EMBEDDED_CHATS__ === true;
  const implementation = embedded ? 'desktop' : chrome.runtime?.getManifest?.()?.version || 'ext';
  let ns = globalThis.__aexusContent;
  if (!ns || Object.isFrozen(ns)) {
    if (ns?.implementation === implementation && ns?.picker) return;
    ns = globalThis.__aexusContent = { ...(ns || {}), implementation };
  }

  const dom = ns.dom || {};
  const sleep = dom.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const isVisible = dom.isVisible || ((el) => Boolean(el && el.getBoundingClientRect?.().width > 0));
  const waitForCondition = dom.waitForCondition || ((check) => Promise.resolve(check() || null));
  const realisticClick = dom.realisticClick || ((el) => el?.click?.());
  const pressEscape = dom.pressEscape || (() => {});
  const findFirstVisible = dom.findFirstVisible || (() => null);

  const BAD_MODEL_RE =
    /^(聊天操作|Chat actions|More options|更多操作|打开个人资料菜单|设置|Settings|New chat|新对话|Model selector|模型选择器|Select ChatGPT model|Select model|选择 ChatGPT 模型|Switch model|切换模型|Choose model|选择模型|Open mode picker|打开模式选择器|Plugins|插件|Share|分享|Temporary chat|临时聊天|临时对话)$/i;
  const DECORATIVE_SEL =
    'svg, mat-icon, .mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded, .google-symbols, kbd, [aria-hidden="true"], [role="img"], style, script';
  const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'BR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'HEADER', 'FOOTER']);
  const MATERIAL_ICON_RE =
    /^(spark|sparkles|bolt|info|star|check|verified|new|preview|experimental|tune|close|mic|send|search|settings|notifications|key|draw|image|biotech|science|palette|movie|school|edit|code|psychology|lightbulb|explore|public|language|upload|attach|folder|description|article|book|menu|add|apps|extension|widgets|auto|travel|[a-z]+_[a-z0-9_]+)$/;

  const REASONING_EFFORT_NOISE_RE =
    /^(?:instant|pro|extra\s+high|very\s+high|high|medium|low|light|standard|extended|minimal|max|fast\s+thinking|deep\s+thinking|standard\s+thinking|extended\s+thinking|thinking\s+time|reasoning\s+effort|thinking\s+effort|thinking\s+level|思考强度|思考时间|思考等级|思考程度|思考级别|推理强度|标准|轻度|极高|最高|高|中|低|即时|专业)$/i;
  const EFFORT_OPTION_RE =
    /^(?:instant|pro|extra\s+high|very\s+high|high|medium|low|light|standard|extended|minimal|max|off|none|fast\s+thinking|deep\s+thinking|standard\s+thinking|extended\s+thinking|标准|轻度|极高|最高|高|中|低|深度思考|快速思考|扩展思考|即时|专业|关闭)$/i;
  const EFFORT_SUBMENU_RE =
    /^(?:thinking\s*time|reasoning\s*effort|thinking\s*effort|thinking\s*level|thinking\s*budget|effort|思考强度|思考时间|思考等级|思考程度|思考级别|推理强度)$/i;
  const MODEL_SUBMENU_RE = /^(?:more\s+models|legacy\s+models|other\s+models|更多模型|旧版模型)$/i;
  const MODEL_IDENT_RE =
    /^(?:(?:Gemini|GPT|ChatGPT|Claude|Grok|Qwen|DeepSeek|Doubao|Kimi|Sonar|Llama|Mistral|o[1-9])\b|\d+(?:\.\d+)?\s+[A-Z][A-Za-z0-9.\-]*)/i;
  const OVERLAY_CONTAINER_SEL =
    '.cdk-overlay-container, .cdk-overlay-pane, [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], [data-base-ui-portal], [data-floating-ui-portal], .ant-popover, .ant-dropdown, [class*="popover"], [class*="popup"], [class*="dropdown-menu"], toolbox-drawer';
  const NOISE_OPTION_RE =
    /^(关闭|取消|Close|Cancel|思考等级|Model|选择模型|Models|置顶|重命名|分享|删除|归档|锁定|移至项目|Bots|New Bot|Projects|Chats|Show more|Library|All|Featured|Gemini|Live|Images|Video|Audio|Music|Agents|Gemma|star|content_copy|info|立即参与|立即体验|立即下载体验|下载电脑端|API 服务|升级订阅|Start Voice|Use voice mode|Dictate|Send prompt|Send message|Stop streaming|Stop generating|语音模式|开始语音|听写|发送|切换到第\s*\d+\s*个|切换.*轮播|上一[页张个]|下一[页张个]|Slide\s+\d+|\d+)$/i;
  const MODEL_ONLY_NOISE_RE = /^(search|more|更多)$/i;
  const MENU_OPTION_SELECTORS = [
    '[role="menu"] [role="menuitem"]', '[role="menu"] [role="menuitemradio"]', '[role="menu"] [role="menuitemcheckbox"]', '[role="menu"] button',
    '[role="listbox"] [role="option"]', '[role="listbox"] button',
    '[data-radix-popper-content-wrapper] [role="menuitem"]', '[data-radix-popper-content-wrapper] [role="menuitemradio"]',
    '[data-radix-popper-content-wrapper] [role="menuitemcheckbox"]', '[data-radix-popper-content-wrapper] [role="option"]', '[data-radix-popper-content-wrapper] button',
    '.cdk-overlay-container [role="menuitem"]', '.cdk-overlay-container [role="menuitemradio"]', '.cdk-overlay-container [role="menuitemcheckbox"]',
    '.cdk-overlay-container button.mat-mdc-menu-item', '.cdk-overlay-container .bard-mode-list-button',
    '[data-base-ui-portal] [role="menuitem"]', '[data-base-ui-portal] [role="menuitemradio"]', '[data-base-ui-portal] [role="menuitemcheckbox"]',
    '[data-base-ui-portal] [role="option"]', '[data-base-ui-portal] button',
    '[role="menuitem"]', '[role="menuitemradio"]', '[role="menuitemcheckbox"]', '[role="option"]',
  ];

  const extractVisibleTextLines = (el) => {
    if (!el) return [];
    const parts = [];
    const walk = (node, parentDir = '') => {
      if (!node) return;
      if (node.nodeType === 3) { parts.push(node.nodeValue || ''); return; }
      if (node.nodeType !== 1) return;
      if (node !== el) {
        if (node.matches?.(DECORATIVE_SEL)) return;
        try {
          const st = window.getComputedStyle(node);
          if (st.display === 'none' || st.visibility === 'hidden') return;
        } catch {}
      }
      if (node.tagName === 'BR') { parts.push('\n'); return; }
      let display = '', flexDir = '';
      try {
        const st = window.getComputedStyle(node);
        display = st.display || '';
        flexDir = st.flexDirection || '';
      } catch {}
      const isFlex = display === 'flex' || display === 'inline-flex';
      const isBreak =
        node !== el &&
        (BLOCK_TAGS.has(node.tagName) ||
          display === 'block' || display === 'flex' || display === 'grid' ||
          display === 'list-item' || display === 'table-row' || parentDir === 'column');
      if (isBreak) parts.push('\n');
      else if (node !== el && parentDir === 'row' && parts.length > 0 && !/\s$/.test(parts[parts.length - 1])) parts.push(' ');
      const nextDir = isFlex ? (flexDir.startsWith('column') ? 'column' : 'row') : display === 'grid' ? 'row' : '';
      for (const child of node.childNodes) walk(child, nextDir);
      if (isBreak) parts.push('\n');
    };
    walk(el);
    const lines = parts.join('').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l && !MATERIAL_ICON_RE.test(l) && !/^[✓✔]$/.test(l));
    if (lines.length) return lines;
    return (el.innerText || el.textContent || '').trim().split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l && !MATERIAL_ICON_RE.test(l));
  };

  const isOptionElSelected = (el) => {
    if (!el) return false;
    const ariaChecked = el.getAttribute('aria-checked');
    const ariaSelected = el.getAttribute('aria-selected');
    const dataState = el.getAttribute('data-state');
    if (
      ariaChecked === 'true' || ariaSelected === 'true' ||
      el.getAttribute('data-selected') === 'true' || el.getAttribute('data-active') === 'true' ||
      el.getAttribute('data-checked') === 'true' || el.getAttribute('aria-current') === 'true' || dataState === 'checked'
    ) return true;
    if (ariaChecked === 'false' || ariaSelected === 'false' || dataState === 'unchecked') return false;
    if (/\b(is-selected|selected|checked|mdc-list-item--selected|mat-mdc-option-active)\b/i.test(String(el.className || ''))) return true;
    for (const ic of el.querySelectorAll('input:checked, svg[class*="check"], [data-icon="check"], [data-testid*="check"], [data-test-id*="check"], [data-test-id*="selected"], [aria-label*="selected" i], [aria-label*="checked" i], mat-icon[fonticon*="check" i], mat-icon[data-mat-icon-name*="check" i]')) {
      if (ic.tagName === 'INPUT' || isVisible(ic)) return true;
    }
    for (const ic of el.querySelectorAll('mat-icon, .mat-icon, [class*="material-icon"], [class*="material-symbols"], [class*="google-symbols"]')) {
      if (isVisible(ic) && /^(check|check_circle|check_circle_outline|done|radio_button_checked)$/i.test((ic.textContent || '').trim())) return true;
    }
    return false;
  };

  const extractEffortLabel = (el) => {
    if (!el) return '';
    for (const line of extractVisibleTextLines(el)) if (EFFORT_OPTION_RE.test(line)) return line;
    const aria = (el.getAttribute('aria-label') || '').trim();
    const m = aria.match(/(?:thinking\s*(?:time|effort|level)|reasoning\s*effort|effort|思考强度|思考时间|思考等级|思考程度|思考级别)[:：\s]+([A-Za-z\u4e00-\u9fa5\s]+)$/i);
    return m?.[1] && EFFORT_OPTION_RE.test(m[1].trim()) ? m[1].trim() : '';
  };

  const extractModelLabel = (el) => {
    if (!el) return '';
    const aria = (el.getAttribute('aria-label') || '').trim();
    const firstLine = extractVisibleTextLines(el)[0] || '';
    const valid = (v) => Boolean(v && !BAD_MODEL_RE.test(v) && !REASONING_EFFORT_NOISE_RE.test(v));
    const cnQuote = aria.match(/[“"「]([^”"」]+)[”"」]/);
    if (cnQuote?.[1] && valid(cnQuote[1].trim())) return cnQuote[1].trim();
    const curIs = aria.match(/current\s+model\s+is\s+(.+?)(?:[.,;]|$)/i);
    if (curIs?.[1] && valid(curIs[1].trim())) return curIs[1].trim();
    const colon = aria.match(/(?:Model|模式|模型)[:：]\s*(.+)$/i);
    if (colon?.[1] && valid(colon[1].trim())) return colon[1].trim();
    if (firstLine && firstLine.length <= 42 && valid(firstLine)) return firstLine;
    if (aria && aria.length <= 42 && valid(aria)) return aria;
    return '';
  };

  const findTrigger = (selectors = [], textRegex = '', adapter = null) => {
    for (const sel of selectors) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true') return el;
        }
      } catch {}
    }
    if (textRegex) {
      try {
        const re = new RegExp(textRegex, 'i');
        for (const el of document.querySelectorAll('header button, header [role="button"], button, [role="button"], .desktop-no-drag, [aria-haspopup], [class*="model"]')) {
          if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('nav, aside, [role="navigation"]')) continue;
          const text = (extractVisibleTextLines(el)[0] || el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
          if (text && text.length <= 42 && re.test(text)) return el;
          const aria = (el.getAttribute('aria-label') || '').trim();
          if (aria && aria.length <= 80 && /(?:model|模型)/i.test(aria) && re.test(extractModelLabel(el))) return el;
        }
      } catch {}
    }
    if (adapter?.id === 'chatgpt') {
      const chatgptHintRe = /\b(?:ChatGPT|GPT[-\s]?\d|o[1-9](?:-|\b)|Auto|Instant|Thinking|Pro|Plus|Model)\b/i;
      for (const el of document.querySelectorAll('header button[aria-haspopup], #page-header button[aria-haspopup], main button[aria-haspopup="menu"], form button[aria-haspopup="menu"], header button, #page-header button')) {
        if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        if (el.closest('nav, aside, [role="navigation"], article, [data-message-author-role]')) continue;
        const text = (extractVisibleTextLines(el)[0] || '').trim();
        const aria = (el.getAttribute('aria-label') || '').trim();
        if (BAD_MODEL_RE.test(text) || /profile|sidebar|share|temp|temporary|plugin|add files|more|menu|new chat|account|upgrade|get plus/i.test(`${text} ${aria}`)) continue;
        if ((text && text.length <= 36 && chatgptHintRe.test(text)) || /model\s*selector|switch\s*model|current\s*model/i.test(aria)) return el;
      }
    }
    return null;
  };

  const findEffortTrigger = (adapter) => {
    for (const el of document.querySelectorAll('form button[aria-haspopup], form [role="button"][aria-haspopup], form button, [class*="composer"] button[aria-haspopup], [class*="input"] button[aria-haspopup]')) {
      if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('nav, aside, [role="navigation"], article')) continue;
      if (extractEffortLabel(el)) return el;
      const aria = (el.getAttribute('aria-label') || '').trim();
      if (/thinking\s*(?:time|effort|level)|reasoning\s*effort|extended\s*thinking|effort|思考强度|思考时间|思考等级|思考程度|思考级别|扩展思考/i.test(aria)) return el;
    }
    const extraSels = adapter?.id === 'claude'
      ? ['button[aria-label*="Extended thinking" i]', 'button[aria-label*="Effort" i]', 'button[data-testid*="thinking" i]', 'button[data-testid*="effort" i]', 'fieldset button[aria-haspopup="menu"]']
      : adapter?.id === 'aistudio'
        ? ['mat-select[aria-label*="Thinking" i]', '[role="combobox"][aria-label*="Thinking" i]', 'ms-thinking-level mat-select', 'ms-thinking-budget-setting mat-select', '[class*="thinking"] mat-select', '[class*="thinking"] [role="combobox"]']
        : [];
    for (const sel of extraSels) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
          if (adapter.id !== 'claude' || /thinking|effort|思考|extended|low|medium|high|max/i.test((el.innerText || el.getAttribute('aria-label') || '').trim())) return el;
        }
      } catch {}
    }
    return findTrigger(adapter?.modelTriggerSelectors, adapter?.modelTriggerTextRegex, adapter);
  };

  const matchesModelToken = (candidate, current) => {
    const a = String(candidate || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const b = String(current || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!a || !b) return false;
    if (a === b) return true;
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return (b.length >= 2 && new RegExp(`(?:^|[\\s\\-/])${esc(b)}(?:$|[\\s\\-/])`, 'i').test(a)) ||
      (a.length >= 2 && new RegExp(`(?:^|[\\s\\-/])${esc(a)}(?:$|[\\s\\-/])`, 'i').test(b));
  };

  const normalizeModelOptionLines = (lines, currentModel = '') => {
    if (!lines.length) return { name: '', description: '' };
    if (lines.length >= 2) {
      const [first, second] = lines;
      if (!MODEL_IDENT_RE.test(first) && (MODEL_IDENT_RE.test(second) || (currentModel && matchesModelToken(second, currentModel)))) {
        return { name: second.slice(0, 60), description: [first, ...lines.slice(2)].join(' · ').slice(0, 120) };
      }
    }
    return { name: lines[0].slice(0, 60), description: lines.slice(1).join(' · ').slice(0, 120) };
  };

  const snapshotVisibleLabels = () => {
    const beforeSet = new Set();
    for (const el of document.querySelectorAll('button, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [tabindex="0"], li')) {
      if (!isVisible(el)) continue;
      const first = (extractVisibleTextLines(el)[0] || '').trim();
      if (first) beforeSet.add(first.slice(0, 60));
    }
    return beforeSet;
  };

  const snapshotVisibleElements = (extraSelectors = []) => {
    const set = new Set();
    for (const el of document.querySelectorAll('button, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [tabindex="0"], li, mat-list-item, .mat-mdc-list-item')) {
      if (isVisible(el)) set.add(el);
    }
    for (const sel of extraSelectors || []) {
      try { for (const el of document.querySelectorAll(sel)) if (isVisible(el)) set.add(el); } catch {}
    }
    return set;
  };

  const isRadixTrigger = (el) => Boolean(el && (String(el.id || '').startsWith('radix-') || (el.hasAttribute('data-state') && /^(?:closed|open)$/.test(el.getAttribute('data-state')))));

  const hasOpenOverlayMenu = () => {
    for (const el of document.querySelectorAll('[role="menu"], [role="listbox"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane button, [data-radix-popper-content-wrapper] [role="menu"], [data-base-ui-portal] [role="menu"]')) {
      if (isVisible(el)) return true;
    }
    return false;
  };

  const hasBlockingOverlay = () => {
    if (hasOpenOverlayMenu()) return true;
    for (const el of document.querySelectorAll('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane')) {
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 12 && r.height > 12) return true;
    }
    return false;
  };

  const closeTriggerMenu = async (trigger) => {
    const isStillOpen = () => Boolean((trigger && (trigger.getAttribute('aria-expanded') === 'true' || trigger.getAttribute('data-state') === 'open')) || hasBlockingOverlay());
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0 && !isStillOpen()) break;
      pressEscape();
      if (await waitForCondition(() => !isStillOpen(), 220)) break;
    }
    if (isStillOpen()) {
      const backdrop = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing');
      if (backdrop && isVisible(backdrop)) {
        realisticClick(backdrop);
        await waitForCondition(() => !isStillOpen(), 280);
      } else if (trigger && (trigger.getAttribute('aria-expanded') === 'true' || trigger.getAttribute('data-state') === 'open')) {
        realisticClick(trigger);
        await waitForCondition(() => !isStillOpen(), 280);
      }
    }
  };

  const waitForMenuOptions = async (readFn, maxMs = 600) => {
    const first = (await waitForCondition(() => { const found = readFn(); return found.length > 0 ? found : null; }, maxMs)) || [];
    if (!first.length) return [];
    await sleep(40);
    const settled = readFn();
    return settled.length >= first.length ? settled : first;
  };

  const openMenuAndRead = async (trigger, readFn, maxMs = 620, readyCheck = null) => {
    if (!trigger) return [];
    const r = trigger.getBoundingClientRect();
    const base = { bubbles: true, composed: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    const firePointerDown = () => {
      try {
        trigger.focus?.();
        trigger.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerType: 'mouse', buttons: 1 }));
        trigger.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
      } catch {}
    };
    const waitMenu = async (limitMs) => {
      if (!readyCheck) return await waitForMenuOptions(readFn, limitMs);
      await waitForCondition(() => readFn().length > 0 || Boolean(readyCheck()), limitMs);
      await sleep(35);
      return readFn();
    };
    const isTriggerOpen = () => trigger.getAttribute('aria-expanded') === 'true' || trigger.getAttribute('data-state') === 'open' || hasOpenOverlayMenu();
    if (isRadixTrigger(trigger)) {
      firePointerDown();
      let opts = await waitMenu(240);
      if (!opts.length && !isTriggerOpen()) { realisticClick(trigger); opts = await waitMenu(maxMs); }
      return opts;
    }
    realisticClick(trigger);
    let opts = await waitMenu(maxMs);
    if (!opts.length && !isTriggerOpen()) { firePointerDown(); opts = await waitMenu(280); }
    return opts;
  };

  const expandSubmenuIfPresent = async (opts, submenuRe, readFn) => {
    const sub = opts.find((o) => submenuRe.test(o.name));
    if (!sub?.el) return [];
    const existingEls = new Set(opts.map((o) => o.el));
    const existingNames = new Set(opts.map((o) => o.name.toLowerCase()));
    const readNew = () => readFn().filter((o) => !existingEls.has(o.el) && !existingNames.has(o.name.toLowerCase()));
    try {
      const r = sub.el.getBoundingClientRect();
      const common = { bubbles: true, composed: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
      sub.el.focus?.();
      sub.el.dispatchEvent(new PointerEvent('pointerover', { ...common, pointerType: 'mouse' }));
      sub.el.dispatchEvent(new PointerEvent('pointermove', { ...common, pointerType: 'mouse' }));
      sub.el.dispatchEvent(new MouseEvent('mouseenter', common));
      sub.el.dispatchEvent(new MouseEvent('mouseover', common));
      sub.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true, cancelable: true }));
    } catch {}
    let subOpts = await waitForMenuOptions(readNew, 140);
    if (!subOpts.length) { realisticClick(sub.el); subOpts = await waitForMenuOptions(readNew, 420); }
    return subOpts;
  };

  const readOpenMenuOptions = (extraSelectors = [], beforeSet = null, triggerRect = null, opts = {}) => {
    const isToolMenu = Boolean(opts?.isToolMenu), currentModel = String(opts?.currentModel || ''), beforeEls = opts?.beforeEls || null;
    const items = [], seen = new Set(), seenEls = new Set(), menuRoot = opts.menuRoot || document;
    const selectors = [...extraSelectors, ...(opts.menuRoot ? [] : MENU_OPTION_SELECTORS)];
    const collectFrom = (selList, diffOnly = false) => {
      for (const sel of selList) {
        try {
          for (const el of menuRoot.querySelectorAll(sel)) {
            if (seenEls.has(el) || !isVisible(el) || (beforeEls && beforeEls.has(el))) continue;
            if (el.closest('nav, aside, [role="navigation"], [class*="carousel"], [class*="swiper"], [class*="banner"]')) continue;
            if (!el.closest(OVERLAY_CONTAINER_SEL) && triggerRect) {
              const rect = el.getBoundingClientRect();
              if (triggerRect.left > 320 && rect.left < 280 && rect.width < 320) continue;
            }
            if (el.querySelector('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"]')) continue;
            if ((sel.includes('[tabindex]') && el.querySelector('[tabindex]')) || el.getAttribute('role') === 'menu' || el.getAttribute('role') === 'listbox') continue;
            if (!isToolMenu && (/(?:SliderKeyboardControl|ViewToggle)/i.test(String(el.className || '')) || el.querySelector('[role="slider"], input[type="range"]'))) continue;
            const raw = (el.innerText || el.textContent || '').trim(), ariaLabel = (el.getAttribute('aria-label') || '').trim();
            if ((!raw && !ariaLabel) || raw.length > 360) continue;
            const lines = extractVisibleTextLines(el);
            if (!lines.length && ariaLabel) lines.push(ariaLabel);
            if (!lines.length) continue;
            const { name, description } = isToolMenu ? { name: lines[0].slice(0, 60), description: lines.slice(1).join(' · ').slice(0, 120) } : normalizeModelOptionLines(lines, currentModel);
            if (!name) continue;
            const key = name.toLowerCase();
            if (seen.has(key) || (diffOnly && beforeSet && beforeSet.has(name)) || NOISE_OPTION_RE.test(name)) continue;
            if (!isToolMenu && (MODEL_ONLY_NOISE_RE.test(name) || REASONING_EFFORT_NOISE_RE.test(name))) continue;
            seenEls.add(el); seen.add(key);
            items.push({ id: name, name, description, ariaLabel, selected: isOptionElSelected(el), disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true', el });
          }
          if (!isToolMenu && !beforeEls && !diffOnly && items.length >= 2) break;
        } catch {}
      }
    };
    collectFrom(selectors, false);
    if (!opts.menuRoot && items.length === 0 && (beforeSet || beforeEls)) {
      collectFrom(['[role="menuitem"]', '[role="menuitemradio"]', '[role="menuitemcheckbox"]', '[role="option"]', '[data-slot*="item"]', '[tabindex="0"]', 'button', 'li'], true);
    }
    return items.slice(0, isToolMenu ? 32 : 16);
  };

  const closeModelPanel = (adapter) => {
    pressEscape();
    if (adapter?.id === 'aistudio') {
      const closeBtn = findFirstVisible(['button[aria-label="关闭面板"]', 'button[aria-label="Close panel" i]'])?.el;
      if (closeBtn) realisticClick(closeBtn);
    }
  };

  const readOptionsForModelMenu = (adapter, trigger, beforeSet, beforeEls, currentModel) => {
    const bounds = trigger.getBoundingClientRect();
    if (adapter.id !== 'grok') return readOpenMenuOptions(adapter.modelOptionSelectors || [], beforeSet, bounds, { currentModel, beforeEls });
    const root = document.getElementById(trigger.getAttribute('aria-controls') || '');
    if (!root?.matches('[role="menu"][data-open]') || root.getAttribute('aria-labelledby') !== trigger.id) return [];
    return readOpenMenuOptions(['[role="menuitemcheckbox"], [role="menuitemradio"], [role="option"]'], beforeSet, bounds, { currentModel, beforeEls, menuRoot: root });
  };

  const readEffortsFromOpenOverlay = (beforeEls = null, currentEffortHint = '') => {
    const found = [], seen = new Set();
    const addEffort = (name, opts = {}) => {
      const cleanName = String(name || '').replace(/\s+/g, ' ').trim();
      if (!cleanName || cleanName.length > 40 || /^\d+$/.test(cleanName)) return;
      const key = cleanName.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      found.push({ id: cleanName, name: cleanName, description: String(opts.description || '').slice(0, 100), selected: Boolean(opts.selected), disabled: Boolean(opts.disabled), el: opts.el || null, sliderEl: opts.sliderEl || null, stepIndex: typeof opts.stepIndex === 'number' ? opts.stepIndex : undefined });
    };
    const overlayRoots = [...document.querySelectorAll(OVERLAY_CONTAINER_SEL)].filter(isVisible);
    for (const root of overlayRoots.length ? overlayRoots : [document.body]) {
      for (const slider of [...root.querySelectorAll('[role="slider"], input[type="range"], [aria-valuetext], [data-radix-slider-thumb], [class*="SliderKeyboardControl"]')].filter(isVisible)) {
        if (beforeEls && beforeEls.has(slider)) continue;
        const container = slider.closest('[class*="Slider"], [role="group"], [role="menu"], [data-radix-popper-content-wrapper], .cdk-overlay-pane') || slider.parentElement?.parentElement || root;
        const valueText = (slider.getAttribute('aria-valuetext') || '').trim();
        const valMin = Number(slider.getAttribute('aria-valuemin') ?? slider.min ?? 0), valMax = Number(slider.getAttribute('aria-valuemax') ?? slider.max ?? 0), valNow = Number(slider.getAttribute('aria-valuenow') ?? slider.value ?? 0);
        const activeText = EFFORT_OPTION_RE.test(valueText) ? valueText : currentEffortHint;
        const uniqueStepLabels = new Map();
        for (const stepEl of container.querySelectorAll('button, [role="radio"], [role="option"], [role="menuitemradio"], [data-value], span, div')) {
          if (!isVisible(stepEl) || stepEl === slider || stepEl.contains(slider) || stepEl.children.length > 2) continue;
          const lines = extractVisibleTextLines(stepEl);
          if (lines.length === 1 && EFFORT_OPTION_RE.test(lines[0]) && !uniqueStepLabels.has(lines[0].toLowerCase())) uniqueStepLabels.set(lines[0].toLowerCase(), { label: lines[0], el: stepEl });
        }
        if (uniqueStepLabels.size >= 2) {
          [...uniqueStepLabels.values()].forEach(({ label, el: stepEl }, idx) => {
            const clickable = stepEl.closest('button, [role="radio"], [role="option"], [role="menuitemradio"]') || stepEl;
            addEffort(label, { selected: Boolean(isOptionElSelected(clickable) || (activeText && label.toLowerCase() === activeText.toLowerCase())), el: clickable, sliderEl: slider, stepIndex: idx });
          });
        } else if (Number.isFinite(valMin) && Number.isFinite(valMax) && valMax > valMin && valMax - valMin <= 8) {
          const steps = valMax - valMin + 1, ext = /light|standard|extended|heavy/i.test(activeText);
          const preset = steps === 5 && valNow === 4 && /^extra\s+high$/i.test(activeText) ? ['Minimal', 'Low', 'Medium', 'High', 'Extra High']
            : steps === 5 && ext ? ['Minimal', 'Light', 'Standard', 'Extended', 'Heavy'] : steps === 5 ? ['Low', 'Medium', 'High', 'Extra High', 'Max']
            : steps === 4 ? (ext ? ['Light', 'Standard', 'Extended', 'Heavy'] : ['Low', 'Medium', 'High', 'Extra High'])
            : steps === 3 ? (ext ? ['Light', 'Standard', 'Extended'] : ['Low', 'Medium', 'High']) : Array.from({ length: steps }, (_, i) => String(valMin + i));
          preset.forEach((lbl, idx) => { const stepVal = valMin + idx; addEffort(stepVal === valNow && activeText ? activeText : lbl, { selected: stepVal === valNow, sliderEl: slider, stepIndex: stepVal }); });
        }
      }
      for (const el of root.querySelectorAll('[role="menuitemradio"], [role="radio"], [role="menuitem"], [role="menuitemcheckbox"], [role="option"], mat-option, button')) {
        if (!isVisible(el) || (beforeEls && beforeEls.has(el)) || el.closest('nav, aside, [role="navigation"]') || el.querySelector('[role="menuitem"], [role="menuitemradio"], [role="option"], mat-option')) continue;
        const lines = extractVisibleTextLines(el);
        if (!lines.length || !EFFORT_OPTION_RE.test(lines[0])) continue;
        addEffort(lines[0], { description: lines.slice(1).join(' · '), selected: Boolean(isOptionElSelected(el) || (currentEffortHint && lines[0].toLowerCase() === currentEffortHint.toLowerCase())), disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true', el });
      }
    }
    return found;
  };

  const snapshotOverlayForEffortDebug = (beforeEls = null) => {
    const out = [];
    for (const root of [...document.querySelectorAll(OVERLAY_CONTAINER_SEL)].filter(isVisible).slice(0, 3)) {
      for (const el of root.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="radio"], [role="option"], [role="slider"], input[type="range"], button, [aria-haspopup], [aria-valuetext]')) {
        if (!isVisible(el) || (beforeEls && beforeEls.has(el))) continue;
        out.push({
          tag: el.tagName, role: el.getAttribute('role') || '', aria: (el.getAttribute('aria-label') || '').slice(0, 50),
          haspopup: el.getAttribute('aria-haspopup') || '', vtext: el.getAttribute('aria-valuetext') || '',
          vmin: el.getAttribute('aria-valuemin') || '', vmax: el.getAttribute('aria-valuemax') || '',
          vnow: el.getAttribute('aria-valuenow') || '', text: extractVisibleTextLines(el).join(' | ').slice(0, 70),
        });
        if (out.length >= 24) break;
      }
    }
    window.__aexusLastEffortDebug = out;
    return out;
  };

  const hasEffortSubmenuTrigger = (beforeEls = null) => {
    for (const r of [...document.querySelectorAll(OVERLAY_CONTAINER_SEL)].filter(isVisible)) {
      for (const el of r.querySelectorAll('[role="menuitem"], [role="menuitemradio"], button, [aria-haspopup="menu"], [aria-haspopup="listbox"], [aria-haspopup="true"]')) {
        if (!isVisible(el) || (beforeEls && beforeEls.has(el))) continue;
        if (extractVisibleTextLines(el).some((l) => EFFORT_SUBMENU_RE.test(l)) || EFFORT_SUBMENU_RE.test(el.getAttribute('aria-label') || '')) return el;
      }
    }
    return null;
  };

  const expandEffortSubmenuIfNeeded = async (initialEfforts, beforeEls, currentEffortHint) => {
    if (initialEfforts.length >= 2) return initialEfforts;
    snapshotOverlayForEffortDebug(beforeEls);
    const subTrigger = hasEffortSubmenuTrigger(beforeEls) || (initialEfforts.length === 1 ? initialEfforts[0]?.el : null);
    if (!subTrigger) return initialEfforts;
    if (subTrigger.disabled || subTrigger.getAttribute('aria-disabled') === 'true') return [];
    const beforeSubEls = snapshotVisibleElements();
    const readExpanded = () => {
      const fromSub = readEffortsFromOpenOverlay(beforeSubEls, currentEffortHint);
      if (fromSub.length >= 2) return fromSub;
      const fromAll = readEffortsFromOpenOverlay(beforeEls, currentEffortHint);
      return fromAll.length >= 2 ? fromAll : null;
    };
    try {
      const r = subTrigger.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      subTrigger.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, pointerType: 'mouse' }));
      subTrigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
      subTrigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, cancelable: false, clientX: cx, clientY: cy }));
      subTrigger.focus?.();
      subTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true, cancelable: true }));
    } catch {}
    let expanded = await waitForCondition(readExpanded, 380);
    if (!expanded || expanded.length < 2) { realisticClick(subTrigger); expanded = await waitForCondition(readExpanded, 520); }
    if (!expanded || expanded.length < 2) snapshotOverlayForEffortDebug(beforeEls);
    const list = expanded || [];
    return list.length >= initialEfforts.length ? list : initialEfforts;
  };

  const probeSliderEffortLabels = async (efforts) => {
    const slider = efforts.find((e) => e.sliderEl && typeof e.stepIndex === 'number')?.sliderEl;
    if (!slider || efforts.length < 2) return efforts;
    const origVal = Number(slider.getAttribute('aria-valuenow') ?? slider.value ?? NaN);
    if (!Number.isFinite(origVal)) return efforts;
    const isVertical = slider.getAttribute('aria-orientation') === 'vertical';
    const sliderBox = slider.closest('[class*="Slider"], [role="group"]') || slider.parentElement;
    const readActiveLabel = () => {
      const vt = (slider.getAttribute('aria-valuetext') || '').trim();
      if (vt && vt.length <= 36 && !/^\d+$/.test(vt)) return vt;
      if (sliderBox) {
        for (const el of sliderBox.querySelectorAll('[aria-label*="effort" i], [aria-label*="thinking" i], span, div')) {
          if (!isVisible(el) || el.children.length > 1) continue;
          const lines = extractVisibleTextLines(el);
          if (lines.length === 1 && EFFORT_OPTION_RE.test(lines[0])) return lines[0];
        }
      }
      return '';
    };
    const moveTo = async (targetVal) => {
      slider.focus?.();
      for (let guard = 0; guard < 12; guard++) {
        const cur = Number(slider.getAttribute('aria-valuenow') ?? slider.value ?? NaN);
        if (!Number.isFinite(cur) || cur === targetVal) return true;
        const prevVt = (slider.getAttribute('aria-valuetext') || '').trim();
        const key = targetVal > cur ? (isVertical ? 'ArrowUp' : 'ArrowRight') : (isVertical ? 'ArrowDown' : 'ArrowLeft');
        slider.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
        slider.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, bubbles: true, cancelable: true }));
        const moved = await waitForCondition(() => {
          const nextCur = Number(slider.getAttribute('aria-valuenow') ?? slider.value ?? NaN);
          const nextVt = (slider.getAttribute('aria-valuetext') || '').trim();
          return nextCur !== cur || (nextVt && nextVt !== prevVt);
        }, 140);
        if (!moved) return false;
      }
      await sleep(30);
      return true;
    };
    const probed = [];
    for (const item of efforts) {
      if (!(await moveTo(item.stepIndex))) { await moveTo(origVal); return efforts; }
      const liveLabel = readActiveLabel();
      const name = liveLabel && !/^\d+$/.test(liveLabel) ? liveLabel : item.name;
      probed.push({ ...item, id: name, name, selected: item.stepIndex === origVal });
    }
    await moveTo(origVal);
    const seen = new Set();
    const clean = probed.filter((p) => { const k = p.name.toLowerCase(); if (!k || /^\d+$/.test(k) || seen.has(k)) return false; seen.add(k); return true; });
    return clean.length >= 2 ? clean : efforts;
  };

  const readModels = async (adapter) => {
    if (adapter.id === 'claude_code' && document.querySelectorAll('#model-menu [role="option"]').length === 0) {
      await waitForCondition(() => document.querySelectorAll('#model-menu [role="option"]').length > 0, 2000);
    }
    let trig = findTrigger(adapter.modelTriggerSelectors, adapter.modelTriggerTextRegex, adapter);
    if (!trig && (adapter.modelTriggerSelectors?.length || adapter.modelTriggerTextRegex)) {
      trig = await waitForCondition(() => findTrigger(adapter.modelTriggerSelectors, adapter.modelTriggerTextRegex, adapter), adapter.id === 'gemini' ? 6500 : 1000);
    }
    if (!trig) return [];
    const currentModel = extractModelLabel(trig);
    const currentEffortHint = extractEffortLabel(trig);
    let scrapedEfforts = [];
    const scrapeOnce = async () => {
      if (hasBlockingOverlay()) await closeTriggerMenu(null);
      const beforeSet = snapshotVisibleLabels();
      const beforeEls = snapshotVisibleElements(adapter.modelOptionSelectors || []);
      const readOpts = () => readOptionsForModelMenu(adapter, trig, beforeSet, beforeEls, currentModel);
      let opts = await openMenuAndRead(trig, readOpts, 640);
      if (adapter.id === 'gemini' && !hasEffortSubmenuTrigger(beforeEls)) await waitForCondition(() => Boolean(hasEffortSubmenuTrigger(beforeEls)), 220);
      scrapedEfforts = readEffortsFromOpenOverlay(beforeEls, currentEffortHint);
      if (scrapedEfforts.length <= 1) scrapedEfforts = await expandEffortSubmenuIfNeeded(scrapedEfforts, beforeEls, currentEffortHint);
      if (scrapedEfforts.length >= 2 && scrapedEfforts.some((e) => e.sliderEl && !e.el)) scrapedEfforts = await probeSliderEffortLabels(scrapedEfforts);
      if (scrapedEfforts.length < 2) scrapedEfforts = [];
      if (opts.some((o) => MODEL_SUBMENU_RE.test(o.name))) {
        const moreOpts = await expandSubmenuIfPresent(opts, MODEL_SUBMENU_RE, readOpts);
        if (moreOpts.length) {
          const seenNames = new Set(opts.map((o) => o.name.toLowerCase()));
          for (const extra of moreOpts) if (!seenNames.has(extra.name.toLowerCase())) { seenNames.add(extra.name.toLowerCase()); opts = [...opts, extra]; }
        }
      }
      closeModelPanel(adapter);
      await closeTriggerMenu(trig);
      return opts;
    };
    let opts = await scrapeOnce();
    if (opts.length === 0) { await sleep(160); opts = await scrapeOnce(); }
    const QWEN_FEATURE_TAB_RE = /^(?:思考研究|千问Go!|AI生视频|PPT创作|AI生图|代码|翻译|AI写作|录音纪要|千问高考|音视频速读|深度研究|全网搜索)$/i;
    const filtered = opts.filter((o) => !MODEL_SUBMENU_RE.test(o.name) && !(adapter.id === 'qwen' && QWEN_FEATURE_TAB_RE.test(o.name)));
    window.__aexusLastModelMenuLabels = filtered.map((o) => ({ name: o.name, desc: o.description || '', selected: Boolean(o.selected) }));
    window.__aexusLastEfforts = {
      at: Date.now(), triggerEl: trig,
      currentEffort: scrapedEfforts.length >= 2 ? scrapedEfforts.find((e) => e.selected)?.name || currentEffortHint || '' : '',
      efforts: scrapedEfforts.length >= 2 ? scrapedEfforts.map(({ el, sliderEl, stepIndex, ...rest }) => rest) : [],
    };
    return filtered.map(({ el, ariaLabel, ...rest }) => rest);
  };

  const isClaudeBinaryToggle = (adapter, trig) =>
    Boolean(adapter?.id === 'claude' && trig && !trig.getAttribute('aria-haspopup') && /extended\s*thinking|thinking/i.test(trig.getAttribute('aria-label') || trig.innerText || ''));

  const buildClaudeBinaryEfforts = (on) => [
    { id: 'Off', name: 'Off', description: 'Standard response', selected: !on, disabled: false },
    { id: 'Extended', name: 'Extended', description: 'Extended thinking', selected: on, disabled: false },
  ];

  const openEffortOverlay = async (trig, limitMs) => {
    const currentEffortHint = extractEffortLabel(trig);
    const beforeEls = snapshotVisibleElements();
    let efforts = await openMenuAndRead(trig, () => readEffortsFromOpenOverlay(beforeEls, currentEffortHint), limitMs, () => Boolean(hasEffortSubmenuTrigger(beforeEls)));
    let submenuDisabled = false;
    if (efforts.length <= 1) {
      const subTrig = hasEffortSubmenuTrigger(beforeEls);
      if (subTrig && (subTrig.disabled || subTrig.getAttribute('aria-disabled') === 'true')) { submenuDisabled = true; efforts = []; }
      else efforts = await expandEffortSubmenuIfNeeded(efforts, beforeEls, currentEffortHint);
    }
    return { efforts, currentEffortHint, submenuDisabled };
  };

  const readEfforts = async ({ adapter, fresh = false } = {}) => {
    const trig = findEffortTrigger(adapter) || (await waitForCondition(() => findEffortTrigger(adapter), 2400));
    const cached = window.__aexusLastEfforts;
    const effortProvider = adapter?.id === 'chatgpt' || adapter?.id === 'gemini' || adapter?.id === 'aistudio' || adapter?.id === 'claude';
    if (!fresh && cached && Date.now() - Number(cached.at || 0) < 4000 && Array.isArray(cached.efforts) && (cached.efforts.length >= 2 || (!effortProvider && (!trig || cached.triggerEl === trig)))) {
      return { currentEffort: cached.currentEffort || '', efforts: cached.efforts || [] };
    }
    if (!trig) return { currentEffort: '', efforts: [] };
    if (isClaudeBinaryToggle(adapter, trig)) {
      const pressed = trig.getAttribute('aria-pressed') === 'true' || trig.getAttribute('data-state') === 'on' || trig.getAttribute('data-state') === 'checked';
      const cleanEfforts = buildClaudeBinaryEfforts(pressed);
      const currentEffort = pressed ? 'Extended' : 'Off';
      window.__aexusLastEfforts = { at: Date.now(), triggerEl: trig, currentEffort, efforts: cleanEfforts };
      return { currentEffort, efforts: cleanEfforts };
    }
    const probeOnce = async () => {
      if (hasBlockingOverlay()) await closeTriggerMenu(null);
      let { efforts, currentEffortHint, submenuDisabled } = await openEffortOverlay(trig, 640);
      if (efforts.length >= 2 && efforts.some((e) => e.sliderEl && !e.el)) efforts = await probeSliderEffortLabels(efforts);
      closeModelPanel(adapter);
      await closeTriggerMenu(trig);
      return { efforts, currentEffortHint, submenuDisabled };
    };
    let { efforts, currentEffortHint, submenuDisabled } = await probeOnce();
    if (efforts.length < 2 && !submenuDisabled && effortProvider) { await sleep(220); ({ efforts, currentEffortHint, submenuDisabled } = await probeOnce()); }
    if (efforts.length < 2) {
      window.__aexusLastEfforts = { at: Date.now(), triggerEl: trig, currentEffort: '', efforts: [] };
      return { currentEffort: '', efforts: [] };
    }
    const currentEffort = efforts.find((e) => e.selected)?.name || currentEffortHint || '';
    const cleanEfforts = efforts.map(({ el, sliderEl, stepIndex, ...rest }) => ({ ...rest, selected: currentEffort ? rest.name.toLowerCase() === currentEffort.toLowerCase() : Boolean(rest.selected) }));
    window.__aexusLastEfforts = { at: Date.now(), triggerEl: trig, currentEffort, efforts: cleanEfforts };
    return { currentEffort, efforts: cleanEfforts };
  };

  const switchEffort = async ({ adapter, effortName, preferIfAvailable = false }) => {
    const directTrig = findEffortTrigger(adapter);
    if (isClaudeBinaryToggle(adapter, directTrig)) {
      const pressed = directTrig.getAttribute('aria-pressed') === 'true' || directTrig.getAttribute('data-state') === 'on' || directTrig.getAttribute('data-state') === 'checked';
      const wantOn = !/^(?:off|none|low|minimal|instant|关闭|低)$/i.test(String(effortName || '').trim());
      if (pressed !== wantOn) { realisticClick(directTrig); await sleep(160); }
      const liveEffort = wantOn ? 'Extended' : 'Off';
      const cleanEfforts = buildClaudeBinaryEfforts(wantOn);
      window.__aexusLastEfforts = { at: Date.now(), triggerEl: directTrig, currentEffort: liveEffort, efforts: cleanEfforts };
      return { ok: true, currentEffort: liveEffort, matched: liveEffort, efforts: cleanEfforts };
    }
    const attemptOpenAndRead = async () => {
      if (hasBlockingOverlay()) await closeTriggerMenu(null);
      const trig = findEffortTrigger(adapter) || (await waitForCondition(() => findEffortTrigger(adapter), 2400));
      if (!trig) return { trig: null, efforts: [], submenuDisabled: true };
      const { efforts, submenuDisabled } = await openEffortOverlay(trig, 680);
      return { trig, efforts, submenuDisabled };
    };
    let { trig, efforts, submenuDisabled } = await attemptOpenAndRead();
    if (!efforts.length && !submenuDisabled) { closeModelPanel(adapter); await closeTriggerMenu(trig); await sleep(240); ({ trig, efforts, submenuDisabled } = await attemptOpenAndRead()); }
    if (submenuDisabled || efforts.length === 0) { closeModelPanel(adapter); await closeTriggerMenu(trig); return { ok: true, unavailable: true, currentEffort: '', efforts: [] }; }
    const cachedEfforts = window.__aexusLastEfforts?.efforts || [];
    if (efforts.length >= 2 && efforts.some((e) => e.sliderEl && !e.el) && cachedEfforts.length === efforts.length && cachedEfforts.every((c) => c?.name && !/^\d+$/.test(c.name))) {
      efforts = efforts.map((item, idx) => ({ ...item, id: cachedEfforts[idx].name, name: cachedEfforts[idx].name }));
    } else if (efforts.length >= 2 && efforts.some((e) => e.sliderEl && !e.el)) {
      efforts = await probeSliderEffortLabels(efforts);
    }
    const canonical = (v) => {
      const label = String(v || '').trim().toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ');
      return { '低': 'low', '中': 'medium', '高': 'high', '极高': 'extra high', '最高': 'max', '即时': 'instant', '标准': 'standard', '扩展': 'extended', '扩展思考': 'extended', '关闭': 'off' }[label] || label;
    };
    const picked = efforts.find((e) => !e.disabled && canonical(e.name) === canonical(effortName));
    if (!picked) {
      closeModelPanel(adapter);
      await closeTriggerMenu(trig);
      if (preferIfAvailable) return { unavailable: true, currentEffort: efforts.find((e) => e.selected)?.name || '' };
      throw new Error(`未在 ${adapter.name} 中找到思考强度「${effortName}」`);
    }
    if (picked.el) {
      realisticClick(picked.el);
      await sleep(160);
    } else if (picked.sliderEl && typeof picked.stepIndex === 'number') {
      const slider = picked.sliderEl;
      const isVertical = slider.getAttribute('aria-orientation') === 'vertical';
      slider.focus?.();
      if (slider.tagName === 'INPUT' && slider.type === 'range') {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(slider, String(picked.stepIndex)); else slider.value = String(picked.stepIndex);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        for (let guard = 0; guard < 12; guard++) {
          const curVal = Number(slider.getAttribute('aria-valuenow') ?? NaN);
          if (!Number.isFinite(curVal) || curVal === picked.stepIndex) break;
          const key = picked.stepIndex > curVal ? (isVertical ? 'ArrowUp' : 'ArrowRight') : (isVertical ? 'ArrowDown' : 'ArrowLeft');
          slider.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
          slider.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, bubbles: true, cancelable: true }));
          await waitForCondition(() => Number(slider.getAttribute('aria-valuenow') ?? NaN) !== curVal, 150);
        }
      }
      await sleep(140);
    }
    closeModelPanel(adapter);
    await closeTriggerMenu(trig);
    await sleep(90);
    const updatedTrig = findEffortTrigger(adapter);
    const liveEffort = extractEffortLabel(updatedTrig) || picked.name;
    const cleanEfforts = efforts.map(({ el, sliderEl, stepIndex, ...rest }) => ({ ...rest, selected: rest.name.toLowerCase() === liveEffort.toLowerCase() }));
    window.__aexusLastEfforts = { at: Date.now(), triggerEl: updatedTrig || trig, currentEffort: liveEffort, efforts: cleanEfforts };
    return { ok: true, currentEffort: liveEffort, matched: picked.name, efforts: cleanEfforts };
  };

  const switchModel = async ({ adapter, modelName }) => {
    if (adapter.id === 'claude_code' && document.querySelectorAll('#model-menu [role="option"]').length === 0) {
      await waitForCondition(() => document.querySelectorAll('#model-menu [role="option"]').length > 0, 2000);
    }
    if (hasBlockingOverlay()) await closeTriggerMenu(null);
    let trig = findTrigger(adapter.modelTriggerSelectors, adapter.modelTriggerTextRegex, adapter);
    if (!trig && (adapter.modelTriggerSelectors?.length || adapter.modelTriggerTextRegex)) {
      trig = await waitForCondition(() => findTrigger(adapter.modelTriggerSelectors, adapter.modelTriggerTextRegex, adapter), adapter.id === 'gemini' ? 15000 : 2400);
    }
    if (!trig) throw new Error(`${adapter.name} 当前页面未检测到模型切换入口`);
    const currentModel = extractModelLabel(trig);
    const beforeSet = snapshotVisibleLabels();
    const beforeEls = snapshotVisibleElements(adapter.modelOptionSelectors || []);
    const readOpts = () => readOptionsForModelMenu(adapter, trig, beforeSet, beforeEls, currentModel);
    let opts = await openMenuAndRead(trig, readOpts, 680);
    if (opts.length === 0) {
      closeModelPanel(adapter); await closeTriggerMenu(trig); await sleep(240);
      const rSet = snapshotVisibleLabels(), rEls = snapshotVisibleElements(adapter.modelOptionSelectors || []);
      opts = await openMenuAndRead(trig, () => readOptionsForModelMenu(adapter, trig, rSet, rEls, currentModel), 680);
    }
    const needle = String(modelName || '').trim().toLowerCase();
    const findMatch = (list) =>
      list.find((o) => o.name.toLowerCase() === needle) ||
      list.find((o) => matchesModelToken(o.name, needle)) ||
      list.find((o) => o.name.toLowerCase().includes(needle) || o.description.toLowerCase().includes(needle));
    let picked = findMatch(opts);
    if (!picked && opts.length > 0) {
      const moreOpts = await expandSubmenuIfPresent(opts, MODEL_SUBMENU_RE, readOpts);
      if (moreOpts.length) picked = findMatch(moreOpts);
    }
    if (!picked) { closeModelPanel(adapter); await closeTriggerMenu(trig); throw new Error(`未在 ${adapter.name} 模型列表中找到「${modelName}」`); }
    const prevLabel = (trig.innerText || trig.getAttribute('aria-label') || '').trim();
    realisticClick(picked.el);
    await waitForCondition(() => {
      if (!picked.el.isConnected) return true;
      const curTrig = findTrigger(adapter.modelTriggerSelectors, adapter.modelTriggerTextRegex, adapter);
      if (!curTrig) return false;
      const nextLabel = (curTrig.innerText || curTrig.getAttribute('aria-label') || '').trim();
      return nextLabel && nextLabel !== prevLabel;
    }, 520);
    closeModelPanel(adapter);
    await closeTriggerMenu(trig);
    await sleep(90);
    window.__aexusLastEfforts = null;
    const meta = ns.composer?.extractMeta ? await ns.composer.extractMeta(adapter, { probeToolMenu: false, skipConversations: true }) : { currentModel: '', currentEffort: '', tools: [] };
    const verMatch = picked.name.match(/\b(?:GPT-|Gemini\s+|o)(\d+(?:\.\d+)?)\b/i);
    const compositeMatchesPicked = Boolean(verMatch && meta.currentModel && new RegExp(`(?:^|\\s)${verMatch[1].replace(/\./g, '\\.')}(?:$|\\s)`, 'i').test(meta.currentModel));
    const resolvedCurrent = !meta.currentModel || matchesModelToken(picked.name, meta.currentModel) || compositeMatchesPicked || meta.currentModel === currentModel ? picked.name : meta.currentModel;
    return { ok: true, currentModel: resolvedCurrent, matched: picked.name, currentEffort: meta.currentEffort || '', tools: meta.tools };
  };

  ns.picker = {
    extractVisibleTextLines, extractEffortLabel, findEffortTrigger, extractModelLabel, findTrigger,
    snapshotVisibleLabels, snapshotVisibleElements, hasOpenOverlayMenu, hasBlockingOverlay,
    closeTriggerMenu, openMenuAndRead, readOpenMenuOptions, expandSubmenuIfPresent,
    readModels, readEfforts, switchEffort, switchModel,
  };
})();
