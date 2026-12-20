// Operate the native picker through the same editable element and visible options a user uses.
globalThis.aexusNativeComposer = (() => {
  const itemSelector = '[role="option"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[cmdk-item],button.mat-mdc-menu-item';
  const panelSelector = '[role="listbox"],[role="menu"],[cmdk-list],[data-radix-popper-content-wrapper],[data-base-ui-portal],[data-floating-ui-portal],[data-headlessui-portal],[class*="Flyout"],.cdk-overlay-pane,[role="dialog"][aria-label*="Plugins" i],[role="dialog"][aria-label*="Apps" i]';
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => String(value || '').replace(/[\u200B\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' &&
    !el.closest('[hidden],[inert],[aria-hidden="true"]');
  const enabled = el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const text = el => clean(el.isContentEditable ? el.innerText || el.textContent : el.value);
  const scope = el => el.closest('form,rich-textarea,input-container,[data-testid="composer"]') || el.parentElement;
  const labelOf = el => {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria).split(', ')[0];
    const parts = splitTextParts(el);
    if (parts.length > 0) return parts[0];
    const copy = el.cloneNode(true);
    for (const decoration of copy.querySelectorAll('svg,mat-icon,kbd,[aria-hidden="true"],[role="img"]')) decoration.remove();
    return clean(copy.textContent);
  };
  const splitTextParts = el => {
    const rawLines = (el.innerText || '').split('\n').map(clean).filter(Boolean);
    if (rawLines.length >= 2) return rawLines;
    const parts = [];
    const walk = node => {
      if (node.nodeType === 3) {
        const v = clean(node.nodeValue);
        if (v) parts.push(v);
        return;
      }
      if (node.nodeType !== 1) return;
      if (node.matches('svg,mat-icon,kbd,[aria-hidden="true"],[role="img"]')) return;
      if (getComputedStyle(node).display === 'none' || getComputedStyle(node).visibility === 'hidden') return;
      for (const child of node.childNodes) walk(child);
    };
    walk(el);
    const dedup = [];
    for (const p of parts) {
      if (dedup[dedup.length - 1] !== p) dedup.push(p);
    }
    return dedup;
  };
  const NOISE_LABEL_RE = /^(?:close|back|settings|manage(?:\s+apps)?|browse(?:\s+(?:skills|apps|gpts))?|explore(?:\s+gpts)?|see\s+all.*|view\s+all.*|feedback|dictate|read\s+aloud|move\s+to\s+project|model|关闭|返回|设置|管理|浏览(?:技能|应用)?|查看所有.*|查看全部.*|反馈|听写|朗读|移至项目|模型)$/i;
  const normalizedLabel = label => /^djf[-_](mac|gpu)$/i.test(label) ? label.toLowerCase().replace('_','-') : label;
  const itemKey = choice => JSON.stringify([normalizedLabel(choice.label), choice.kind, choice.origin]);
  const assertPage = url => { if (location.href !== url) throw Error('The native composer changed conversations.'); };

  const setCaret = (el, all = false) => {
    el.focus();
    if (!el.isContentEditable) {
      if (all) el.select();
      else el.setSelectionRange(el.value.length, el.value.length);
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(all ? el : el.lastElementChild?.tagName === 'P' ? el.lastElementChild : el);
    if (!all) range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  };

  const insert = (el, value, notify = false) => {
    setCaret(el);
    document.execCommand('insertText', false, value);
    if (notify) el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: value.at(-1), bubbles: true }));
  };

  async function appendPrompt(el, prompt) {
    setCaret(el);
    const before = text(el);
    const data = new DataTransfer();
    data.setData('text/plain', ` ${prompt}`);
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    const applied = await awaitChange(() => text(el) !== before && text(el).includes(clean(prompt).slice(0, 28)), 220);
    if (!applied && text(el) === before) insert(el, ` ${prompt}`, true);
    if (!text(el).includes(clean(prompt))) throw Error('网页输入框未保留完整消息，尚未发送。');
  }

  const closeMenu = async (el) => {
    for (let i = 0; i < 2; i++) {
      const focused = document.activeElement;
      if (focused && focused !== el) focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      await sleep(35);
    }
  };

  const cancel = async (el) => {
    await closeMenu(el);
    setCaret(el, true);
    document.execCommand('delete', false);
    if (text(el)) {
      if (!el.isContentEditable) {
        el.value = '';
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      } else {
        el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'deleteContentBackward' }));
      }
    }
  };

  const options = () => [...document.querySelectorAll(itemSelector + ',' + panelSelector.split(',').map(s => s + ' button').join(','))]
    .filter(enabled);

  function awaitChange(check, timeout = 650) {
    const first = check();
    if (first) return Promise.resolve(first);
    return new Promise(resolve => {
      const finish = value => { observer.disconnect(); clearTimeout(timer); resolve(value); };
      const timer = setTimeout(() => finish(null), timeout);
      const observer = new MutationObserver(() => { const value = check(); if (value) finish(value); });
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    });
  }

  function describe(el, trigger, query) {
    const parts = splitTextParts(el);
    const aria = el.getAttribute('aria-label');
    const rawLabel = parts[0] || (aria ? clean(aria).split(', ')[0] : labelOf(el));
    const label = clean(rawLabel);
    if (!label || label.length > 100 || NOISE_LABEL_RE.test(label)) return;
    const description = parts.length > 1 ? clean(parts.slice(1).join(' · ')).slice(0, 140) : '';

    // Determine semantic kind accurately by locating the nearest section heading above this item.
    let headingText = '';
    const listRoot = el.closest('[role="listbox"],[role="menu"],[cmdk-list],mat-menu,.cdk-overlay-pane,[data-radix-popper-content-wrapper]');
    const group = el.closest('[role="group"],[cmdk-group],ul');
    const groupHeading = group?.querySelector('[cmdk-group-heading],[role="heading"],h2,h3,h4,[class*="header"],[class*="section-title"]');
    if (groupHeading && !el.contains(groupHeading)) {
      headingText = clean(groupHeading.textContent);
    } else if (listRoot) {
      const allNodes = [...listRoot.querySelectorAll('[role="heading"],[cmdk-group-heading],h2,h3,h4,[class*="header"],[class*="section"],[role="option"],[role="menuitem"],button.mat-mdc-menu-item')];
      const idx = allNodes.indexOf(el);
      for (let i = idx - 1; i >= 0; i--) {
        const candidate = allNodes[i];
        if (candidate.matches('[role="option"],[role="menuitem"],button.mat-mdc-menu-item')) continue;
        const txt = clean(candidate.textContent);
        if (txt && txt.length <= 48) { headingText = txt; break; }
      }
    }

    const section = [group?.getAttribute('aria-label'), headingText, el.getAttribute('data-testid')].filter(Boolean).join(' ');
    const looksLikeSkillSlug = /^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(label);
    let kind = 'tool';
    if (/\bapps?\b|connector|plugins?|extensions?|应用|插件|关联应用|扩展/i.test(section)) {
      kind = 'app';
    } else if (/skill|技能|gems?/i.test(section) || (trigger === '@' && looksLikeSkillSlug && !/^djf[-_](mac|gpu)$/i.test(label))) {
      kind = 'skill';
    } else if (trigger === '@') {
      kind = 'app';
    }
    return { label, ...(description ? { description } : {}), kind, trigger, query };
  }

  async function discover(el, trigger, query, url) {
    const previous = new Set(options());
    setCaret(el);
    const stroke = { key: trigger, code: trigger === '@' ? 'Digit2' : 'Slash', shiftKey: trigger === '@', bubbles: true, cancelable: true };
    const afterKeydown = el.dispatchEvent(new KeyboardEvent('keydown', stroke));
    const afterKeypress = afterKeydown && el.dispatchEvent(new KeyboardEvent('keypress', stroke));
    if (afterKeypress) insert(el, trigger);
    // Gemini and ChatGPT may open the panel on the trigger before accepting its search text.
    if (query) {
      await awaitChange(() => options().some(option => !previous.has(option)), 240);
      insert(el, query);
    }
    const matches = await awaitChange(() => {
      const linked = (el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '').split(/\s+/).filter(Boolean);
      const results = options().filter(option => !previous.has(option) || linked.some(id => document.getElementById(id)?.contains(option)))
        .flatMap(option => {
          const item = describe(option, trigger, query);
          return item ? [{ item, option }] : [];
        });
      const filtered = query ? results.filter(({ item }) => item.label.toLowerCase().includes(query.toLowerCase())) : results;
      return filtered.length ? filtered : null;
    });
    assertPage(url);
    return matches || [];
  }

  async function appMenu(el, query, url) {
    const appTitle = /^(?:(?:browse|choose|use) )?(?:plugins?|apps?|connected apps?|插件|应用|已连接的应用)$/i;
    const BUILTIN_TOOL_RE = /^(?:add photos?\s*&?\s*files?|add from library|add browser tabs?|upload.*|create image|web search|deep research|canvas|study(?:\s+and\s+learn)?|thinking|more|add files and more|add custom gpt|use voice mode|start voice|dictate|send prompt|上传.*|从资料库添加|添加浏览器标签页|创建图像|联网搜索|深度研究|学习辅导|学习模式|画布|更多)$/i;
    const directInComposer = [...scope(el).querySelectorAll('button[aria-haspopup],button[aria-expanded],[role="button"][aria-expanded]')]
      .filter(button => enabled(button) && appTitle.test(labelOf(button)));
    const plusTriggers = [...document.querySelectorAll('button[data-testid="composer-plus-btn"],button[aria-label*="Add files" i],button[aria-label="添加文件等内容"],button[aria-label*="添加文件"]')].filter(enabled);
    const directPage = [...document.querySelectorAll('button[aria-haspopup],button[aria-expanded],[role="button"][aria-expanded]')]
      .filter(button => enabled(button) && !button.closest('nav,aside,[role="navigation"]') && appTitle.test(labelOf(button)));
    // Prefer in-composer triggers (+ Add files and more / Apps) over off-composer header controls.
    const triggers = directInComposer.length ? directInComposer : (plusTriggers.length ? plusTriggers : directPage);
    if (!triggers.length) return [];
    const trigger = triggers[0];
    const isPlusMenu = plusTriggers.includes(trigger);
    const interactiveSel = `${itemSelector},button,[tabindex="0"],a[role="menuitem"]`;
    const previous = new Set(options());
    const beforeAll = new Set([...document.querySelectorAll(interactiveSel)].filter(enabled));
    const diffNewInteractive = (baseline) =>
      [...document.querySelectorAll(interactiveSel)].filter(node => {
        if (baseline.has(node) || !enabled(node)) return false;
        if (node.closest('nav,aside,[role="navigation"],article,[data-message-author-role]')) return false;
        if (node.querySelector('[role="menuitem"],[role="option"],button')) return false;
        return true;
      });
    const fromPopup = () => {
      const id = trigger.getAttribute('aria-controls');
      const popup = id && document.getElementById(id);
      return popup && visible(popup) ? [...popup.querySelectorAll('button,[role="option"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[cmdk-item],[tabindex="0"]')].filter(enabled) : [];
    };
    const opened = () => {
      const found = [...new Set([
        ...options().filter(item => !previous.has(item)),
        ...fromPopup(),
        ...diffNewInteractive(beforeAll),
      ])];
      return found.length ? found : null;
    };
    trigger.focus();
    const tr = trigger.getBoundingClientRect();
    const tcx = tr.left + tr.width / 2;
    const tcy = tr.top + tr.height / 2;
    const isRadix = String(trigger.id || '').startsWith('radix-') || trigger.hasAttribute('data-state');
    // Radix triggers open immediately on pointerdown/mousedown; sending pointerup+click would immediately close them!
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, cancelable: true, isPrimary: true, button: 0, clientX: tcx, clientY: tcy, pointerType: 'mouse' }));
    trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: tcx, clientY: tcy }));
    let rows = await awaitChange(opened, 280);
    if (!rows && !isRadix) {
      trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true, cancelable: true, isPrimary: true, button: 0, clientX: tcx, clientY: tcy, pointerType: 'mouse' }));
      trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0, clientX: tcx, clientY: tcy }));
      trigger.click();
      rows = await awaitChange(opened, 560);
    } else if (!rows && trigger.getAttribute('aria-expanded') !== 'true' && trigger.getAttribute('data-state') !== 'open') {
      trigger.click();
      rows = await awaitChange(opened, 560);
    }
    // Wait briefly for lazy tools & "More" submenu trigger to hydrate inside ChatGPT's "+" portal.
    if (rows && rows.length <= 3) {
      const hydrated = await awaitChange(() => {
        const cur = opened();
        return cur && cur.length > rows.length ? cur : null;
      }, 450);
      if (hydrated) rows = hydrated;
    }
    let collected = [...(rows || [])];
    let enteredApps = !isPlusMenu;
    for (let step = 0; rows && step < 2; step++) {
      assertPage(url);
      const appSection = rows.find(item => appTitle.test(labelOf(item)));
      const sub = appSection || rows.find(item => /^(?:more(?:\s+(?:options|tools))?|更多(?:选项|工具)?|应用)$/i.test(labelOf(item)));
      if (!sub) break;
      enteredApps = true;
      const existing = new Set([...beforeAll, ...collected]);
      const readSub = () => {
        const found = [...new Set([
          ...options().filter(item => !existing.has(item)),
          ...diffNewInteractive(existing),
        ])];
        return found.length ? found : null;
      };
      sub.focus();
      const r = sub.getBoundingClientRect();
      const common = { bubbles: true, composed: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
      sub.dispatchEvent(new PointerEvent('pointerover', { ...common, pointerType: 'mouse' }));
      sub.dispatchEvent(new PointerEvent('pointermove', { ...common, pointerType: 'mouse' }));
      sub.dispatchEvent(new MouseEvent('mouseenter', common));
      sub.dispatchEvent(new MouseEvent('mouseover', common));
      sub.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true, cancelable: true }));
      let nextRows = await awaitChange(readSub, 340);
      if (!nextRows) {
        sub.dispatchEvent(new PointerEvent('pointerdown', { ...common, isPrimary: true, pointerType: 'mouse' }));
        sub.dispatchEvent(new MouseEvent('mousedown', common));
        sub.click();
        nextRows = await awaitChange(readSub, 580);
      }
      if (nextRows) {
        await sleep(90);
        const settled = readSub();
        rows = settled && settled.length >= nextRows.length ? settled : nextRows;
        collected = [...collected, ...rows];
      } else break;
    }
    assertPage(url);
    const value = query.toLowerCase();
    return collected.flatMap(option => {
      const item = describe(option, '@', query);
      if (!item || !item.label.toLowerCase().includes(value)) return [];
      if (BUILTIN_TOOL_RE.test(item.label) || /^(?:manage|browse|install|explore|add custom)(?:\s|$)/i.test(item.label)) return [];
      if (!enteredApps && !isPlusMenu && item.kind !== 'app' && !query) return [];
      return [{ item: { ...item, kind: 'app', origin: 'apps-menu' }, option }];
    });
  }

  const isGrok = () => location.hostname === 'grok.com' || location.hostname === 'www.grok.com';
  const grokPromptCommands = /^(?:image|video|apps|slides|docs|图片|图像|视频|应用|演示文稿|文档)$/i;

  async function grokSkillsMenu(el, query, url) {
    const trigger = scope(el).querySelector('button[data-testid="attach-button"]');
    if (!trigger || !enabled(trigger)) return [];
    const menuOwnedBy = (id) => [...document.querySelectorAll('[role="menu"][data-open]')]
      .find(menu => visible(menu) && menu.getAttribute('aria-labelledby') === id);
    if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
    const menu = await awaitChange(() => menuOwnedBy(trigger.id), 750);
    if (!menu) return [];
    const skills = [...menu.querySelectorAll('[role="menuitem"][aria-haspopup="menu"]')]
      .find(option => enabled(option) && /^(?:skills|技能)$/i.test(labelOf(option)));
    if (!skills) return [];
    skills.click();
    const list = await awaitChange(() => menuOwnedBy(skills.id), 750);
    assertPage(url);
    return [...list?.querySelectorAll('[role="menuitem"]') ?? []].flatMap(option => {
      const label = labelOf(option);
      if (!enabled(option) || !label || label.length > 100 || /^(?:manage|管理)/i.test(label) ||
          !label.toLowerCase().includes(query.toLowerCase())) return [];
      return [{ option, item: { label, trigger: '@', query, kind: 'skill', origin: 'apps-menu' } }];
    });
  }

  function selected(el, label) {
    const key = clean(label).toLowerCase();
    const selectionSelector = '[contenteditable="false"],[data-mention],[data-type*="mention"],[aria-pressed="true"],[data-state="on"],[data-testid*="chip"],[class*="chip"],button[aria-label*="remove" i],button[aria-label*="移除"],button[aria-label*="取消"]';
    return [...scope(el).querySelectorAll(selectionSelector)].filter(visible).find(node => {
      if (node.closest(itemSelector + ',' + panelSelector)) return false;
      const lbl = labelOf(node).toLowerCase().replace(/^@/, '');
      const aria = clean(node.getAttribute('aria-label')).toLowerCase();
      const matches = value => normalizedLabel(value.replace(/^(?:remove|移除|取消)\s*@?/, '').trim()) === normalizedLabel(key);
      return matches(lbl) || matches(aria);
    });
  }

  return {
    appendPrompt,
    async query({ adapter, trigger, query, expectedPageUrl }) {
      assertPage(expectedPageUrl);
      const el = adapter.inputSelectors.flatMap(selector => [...document.querySelectorAll(selector)]).find(visible);
      if (!el || text(el)) throw Error('Chrome composer is unavailable or already contains a draft.');
      try {
        let matches = await discover(el, trigger, query, expectedPageUrl);
        if (isGrok()) {
          if (trigger === '@') {
            if (text(el)) await cancel(el);
            matches = matches
              .filter(({item}) => !/^(?:New Bot|新建 Bot)$/i.test(item.label))
              .filter(({item}) => matches.filter(row => itemKey(row.item) === itemKey(item)).length === 1);
            matches.push(...await grokSkillsMenu(el, query, expectedPageUrl));
          } else {
            matches = matches.filter(({item}) => grokPromptCommands.test(item.label));
          }
        } else if (!matches.length && trigger === '@' && location.hostname === 'chatgpt.com') {
          if (text(el)) {
            await cancel(el);
            await sleep(50);
          }
          matches = await appMenu(el, query, expectedPageUrl);
        }
        const candidates = [...new Map(matches.map(({ item }) => [itemKey(item), item])).values()];
        return candidates.slice(0, 60);
      } finally {
        if (location.href === expectedPageUrl) {
          if (text(el)) await cancel(el);
          else await closeMenu(el);
        }
      }
    },

    async apply({ el, selections, expectedPageUrl, prompt }) {
      assertPage(expectedPageUrl);
      if (text(el)) throw Error('Chrome already contains a draft in this conversation.');
      for (const choice of selections) {
        if (isGrok() && choice.trigger === '/' && !grokPromptCommands.test(choice.label)) {
          throw Error('This Grok command does not attach to a message.');
        }
        const matches = choice.origin === 'apps-menu'
          ? await (isGrok() ? grokSkillsMenu : appMenu)(el, choice.query, expectedPageUrl)
          : await discover(el, choice.trigger, choice.query, expectedPageUrl);
        const exact = matches.filter(({ item }) => itemKey(item) === itemKey(choice));
        if (exact.length !== 1) throw Error(`The native picker could not find ${choice.label}. Select it again.`);
        exact[0].option.click();
        await sleep(150);
        assertPage(expectedPageUrl);
        if (!selected(el, choice.label)) throw Error(`Chrome did not confirm the selection of ${choice.label}.`);
      }
      if (prompt) await appendPrompt(el, prompt);
      if (selections.some(choice => !selected(el, choice.label))) throw Error('Chrome removed a selected tool from the message.');
    },

    confirm(el, selections) {
      return selections.map(choice => {
        if (!selected(el, choice.label)) throw Error(`Chrome did not find the native selection for ${choice.label} before sending.`);
        return choice.label;
      });
    },
  };
})();
