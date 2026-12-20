import { DOM_IS_VISIBLE_SNIPPET } from './dom-snippets'
import { buildViewIife, safeJsInt } from './js-eval'
import {
  GROK_AUTH_REQUIRED_MSG,
  GROK_CHALLENGE_MESSAGE,
  GROK_INPUT_SELECTORS,
  GROK_STOP_SELECTORS,
} from './grok-protocol'

export type GrokStagedFile = {
  name: string
  mimeType: string
  base64: string
}

export type GrokPrepareViewOptions = {
  wantModel: string
  wantEffort: string
  wantBuilder: boolean
  wantTools: readonly string[]
  connectors: readonly string[]
  nativeSkills: readonly string[]
  files: readonly GrokStagedFile[]
}

export type GrokPrepareViewResult = {
  ok: boolean
  challengeRequired?: boolean
  authRequired?: boolean
  error?: string
  url?: string
  beforeCount?: number
  beforeImgCount?: number
  activatedViaMenu?: string[]
}

export type GrokViewPollSnapshot = {
  count: number
  text: string
  generating: boolean
  imageGenerating: boolean
  challenge?: boolean
  loginWall?: boolean
  liveImages: Array<{ key: string; src: string }>
  url: string
}

/** Static parenthesized IIFE for Grok `triggerInteractiveAction` `responseEvalScript` (zero runtime interpolation). */
export const GROK_ACTION_RESPONSE_EVAL_SCRIPT = buildViewIife(`() => {
  const isVis = ${DOM_IS_VISIBLE_SNIPPET};
  const nodes = document.querySelectorAll('[data-testid="assistant-message"] .response-content-markdown, .response-content-markdown');
  const last = nodes[nodes.length - 1];
  const stopVis = Array.from(document.querySelectorAll('button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止" i]')).some(isVis);
  return { text: (last?.innerText || '').trim(), generating: stopVis, url: location.href };
}`)

export function buildGrokStopViewScript(): string {
  return buildViewIife(
    `(selectors) => {
      for (const sel of selectors) {
        const btn = document.querySelector(sel);
        if (btn) {
          btn.click();
          return true;
        }
      }
      return false;
    }`,
    GROK_STOP_SELECTORS,
  )
}

export function buildGrokPrepareViewScript(opts: GrokPrepareViewOptions): string {
  return buildViewIife(
    `async (cfg) => {
      const wantModel = String(cfg?.wantModel || '');
      const wantEffort = String(cfg?.wantEffort || '');
      const wantBuilder = Boolean(cfg?.wantBuilder);
      const wantTools = Array.isArray(cfg?.wantTools) ? cfg.wantTools : [];
      const connectors = Array.isArray(cfg?.connectors) ? cfg.connectors : [];
      const nativeSkills = Array.isArray(cfg?.nativeSkills) ? cfg.nativeSkills : [];
      const files = Array.isArray(cfg?.files) ? cfg.files : [];
      const inputSelectors = Array.isArray(cfg?.inputSelectors) ? cfg.inputSelectors : ['textarea'];
      const challengeMsg = String(cfg?.challengeMsg || '');
      const authMsg = String(cfg?.authMsg || '');
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const isVisible = ${DOM_IS_VISIBLE_SNIPPET};
      const isNavExcluded = (node) => Boolean(node?.closest?.('nav, aside, [role="navigation"]'));
      const isCloudflareChallenge = () => {
        const title = document.title || '';
        const body = (document.body?.innerText || '').slice(0, 2000);
        return /Just a moment|Attention Required|Security Verification|Cloudflare/i.test(title) ||
          /Just a moment|Performing security verification|cf-browser-verification|challenges\\.cloudflare\\.com/i.test(body);
      };
      const isLoginWall = () => {
        if (/accounts\\.x\\.ai|\\/sign-in|\\/login/i.test(location.href)) return true;
        const dialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
        if (dialog && isVisible(dialog)) {
          const dt = (dialog.innerText || '').slice(0, 600);
          if (/sign\\s*in\\s*to\\s*grok|create\\s*an?\\s*account|continue\\s*with\\s*(?:x|google|apple)|登录\\s*grok/i.test(dt)) return true;
        }
        return false;
      };
      if (isCloudflareChallenge()) {
        return { ok: false, challengeRequired: true, error: challengeMsg };
      }
      if (isLoginWall()) {
        return { ok: false, authRequired: true, error: authMsg };
      }
      const findInput = () => {
        for (const sel of inputSelectors) {
          const node = document.querySelector(sel);
          if (isVisible(node)) return node;
        }
        return null;
      };
      let el = findInput();
      for (let i = 0; !el && i < 40; i++) {
        if (isCloudflareChallenge()) {
          return { ok: false, challengeRequired: true, error: challengeMsg };
        }
        await sleep(150);
        el = findInput();
      }
      if (!el) return { ok: false, error: 'Grok input is not ready. Check sign-in status in the web view.' };

      try {
        const composerScope = el.closest('form, [class*="query-bar" i], [class*="composer" i]') || document;
        const isBtnActive = (b) =>
          b.getAttribute('aria-pressed') === 'true' ||
          b.getAttribute('aria-checked') === 'true' ||
          b.getAttribute('data-state') === 'on' ||
          /\\b(?:active|selected|checked)\\b|bg-button-filled/i.test(String(b.className || ''));

        if (wantBuilder) {
          const builderRe = /^(?:build|builder|grok\\s*build|build\\s*mode|构建|构建模式)$/i;
          const isModeActive = (n) =>
            Boolean(
              n &&
                (isBtnActive(n) ||
                  n.getAttribute('aria-selected') === 'true' ||
                  /selected|active|checked/i.test(String(n.className || ''))),
            );
          const findBuilderBtn = () =>
            [...document.querySelectorAll('button, [role="tab"], [role="radio"], [role="menuitem"], [role="menuitemradio"], a')].find((b) => {
              if (!isVisible(b)) return false;
              const txt = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').trim();
              return txt.length > 0 && txt.length <= 28 && builderRe.test(txt);
            });
          let buildBtn = findBuilderBtn();
          if (!buildBtn) {
            const modeTrigger = [...document.querySelectorAll('button[aria-haspopup="menu"], button[aria-label*="Mode" i], button[data-testid*="mode" i]')]
              .find((b) => isVisible(b) && !isNavExcluded(b));
            if (modeTrigger) {
              modeTrigger.click();
              await sleep(220);
              buildBtn = findBuilderBtn();
            }
          }
          if (buildBtn) {
            if (!isModeActive(buildBtn)) {
              buildBtn.click();
              await sleep(320);
            }
          } else {
            return { ok: false, error: 'Grok Builder Mode was not detected on grok.com for this account; message was not sent. Check account access in the web view.' };
          }
        }

        const wantTemp = wantTools.includes('temp_chat');
        const tempBtn = [...document.querySelectorAll('button, [role="button"]')].find((b) => {
          if (!isVisible(b) || isNavExcluded(b)) return false;
          const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')).toLowerCase();
          return /private\\s*chat|temporary\\s*chat|ghost\\s*mode|无痕对话|临时对话|隐私对话/.test(lbl);
        });
        if (tempBtn && isBtnActive(tempBtn) !== wantTemp) {
          tempBtn.click();
          await sleep(200);
        }

        if (wantModel) {
          const normM = wantModel.trim().toLowerCase();
          const modelTokens =
            normM === 'grok-3' || normM === 'auto' || normM === '自动'
              ? ['auto', '自动', 'grok 3']
              : normM === 'grok-3-fast' || normM === 'fast'
                ? ['fast', '快速']
                : normM === 'grok-3-reasoning' || normM === 'expert'
                  ? ['expert', '专家']
                  : normM === 'grok-3-heavy' || normM === 'heavy'
                    ? ['heavy', '重型']
                    : [normM];
          const modelBtn = [...composerScope.querySelectorAll('button[aria-haspopup="menu"], button[aria-label*="Model" i], button[data-testid*="model" i]')]
            .concat([...document.querySelectorAll('header button[aria-haspopup="menu"]')])
            .find((b) => {
              if (!isVisible(b) || isNavExcluded(b)) return false;
              const txt = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase();
              return /grok|auto|fast|expert|heavy|model|模型/.test(txt) && !/attach|upload|voice|send|submit/i.test(txt);
            });
          const curModelTxt = (modelBtn?.innerText || '').trim().toLowerCase();
          if (modelBtn && !modelTokens.some((tok) => curModelTxt === tok || curModelTxt.startsWith(tok + '\\n'))) {
            modelBtn.click();
            await sleep(220);
            const menuOpts = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], [data-radix-popper-content-wrapper] button')]
              .filter((n) => isVisible(n) && !isNavExcluded(n));
            const hit = menuOpts.find((n) => {
              const firstLine = (n.innerText || n.getAttribute('aria-label') || '').split('\\n')[0].trim().toLowerCase();
              return modelTokens.some((tok) => firstLine === tok || firstLine.includes(tok));
            });
            if (hit) {
              hit.click();
              await sleep(200);
            } else {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              await sleep(80);
            }
          }
        }

        const effLow = wantEffort.trim().toLowerCase();
        const wantDeeper = effLow === 'deeper_search' || effLow === 'deepersearch';
        const wantDeep = wantDeeper || effLow === 'deep_search' || effLow === 'deepsearch' || wantTools.includes('deep_research');
        const wantThink = !wantDeep && (effLow === 'think' || effLow === 'high' || wantTools.includes('think'));
        const toggleComposerPill = async (re, wantOn) => {
          const btn = [...composerScope.querySelectorAll('button, [role="button"]')].find((b) => {
            if (!isVisible(b) || isNavExcluded(b)) return false;
            const txt = (b.innerText || b.getAttribute('aria-label') || '').trim();
            return txt.length > 0 && txt.length <= 28 && re.test(txt);
          });
          if (btn && isBtnActive(btn) !== wantOn) {
            btn.click();
            await sleep(180);
            return true;
          }
          return false;
        };
        await toggleComposerPill(/^(?:think|思考)$/i, wantThink);
        await toggleComposerPill(/^(?:deep\\s*search|deeper\\s*search|深度搜索|更深搜索)$/i, wantDeep);
        if (wantDeeper) {
          const deeperOpt = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], button')]
            .find((b) => isVisible(b) && !isNavExcluded(b) && /deeper\\s*search|更深搜索/i.test(b.innerText || b.getAttribute('aria-label') || ''));
          if (deeperOpt && !isBtnActive(deeperOpt)) {
            deeperOpt.click();
            await sleep(180);
          }
        }
        if (wantTools.includes('image')) {
          await toggleComposerPill(/^(?:create\\s*images?|image|生成图片|生图)$/i, true);
        }
      } catch {
        // Non-fatal: continue submission even if Grok toolbar layout changed.
      }

      el = findInput() || el;
      const beforeCount = document.querySelectorAll('[data-testid="assistant-message"] .response-content-markdown, .response-content-markdown, [data-response-markdown="true"]').length;
      const beforeImgCount = document.querySelectorAll('[data-testid="assistant-message"] img, img[src*="assets.grok.com"], img[src*="imagine-public"]').length;

      if (files.length > 0) {
        const dt = new DataTransfer();
        for (const f of files) {
          const bin = atob(f.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dt.items.add(new File([bytes], f.name, { type: f.mimeType }));
        }
        const fileInput = document.querySelector('input[type="file"]');
        if (fileInput) {
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(600);
        }
      }

      const activatedViaMenu = new Set();
      if (connectors.length > 0) {
        const attachBtn = document.querySelector('button[data-testid="attach-button"], button[aria-label*="Attach" i], button[aria-label*="Add files" i], button[aria-label*="Connector" i]');
        if (attachBtn && isVisible(attachBtn)) {
          attachBtn.click();
          await sleep(240);
          let items = [...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="option"], [data-radix-popper-content-wrapper] button, button')].filter(isVisible);
          const subEntry = items.find((node) => {
            const txt = (node.innerText || node.getAttribute('aria-label') || '').trim().split('\\n')[0] || '';
            return /^(?:connectors?|connected\\s*apps?|mcp|apps?|plugins?|tools?|连接器|插件|应用|工具)$/i.test(txt);
          });
          if (subEntry) {
            subEntry.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, composed: true }));
            subEntry.click();
            await sleep(260);
            items = [...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="option"], [data-radix-popper-content-wrapper] button, button')].filter(isVisible);
          }
          for (const target of connectors) {
            const needle = String(target || '').toLowerCase().replace(/[-_\\s]+/g, '');
            const match = items.find((node) => {
              const txt = (node.innerText || node.getAttribute('aria-label') || '').trim().toLowerCase().replace(/[-_\\s]+/g, '');
              return txt && (txt === needle || txt.includes(needle));
            });
            if (match) {
              if (match.getAttribute('aria-checked') !== 'true') match.click();
              activatedViaMenu.add(target);
              await sleep(140);
            }
          }
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await sleep(80);
        }
      }

      if (nativeSkills.length > 0) {
        for (const targetSkill of nativeSkills) {
          const attachBtn = document.querySelector('button[data-testid="attach-button"], button[aria-label*="Attach" i], button[aria-label*="Add files" i]');
          if (!attachBtn) break;
          attachBtn.click();
          await sleep(220);
          const menuNodes = [...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="option"], button')].filter(isVisible);
          const skillsEntry = menuNodes.find((node) => {
            const txt = (node.innerText || node.getAttribute('aria-label') || '').trim();
            return /^(?:skills?|技能)$/i.test(txt) || /\\bskills?\\b/i.test(txt);
          });
          if (skillsEntry) {
            skillsEntry.click();
            await sleep(240);
          }
          const skillNodes = [...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="option"], button')].filter(isVisible);
          const wantKey = String(targetSkill || '').toLowerCase().replace(/\\s+/g, ' ').trim();
          const exactSkill = skillNodes.find((node) => {
            const txt = (node.innerText || node.getAttribute('aria-label') || '').trim().toLowerCase().replace(/\\s+/g, ' ');
            const firstLine = txt.split('\\n')[0]?.trim() || txt;
            return firstLine === wantKey || txt === wantKey;
          }) || skillNodes.find((node) => {
            const txt = (node.innerText || node.getAttribute('aria-label') || '').trim().toLowerCase().replace(/\\s+/g, ' ');
            return txt.includes(wantKey);
          });
          if (exactSkill) {
            exactSkill.click();
            await sleep(160);
          } else {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await sleep(80);
          }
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
      return { ok: true, url: location.href, beforeCount, beforeImgCount, activatedViaMenu: [...activatedViaMenu] };
    }`,
    {
      ...opts,
      inputSelectors: GROK_INPUT_SELECTORS,
      challengeMsg: GROK_CHALLENGE_MESSAGE,
      authMsg: GROK_AUTH_REQUIRED_MSG,
    },
  )
}

export function buildGrokClickMentionScript(label: string): string {
  return buildViewIife(
    `async (rawLabel) => {
      const want = String(rawLabel || '').trim().toLowerCase();
      const norm = (s) => String(s || '').toLowerCase().replace(/[-_\\s]+/g, '');
      const wantNorm = norm(want);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const isVis = ${DOM_IS_VISIBLE_SNIPPET};
      const sel = '[role="option"], [role="menuitem"], [role="menuitemradio"], [cmdk-item], [data-radix-popper-content-wrapper] button, [data-testid*="mention"] button, [class*="mention"] button, [class*="suggestion"] button';
      for (let i = 0; i < 8; i++) {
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
          await sleep(180);
          return true;
        }
        await sleep(90);
      }
      return false;
    }`,
    label,
  )
}

export function buildGrokRemoveTrailingDraftScript(inputSelector: string, suffix: string): string {
  return buildViewIife(
    `(selector, rawSuffix) => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const el = document.querySelector(String(selector || ''));
      if (!el) return false;
      const suffix = String(rawSuffix || '');
      if (!el.isContentEditable && typeof el.value === 'string') {
        const trimmed = el.value.trimEnd();
        if (trimmed.toLowerCase().endsWith(suffix.toLowerCase())) {
          el.value = trimmed.slice(0, trimmed.length - suffix.length).trimEnd();
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        }
        return false;
      }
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
    inputSelector,
    suffix,
  )
}

export function buildGrokSubmitViewScript(finalPrompt: string, hasBoundMentions: boolean): string {
  return buildViewIife(
    `async (rawPrompt, boundMentions, inputSelectors) => {
      const finalPrompt = String(rawPrompt ?? '');
      const hasBoundMentions = Boolean(boundMentions);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const isVisible = ${DOM_IS_VISIBLE_SNIPPET};
      const findInput = () => {
        for (const sel of inputSelectors) {
          const node = document.querySelector(sel);
          if (isVisible(node)) return node;
        }
        return null;
      };
      const el = findInput();
      if (!el) return { ok: false, error: 'Grok input was unmounted. Please try again.' };
      const getText = () => (el.isContentEditable ? (el.innerText || el.textContent || '') : (el.value || '')).trim();
      const selectAllInEl = () => {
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
      };

      const expected = norm(finalPrompt);
      const matchesTarget = (actual) => {
        const a = norm(actual);
        if (!expected) return true;
        if (a === expected || a.includes(expected)) return true;
        if (expected.length > 140) {
          const head = expected.slice(0, 48);
          const tail = expected.slice(-48);
          if (head && tail && a.includes(head) && a.includes(tail)) return true;
        }
        return false;
      };
      if (expected && !hasBoundMentions && !matchesTarget(getText())) {
        if (!el.isContentEditable) {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, finalPrompt);
          else el.value = finalPrompt;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(60);
        } else {
          selectAllInEl();
          document.execCommand('selectAll', false);
          document.execCommand('delete', false);
          if (norm(getText()).length > 0) {
            const emptyP = document.createElement('p');
            emptyP.appendChild(document.createElement('br'));
            el.replaceChildren(emptyP);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
            await sleep(60);
          }
          selectAllInEl();
          try {
            const dt = new DataTransfer();
            dt.setData('text/plain', finalPrompt);
            el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
            await sleep(90);
          } catch {}
          if (!matchesTarget(getText())) {
            selectAllInEl();
            document.execCommand('selectAll', false);
            document.execCommand('delete', false);
            document.execCommand('insertText', false, finalPrompt);
            await sleep(70);
          }
          if (!matchesTarget(getText())) {
            const nodes = finalPrompt.split(/\\r?\\n/).map((line) => {
              const p = document.createElement('p');
              if (line) p.textContent = line;
              else p.appendChild(document.createElement('br'));
              return p;
            });
            el.replaceChildren(...nodes);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: finalPrompt }));
            await sleep(90);
          }
        }
      }
      if (expected && !hasBoundMentions && !matchesTarget(getText())) {
        return { ok: false, error: 'Grok input verification failed; send aborted.' };
      }

      const sendSelector = [
        'form button[type="submit"]:not([disabled])',
        'button[type="submit"]:not([disabled])',
        'button[aria-label*="Submit" i]:not([disabled])',
        'button[aria-label*="Send" i]:not([disabled])',
        'button[aria-label*="发送" i]:not([disabled])',
      ].join(', ');
      const findSendButton = () => {
        const candidates = [...document.querySelectorAll(sendSelector)];
        return candidates.find((b) => {
          if (!isVisible(b) || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
          const label = [b.getAttribute('aria-label') || '', b.getAttribute('data-testid') || '', b.innerText || ''].join(' ');
          return !/(?:stop|停止|attach|upload|上传|voice|语音)/i.test(label);
        }) || null;
      };

      let btn = null;
      const pollDeadline = Date.now() + 2500;
      while (!btn && Date.now() < pollDeadline) {
        btn = findSendButton();
        if (btn) break;
        await sleep(80);
      }
      if (!btn) return { ok: false, error: 'Grok send button is not ready.' };
      btn.click();
      return { ok: true, url: location.href };
    }`,
    finalPrompt,
    hasBoundMentions,
    GROK_INPUT_SELECTORS,
  )
}

export function buildGrokPollViewSnapshotScript(beforeCount: number, beforeImgCount: number): string {
  return buildViewIife(
    `async (baseCount, baseImgCount) => {
      const beforeCount = Number(baseCount) || 0;
      const beforeImgCount = Number(baseImgCount) || 0;
      const isVisible = ${DOM_IS_VISIBLE_SNIPPET};
      const title = document.title || '';
      const bodyHead = (document.body?.innerText || '').slice(0, 1200);
      const challenge = /Just a moment|Attention Required|Security Verification|Cloudflare/i.test(title) ||
        /Just a moment|Performing security verification|cf-browser-verification|challenges\\.cloudflare\\.com/i.test(bodyHead);
      const dialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
      const loginWall = /accounts\\.x\\.ai|\\/sign-in|\\/login/i.test(location.href) ||
        Boolean(dialog && isVisible(dialog) && /sign\\s*in\\s*to\\s*grok|create\\s*an?\\s*account|continue\\s*with\\s*(?:x|google|apple)|登录\\s*grok/i.test((dialog.innerText || '').slice(0, 600)));
      const nodes = document.querySelectorAll('[data-testid="assistant-message"] .response-content-markdown, .response-content-markdown, [data-response-markdown="true"]');
      const last = nodes[nodes.length - 1];
      const msgTurns = document.querySelectorAll('[data-testid="assistant-message"]');
      const lastTurn = msgTurns[msgTurns.length - 1] || last?.closest('[data-testid="assistant-message"], article') || last;
      const stopVisible = [...document.querySelectorAll('button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止" i]')].some(isVisible);
      const imageGenerating = Boolean(
        lastTurn?.querySelector('[data-testid*="image-gen" i], [class*="image-gen" i], [class*="generating-image" i], [aria-label*="Generating image" i]')
      );
      const liveImages = [];
      const allImgs = Array.from(document.querySelectorAll('[data-testid="assistant-message"] img, img[src*="assets.grok.com"], img[src*="imagine-public"]'));
      const candidateImgs = lastTurn && nodes.length > beforeCount
        ? Array.from(lastTurn.querySelectorAll('img'))
        : allImgs.length > beforeImgCount
          ? allImgs.slice(beforeImgCount)
          : [];
      const seenSrc = new Set();
      for (const img of candidateImgs) {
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
            let dataUrl = '';
            try {
              const canvas = document.createElement('canvas');
              const maxDim = 1024;
              const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
              canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
              canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
              const ctx = canvas.getContext('2d');
              if (ctx) {
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                dataUrl = canvas.toDataURL('image/png');
              }
            } catch {}
            if (!dataUrl) {
              try {
                const resp = await fetch(rawSrc);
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
          if (img.__aexusLastBlobData) {
            liveImages.push({ key: frameKey, src: img.__aexusLastBlobData });
          }
        } else if (/^https?:\\/\\//i.test(rawSrc) || rawSrc.startsWith('data:image/')) {
          liveImages.push({ key: frameKey, src: rawSrc });
        }
      }
      return {
        count: nodes.length,
        text: (last?.innerText || '').trim(),
        generating: stopVisible,
        imageGenerating,
        challenge,
        loginWall,
        liveImages: liveImages.slice(0, 6),
        url: location.href,
      };
    }`,
    safeJsInt(beforeCount, 0, 0, 100_000),
    safeJsInt(beforeImgCount, 0, 0, 100_000),
  )
}
