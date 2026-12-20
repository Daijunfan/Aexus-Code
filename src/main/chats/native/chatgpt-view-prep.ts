import type { NativeWebHost } from '../../bot-bridge/native-host'
import { DOM_IS_VISIBLE_SNIPPET } from './dom-snippets'
import { buildViewIife, safeJsInt } from './js-eval'

export const CHATGPT_COMPOSER_SELECTOR =
  'div.ProseMirror[role="textbox"][contenteditable="true"], #prompt-textarea[contenteditable="true"], div.ProseMirror[contenteditable="true"], #prompt-textarea'

export type ChatGptPreparedViewResult = {
  ok: boolean
  error?: string
  url?: string
  beforeCount?: number
  beforeLastText?: string
  beforeUserCount?: number
  beforeArticleCount?: number
  hasOpenMenu?: boolean
}

export function buildChatGptPrepareScript(args: {
  wantModel: string
  wantModelCandidates: readonly string[]
  wantEffort: string
  wantTools: readonly string[]
  files: ReadonlyArray<{ name: string; mimeType: string; base64: string }>
}): string {
  return buildViewIife(
    `async (params) => {
      const { wantModel, wantModelCandidates, wantEffort, wantTools, files } = params;
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const isVisible = ${DOM_IS_VISIBLE_SNIPPET};
      const isInsideTurn = node => Boolean(
        node && node.closest('article[data-testid^="conversation-turn-"], section[data-turn], [data-message-author-role], [data-turn]')
      );
      const normModel = s => String(s || '').toLowerCase().replace(/chatgpt/g, 'gpt').replace(/[^a-z0-9]+/g, ' ').trim();
      const wantProModel = wantModelCandidates.some((cand) => /\\bpro\\b/i.test(normModel(cand)));
      const modelMatches = (labelText) => {
        const hay = normModel(labelText);
        if (!hay) return false;
        if (!wantProModel && /\\bpro\\b/i.test(hay)) return false;
        return wantModelCandidates.some((cand) => {
          const needle = normModel(cand);
          if (!needle) return false;
          const compactNeedle = needle.replace(/^gpt\\s+/, '');
          const baseNeedle = needle.replace(/\\s+(?:thinking|instant|reasoning)$/, '').trim();
          const compactBase = baseNeedle.replace(/^gpt\\s+/, '').trim();
          return (
            hay.includes(needle) ||
            (compactNeedle.length >= 3 && hay.includes(compactNeedle)) ||
            (baseNeedle.length >= 5 && hay.includes(baseNeedle)) ||
            (compactBase.length >= 3 && (hay === compactBase || hay === 'gpt ' + compactBase || hay.startsWith('gpt ' + compactBase + ' ')))
          );
        });
      };
      const openRadixTrigger = async (btn) => {
        if (!btn) return;
        const r = btn.getBoundingClientRect();
        const opts = { bubbles: true, composed: true, cancelable: true, isPrimary: true, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerType: 'mouse' };
        try { btn.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch {}
        try { btn.dispatchEvent(new MouseEvent('mousedown', opts)); } catch {}
        try { btn.click(); } catch {}
        await sleep(240);
      };
      const getTurnContainers = () => {
        const articles = document.querySelectorAll('article[data-testid^="conversation-turn-"]');
        if (articles.length > 0) return [...articles];
        return [...document.querySelectorAll('section[data-turn]')];
      };
      const getAssistantTurns = () => {
        const primary = document.querySelectorAll('article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"], section[data-turn="assistant"] [data-message-author-role="assistant"]');
        if (primary.length > 0) return [...primary];
        const byRole = document.querySelectorAll('[data-message-author-role="assistant"]');
        if (byRole.length > 0) return [...byRole];
        return [...document.querySelectorAll('section[data-turn="assistant"], [data-turn="assistant"]')];
      };
      const extractTurnText = (node) => {
        if (!node) return '';
        const mds = [...node.querySelectorAll('.markdown')];
        if (mds.length > 0) {
          return mds.map((m) => (m.innerText || '').trim()).filter(Boolean).join('\\n\\n').trim();
        }
        return (node.innerText || '').trim();
      };
      const findInput = () => {
        for (const sel of [
          'div.ProseMirror[role="textbox"][contenteditable="true"]',
          '#prompt-textarea[contenteditable="true"]',
          'div.ProseMirror[contenteditable="true"]',
          '#prompt-textarea',
          'textarea[data-id="root"]',
        ]) {
          for (const node of document.querySelectorAll(sel)) {
            if (isVisible(node)) return node;
          }
        }
        return null;
      };
      const detectBlocker = () => {
        const href = String(location.href || '');
        const title = String(document.title || '');
        if (/\\/auth\\/login|auth0\\.openai\\.com/i.test(href)) {
          return 'ChatGPT sign-in required. Sign in inside the app first.';
        }
        if (/just a moment|attention required|verify you are human/i.test(title)) {
          return 'ChatGPT security verification is required in the web view.';
        }
        const bodyHead = (document.body?.innerText || '').slice(0, 1200);
        if (/unable to load conversation|conversation not found|a temporary limit is preventing this chat from loading/i.test(bodyHead)) {
          return 'ChatGPT could not load this imported conversation. Open Web View to inspect or start a new chat.';
        }
        return '';
      };
      const initialBlocker = detectBlocker();
      if (initialBlocker) return { ok: false, error: initialBlocker, url: location.href };
      for (let i = 0; i < 20; i++) {
        const stopVis = [...document.querySelectorAll('button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止" i]')]
          .some((b) => isVisible(b) && !isInsideTurn(b));
        if (!stopVis) break;
        await sleep(150);
      }
      let el = findInput();
      for (let i = 0; !el && i < 40; i++) {
        const blocker = detectBlocker();
        if (blocker) return { ok: false, error: blocker, url: location.href };
        await sleep(150);
        el = findInput();
      }
      if (!el) return { ok: false, error: 'ChatGPT input is not ready. Check sign-in status in the web view.' };

      let menuMayBeOpen = false;
      try {
        const tempBtn = document.querySelector('button[aria-label*="Temporary" i], button[aria-label*="临时" i]');
        if (isVisible(tempBtn)) {
          const tempOn = tempBtn.getAttribute('aria-pressed') === 'true';
          const wantTemp = wantTools.includes('temp_chat');
          if (wantTemp !== tempOn) {
            tempBtn.click();
            await sleep(200);
          }
        }
        const effNorm = wantEffort ? wantEffort.toLowerCase().replace(/_/g, ' ').trim() : '';
        const wantProEffort = effNorm === 'pro';
        const effTokens =
          effNorm === 'extra high'
            ? ['extra high', 'extra_high', '极高']
            : effNorm === 'high'
              ? ['high', '高']
              : effNorm === 'medium'
                ? ['medium', '标准', '中']
                : effNorm === 'low' || effNorm === 'instant'
                  ? ['instant', 'low', 'light', '即时', '低']
                  : effNorm
                    ? [effNorm]
                    : [];
        const matchesEffortText = (txt) => {
          const low = String(txt || '').toLowerCase().replace(/_/g, ' ').trim();
          if (!low) return false;
          if (!wantProEffort && /\\bpro\\b/i.test(low)) return false;
          if (effNorm === 'high' && (low.includes('extra high') || low.includes('极高'))) return false;
          return effTokens.some((tok) => low.includes(tok));
        };
        const applyEffortInOpenPopover = async () => {
          if (!effNorm) return false;
          const opt = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]')]
            .find((b) => isVisible(b) && matchesEffortText(b.innerText || b.getAttribute('aria-label') || ''));
          if (opt) {
            opt.click();
            await sleep(200);
            return true;
          }
          const slider = [...document.querySelectorAll('[role="slider"], input[type="range"]')].find(isVisible);
          if (!slider) return false;
          const min = Number(slider.getAttribute('aria-valuemin') ?? slider.min ?? 0);
          const max = Number(slider.getAttribute('aria-valuemax') ?? slider.max ?? 4);
          if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return false;
          const isVertical = slider.getAttribute('aria-orientation') === 'vertical';
          const sliderBox = slider.closest('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper], [role="group"]') || slider.parentElement;
          const readSliderLabel = () => {
            const vt = (slider.getAttribute('aria-valuetext') || '').trim();
            if (vt && !/^\\d+$/.test(vt)) return vt;
            if (sliderBox) {
              const effortLabelRe = /^(?:instant|low|light|standard|medium|high|extra\\s*high|extended|pro|即时|低|中|高|极高|标准)$/i;
              for (const n of sliderBox.querySelectorAll('span, div, p')) {
                if (!isVisible(n) || n.children.length > 1) continue;
                const t = (n.innerText || '').trim();
                if (t && t.length <= 24 && effortLabelRe.test(t)) return t;
              }
            }
            return '';
          };
          const moveTo = async (targetVal) => {
            slider.focus?.();
            if (slider.tagName === 'INPUT' && slider.type === 'range') {
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
              if (setter) setter.call(slider, String(targetVal));
              else slider.value = String(targetVal);
              slider.dispatchEvent(new Event('input', { bubbles: true }));
              slider.dispatchEvent(new Event('change', { bubbles: true }));
              await sleep(100);
              return true;
            }
            for (let g = 0; g < 12; g++) {
              const cur = Number(slider.getAttribute('aria-valuenow') ?? NaN);
              if (!Number.isFinite(cur) || cur === targetVal) return true;
              const key = targetVal > cur ? (isVertical ? 'ArrowUp' : 'ArrowRight') : (isVertical ? 'ArrowDown' : 'ArrowLeft');
              slider.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
              slider.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, bubbles: true, cancelable: true }));
              await sleep(90);
            }
            return Number(slider.getAttribute('aria-valuenow') ?? NaN) === targetVal;
          };
          const curLabel = readSliderLabel();
          if (curLabel && matchesEffortText(curLabel)) return true;
          const labelsByStep = [];
          for (let step = min; step <= max; step++) {
            await moveTo(step);
            const lbl = readSliderLabel();
            labelsByStep.push({ step, lbl });
            if (lbl && matchesEffortText(lbl)) {
              await sleep(140);
              return true;
            }
          }
          if (!wantProEffort) {
            const nonProSteps = labelsByStep.filter((x) => !/\\bpro\\b/i.test(x.lbl || ''));
            const target = effNorm === 'extra high' || effNorm === 'high'
              ? nonProSteps[nonProSteps.length - 1]
              : effNorm === 'instant' || effNorm === 'low'
                ? nonProSteps[0]
                : nonProSteps[Math.floor(nonProSteps.length / 2)];
            if (target) {
              await moveTo(target.step);
              await sleep(140);
              return true;
            }
          }
          return false;
        };

        const switcher = document.querySelector('button[data-testid="model-switcher-dropdown-button"], button[aria-label*="Model selector" i]');
        const currentSwitcherText = switcher ? (switcher.innerText || switcher.getAttribute('aria-label') || '') : '';
        const currentlyOnPro = /\\bpro\\b/i.test(normModel(currentSwitcherText));
        let effortApplied = false;
        if (isVisible(switcher) && (
          (wantModel && wantModel.toLowerCase() !== 'auto' && wantModel !== '自动' && !modelMatches(currentSwitcherText)) ||
          (!wantProModel && currentlyOnPro) ||
          Boolean(effNorm)
        )) {
          await openRadixTrigger(switcher);
          if ((wantModel && wantModel.toLowerCase() !== 'auto' && wantModel !== '自动' && !modelMatches(currentSwitcherText)) || (!wantProModel && currentlyOnPro)) {
            let opts = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [data-testid^="model-switcher-"]')].filter(isVisible);
            let match = wantModel && wantModel.toLowerCase() !== 'auto' && wantModel !== '自动'
              ? opts.find(b => modelMatches(b.innerText || b.getAttribute('aria-label') || ''))
              : null;
            if (!match) {
              const moreSub = opts.find(b => /^(?:more\\s+models|legacy\\s+models|other\\s+models|更多模型|旧版模型)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim().split('\\n')[0]));
              if (moreSub) {
                const r = moreSub.getBoundingClientRect();
                moreSub.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerType: 'mouse' }));
                moreSub.click();
                await sleep(260);
                opts = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [data-testid^="model-switcher-"]')].filter(isVisible);
                match = wantModel && wantModel.toLowerCase() !== 'auto' && wantModel !== '自动'
                  ? opts.find(b => modelMatches(b.innerText || b.getAttribute('aria-label') || ''))
                  : null;
              }
            }
            if (!match && !wantProModel && currentlyOnPro) {
              match = opts.find(b => {
                const hay = normModel(b.innerText || b.getAttribute('aria-label') || '');
                return hay && !/\\bpro\\b|research/i.test(hay) && /6 2|thinking/i.test(hay);
              }) || opts.find(b => {
                const hay = normModel(b.innerText || b.getAttribute('aria-label') || '');
                return hay && !/\\bpro\\b|research/i.test(hay);
              });
            }
            if (match) {
              match.click();
              await sleep(260);
              if (effNorm && !document.querySelector('[role="slider"], input[type="range"]')) {
                const sw2 = document.querySelector('button[data-testid="model-switcher-dropdown-button"], button[aria-label*="Model selector" i]');
                if (isVisible(sw2)) await openRadixTrigger(sw2);
              }
            }
          }
          if (effNorm) {
            effortApplied = await applyEffortInOpenPopover();
          }
          if (document.querySelector('[role="menu"], [role="listbox"], [role="slider"]')) {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await sleep(100);
          }
        }
        if (effNorm && !effortApplied) {
          const effTrigger = [...document.querySelectorAll('form button, header button')].find(
            b => isVisible(b) && /(?:effort|thinking|instant|low|medium|high|extra high|pro|思考|极高|标准)/i.test(b.getAttribute('aria-label') || b.innerText || '') && !/send|发送|stop|停止|voice|语音|attach|上传|model selector/i.test(b.getAttribute('aria-label') || '') && b.getAttribute('data-testid') !== 'model-switcher-dropdown-button'
          );
          const curEffTxt = effTrigger ? ((effTrigger.innerText || '') + ' ' + (effTrigger.getAttribute('aria-label') || '')) : '';
          if (effTrigger && (!matchesEffortText(curEffTxt) || (!wantProEffort && /\\bpro\\b/i.test(curEffTxt)))) {
            await openRadixTrigger(effTrigger);
            effortApplied = await applyEffortInOpenPopover();
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await sleep(80);
          }
        }
        if (!wantProModel && !wantProEffort) {
          const swAfter = document.querySelector('button[data-testid="model-switcher-dropdown-button"], button[aria-label*="Model selector" i]');
          const swLabel = swAfter ? (swAfter.innerText || swAfter.getAttribute('aria-label') || '').trim() : '';
          const effBtnAfter = [...document.querySelectorAll('form button, header button')].find(
            b => isVisible(b) && /(?:^|\\s)pro(?:$|\\s)/i.test((b.innerText || '').trim()) && b.getAttribute('data-testid') !== 'model-switcher-dropdown-button' && !/upgrade|plus|business|team|enterprise/i.test(b.innerText || '')
          );
          if (/\\bpro\\b/i.test(normModel(swLabel)) || effBtnAfter) {
            return {
              ok: false,
              error: 'Refused to send on ChatGPT Pro to protect Pro quota (active switcher="' + swLabel + '", effort="' + (effBtnAfter?.innerText || '').trim() + '").',
              url: location.href,
            };
          }
        }
        const toolLabelMap = {
          web_search: ['search', 'web search', '联网搜索', '搜索'],
          deep_research: ['deep research', '深度研究'],
          image: ['create image', 'image', '创建图像', '生成图片'],
          canvas: ['canvas', '画布'],
          think: ['think', 'reason', '深度思考', '思考'],
        };
        const formScope = el.closest('form') || document;
        const findActiveToolPill = (labels) =>
          [...formScope.querySelectorAll('button, [role="button"]')].find((b) => {
            if (!isVisible(b) || b.closest('nav, aside, [role="navigation"]')) return false;
            const tid = (b.getAttribute('data-testid') || '').toLowerCase();
            if (tid === 'composer-plus-btn' || tid === 'send-button' || tid === 'stop-button' || tid === 'model-switcher-dropdown-button') return false;
            if (b.getAttribute('type') === 'submit') return false;
            const labelTxt = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).trim().toLowerCase();
            if (!labelTxt || labelTxt.length > 64) return false;
            if (!labels.some((l) => labelTxt.includes(l))) return false;
            const cls = typeof b.className === 'string' ? b.className : '';
            return (
              b.getAttribute('aria-pressed') === 'true' ||
              b.getAttribute('aria-checked') === 'true' ||
              b.getAttribute('data-state') === 'on' ||
              tid.includes('pill') ||
              /(?:remove|deselect|close|取消|移除)/i.test(b.getAttribute('aria-label') || '') ||
              /interactive-label-accent|bg-token-interactive-bg-accent/i.test(cls)
            );
          });

        for (const [tid, labels] of Object.entries(toolLabelMap)) {
          if (wantTools.includes(tid)) continue;
          const activePill = findActiveToolPill(labels);
          if (activePill) {
            const closeInner = activePill.querySelector('button[aria-label*="Remove" i], button[aria-label*="Close" i], button[aria-label*="移除"], button[aria-label*="取消"]');
            (closeInner && isVisible(closeInner) ? closeInner : activePill).click();
            await sleep(180);
          }
        }

        const requestedMenuTools = wantTools.filter(t => t in toolLabelMap);
        for (const tid of requestedMenuTools) {
          const labels = toolLabelMap[tid];
          if (findActiveToolPill(labels)) continue;
          const directBtn = [...formScope.querySelectorAll('button, [role="button"]')].find((b) => {
            if (!isVisible(b) || b.closest('nav, aside, [role="navigation"]')) return false;
            const bTid = (b.getAttribute('data-testid') || '').toLowerCase();
            if (bTid === 'composer-plus-btn' || bTid === 'send-button' || bTid === 'stop-button') return false;
            const txt = (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase();
            return txt && txt.length <= 32 && labels.some((l) => txt === l || txt.includes(l));
          });
          if (directBtn) {
            directBtn.click();
            await sleep(180);
            continue;
          }
          const plusBtn = document.querySelector('form button[data-testid="composer-plus-btn"], form button[aria-label*="Tools" i], form button[aria-label*="工具"], form button[aria-label*="Add files and more" i]');
          if (isVisible(plusBtn)) {
            plusBtn.click();
            await sleep(220);
            const item = [...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"]')]
              .find(b => isVisible(b) && labels.some(l => (b.innerText || b.getAttribute('aria-label') || '').toLowerCase().includes(l)));
            if (item) {
              item.click();
              await sleep(200);
            } else {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              await sleep(80);
            }
          }
        }
        if (document.querySelector('[role="menu"], [role="listbox"]')) {
          menuMayBeOpen = true;
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await sleep(80);
        }
      } catch {
        // Non-fatal: continue with submission even if optional toolbar selectors changed.
      }

      el = findInput() || el;
      const isExistingConversation = /\\/c\\/[a-f0-9-]{8,}/i.test(location.href);
      if (isExistingConversation && getAssistantTurns().length === 0) {
        for (let i = 0; i < 25 && getAssistantTurns().length === 0; i++) {
          const blocker = detectBlocker();
          if (blocker) return { ok: false, error: blocker, url: location.href };
          await sleep(160);
        }
      }
      const initialTurns = getAssistantTurns();
      const beforeCount = initialTurns.length;
      const beforeLastTurn = initialTurns[initialTurns.length - 1];
      const beforeLastText = extractTurnText(beforeLastTurn);
      const beforeUserCount = document.querySelectorAll('[data-message-author-role="user"], section[data-turn="user"]').length;
      const beforeArticleCount = getTurnContainers().length;
      if (files.length > 0) {
        const dt = new DataTransfer();
        for (const f of files) {
          const bin = atob(f.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dt.items.add(new File([bytes], f.name, { type: f.mimeType }));
        }
        const fileInput = document.querySelector('form input[type="file"], input[type="file"]');
        if (fileInput) {
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(600);
        }
      }

      el = findInput() || el;
      el.focus();
      if (el.isContentEditable) {
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          sel?.removeAllRanges();
          sel?.addRange(range);
        } catch {}
      } else if (typeof el.select === 'function') {
        el.select();
      }
      const hasOpenMenu = menuMayBeOpen || Boolean(document.querySelector('[role="menu"], [role="listbox"]'));
      return { ok: true, url: location.href, beforeCount, beforeLastText, beforeUserCount, beforeArticleCount, hasOpenMenu };
    }`,
    args,
  )
}

export async function pickChatGptOfficialMentions(opts: {
  host: NativeWebHost
  viewKey: string
  requestedMentions: readonly string[]
}): Promise<string[]> {
  const { host, viewKey, requestedMentions } = opts
  const confirmedMentions: string[] = []
  const mentionsToPick = requestedMentions.filter(Boolean)
  if (mentionsToPick.length === 0 || typeof host.replaceFocusedTextInView !== 'function') {
    return confirmedMentions
  }

  const stripTrailingChatGptTypedMention = async (typedSuffix: string): Promise<boolean> =>
    Boolean(
      await host
        .executeInView<boolean>(
          viewKey,
          buildViewIife(
            `(inputSel, suffix) => {
              const el = document.querySelector(inputSel);
              if (!el) return false;
              const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
              let lastText = null;
              let n;
              while ((n = walker.nextNode())) lastText = n;
              if (lastText && typeof lastText.nodeValue === 'string') {
                const trimmedEnd = lastText.nodeValue.trimEnd();
                if (trimmedEnd.toLowerCase().endsWith(suffix.toLowerCase())) {
                  lastText.nodeValue = trimmedEnd.slice(0, trimmedEnd.length - suffix.length).trimEnd();
                  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
                  return true;
                }
              }
              return false;
            }`,
            CHATGPT_COMPOSER_SELECTOR,
            typedSuffix,
          ),
        )
        .catch(() => false),
    )

  const tryClickChatGptMention = async (label: string, attempts = 8): Promise<boolean> => {
    const safeAttempts = safeJsInt(attempts, 8, 1, 50)
    return Boolean(
      await host.executeInView<boolean>(
        viewKey,
        buildViewIife(
          `async (want, maxAttempts) => {
            const norm = (s) => String(s || '').toLowerCase().replace(/[-_\\s]+/g, '');
            const wantNorm = norm(want);
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const isVis = ${DOM_IS_VISIBLE_SNIPPET};
            const sel = '[role="option"], [role="menuitem"], [role="menuitemradio"], [cmdk-item], [data-radix-popper-content-wrapper] button';
            for (let i = 0; i < maxAttempts; i++) {
              const opts = Array.from(document.querySelectorAll(sel)).filter(isVis);
              const exact = opts.find((b) => {
                const txt = (b.innerText || b.getAttribute('aria-label') || '').trim().split('\\n')[0].toLowerCase();
                return txt === want || norm(txt) === wantNorm;
              });
              const partial = exact || opts.find((b) => {
                const txt = (b.innerText || b.getAttribute('aria-label') || '').trim().split('\\n')[0].toLowerCase();
                return txt.includes(want) || norm(txt).includes(wantNorm);
              });
              if (partial) {
                partial.click();
                await sleep(200);
                return true;
              }
              await sleep(90);
            }
            return false;
          }`,
          label.trim().toLowerCase(),
          safeAttempts,
        ),
      ),
    )
  }

  for (const label of mentionsToPick) {
    const append = confirmedMentions.length > 0
    await host.replaceFocusedTextInView(viewKey, append ? ' @' : '@', CHATGPT_COMPOSER_SELECTOR, { append })
    await new Promise((r) => setTimeout(r, 200))
    await host.replaceFocusedTextInView(viewKey, label, CHATGPT_COMPOSER_SELECTOR, { append: true })
    let picked = await tryClickChatGptMention(label, 8)
    if (!picked && /[-_]/.test(label)) {
      const prefix = label.split(/[-_]/)[0] || label
      if (append) {
        await stripTrailingChatGptTypedMention(`@${label}`)
        await host.replaceFocusedTextInView(viewKey, ` @${prefix}`, CHATGPT_COMPOSER_SELECTOR, { append: true })
      } else {
        await host.replaceFocusedTextInView(viewKey, `@${prefix}`, CHATGPT_COMPOSER_SELECTOR)
      }
      picked = await tryClickChatGptMention(label, 6)
      if (!picked && append) {
        await stripTrailingChatGptTypedMention(`@${prefix}`)
      }
    }
    if (!picked) {
      if (typeof host.pressKeyInView === 'function') {
        await host.pressKeyInView(viewKey, 'Escape', CHATGPT_COMPOSER_SELECTOR).catch(() => {})
      }
      if (append) {
        await stripTrailingChatGptTypedMention(`@${label}`)
      } else {
        await host.replaceFocusedTextInView(viewKey, '', CHATGPT_COMPOSER_SELECTOR)
      }
      picked = Boolean(
        await host.executeInView<boolean>(
          viewKey,
          buildViewIife(
            `async (want) => {
              const norm = (s) => String(s || '').toLowerCase().replace(/[-_\\s]+/g, '');
              const wantNorm = norm(want);
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const isVis = ${DOM_IS_VISIBLE_SNIPPET};
              const plus = Array.from(document.querySelectorAll('button[data-testid="composer-plus-btn"], button[aria-label*="Add files" i], button[aria-label*="添加文件"]')).find(isVis);
              if (!plus) return false;
              const r = plus.getBoundingClientRect();
              plus.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, cancelable: true, isPrimary: true, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerType: 'mouse' }));
              await sleep(240);
              let items = Array.from(document.querySelectorAll('[role="menuitem"], [role="option"], [data-radix-popper-content-wrapper] button')).filter(isVis);
              if (!items.length) { plus.click(); await sleep(240); items = Array.from(document.querySelectorAll('[role="menuitem"], [role="option"], [data-radix-popper-content-wrapper] button')).filter(isVis); }
              const sub = items.find((b) => /^(?:more|apps?|connected apps?|connectors?|plugins?|更多|应用|插件)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim().split('\\n')[0]));
              if (sub) {
                sub.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, composed: true }));
                sub.click();
                await sleep(260);
                items = Array.from(document.querySelectorAll('[role="menuitem"], [role="option"], [data-radix-popper-content-wrapper] button')).filter(isVis);
              }
              const hit = items.find((b) => {
                const txt = (b.innerText || b.getAttribute('aria-label') || '').toLowerCase();
                return txt.includes(want) || norm(txt).includes(wantNorm);
              });
              if (hit) { hit.click(); await sleep(200); return true; }
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              return false;
            }`,
            label.trim().toLowerCase(),
          ),
        ),
      )
    }
    if (picked) confirmedMentions.push(label)
  }

  return confirmedMentions
}
