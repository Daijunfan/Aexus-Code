/**
 * Aexus Bot Chats Relay — Composer Injection, Surface Modes, Tools Menu & Response Observer.
 */

(() => {
  const embedded = globalThis.__AEXUS_EMBEDDED_CHATS__ === true;
  const implementation = embedded ? 'desktop' : chrome.runtime?.getManifest?.()?.version || 'ext';
  let ns = globalThis.__aexusContent;
  if (!ns || Object.isFrozen(ns)) {
    if (ns?.implementation === implementation && ns?.composer) return;
    ns = globalThis.__aexusContent = { ...(ns || {}), implementation };
  }

  const dom = ns.dom || {};
  const picker = ns.picker || {};
  const relayDom = dom.relayDom || globalThis.aexusRelayDom;
  const sleep = dom.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const isVisible = dom.isVisible || ((el) => Boolean(el && el.getBoundingClientRect?.().width > 0));
  const waitForCondition = dom.waitForCondition || ((check) => Promise.resolve(check() || null));
  const realisticClick = dom.realisticClick || ((el) => el?.click?.());
  const domToMarkdown = dom.domToMarkdown || ((node) => String(node?.innerText ?? node?.textContent ?? '').trim());
  const findFirstVisible = dom.findFirstVisible || (() => null);
  const readInputText = dom.readInputText || ((el) => String(el?.innerText ?? el?.textContent ?? el?.value ?? '').trim());
  const extractVisibleTextLines = picker.extractVisibleTextLines || ((el) => [(el?.innerText || '').trim()].filter(Boolean));

  // --- Surface Mode & Tools Menu ---
  const isToolElActive = (el, isExplicitActiveEl = false, isInMenuTool = false) => {
    if (isExplicitActiveEl) return true;
    if (!el) return false;
    const cls = String(el.className || '');
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (isInMenuTool && /(?:deselect|click to remove|remove\s+|取消选择|取消|移除)/i.test(aria)) return true;
    return Boolean(
      el.getAttribute('aria-pressed') === 'true' ||
      el.getAttribute('aria-checked') === 'true' ||
      el.getAttribute('aria-selected') === 'true' ||
      el.getAttribute('data-state') === 'on' ||
      el.getAttribute('data-active') === 'true' ||
      el.getAttribute('data-selected') === 'true' ||
      /(?:^|\s)(?:active|selected|is-active|is-selected|mdc-switch--selected|ant-switch-checked)(?:\s|$)/i.test(cls)
    );
  };

  const modeKey = (adapter) => (adapter?.id === 'gemini' ? 'task' : adapter?.id === 'grok' ? 'builder' : null);
  const modeButton = (mode) => {
    const pattern =
      mode === 'task'
        ? /^(tasks?|work|task mode|work mode|任务|工作|任务模式|工作模式)$/i
        : mode === 'builder'
          ? /^(grok build|builder|build|build mode|builder mode|构建|构建模式)$/i
          : /^(chat|chat mode|对话|聊天)$/i;
    const controls = document.querySelectorAll(
      'button.gem-segmented-button-action,[role="tab"],[role="radio"],[role="menuitemradio"],button[aria-pressed],button[data-state],[role="toolbar"] button'
    );
    return [...controls].find(
      (el) =>
        !el.closest('nav,aside,article,[role="navigation"],[data-turn],model-response,[data-message-author-role]') &&
        isVisible(el) &&
        [el.innerText, el.getAttribute('aria-label')].some((label) => pattern.test((label || '').trim()))
    );
  };

  function surfaceMode(adapter) {
    const special = modeKey(adapter);
    if (!special) return undefined;
    const active = modeButton(special);
    if (active && isToolElActive(active)) return special;
    if (isToolElActive(modeButton('chat'))) return 'chat';
    return undefined;
  }

  async function setSurfaceMode(adapter, mode) {
    if (surfaceMode(adapter) !== mode) {
      const editor = findFirstVisible(adapter.inputSelectors)?.el;
      if (!editor || readInputText(editor)) throw Error('请先处理原网页中的草稿，再切换模式。');
      const trigger = modeButton(mode);
      if (!trigger || trigger.disabled || trigger.getAttribute('aria-disabled') === 'true') {
        throw Error(`${adapter.name} 当前页面没有可用的 ${mode} 选项，未发送消息。`);
      }
      trigger.click();
      const ready = await waitForCondition(() => surfaceMode(adapter) === mode && findFirstVisible(adapter.inputSelectors), 2000);
      if (!ready) throw Error(`${adapter.name} 未确认 ${mode} 模式，未发送消息。`);
    }
    return { ok: true, surfaceMode: mode };
  }

  const hasCjk = (s) => /[\u3400-\u9fff]/.test(s);
  const getToolAliases = (toolCfg, fallback = '') => {
    const raw = [...(Array.isArray(toolCfg?.menuLabels) ? toolCfg.menuLabels : []), toolCfg?.menuLabel, toolCfg?.name, fallback].filter(
      (v) => typeof v === 'string' && v.trim()
    );
    return [...new Set(raw.map((v) => v.trim().toLowerCase()))];
  };

  const matchToolOption = (opts, toolCfg, fallback = '') => {
    const aliases = getToolAliases(toolCfg, fallback);
    if (!aliases.length) return null;
    for (const alias of aliases) {
      const exact = opts.find((o) => o.name.toLowerCase() === alias || (o.ariaLabel && o.ariaLabel.toLowerCase() === alias));
      if (exact) return exact;
    }
    for (const alias of aliases) {
      if ((!hasCjk(alias) && alias.length < 3) || (hasCjk(alias) && alias.length < 2)) continue;
      const partial = opts.find((o) => o.name.toLowerCase().includes(alias) || (o.ariaLabel && o.ariaLabel.toLowerCase().includes(alias)));
      if (partial) return partial;
    }
    return null;
  };

  const findToolMenuTriggers = (adapter) => {
    const found = [], seen = new Set();
    const pushIfValid = (el) => {
      if (!el || seen.has(el) || !isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return;
      if (el.closest('nav, aside, [role="navigation"]')) return;
      seen.add(el);
      found.push(el);
    };
    for (const sel of adapter.toolMenuTriggerSelectors || []) {
      try { for (const el of document.querySelectorAll(sel)) pushIfValid(el); } catch {}
    }
    for (const el of document.querySelectorAll('form button, footer button, [class*="input"] button, [class*="composer"] button, button')) {
      if (seen.has(el) || !isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('nav, aside, [role="navigation"]')) continue;
      const text = (extractVisibleTextLines(el)[0] || '').trim();
      const aria = (el.getAttribute('aria-label') || '').trim();
      if (/^(Tools|工具|上传和工具|Add files and tools|Add files and more|添加文件等内容)$/i.test(text) ||
          /^(Tools|工具|上传和工具|Add files and tools|Add files and more|添加文件等内容)$/i.test(aria)) pushIfValid(el);
    }
    return found.slice(0, 3);
  };

  const TOOL_MENU_EXTRA_SELECTORS = [
    'button[data-list-navigation-item]:has([data-menu-row-content])',
    'toolbox-drawer-item button', 'toolbox-drawer-item [role="menuitem"]',
    'toolbox-drawer-item [role="menuitemcheckbox"]', 'toolbox-drawer-item [role="menuitemradio"]',
    'button.toolbox-drawer-item-list-button', '[class*="toolbox-drawer"] button',
    '[class*="toolbox"] [role="menuitem"]', '[class*="toolbox"] [role="menuitemcheckbox"]', '[class*="toolbox"] button',
    '.cdk-overlay-container [role="menuitemcheckbox"]', '.cdk-overlay-pane [role="menuitemcheckbox"]',
    '.cdk-overlay-container mat-list-item', '.cdk-overlay-container .mat-mdc-list-item',
    '.cdk-overlay-container button', '.cdk-overlay-pane button',
  ];
  const TOOL_SUBMENU_RE = /^(?:more(?:\s+(?:options|tools))?|tools|更多(?:选项|工具)?|工具|全部工具)$/i;

  const waitForStableToolMenuOptions = async (readFn, initialOpts, hasMatch, maxMs = 480) => {
    let best = Array.isArray(initialOpts) ? initialOpts : [];
    if (best.length >= 2 && hasMatch(best)) return best;
    const deadline = Date.now() + maxMs;
    let stableTicks = 0;
    while (Date.now() < deadline) {
      await sleep(55);
      const next = readFn();
      if (next.length > best.length) {
        best = next;
        stableTicks = 0;
        if (hasMatch(best)) {
          await sleep(50);
          const settled = readFn();
          return settled.length >= best.length ? settled : best;
        }
      } else {
        if (next.length >= best.length && next.length > 0) best = next;
        if (hasMatch(best)) return best;
        stableTicks += 1;
        if ((best.length >= 2 && stableTicks >= 3) || (best.length === 1 && stableTicks >= 6)) break;
      }
    }
    return best;
  };

  const findDirectToolEl = (t) => {
    if (t?.inlineComposerSelector) {
      const inline = findFirstVisible([`[data-composer-markdown] ${t.inlineComposerSelector}`]);
      if (inline?.el) return { el: inline.el, active: true };
    }
    const activeFound = findFirstVisible(t?.activeSelectors || []);
    if (activeFound?.el) return { el: activeFound.el, active: true };
    const found = findFirstVisible(t?.selectors || []);
    if (found?.el) return { el: found.el, active: isToolElActive(found.el, false, Boolean(t?.inMenu)) };
    if (t?.textMatch) {
      try {
        const re = new RegExp(t.textMatch, 'i');
        for (const el of document.querySelectorAll('form button, footer button, [role="button"], button')) {
          if (!isVisible(el) || el.closest('nav, aside, [role="navigation"]')) continue;
          const text = (extractVisibleTextLines(el)[0] || el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
          if (text && text.length <= 36 && re.test(text)) return { el, active: isToolElActive(el, false, Boolean(t?.inMenu)) };
        }
      } catch {}
    }
    return null;
  };

  const extractMeta = async (adapter, opts = {}) => {
    if (adapter.id === 'claude_code' && document.querySelectorAll('#model-menu [role="option"]').length === 0) {
      await waitForCondition(() => document.querySelectorAll('#model-menu [role="option"]').length > 0, 2000);
    }
    let currentModel = '', currentEffort = '';
    let trig = picker.findTrigger?.(adapter.modelTriggerSelectors, adapter.modelTriggerTextRegex, adapter);
    if (!trig && opts?.probeToolMenu && (adapter.modelTriggerSelectors?.length || adapter.modelTriggerTextRegex)) {
      trig = await waitForCondition(() => picker.findTrigger?.(adapter.modelTriggerSelectors, adapter.modelTriggerTextRegex, adapter), adapter.id === 'gemini' ? 6500 : 1400);
    }
    if (trig) {
      currentModel = picker.extractModelLabel?.(trig) || '';
      currentEffort = picker.extractEffortLabel?.(trig) || '';
    }
    if (!currentEffort) {
      const effTrig = picker.findEffortTrigger?.(adapter);
      if (effTrig) currentEffort = picker.extractEffortLabel?.(effTrig) || '';
    }

    const tools = [], seenTool = new Set(), unfoundMenuTools = [];
    if (adapter.id === 'claude_code') {
      const outputMenu = document.querySelector('#output-menu');
      if (outputMenu) {
        for (const t of adapter.toolButtons || []) {
          const optEl = outputMenu.querySelector(`button[data-output="${t.id}"]`);
          if (!optEl || seenTool.has(t.id)) continue;
          seenTool.add(t.id);
          tools.push({ id: t.id, name: t.name, icon: t.icon || 'slider.horizontal.3', active: optEl.getAttribute('aria-selected') === 'true', inMenu: true });
        }
      }
    }
    for (const t of adapter.toolButtons || []) {
      if (seenTool.has(t.id)) continue;
      const direct = findDirectToolEl(t);
      if (direct?.el) {
        seenTool.add(t.id);
        tools.push({ id: t.id, name: t.name, icon: t.icon || 'slider.horizontal.3', active: Boolean(direct.active), inMenu: false });
      } else if (t.inMenu) unfoundMenuTools.push(t);
    }

    let probedMenu = false;
    if (opts?.probeToolMenu && unfoundMenuTools.length > 0 && picker.openMenuAndRead) {
      let menuTriggers = findToolMenuTriggers(adapter);
      if (!menuTriggers.length) {
        const waited = await waitForCondition(() => { const f = findToolMenuTriggers(adapter); return f.length ? f : null; }, 900);
        if (waited) menuTriggers = waited;
      }
      const sampledLabels = [];
      const hasKnownToolOrSubmenu = (list) => list.some((o) => TOOL_SUBMENU_RE.test(o.name)) || unfoundMenuTools.some((t) => Boolean(matchToolOption(list, t)));
      for (const menuTrig of menuTriggers) {
        const probeTriggerOnce = async () => {
          const beforeSet = picker.snapshotVisibleLabels();
          const beforeEls = picker.snapshotVisibleElements();
          const trigRect = menuTrig.getBoundingClientRect();
          const readTools = () => picker.readOpenMenuOptions(TOOL_MENU_EXTRA_SELECTORS, beforeSet, trigRect, { isToolMenu: true, beforeEls });
          let menuOpts = await picker.openMenuAndRead(menuTrig, readTools, 680);
          if (menuOpts.length > 0) menuOpts = await waitForStableToolMenuOptions(readTools, menuOpts, hasKnownToolOrSubmenu, 850);
          return { opts: menuOpts, readTools };
        };
        let { opts: menuOpts, readTools } = await probeTriggerOnce();
        if (menuOpts.length === 0 || (!hasKnownToolOrSubmenu(menuOpts) && menuOpts.length <= 2)) {
          await picker.closeTriggerMenu(menuTrig);
          await sleep(320);
          const retry = await probeTriggerOnce();
          if (retry.opts.length > 0) { menuOpts = retry.opts; readTools = retry.readTools; }
        }
        if (menuOpts.length > 0) {
          probedMenu = true;
          const subOpts = await picker.expandSubmenuIfPresent(menuOpts, TOOL_SUBMENU_RE, readTools);
          if (subOpts.length > 0) {
            const seenNames = new Set(menuOpts.map((o) => o.name.toLowerCase()));
            for (const subItem of subOpts) if (!seenNames.has(subItem.name.toLowerCase())) { seenNames.add(subItem.name.toLowerCase()); menuOpts = [...menuOpts, subItem]; }
          }
          for (const o of menuOpts) sampledLabels.push({ name: o.name, desc: o.description || '', aria: o.ariaLabel || '' });
          let matchedHere = 0;
          for (const t of unfoundMenuTools) {
            if (seenTool.has(t.id)) continue;
            const matched = matchToolOption(menuOpts, t);
            if (matched) {
              seenTool.add(t.id);
              matchedHere += 1;
              tools.push({ id: t.id, name: t.name, icon: t.icon || 'slider.horizontal.3', active: Boolean(matched.selected), inMenu: true });
            }
          }
          await picker.closeTriggerMenu(menuTrig);
          if (matchedHere > 0) break;
        } else await picker.closeTriggerMenu(menuTrig);
      }
      window.__aexusLastToolMenuLabels = sampledLabels.slice(0, 32);
    }

    const conversations = [];
    if (!opts?.skipConversations) {
      let claudeCodeLoadedFromApi = false;
      if (adapter.id === 'claude_code') {
        try {
          const res = await fetch('/api/chats', { credentials: 'same-origin' });
          if (res.ok) {
            const list = await res.json();
            if (Array.isArray(list)) {
              const activeChatId = new URLSearchParams(location.search).get('chat') || '';
              for (const item of list) {
                if (!item || item.deleted || !item.id) continue;
                if (conversations.length >= 500) break;
                const fullUrl = new URL(`/?chat=${encodeURIComponent(String(item.id))}`, location.origin).href;
                conversations.push({ id: fullUrl, title: String(item.title || '新对话').replace(/\s+/g, ' ').trim().slice(0, 90), url: fullUrl, active: Boolean(activeChatId && String(item.id) === activeChatId) });
              }
              claudeCodeLoadedFromApi = true;
            }
          }
        } catch {}
      }
      let expandedGeminiSidebarBtn = null;
      if (adapter.id === 'gemini' && document.querySelectorAll('a[href*="/app/"], [data-test-id="conversation"]').length === 0) {
        const sideToggle = findFirstVisible(['button[data-test-id="side-nav-menu-button"]', 'button[aria-label="主菜单"]', 'button[aria-label="Main menu" i]', 'button[aria-label*="展开菜单"]', 'button[aria-label*="Expand menu" i]'])?.el;
        if (sideToggle) {
          realisticClick(sideToggle);
          expandedGeminiSidebarBtn = sideToggle;
          await waitForCondition(() => document.querySelectorAll('a[href*="/app/"], [data-test-id="conversation"]').length > 0, 950);
          await sleep(120);
        }
      }
      const seenUrls = new Set();
      const currentHref = location.href.split('?')[0].replace(/\/+$/, '');
      const hrefFilter = adapter.conversationHrefRegex ? new RegExp(adapter.conversationHrefRegex) : null;
      const SKIP_CONV_TITLE_RE = /^(新聊天|新对话|新建对话|新分组|新定时任务|对话分组|云空间|千问创作|最近对话|New chat|New Bot|Library|Bots|Projects|Chats|探索|图像|资料库|插件|项目|设置|升级|登录|更多|工作台|定时任务|技能|创建新项目|最近|置顶|主对话|全部会话|历史记录|收起|展开|Show more)/i;

      if (!claudeCodeLoadedFromApi) {
        for (const sel of adapter.conversationSelectors || []) {
          try {
            for (const el of document.querySelectorAll(sel)) {
              if (conversations.length >= 500) break;
              let href = el.getAttribute('href') || '';
              let title = (el.getAttribute('title') || el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
              if (!href && adapter.id === 'gemini') {
                const aria = el.getAttribute('aria-label') || '';
                const m = aria.match(/^[“"](.+)[”"]的更多选项$/) || aria.match(/^More options for (.+)$/i);
                if (m?.[1]) {
                  title = m[1].trim();
                  href = el.closest('[data-test-id="conversation"], .conversation-items-container, li, div')?.querySelector('a[href*="/app/"]')?.getAttribute('href') || '';
                } else if (el.matches('[data-test-id="conversation"]')) {
                  href = el.querySelector('a[href*="/app/"]')?.getAttribute('href') || '';
                  const titleEl = el.querySelector('.conversation-title, [class*="title"]');
                  if (titleEl) title = (titleEl.innerText || titleEl.textContent || '').replace(/\s+/g, ' ').trim();
                  if (!href) {
                    const idMatch = (el.getAttribute('jslog') || '').match(/c_([a-z0-9]{8,})/i);
                    if (idMatch?.[1]) href = `/app/${idMatch[1]}`;
                  }
                }
              }
              if (!href && adapter.id === 'grok') {
                const m = (el.getAttribute('aria-label') || '').match(/^Actions for (.+)$/i);
                if (m?.[1]) {
                  title = m[1].trim();
                  let cur = el.parentElement, isNonChat = false;
                  for (let d = 0; d < 5 && cur && !href; d++, cur = cur.parentElement) {
                    if (cur.querySelector('button[aria-label^="New chat in "]')) { isNonChat = true; break; }
                    const anyLink = cur.tagName === 'A' ? cur : cur.querySelector('a[href]');
                    if (/\/(project|bot|workspace)/i.test(anyLink?.getAttribute('href') || '')) { isNonChat = true; break; }
                    const link = cur.tagName === 'A' ? cur : cur.querySelector('a[href*="/c/"], a[href*="/chat/"]');
                    if (link) href = link.getAttribute('href') || '';
                  }
                  if (!isNonChat && Array.from(document.querySelectorAll('button[aria-label^="New chat in "]')).some((b) => (b.getAttribute('aria-label') || '').trim() === `New chat in ${title}`)) isNonChat = true;
                  if (isNonChat) continue;
                }
              }
              if (!title || title.length > 140 || SKIP_CONV_TITLE_RE.test(title) || /[⇧⌘⌥⌃]/.test(title)) continue;
              const fullUrl = href ? new URL(href, location.origin).href : '';
              if (hrefFilter && ((fullUrl && !hrefFilter.test(fullUrl)) || (!fullUrl && el.tagName === 'A'))) continue;
              const key = fullUrl || title;
              if (seenUrls.has(key)) continue;
              seenUrls.add(key);
              const normalizedUrl = fullUrl.split('?')[0].replace(/\/+$/, '');
              conversations.push({ id: fullUrl || `title:${title.slice(0, 60)}`, title: title.slice(0, 90), url: fullUrl, active: Boolean(normalizedUrl && normalizedUrl === currentHref) });
            }
            if (conversations.length >= 500) break;
          } catch {}
        }
      }
      if (expandedGeminiSidebarBtn && isVisible(expandedGeminiSidebarBtn)) {
        realisticClick(expandedGeminiSidebarBtn);
        await sleep(80);
      }
    }

    const supportsUpload = Boolean(document.querySelector('input[type="file"]') || (adapter.uploadTriggerSelectors || []).some((sel) => { try { return Boolean(document.querySelector(sel)); } catch { return false; } }));
    const supportsTempChat = (adapter.tempChatSelectors || []).some((sel) => { try { return Boolean(document.querySelector(sel)); } catch { return false; } });
    return {
      currentModel, currentEffort, tools,
      toolsVerified: Boolean(probedMenu || unfoundMenuTools.length === 0),
      conversations, supportsUpload, supportsTempChat, currentUrl: location.href,
    };
  };

  const toggleTool = async ({ adapter, toolIdOrName, enabled }) => {
    if (modeKey(adapter) && toolIdOrName === modeKey(adapter)) return setSurfaceMode(adapter, enabled ? toolIdOrName : 'chat');
    const needle = String(toolIdOrName || '').trim().toLowerCase();
    const toolCfg = (adapter.toolButtons || []).find(
      (t) => t.id.toLowerCase() === needle || t.name.toLowerCase() === needle || (t.menuLabel && t.menuLabel.toLowerCase() === needle) || (Array.isArray(t.menuLabels) && t.menuLabels.some((lbl) => lbl.toLowerCase() === needle))
    );
    if (adapter.id === 'claude_code' && toolCfg && ['docx', 'xlsx', 'pptx'].includes(toolCfg.id)) {
      const outputBtn = document.querySelector('button#output-button');
      const outputMenu = document.querySelector('#output-menu');
      const targetOpt = outputMenu?.querySelector(`button[data-output="${toolCfg.id}"]`);
      const chatOpt = outputMenu?.querySelector('button[data-output="chat"]');
      if (outputBtn && outputMenu && targetOpt && chatOpt) {
        const wasSelected = targetOpt.getAttribute('aria-selected') === 'true';
        const wantActive = typeof enabled === 'boolean' ? enabled : !wasSelected;
        if (outputMenu.hidden) { realisticClick(outputBtn); await sleep(80); }
        realisticClick(wantActive ? targetOpt : chatOpt);
        await sleep(120);
        if (!outputMenu.hidden) { realisticClick(outputBtn); await sleep(60); }
        const meta = await extractMeta(adapter, { probeToolMenu: false, skipConversations: true });
        return { ok: true, tool: toolCfg.name, tools: meta.tools || [], currentModel: meta.currentModel };
      }
    }

    let activated = false, toggledDirect = false, toggledViaMenu = false, previousActive = false;
    const inlineSelector = toolCfg?.inlineComposerSelector;
    const getInlineEditor = () => findFirstVisible(adapter.inputSelectors)?.el;
    const inlineMode = inlineSelector && getInlineEditor()?.hasAttribute('data-composer-markdown');
    const wantsInline = inlineMode && (enabled ?? !getInlineEditor()?.querySelector(inlineSelector));
    if (inlineMode) {
      for (const config of adapter.toolButtons) {
        if (!config.inlineComposerSelector || (config === toolCfg ? wantsInline : !wantsInline)) continue;
        const editor = getInlineEditor();
        const chip = editor?.querySelector(config.inlineComposerSelector);
        if (!chip) continue;
        editor.focus();
        const range = document.createRange();
        range.selectNode(chip);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete', false);
        if (!(await waitForCondition(() => !getInlineEditor()?.querySelector(config.inlineComposerSelector), 750))) throw Error(`ChatGPT 未移除「${config.name}」。`);
      }
      activated = !wantsInline || Boolean(getInlineEditor()?.querySelector(inlineSelector));
    }

    const direct = !inlineMode && toolCfg ? findDirectToolEl(toolCfg) : null;
    if (direct?.el) {
      previousActive = Boolean(direct.active);
      if (enabled === previousActive) {
        const meta = await extractMeta(adapter, { probeToolMenu: false, skipConversations: true });
        return { ok: true, tool: toolCfg.name, tools: meta.tools, currentModel: meta.currentModel };
      }
      realisticClick(direct.el);
      await waitForCondition(() => { const u = findDirectToolEl(toolCfg); return !u || u.active !== previousActive; }, 420);
      activated = true;
      toggledDirect = true;
    }

    if (!activated && picker.openMenuAndRead) {
      for (const menuTrig of findToolMenuTriggers(adapter)) {
        const beforeSet = picker.snapshotVisibleLabels();
        const beforeEls = picker.snapshotVisibleElements();
        const trigRect = menuTrig.getBoundingClientRect();
        const readTools = () => picker.readOpenMenuOptions(TOOL_MENU_EXTRA_SELECTORS, beforeSet, trigRect, { isToolMenu: true, beforeEls });
        let opts = await picker.openMenuAndRead(menuTrig, readTools, 680);
        if (opts.length > 0) opts = await waitForStableToolMenuOptions(readTools, opts, (list) => Boolean(matchToolOption(list, toolCfg, toolIdOrName)) || list.some((o) => TOOL_SUBMENU_RE.test(o.name)), 480);
        let picked = matchToolOption(opts, toolCfg, toolIdOrName);
        if (!picked && opts.length > 0) {
          const subOpts = await picker.expandSubmenuIfPresent(opts, TOOL_SUBMENU_RE, readTools);
          if (subOpts.length) picked = matchToolOption(subOpts, toolCfg, toolIdOrName);
        }
        if (picked) {
          previousActive = Boolean(picked.selected);
          if (!(enabled === true && previousActive)) realisticClick(picked.el);
          await sleep(160);
          if (!inlineMode || menuTrig.getAttribute('aria-expanded') === 'true' || picker.hasOpenOverlayMenu()) await picker.closeTriggerMenu(menuTrig);
          activated = true;
          toggledViaMenu = true;
          break;
        }
        await picker.closeTriggerMenu(menuTrig);
      }
    }

    if (!activated) throw new Error(`${adapter.name} 当前未找到功能「${toolCfg?.name || toolIdOrName}」`);
    if (inlineMode && !(await waitForCondition(() => getInlineEditor()?.hasAttribute('data-composer-markdown') && Boolean(getInlineEditor().querySelector(inlineSelector)) === wantsInline, 1000))) {
      throw Error(`ChatGPT 未确认「${toolCfg.name}」的选择。`);
    }
    const meta = await extractMeta(adapter, { probeToolMenu: false, skipConversations: true });
    const tools = [...(meta.tools || [])];
    if (inlineMode) {
      for (const config of adapter.toolButtons.filter((t) => t.inlineComposerSelector)) {
        const index = tools.findIndex((tool) => tool.id === config.id);
        const active = Boolean(getInlineEditor()?.querySelector(config.inlineComposerSelector));
        if (index < 0) tools.push({ id: config.id, name: config.name, icon: config.icon, active, inMenu: true });
        else tools[index] = { ...tools[index], active };
      }
    } else if (toolCfg) {
      const idx = tools.findIndex((t) => t.id === toolCfg.id);
      if (toggledViaMenu) {
        const domExplicitActive = idx >= 0 && Boolean(tools[idx].active);
        const nextActive = domExplicitActive ? true : typeof enabled === 'boolean' ? enabled : !previousActive;
        if (idx >= 0) tools[idx] = { ...tools[idx], active: nextActive };
        else tools.push({ id: toolCfg.id, name: toolCfg.name, icon: toolCfg.icon || 'slider.horizontal.3', active: nextActive, inMenu: true });
      } else if (toggledDirect && idx < 0) {
        tools.push({ id: toolCfg.id, name: toolCfg.name, icon: toolCfg.icon || 'slider.horizontal.3', active: false, inMenu: Boolean(toolCfg.inMenu) });
      }
    }
    return { ok: true, tool: toolCfg?.name || toolIdOrName, tools, currentModel: meta.currentModel };
  };

  // --- Composer Injection & Submission ---
  const attachFiles = async (adapter, files = []) => {
    if (!files.length) return { uploaded: false };
    const { dt, allImages } = relayDom.buildFileDataTransfer(files);
    const foundInput = findFirstVisible(adapter.inputSelectors);
    if (allImages && foundInput?.el && (adapter.id === 'chatgpt' || adapter.id === 'gemini' || adapter.id === 'aistudio')) {
      const prevBlobs = document.querySelectorAll('img[src^="blob:"], img[src^="data:image"]').length;
      foundInput.el.focus();
      const pasteEvent = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      foundInput.el.dispatchEvent(pasteEvent);
      await sleep(1100);
      if (document.querySelectorAll('img[src^="blob:"], img[src^="data:image"]').length > prevBlobs || pasteEvent.defaultPrevented) {
        return { uploaded: true, method: 'image_paste' };
      }
    }
    const findFileInputs = () => {
      const formInputs = Array.from(document.querySelectorAll('form input[type="file"]'));
      return formInputs.length > 0 ? formInputs : Array.from(document.querySelectorAll('input[type="file"]'));
    };
    let allInputs = findFileInputs();
    if (allInputs.length === 0) { await relayDom.mountLazyFileInput(adapter, { interceptNativePicker: false }); allInputs = findFileInputs(); }
    if (allInputs.length > 0) {
      const preferred = allInputs.find((i) => !i.accept || i.accept === '*' || (allImages && i.accept.includes('image'))) || allInputs[allInputs.length - 1];
      try {
        preferred.files = dt.files;
        preferred.dispatchEvent(new Event('input', { bubbles: true }));
        preferred.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(1200);
        return { uploaded: true, method: 'input_files' };
      } catch {}
    }
    if (foundInput?.el) {
      foundInput.el.focus();
      const pasteEvent = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      foundInput.el.dispatchEvent(pasteEvent);
      if (!pasteEvent.defaultPrevented) {
        const dropTarget = foundInput.el.closest('form, [class*="composer"], [class*="input"]') || foundInput.el;
        dropTarget.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        dropTarget.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      }
      await sleep(1200);
      return { uploaded: true, method: 'paste_drop' };
    }
    return { uploaded: false };
  };

  let pendingSubmit;
  const runInjectAndSubmit = async (params) => {
    if (pendingSubmit) throw Error('页面仍在提交上一条消息。');
    const pending = (pendingSubmit = { controller: new AbortController(), dispatched: false });
    try {
      const { adapter, prompt = '', files = [], expectedPageUrl, selections = [], tools = [], expectedMode } = params;
      const { signal } = pending.controller;
      const pageUrl = location.href;
      if (expectedPageUrl && expectedPageUrl !== pageUrl) throw Error('Conversation changed before submission');
      const draft = findFirstVisible(adapter.inputSelectors)?.el;
      const inline = (adapter.toolButtons || []).filter((t) => tools.includes(t.id) && t.inlineComposerSelector && draft?.querySelector(t.inlineComposerSelector));
      const plainDraft = () => {
        if (!inline.length) return readInputText(draft);
        const copy = draft.cloneNode(true);
        for (const tool of inline) copy.querySelector(tool.inlineComposerSelector)?.remove();
        return (copy.textContent || '').replace(/[\u200b\ufeff]/g, '').trim();
      };
      if (!draft || plainDraft()) throw Error('请先处理原网页里尚未发送的草稿。');
      if (files.length > 0) {
        const attachRes = await attachFiles(adapter, files);
        if (!attachRes?.uploaded) throw Error('未能将附件添加到网页输入框，消息尚未发送。');
      }
      signal.throwIfAborted();
      const found = findFirstVisible(adapter.inputSelectors);
      if (!found?.el) throw new Error(`${adapter.name} 输入框未就绪`);
      const el = found.el;
      const isCE = el.getAttribute('contenteditable') === 'true' || el.isContentEditable;
      if (el !== draft && readInputText(el)) throw Error('输入框发生变化，未发送。');
      el.focus();
      if (!inline.length && !selections.length && !files.length && !readInputText(el)) {
        pending.clearDraft = () => {
          if (!el.isConnected || !prompt || readInputText(el).trim() !== prompt.trim() || location.href !== pageUrl) return;
          if (isCE) el.replaceChildren(); else el.value = '';
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        };
      }
      if (inline.length && !selections.length) {
        if (prompt) await globalThis.aexusNativeComposer.appendPrompt(el, prompt);
      } else if (selections.length) {
        await globalThis.aexusNativeComposer.apply({ el, selections, expectedPageUrl, prompt });
      } else if (prompt) {
        await relayDom.injectPromptValue(el, prompt, { signal, preferPasteFirst: false });
      }
      if (files.length > 0) await relayDom.waitForUploadsSettled(9000, signal);

      let nativeSelections;
      const assertReady = () => {
        signal.throwIfAborted();
        const state = ns.inspectPage ? ns.inspectPage(adapter) : { hasTurnstile: false, hasLoginPrompt: false };
        if (state.hasTurnstile || state.hasLoginPrompt) throw Error('请先在原网页完成登录或验证。');
        if (location.href !== pageUrl || !el.isConnected) throw Error('Conversation changed before submission');
        if (expectedMode && surfaceMode(adapter) !== expectedMode) throw Error('网页模式已改变，未发送消息。');
        if (inline.some((tool) => !el.querySelector(tool.inlineComposerSelector))) throw Error('网页没有保留选定模式，未发送。');
        if (selections.length || inline.length) {
          nativeSelections = globalThis.aexusNativeComposer.confirm(el, selections);
          if (prompt && !readInputText(el).replace(/\s+/g, ' ').includes(prompt.trim().replace(/\s+/g, ' '))) throw Error('网页没有保留完整问题。');
        } else if (prompt && readInputText(el).trim().replace(/\s+/g, ' ') !== prompt.trim().replace(/\s+/g, ' ')) {
          throw Error('The page did not accept the complete prompt');
        }
      };
      const tryClickSend = async () => {
        const button = await waitForCondition(() => {
          for (const selector of adapter.sendSelectors || []) {
            for (const btn of document.querySelectorAll(selector)) {
              if (isVisible(btn) && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' && !btn.matches('.ds-button--disabled,.is-disabled,.disabled')) return btn;
            }
          }
        }, 2200, signal);
        signal.throwIfAborted();
        if (!button) return false;
        assertReady();
        pending.dispatched = true;
        button.click();
        return true;
      };
      const mode = adapter.submitMode || 'button_or_enter';
      if (mode === 'enter_or_button' || !(await tryClickSend())) {
        if (mode !== 'enter_or_button' && (selections.length || files.length || inline.length)) throw Error('发送按钮未就绪，草稿已保留。');
        assertReady();
        pending.dispatched = true;
        relayDom.dispatchEnter(el, mode === 'cmd_enter_or_button');
        await sleep(250);
      }
      return { ok: true, remainingTextLen: readInputText(el).length, nativeSelections, currentUrl: location.href };
    } finally {
      pendingSubmit = undefined;
      if (pending.controller.signal.aborted && !pending.dispatched) pending.clearDraft?.();
    }
  };

  // --- Response Observer & Stop ---
  const snapshotsEqual = (a, b) => {
    if (!a || !b) return false;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const av = a[key], bv = b[key];
      if (av === bv) continue;
      if (av && bv && typeof av === 'object' && typeof bv === 'object' && JSON.stringify(av) === JSON.stringify(bv)) continue;
      return false;
    }
    return true;
  };

  const responseEpoch = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  let responseRevision = 0, observedResponse, cancelResponseWait, responseWatch;
  const cancelCurrentResponseWait = () => cancelResponseWait?.();

  const waitForResponse = ({ adapter, after, waitMs, openResearchReport, deepResearchEnabled, imageGenerationEnabled }) => {
    cancelResponseWait?.();
    const read = () => {
      const previous = observedResponse;
      const current = ns.responseSnapshot(adapter, domToMarkdown, undefined, { openResearchReport, deepResearchEnabled, imageGenerationEnabled });
      if (!previous || !snapshotsEqual(current, previous.value)) {
        observedResponse = { revision: responseEpoch + ':' + ++responseRevision, value: current };
      }
      const revision = observedResponse.revision;
      if (revision === after) return { revision };
      if (previous && previous.revision === after && current.lastText.startsWith(previous.value.lastText)) {
        const { lastText, ...state } = current;
        return { revision, patch: { ...state, append: lastText.slice(previous.value.lastText.length) } };
      }
      return { revision, snapshot: current };
    };
    const first = read();
    if (first.revision !== after) return first;
    return new Promise((resolve) => {
      const finish = (result) => { cancelResponseWait = undefined; observer.disconnect(); clearTimeout(deadline); resolve(result); };
      const observer = new MutationObserver(() => { const result = read(); if (result.revision !== after) finish(result); });
      observer.observe(document.body, {
        childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ['value', 'max', 'aria-valuenow', 'aria-valuemax', 'aria-label', 'aria-busy', 'aria-disabled', 'disabled', 'class', 'data-state', 'data-status', 'src', 'srcset', 'alt'],
      });
      const deadline = setTimeout(() => finish(read()), Math.min(1000, Math.max(100, Number(waitMs) || 600)));
      cancelResponseWait = () => finish({ revision: after });
    });
  };

  const responseAttributes = ['aria-label', 'aria-busy', 'aria-disabled', 'disabled', 'class', 'data-state', 'data-status', 'data-testid', 'data-is-streaming', 'data-streaming', 'data-message-author-role', 'data-is-only-visible-when-selected', 'hidden', 'style', 'href', 'src', 'srcset', 'alt'];

  const stopResponseWatch = (watchId) => {
    if (responseWatch?.id !== watchId) return;
    responseWatch.close();
    responseWatch = undefined;
  };

  const startResponseWatch = ({ adapter, watchId, autoConfirmResearch, deepResearchEnabled, imageGenerationEnabled }) => {
    if (responseWatch) stopResponseWatch(responseWatch.id);
    const cache = new WeakMap();
    const readRich = (node) => {
      const read = globalThis.aexusRelayExtractRich || ((value) => ({ markdown: domToMarkdown(value) }));
      if (deepResearchEnabled || imageGenerationEnabled || node.getRootNode() !== document || node.querySelector('iframe') || node.shadowRoot) return read(node);
      if (!cache.has(node)) cache.set(node, read(node));
      return cache.get(node);
    };
    const readNode = (node) => readRich(node).markdown;
    const snapshotOptions = { autoConfirmResearch, deepResearchEnabled, imageGenerationEnabled, readRich };
    let closed = false, throttleTimer = null, flushQueued = false, lastEmitAt = -Infinity, consecutiveFailures = 0, sequence = 0;
    let last = ns.responseSnapshot(adapter, readNode, undefined, snapshotOptions);
    const initialText = last.lastText;

    const flush = () => {
      throttleTimer = null;
      flushQueued = false;
      if (closed) return;
      lastEmitAt = performance.now();
      const next = ns.responseSnapshot(adapter, readNode, initialText, snapshotOptions);
      if (snapshotsEqual(next, last)) return;
      const { lastText, ...state } = next;
      const data = lastText.startsWith(last.lastText) ? { patch: { ...state, append: lastText.slice(last.lastText.length) } } : { snapshot: next };
      last = next;
      chrome.runtime.sendMessage({ type: 'responseUpdate', watchId, sequence: ++sequence, ...data })
        .then((reply) => { if (reply?.ok) consecutiveFailures = 0; else if (++consecutiveFailures >= 6) stopResponseWatch(watchId); })
        .catch(() => { if (++consecutiveFailures >= 6) stopResponseWatch(watchId); });
    };

    const scheduleFlush = () => {
      if (closed || flushQueued) return;
      const delay = 50 - (performance.now() - lastEmitAt);
      if (delay <= 0) {
        if (throttleTimer !== null) clearTimeout(throttleTimer);
        throttleTimer = null;
        flushQueued = true;
        queueMicrotask(flush);
      } else if (throttleTimer === null) throttleTimer = setTimeout(flush, delay);
    };

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) for (let n = m.target; n && n !== document.body; n = n.parentNode) cache.delete(n);
      scheduleFlush();
    });
    const imageLoaded = (event) => {
      if (event.target?.tagName !== 'IMG') return;
      for (let n = event.target; n && n !== document.body; n = n.parentNode) cache.delete(n);
      scheduleFlush();
    };
    document.addEventListener('load', imageLoaded, true);
    document.addEventListener('aexus-relay-media-ready', imageLoaded, true);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: responseAttributes });
    const heartbeatTimer = setInterval(() => { if (!closed && (last.isGenerating || last.researchActive)) scheduleFlush(); }, 200);
    responseWatch = {
      id: watchId,
      close: () => {
        closed = true;
        if (throttleTimer !== null) clearTimeout(throttleTimer);
        clearInterval(heartbeatTimer);
        document.removeEventListener('load', imageLoaded, true);
        document.removeEventListener('aexus-relay-media-ready', imageLoaded, true);
        observer.disconnect();
      },
    };
    return { sequence, snapshot: last };
  };

  const abortPendingIfUndispatched = () => {
    if (pendingSubmit && !pendingSubmit.dispatched) {
      pendingSubmit.controller.abort();
      return true;
    }
    return false;
  };

  ns.composer = {
    surfaceMode,
    setSurfaceMode,
    extractMeta,
    toggleTool,
    runInjectAndSubmit,
    abortPendingIfUndispatched,
    cancelCurrentResponseWait,
    waitForResponse,
    startResponseWatch,
    stopResponseWatch,
  };
})();
