import type {
  ChatComposerChoice,
  ChatComposerTrigger,
  ChatToolState,
} from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import {
  buildDomIsVisibleSnippet,
  DOM_IS_VISIBLE_SNIPPET,
} from './dom-snippets'
import { buildViewIife } from './js-eval'
import type { NativeProviderId } from './types'

export function buildStaticToolList(
  defs: ReadonlyArray<{ id: string; name: string; icon: string; inMenu?: boolean }>,
): ChatToolState[] {
  return defs.map((d) => ({
    id: d.id,
    name: d.name,
    icon: d.icon,
    active: false,
    ...(d.inMenu ? { inMenu: true } : {}),
  }))
}

/**
 * Synchronize requested tools inside a native WebView using composer-scoped label matching:
 * enables requested tools that are OFF (opening collapsed `+`/Tools menus when needed) and
 * disables known tools that were left ON from a prior turn, while strictly excluding `nav, aside, [role="navigation"]`.
 */
export async function applyToolsInNativeView(
  host: NativeWebHost,
  viewKey: string,
  requestedTools: readonly string[] | undefined,
  toolLabelsById: Record<string, readonly string[]>,
  opts?: {
    inputSelectors?: readonly string[]
    menuTriggerSelectors?: readonly string[]
  },
): Promise<void> {
  const requestedSet = new Set((requestedTools ?? []).map((t) => String(t).toLowerCase()))
  const entries = Object.entries(toolLabelsById)
  if (!entries.length) return
  const inputSels = opts?.inputSelectors ?? [
    'div.ProseMirror[contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
    'textarea',
  ]
  const menuTriggerSels = opts?.menuTriggerSelectors ?? [
    'button[data-testid="composer-plus-btn"]',
    'button[data-testid*="plus" i]',
    'button[data-testid*="tools" i]',
    'button[aria-label*="Tools" i]',
    'button[aria-label*="工具"]',
    'button[aria-label*="More" i]',
    'button[aria-label*="更多"]',
    'button[aria-haspopup="menu"]',
    'button[aria-haspopup="listbox"]',
  ]
  const orderedEntries = [
    ...entries.filter(([id]) => !requestedSet.has(id.toLowerCase())),
    ...entries.filter(([id]) => requestedSet.has(id.toLowerCase())),
  ]
  for (const [toolId, labels] of orderedEntries) {
    if (!labels?.length) continue
    const wantOn = requestedSet.has(toolId.toLowerCase())
    const script = buildViewIife(
      `async (labels, wantOn, inputSels, menuTriggerSels) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const isVis = ${DOM_IS_VISIBLE_SNIPPET};
        const isNavExcluded = (el) =>
          Boolean(el.closest('nav, aside, [role="navigation"], [class*="sidebar" i], [class*="sider" i], [class*="history" i], [class*="conversation-list" i]'));

        let inputEl = null;
        for (const sel of inputSels) {
          try {
            const cand = Array.from(document.querySelectorAll(sel)).find((n) => isVis(n) && !isNavExcluded(n));
            if (cand) { inputEl = cand; break; }
          } catch {}
        }
        let composerScope =
          inputEl?.closest(
            'form, fieldset, [class*="composer" i], [class*="chat-input" i], [class*="chatInput" i], [class*="input-area" i], [class*="inputArea" i], [class*="editor-wrap" i], [class*="input-box" i], [class*="inputBox" i], footer'
          ) || null;
        if (!composerScope && inputEl) {
          let cur = inputEl.parentElement;
          for (let depth = 0; cur && cur !== document.body && depth < 4; depth += 1) {
            if (cur.querySelectorAll('button, [role="button"]').length >= 2) {
              composerScope = cur;
              break;
            }
            cur = cur.parentElement;
          }
        }
        const scopes = composerScope
          ? [composerScope]
          : Array.from(document.querySelectorAll('form, fieldset, [class*="composer" i], [class*="input" i], footer')).filter((el) => isVis(el) && !isNavExcluded(el));
        if (!scopes.length) return false;

        const getBtnText = (btn) =>
          (btn.innerText || btn.getAttribute('aria-label') || btn.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const isBtnActive = (btn) =>
          btn.getAttribute('aria-pressed') === 'true' ||
          btn.getAttribute('aria-checked') === 'true' ||
          btn.getAttribute('data-state') === 'on' ||
          btn.getAttribute('data-state') === 'checked' ||
          btn.getAttribute('data-active') === 'true' ||
          /\\b(?:active|selected|checked)\\b|is-active|is-selected|toggle-button--selected/i.test(String(btn.className || ''));
        const matchesLabel = (txt) =>
          Boolean(txt && txt.length <= 40 && labels.some((l) => txt === l || txt.includes(l)));

        for (const scope of scopes) {
          const btns = Array.from(scope.querySelectorAll('button, [role="button"], [role="switch"], [role="checkbox"]'));
          for (const btn of btns) {
            if (!isVis(btn) || isNavExcluded(btn)) continue;
            const txt = getBtnText(btn);
            if (!matchesLabel(txt)) continue;
            const active = isBtnActive(btn);
            if (wantOn && !active) {
              btn.click();
              return true;
            }
            if (!wantOn && active) {
              const closeChild = btn.querySelector('button[aria-label*="Remove" i], button[aria-label*="Close" i], button[aria-label*="取消"], button[aria-label*="移除"]');
              (closeChild && isVis(closeChild) ? closeChild : btn).click();
              return true;
            }
            return false;
          }
        }

        if (!wantOn) return false;
        const isActionNoise = (btn) => {
          const label = (
            (btn.getAttribute('aria-label') || '') + ' ' +
            (btn.getAttribute('data-testid') || '') + ' ' +
            (btn.innerText || '')
          ).toLowerCase();
          return /\\b(?:send|stop|voice|dictate|microphone|mic|model|submit)\\b|发送|停止|语音|麦克风|模型/i.test(label);
        };
        const triggers = [];
        const seenTrig = new Set();
        for (const scope of scopes) {
          for (const sel of menuTriggerSels) {
            let list = [];
            try { list = Array.from(scope.querySelectorAll(sel)); } catch {}
            for (const b of list) {
              if (seenTrig.has(b) || !isVis(b) || isNavExcluded(b) || isActionNoise(b)) continue;
              seenTrig.add(b);
              triggers.push(b);
            }
          }
          for (const b of scope.querySelectorAll('button, [role="button"]')) {
            if (seenTrig.has(b) || !isVis(b) || isNavExcluded(b) || isActionNoise(b)) continue;
            const t = (b.innerText || b.getAttribute('aria-label') || '').trim();
            if (t === '+' || /^(?:more|tools|技能|工具|更多)$/i.test(t)) {
              seenTrig.add(b);
              triggers.push(b);
            }
          }
        }

        const menuItemSel =
          '[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemcheckbox"], [role="menu"] [role="menuitemradio"], [role="menu"] button, [role="listbox"] [role="option"], [data-radix-popper-content-wrapper] button, [data-radix-popper-content-wrapper] [role="menuitem"], [data-radix-popper-content-wrapper] [role="menuitemcheckbox"], .ant-dropdown button, .ant-dropdown li, .ant-popover button, [class*="popover" i] button, [class*="dropdown" i] [role="menuitem"]';

        for (const trigger of triggers.slice(0, 3)) {
          const beforeNodes = new Set(Array.from(document.querySelectorAll(menuItemSel)).filter(isVis));
          trigger.click();
          await sleep(220);
          const candidates = Array.from(document.querySelectorAll(menuItemSel)).filter(
            (el) => isVis(el) && !isNavExcluded(el) && !beforeNodes.has(el),
          );
          const matched = candidates.find((el) => matchesLabel(getBtnText(el)));
          if (matched) {
            const active = isBtnActive(matched);
            if (!active) {
              matched.click();
              await sleep(160);
              return true;
            }
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return false;
          }
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await sleep(90);
        }
        return false;
      }`,
      labels.map((l) => l.toLowerCase()),
      wantOn,
      inputSels,
      menuTriggerSels,
    )
    const clicked = await host.executeInView<boolean>(viewKey, script).catch(() => false)
    if (clicked) {
      await new Promise((r) => setTimeout(r, 140))
    }
  }
}

/**
 * Switch the active model inside a native WebView via its composer/header model selector dropdown,
 * strictly excluding navigation sidebars (`nav, aside, [role="navigation"]`).
 */
export async function selectModelInNativeView(
  host: NativeWebHost,
  viewKey: string,
  requestedModel: string | undefined,
  opts: {
    triggerSelectors: readonly string[]
    optionSelectors?: readonly string[]
    labelAliases?: readonly string[]
  },
): Promise<boolean> {
  const cleanReq = String(requestedModel || '').trim()
  if (!cleanReq) return false
  const tokens = [
    ...new Set(
      [cleanReq, ...(opts.labelAliases ?? [])]
        .map((s) => String(s || '').trim().toLowerCase())
        .filter(Boolean),
    ),
  ]
  const optSels = opts.optionSelectors ?? [
    '[role="menuitem"]',
    '[role="menuitemradio"]',
    '[role="option"]',
    '[data-radix-popper-content-wrapper] button',
    '.ant-dropdown-menu-item',
    '.ant-select-item-option',
    '[class*="popover" i] button',
    '[class*="dropdown" i] button',
    '[class*="model" i][class*="item" i]',
  ]
  const script = buildViewIife(
    `async (tokens, triggerSels, optSels) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const isVis = ${DOM_IS_VISIBLE_SNIPPET};
      const isNavExcluded = (el) =>
        Boolean(el.closest('nav, aside, [role="navigation"], [class*="sidebar" i], [class*="sider" i]'));
      const getFirstLine = (el) =>
        (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '')
          .split('\\n')[0]
          .replace(/\\s+/g, ' ')
          .trim()
          .toLowerCase();
      const matchesToken = (txt) =>
        Boolean(txt && tokens.some((tok) => txt === tok || txt.includes(tok)));

      let trigger = null;
      for (const sel of triggerSels) {
        try {
          const cands = Array.from(document.querySelectorAll(sel)).filter((n) => isVis(n) && !isNavExcluded(n));
          if (cands.length > 0) {
            trigger = cands[0];
            break;
          }
        } catch {}
      }
      if (!trigger) return false;
      const curLabel = getFirstLine(trigger);
      if (matchesToken(curLabel)) return false;

      const combinedOptSel = optSels.join(', ');
      const beforeOpts = new Set(Array.from(document.querySelectorAll(combinedOptSel)).filter(isVis));
      trigger.click();
      await sleep(240);
      const items = Array.from(document.querySelectorAll(combinedOptSel)).filter(
        (el) => isVis(el) && !isNavExcluded(el) && !beforeOpts.has(el),
      );
      const exact = items.find((el) => {
        const line = getFirstLine(el);
        return tokens.some((tok) => line === tok);
      });
      const hit =
        exact ||
        items.find((el) => matchesToken(getFirstLine(el))) ||
        items.find((el) => matchesToken((el.innerText || el.getAttribute('aria-label') || '').toLowerCase()));
      if (hit) {
        const already =
          hit.getAttribute('aria-checked') === 'true' ||
          hit.getAttribute('aria-selected') === 'true';
        if (!already) {
          hit.click();
          await sleep(200);
          return true;
        }
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(80);
        return false;
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(80);
      return false;
    }`,
    tokens,
    opts.triggerSelectors,
    optSels,
  )
  return host.executeInView<boolean>(viewKey, script).catch(() => false)
}

/**
 * Discover live `@` apps/connectors/skills/GPTs inside a warm hidden native WebView
 * by triggering the provider's real `@` popover (and optionally `+ -> Apps` / Grok Skills menu)
 * via Blink native IME, then restoring the composer cleanly without leaving any draft.
 */
export async function discoverComposerOptionsInNativeView(
  host: NativeWebHost,
  viewKey: string,
  opts: {
    providerId: NativeProviderId
    inputSelectors: readonly string[]
    trigger: ChatComposerTrigger
    query?: string
    includeAppsMenu?: boolean
    includeGrokSkillsMenu?: boolean
  },
): Promise<ChatComposerChoice[]> {
  const inputSels = opts.inputSelectors
  const query = String(opts.query || '').trim()
  const trigger = opts.trigger

  const init = await host
    .executeInView<{ ok: boolean; selector?: string; hadText?: boolean }>(
      viewKey,
      buildViewIife(
        `(sels) => {
          const isVis = ${buildDomIsVisibleSnippet({ minWidth: 11, minHeight: 11 })};
          for (const s of sels) {
            try {
              const el = Array.from(document.querySelectorAll(s)).find(isVis);
              if (el) {
                const txt = (el.isContentEditable ? (el.innerText || el.textContent) : el.value || '').replace(/[\\u200B\\uFEFF]/g, '').trim();
                el.focus();
                return { ok: true, selector: s, hadText: txt.length > 0 };
              }
            } catch {}
          }
          return { ok: false };
        }`,
        inputSels,
      ),
    )
    .catch((): { ok: boolean; selector?: string; hadText?: boolean } => ({ ok: false }))

  if (!init.ok || !init.selector || init.hadText) return []

  const results: ChatComposerChoice[] = []
  const seen = new Set<string>()
  const pushChoice = (item: ChatComposerChoice) => {
    const k = `${item.trigger}:${item.kind}:${item.label.toLowerCase()}`
    if (seen.has(k) || !item.label.trim()) return
    seen.add(k)
    results.push(item)
  }

  await host
    .executeInView(
      viewKey,
      `(() => {
        const itemSel = '[role="option"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[cmdk-item],button.mat-mdc-menu-item,gem-menu-item';
        const isVis = ${buildDomIsVisibleSnippet({ checkHiddenAncestors: true })};
        window.__aexusComposerBaseline = new Set(Array.from(document.querySelectorAll(itemSel)).filter(isVis));
      })()`,
    )
    .catch(() => {})

  try {
    if (typeof host.replaceFocusedTextInView === 'function') {
      await host.replaceFocusedTextInView(viewKey, trigger, init.selector)
      if (query) {
        await new Promise((r) => setTimeout(r, 220))
        await host.replaceFocusedTextInView(viewKey, query, init.selector, { append: true })
      }
    } else {
      await host.executeInView(
        viewKey,
        buildViewIife(
          `(selector, typed) => {
            const el = document.querySelector(selector);
            if (!el) return;
            el.focus();
            document.execCommand('insertText', false, typed);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: typed }));
          }`,
          init.selector,
          trigger + query,
        ),
      )
    }

    const discovered = await host
      .executeInView<ChatComposerChoice[]>(
        viewKey,
        buildViewIife(
          `async (params) => {
            const { trigger, query, includeAppsMenu, includeGrokSkillsMenu } = params;
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const clean = (v) => String(v || '').replace(/[\\u200B\\uFEFF]/g, '').replace(/\\s+/g, ' ').trim();
            const isVis = ${buildDomIsVisibleSnippet({ checkHiddenAncestors: true })};
            const getStyle = (n) => typeof getComputedStyle === 'function'
              ? getComputedStyle(n)
              : (typeof window !== 'undefined' && window && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(n) : null);
            const isEnabled = (el) => isVis(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
            const itemSel = '[role="option"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[cmdk-item],button.mat-mdc-menu-item,gem-menu-item';
            const panelSel = '[role="listbox"],[role="menu"],[cmdk-list],[data-radix-popper-content-wrapper],[data-base-ui-portal],[data-floating-ui-portal],[data-headlessui-portal],.cdk-overlay-pane,[role="dialog"][aria-label*="Plugins" i],[role="dialog"][aria-label*="Apps" i]';
            const NOISE_RE = /^(?:icon|avatar|logo|image|img|svg|menu|button|submit|send|stop|attach|voice|microphone|more|upgrade|plus|pro|close|back|settings|manage(?:\\s+apps)?|browse(?:\\s+(?:skills|apps|gpts))?|explore(?:\\s+gpts)?|see\\s+all.*|view\\s+all.*|feedback|dictate|read\\s+aloud|move\\s+to\\s+project|model|new\\s+bot|关闭|返回|设置|管理|浏览(?:技能|应用)?|查看所有.*|查看全部.*|反馈|听写|朗读|移至项目|模型|新建\\s*bot)$/i;
            const BUILTIN_TOOL_RE = /^(?:add photos?\\s*&?\\s*files?|add from library|add browser tabs?|upload.*|create image|web search|deep research|canvas|study(?:\\s+and\\s+learn)?|thinking|more|add files and more|add custom gpt|use voice mode|start voice|dictate|send prompt|上传.*|从资料库添加|添加浏览器标签页|创建图像|联网搜索|深度研究|学习辅导|学习模式|画布|更多)$/i;

            const splitTextParts = (el) => {
              const rawLines = (el.innerText || '').split('\\n').map(clean).filter(Boolean);
              if (rawLines.length >= 2) return rawLines;
              const parts = [];
              const walk = (node) => {
                if (node.nodeType === 3) {
                  const v = clean(node.nodeValue ?? node.textContent);
                  if (v) parts.push(v);
                  return;
                }
                if (node.nodeType !== 1) return;
                if (node.matches('svg,mat-icon,kbd,[aria-hidden="true"],[role="img"]')) return;
                const st = getStyle(node);
                if (st && (st.display === 'none' || st.visibility === 'hidden')) return;
                for (const child of node.childNodes) walk(child);
              };
              walk(el);
              const dedup = [];
              for (const p of parts) if (dedup[dedup.length - 1] !== p) dedup.push(p);
              return dedup;
            };

            const describeNode = (el, origin) => {
              const parts = splitTextParts(el);
              const aria = el.getAttribute('aria-label');
              const label = clean(parts[0] || (aria ? clean(aria).split(', ')[0] : ''));
              if (!label || label.length > 100 || NOISE_RE.test(label)) return null;
              if (origin === 'apps-menu' && BUILTIN_TOOL_RE.test(label)) return null;
              const description = parts.length > 1 ? clean(parts.slice(1).join(' · ')).slice(0, 140) : '';
              const group = el.closest('[role="group"],[cmdk-group],ul');
              const heading = group?.querySelector('[cmdk-group-heading],[role="heading"],h2,h3,h4');
              const section = [group?.getAttribute('aria-label'), heading && !el.contains(heading) ? clean(heading.textContent) : '', el.getAttribute('data-testid')].filter(Boolean).join(' ');
              const looksLikeSkillSlug = /^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(label) && !/^djf[-_](?:mac|gpu)$/i.test(label);
              let kind = 'tool';
              if (/\\bapps?\\b|connector|plugins?|extensions?|应用|插件|关联应用|扩展/i.test(section)) kind = 'app';
              else if (/skill|技能|gems?/i.test(section) || (trigger === '@' && looksLikeSkillSlug)) kind = 'skill';
              else if (trigger === '@') kind = 'app';
              return {
                trigger,
                query,
                label,
                ...(description ? { description } : {}),
                kind,
                ...(origin ? { origin } : {}),
              };
            };

            const baseline = window.__aexusComposerBaseline instanceof Set ? window.__aexusComposerBaseline : new Set();
            const queryOptions = () => {
              const allSel = itemSel + ',' + panelSel.split(',').map((s) => s + ' button').join(',');
              return Array.from(document.querySelectorAll(allSel)).filter((n) => isEnabled(n) && !baseline.has(n));
            };

            let newNodes = [];
            for (let i = 0; i < 12; i++) {
              newNodes = queryOptions();
              if (newNodes.length > 0) break;
              await sleep(80);
            }

            const out = [];
            const seenKeys = new Set();
            const addNode = (node, origin) => {
              const item = describeNode(node, origin);
              if (!item) return;
              if (query && !item.label.toLowerCase().includes(query.toLowerCase())) return;
              const k = item.kind + ':' + item.label.toLowerCase();
              if (seenKeys.has(k)) return;
              seenKeys.add(k);
              out.push(item);
            };
            for (const n of newNodes) addNode(n, 'apps-menu');

            if (out.length === 0 && includeAppsMenu && trigger === '@') {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              await sleep(60);
              const plusBtn = Array.from(document.querySelectorAll('button[data-testid="composer-plus-btn"], button[aria-label*="Add files" i], button[aria-label*="添加文件"]')).find(isEnabled);
              if (plusBtn) {
                const before = new Set(Array.from(document.querySelectorAll(itemSel + ', [role="menu"] button')).filter(isEnabled));
                const r = plusBtn.getBoundingClientRect();
                const cx = r.left + r.width / 2;
                const cy = r.top + r.height / 2;
                plusBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, cancelable: true, isPrimary: true, button: 0, clientX: cx, clientY: cy, pointerType: 'mouse' }));
                plusBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: cx, clientY: cy }));
                let rows = [];
                for (let i = 0; i < 8; i++) {
                  await sleep(70);
                  rows = Array.from(document.querySelectorAll(itemSel + ', [role="menu"] button, [data-radix-popper-content-wrapper] button')).filter((n) => isEnabled(n) && !before.has(n));
                  if (rows.length > 0) break;
                }
                if (rows.length === 0) {
                  plusBtn.click();
                  for (let i = 0; i < 8; i++) {
                    await sleep(70);
                    rows = Array.from(document.querySelectorAll(itemSel + ', [role="menu"] button, [data-radix-popper-content-wrapper] button')).filter((n) => isEnabled(n) && !before.has(n));
                    if (rows.length > 0) break;
                  }
                }
                const subTrigger = rows.find((item) => /^(?:more(?:\\s+(?:options|tools))?|apps?|connected apps?|connectors?|plugins?|更多(?:选项|工具)?|应用|插件|连接器)$/i.test(splitTextParts(item)[0] || clean(item.getAttribute('aria-label'))));
                if (subTrigger) {
                  const subBefore = new Set([...before, ...rows]);
                  const sr = subTrigger.getBoundingClientRect();
                  const sc = { bubbles: true, composed: true, cancelable: true, view: window, clientX: sr.left + sr.width / 2, clientY: sr.top + sr.height / 2, button: 0 };
                  subTrigger.dispatchEvent(new PointerEvent('pointerover', { ...sc, pointerType: 'mouse' }));
                  subTrigger.dispatchEvent(new MouseEvent('mouseenter', sc));
                  subTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true }));
                  let subRows = [];
                  for (let i = 0; i < 7; i++) {
                    await sleep(70);
                    subRows = Array.from(document.querySelectorAll(itemSel + ', [role="menu"] button, [data-radix-popper-content-wrapper] button')).filter((n) => isEnabled(n) && !subBefore.has(n));
                    if (subRows.length > 0) break;
                  }
                  if (subRows.length === 0) {
                    subTrigger.click();
                    for (let i = 0; i < 7; i++) {
                      await sleep(70);
                      subRows = Array.from(document.querySelectorAll(itemSel + ', [role="menu"] button, [data-radix-popper-content-wrapper] button')).filter((n) => isEnabled(n) && !subBefore.has(n));
                      if (subRows.length > 0) break;
                    }
                  }
                  for (const srNode of [...rows, ...subRows]) addNode(srNode, 'apps-menu');
                } else {
                  for (const rNode of rows) addNode(rNode, 'apps-menu');
                }
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              }
            }

            if (includeGrokSkillsMenu && trigger === '@') {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              await sleep(60);
              const attachBtn = Array.from(document.querySelectorAll('button[data-testid="attach-button"], button[aria-label*="Add files" i]')).find(isEnabled);
              if (attachBtn) {
                if (attachBtn.getAttribute('aria-expanded') !== 'true') attachBtn.click();
                await sleep(260);
                const menuItems = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemcheckbox"]')).filter(isEnabled);
                const skillsItem = menuItems.find((n) => /^(?:skills|技能|connectors?|连接器)$/i.test(splitTextParts(n)[0] || clean(n.getAttribute('aria-label'))));
                if (skillsItem) {
                  skillsItem.click();
                  await sleep(260);
                  const subItems = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemcheckbox"]')).filter(isEnabled);
                  for (const sNode of subItems) {
                    const item = describeNode(sNode, 'apps-menu');
                    if (item) addNode(sNode, 'apps-menu');
                  }
                }
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              }
            }

            return out.slice(0, 60);
          }`,
          {
            trigger,
            query,
            includeAppsMenu: Boolean(opts.includeAppsMenu),
            includeGrokSkillsMenu: Boolean(opts.includeGrokSkillsMenu),
          },
        ),
      )
      .catch(() => [])

    for (const item of discovered ?? []) pushChoice(item)
  } finally {
    if (typeof host.pressKeyInView === 'function') {
      await host.pressKeyInView(viewKey, 'Escape', init.selector).catch(() => {})
    }
    if (typeof host.replaceFocusedTextInView === 'function') {
      await host.replaceFocusedTextInView(viewKey, '', init.selector).catch(() => {})
    }
    await host
      .executeInView(
        viewKey,
        buildViewIife(
          `(selector) => {
            delete window.__aexusComposerBaseline;
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
            const el = document.querySelector(selector);
            if (el) {
              el.focus();
              if (el.isContentEditable) {
                try {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(el);
                  sel?.removeAllRanges();
                  sel?.addRange(range);
                  document.execCommand('delete', false);
                } catch {}
              } else if ('value' in el) {
                const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                if (setter) setter.call(el, '');
                else el.value = '';
                el.dispatchEvent(new Event('input', { bubbles: true }));
              }
            }
          }`,
          init.selector,
        ),
      )
      .catch(() => {})
  }

  return results
}
