import fs from 'node:fs/promises'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import { buildDomIsVisibleSnippet, DOM_IS_VISIBLE_SNIPPET } from './dom-snippets'
import {
  GEMINI_AUTH_REQUIRED_MSG,
  GEMINI_SIGNED_OUT_JS,
} from './gemini-protocol'
import { buildViewIife, safeJsInt, serializeJsArg } from './js-eval'
import {
  stripRequestedConnectorMentions,
  type NativeSendRequest,
} from './types'

export const GEMINI_COMPOSER_SELECTOR =
  'div.ql-editor[role="textbox"][contenteditable="true"], rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea'

export type GeminiPreparedComposer = {
  ok: boolean
  authRequired?: boolean
  error?: string
  beforeCount?: number
  beforeUserCount?: number
  needsNativeInsert?: boolean
  nativeText?: string
  taskModeActive?: boolean
  taskModeDetail?: string
  url?: string
}

export async function prepareGeminiComposer(opts: {
  host: NativeWebHost
  viewKey: string
  req: NativeSendRequest
  effectivePrompt: string
  preferNativeImeInsert: boolean
  taskModeRequested: boolean
  deepResearchRequested: boolean
  canvasRequested: boolean
  imageRequested: boolean
  tempChatRequested: boolean
  connectorHandles: readonly string[]
}): Promise<GeminiPreparedComposer | undefined> {
  const { host, viewKey, req } = opts
  const stagedFiles = await Promise.all(
    req.attachments.map(async (item) => ({
      name: item.name,
      mimeType: item.mimeType || 'application/octet-stream',
      base64: (await fs.readFile(item.path)).toString('base64'),
    })),
  )

  const prepScript = buildViewIife(
    `async (params) => {
      const prompt = ${serializeJsArg(opts.effectivePrompt)};
      const rawPrompt = params.rawPrompt;
      const preferNativeInsert = params.preferNativeInsert;
      const wantTask = ${serializeJsArg(Boolean(opts.taskModeRequested))};
      const wantResearch = ${serializeJsArg(Boolean(opts.deepResearchRequested))};
      const wantCanvas = params.wantCanvas;
      const wantImage = params.wantImage;
      const wantTemp = params.wantTemp;
      const wantModel = params.wantModel;
      const connectorHandles = params.connectorHandles;
      const files = params.files;
      const authRequiredMsg = params.authRequiredMsg;
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const isVisible = ${buildDomIsVisibleSnippet({ checkHiddenAncestors: true })};
      const dismissOverlays = async () => {
        const backdrop = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-backdrop');
        if (backdrop && isVisible(backdrop)) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          try { backdrop.click(); } catch {}
          await sleep(100);
        }
      };
      const isSignedOut = () => Boolean(${GEMINI_SIGNED_OUT_JS});
      if (isSignedOut()) {
        return { ok: false, authRequired: true, error: authRequiredMsg };
      }
      const findInput = () => {
        for (const sel of ['div.ql-editor[role="textbox"][contenteditable="true"]', 'rich-textarea .ql-editor[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'textarea']) {
          const all = [...document.querySelectorAll(sel)];
          const hit = all.find(isVisible);
          if (hit) return hit;
        }
        return null;
      };
      let el = findInput();
      for (let i = 0; !el && i < 40; i++) {
        if (isSignedOut()) {
          return { ok: false, authRequired: true, error: authRequiredMsg };
        }
        await sleep(150);
        el = findInput();
      }
      if (!el) return { ok: false, error: 'Gemini input is not ready. Check your in-app Google sign-in and proxy settings.' };

      let composerScope = el.closest('input-container, .input-area-container, form') || document.body;

      if (wantTemp) {
        const tempBtn = document.querySelector('button[aria-label="开启临时对话"], button[aria-label="Temporary chat" i], button[aria-label*="临时对话"]');
        if (isVisible(tempBtn) && tempBtn.getAttribute('aria-pressed') !== 'true') {
          tempBtn.click();
          await sleep(200);
        }
      }

      const setComposerTool = async (wantOn, labels, activeRe) => {
        const findActiveChip = () => [...composerScope.querySelectorAll('button[aria-label], [role="button"][aria-label]')]
          .find(b => isVisible(b) && activeRe.test(b.getAttribute('aria-label') || ''));
        const activeChip = findActiveChip();
        if (Boolean(activeChip) === wantOn) return Boolean(activeChip);
        if (!wantOn && activeChip) {
          activeChip.click();
          await sleep(200);
          return Boolean(findActiveChip());
        }
        const direct = [...composerScope.querySelectorAll('button, [role="button"]')]
          .find(b => isVisible(b) && labels.some(l => (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase() === l.toLowerCase()));
        if (direct) {
          direct.click();
          await sleep(240);
          if (findActiveChip() || direct.getAttribute('aria-pressed') === 'true') return true;
        }
        const drawerSelector = [
          'button[aria-label="Upload & tools"]',
          'button[aria-label="上传和工具"]',
          'button.toolbox-drawer-button',
          'toolbox-drawer button',
          'button[aria-label="工具"]',
          'button[aria-label="Tools" i]',
        ].join(', ');
        const drawer = composerScope.querySelector(drawerSelector) || document.querySelector(drawerSelector);
        if (drawer && isVisible(drawer)) {
          drawer.click();
          await sleep(260);
          const opt = [...document.querySelectorAll('gem-menu-item, .cdk-overlay-container button, .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container [role="option"]')]
            .find(b => isVisible(b) && labels.some(l => {
              const t = (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase();
              return t === l.toLowerCase() || t.startsWith(l.toLowerCase() + '\\n');
            }));
          if (opt) {
            opt.click();
            await sleep(240);
            return Boolean(findActiveChip());
          }
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        }
        return Boolean(findActiveChip());
      };

      let taskModeDetail = '';
      const describeCtrl = (b) => b
        ? (b.tagName.toLowerCase() + ':' + (b.innerText || b.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 32) + '[pressed=' + b.getAttribute('aria-pressed') + ',sel=' + b.getAttribute('aria-selected') + ',cls=' + String(b.className || '').slice(0, 36) + ']')
        : 'none';
      const setTaskMode = async (wantOn) => {
        const isActiveCtrl = (b) =>
          Boolean(
            b &&
              (b.getAttribute('aria-pressed') === 'true' ||
                b.getAttribute('aria-selected') === 'true' ||
                b.getAttribute('aria-checked') === 'true' ||
                /selected|active|checked/i.test(b.className || '')),
          );
        const findSegBtn = (re) =>
          [...document.querySelectorAll('button.gem-segmented-button-action, [role="tab"], [role="radio"], button[aria-pressed]')].find(
            (b) =>
              isVisible(b) &&
              !b.closest('nav, aside, [role="navigation"]') &&
              re.test((b.innerText || b.textContent || b.getAttribute('aria-label') || '').trim()),
          );
        const taskRe = /^(?:task|tasks|work|任务|任务模式|task mode|work mode|工作|工作模式)$/i;
        const chatRe = /^(?:chat|对话|聊天|chat mode)$/i;
        const taskBtn = findSegBtn(taskRe);
        const chatBtn = findSegBtn(chatRe);
        if (taskBtn || chatBtn) {
          if (wantOn) {
            if (!taskBtn) return false;
            if (isActiveCtrl(taskBtn)) {
              taskModeDetail = 'seg-already:' + describeCtrl(taskBtn);
              return true;
            }
            taskBtn.click();
            await sleep(420);
            const verifyTaskBtn = findSegBtn(taskRe) || taskBtn;
            const active = isActiveCtrl(verifyTaskBtn);
            taskModeDetail = 'seg-clicked:' + describeCtrl(verifyTaskBtn) + ',url=' + location.href;
            return active;
          } else {
            if (chatBtn && !isActiveCtrl(chatBtn)) {
              chatBtn.click();
              await sleep(320);
              const verifyChatBtn = findSegBtn(chatRe) || chatBtn;
              return !isActiveCtrl(verifyChatBtn);
            }
            const verifyTaskBtn = findSegBtn(taskRe);
            return Boolean(verifyTaskBtn && isActiveCtrl(verifyTaskBtn));
          }
        }
        const toolActive = await setComposerTool(
          wantOn,
          ['任务模式', 'Task mode', 'Work mode', 'Work', 'Task', '任务', '工作模式'],
          /(?:取消选择|移除|Deselect|Remove).*(?:任务模式|Task mode|Work mode|工作模式|任务|Task|Work)/i
        );
        taskModeDetail = 'drawer-tool:' + String(toolActive) + ',url=' + location.href;
        return toolActive;
      };

      const taskModeActive = await setTaskMode(wantTask);
      if (wantTask && !taskModeActive) {
        return { ok: false, error: 'Gemini Task Mode was not detected as active on the page; message was not sent. Check account access in the web view.' };
      }
      if (wantTask) {
        await sleep(250);
      }
      for (let i = 0; i < 20; i++) {
        const refreshedEl = findInput();
        if (refreshedEl && refreshedEl.isConnected) {
          el = refreshedEl;
          composerScope = el.closest('input-area-v2, input-container, .input-area-container, form') || document.body;
          if (!wantTask || i >= 2) break;
        }
        await sleep(100);
      }

      if (wantModel) {
        const normWant = wantModel.trim().toLowerCase();
        const wantTokens =
          normWant === 'fast' || normWant === '快速' || normWant === 'flash'
            ? ['fast', '快速', 'flash']
            : normWant === 'thinking' || normWant === '思考' || normWant === '推理'
              ? ['thinking', '思考', '推理']
              : normWant === 'pro' || normWant === '专业' || normWant === '高级'
                ? ['pro', '专业', '高级']
                : normWant === 'auto' || normWant === '自动'
                  ? ['auto', '自动']
                  : [normWant];
        const matchesModelText = (txt) => {
          const low = (txt || '').trim().toLowerCase();
          const firstLine = low.split('\\n')[0]?.trim() || low;
          return wantTokens.some(tok => firstLine === tok || low === tok || low.startsWith(tok + '\\n') || firstLine.includes(tok));
        };
        const modeMenuSel = 'button[data-test-id="' + 'bard-mode-' + 'menu-button"]';
        const modeBtn = document.querySelector(modeMenuSel)
          || composerScope.querySelector('bard-mode-switcher button, button.input-area-switch');
        const currentLabel = (modeBtn?.innerText || modeBtn?.getAttribute('aria-label') || '').trim();
        if (isVisible(modeBtn) && !matchesModelText(currentLabel)) {
          modeBtn.click();
          await sleep(240);
          const opt = [...document.querySelectorAll('gem-menu-item[role="menuitemradio"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container .bard-mode-list-button, .cdk-overlay-container button.mat-mdc-menu-item')]
            .find(b => isVisible(b) && matchesModelText(b.innerText || b.getAttribute('aria-label') || ''));
          if (opt) {
            if (opt.getAttribute('aria-checked') !== 'true') {
              opt.click();
              await sleep(220);
            } else {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              await sleep(80);
            }
          } else {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await sleep(80);
          }
        }
      }
      await dismissOverlays();
      await setComposerTool(wantResearch, ['Deep Research', '深度研究', '深入研究'], /(?:取消选择|移除|Deselect|Remove).*(?:Deep Research|研究)/i);
      await setComposerTool(wantCanvas, ['Canvas', '画布'], /(?:取消选择|移除|Deselect|Remove).*(?:Canvas|画布)/i);
      await setComposerTool(wantImage, ['生成图片', 'Create image', '制作图片'], /(?:取消选择|移除|Deselect|Remove).*(?:image|图)/i);

      if (files.length > 0) {
        const dt = new DataTransfer();
        for (const f of files) {
          const bin = atob(f.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dt.items.add(new File([bytes], f.name, { type: f.mimeType }));
        }
        let fileInput = document.querySelector('input[type="file"]');
        if (!fileInput) {
          const uploadTrigger = document.querySelector('button[aria-label="上传和工具"], button[aria-label="Upload & tools"], button[aria-label*="Upload" i], button[aria-label*="上传"]');
          if (isVisible(uploadTrigger)) {
            uploadTrigger.click();
            await sleep(220);
            fileInput = document.querySelector('input[type="file"]');
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          }
        }
        if (fileInput) {
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          for (let w = 0; w < 12; w++) {
            await sleep(150);
            if (composerScope.querySelector('[data-test-id*="file"], [class*="file-preview"], [class*="attachment"], img[src^="blob:"], img[src^="data:"]')) {
              break;
            }
          }
        }
      }

      await dismissOverlays();
      const beforeCount = document.querySelectorAll('model-response').length;
      const beforeUserCount = document.querySelectorAll('user-query').length;
      const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
      const getElText = () => (el.innerText || el.textContent || '').trim();
      const selectAllInEl = () => {
        el.focus();
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          sel?.removeAllRanges();
          sel?.addRange(range);
        } catch {}
      };

      if (preferNativeInsert) {
        selectAllInEl();
        return {
          ok: true,
          needsNativeInsert: true,
          nativeText: rawPrompt,
          beforeCount,
          beforeUserCount,
          taskModeActive,
          taskModeDetail,
          url: location.href,
        };
      }

      selectAllInEl();
      document.execCommand('selectAll', false);
      document.execCommand('delete', false);

      const normHandle = s => String(s || '').toLowerCase().replace(/[-_\\s]+/g, '');
      let pendingMentions = [];
      for (const handle of connectorHandles) {
        if (rawPrompt.includes('@' + handle)) continue;
        document.execCommand('insertText', false, '@' + handle);
        await sleep(260);
        const mentionOpt = [...document.querySelectorAll('.cdk-overlay-container [role="option"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container gem-menu-item, .cdk-overlay-container button, [role="listbox"] [role="option"]')]
          .find(b => isVisible(b) && normHandle(b.innerText || b.getAttribute('aria-label') || '').includes(normHandle(handle)));
        if (mentionOpt) {
          mentionOpt.click();
          await sleep(160);
        } else {
          if (!getElText().includes('@' + handle)) {
            pendingMentions.push('@' + handle);
          } else {
            document.execCommand('insertText', false, ' ');
          }
        }
      }

      const textToInsert = pendingMentions.length ? pendingMentions.join(' ') + ' ' + rawPrompt : rawPrompt;
      document.execCommand('insertText', false, textToInsert);
      await sleep(140);

      if (norm(rawPrompt).length > 0 && !norm(getElText()).includes(norm(rawPrompt))) {
        selectAllInEl();
      }

      return {
        ok: true,
        needsNativeInsert: true,
        nativeText: textToInsert,
        beforeCount,
        beforeUserCount,
        taskModeActive,
        url: location.href,
      };
    }`,
    {
      prompt: opts.effectivePrompt,
      rawPrompt: req.prompt,
      preferNativeInsert: opts.preferNativeImeInsert,
      wantTask: opts.taskModeRequested,
      wantResearch: opts.deepResearchRequested,
      wantCanvas: opts.canvasRequested,
      wantImage: opts.imageRequested,
      wantTemp: opts.tempChatRequested,
      wantModel: req.model || '',
      connectorHandles: opts.connectorHandles,
      files: stagedFiles,
      authRequiredMsg: GEMINI_AUTH_REQUIRED_MSG,
    },
  )

  return host.executeInView<GeminiPreparedComposer>(viewKey, prepScript)
}

export async function insertGeminiPromptAndMentions(opts: {
  host: NativeWebHost
  viewKey: string
  rawPrompt: string
  connectorHandles: readonly string[]
}): Promise<{
  pickedHandles: string[]
  atOverlaySamples: string[]
  nativeText: string
  hasPickedChips: boolean
}> {
  const { host, viewKey, rawPrompt, connectorHandles } = opts
  const pickedHandles: string[] = []
  const atOverlaySamples: string[] = []
  const handlesToPick = [...connectorHandles]
  let nativeTextResolved: string | undefined

  const stripTrailingGeminiMention = async (typedSuffix: string): Promise<boolean> =>
    Boolean(
      await host
        .executeInView<boolean>(
          viewKey,
          buildViewIife(
            `(inputSel, suffix) => {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              const isVis = ${DOM_IS_VISIBLE_SNIPPET};
              const el = [...document.querySelectorAll(inputSel)].find(isVis) || document.querySelector(inputSel);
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
            GEMINI_COMPOSER_SELECTOR,
            typedSuffix,
          ),
        )
        .catch(() => false),
    )

  if (handlesToPick.length > 0 && typeof host.replaceFocusedTextInView === 'function') {
    const tryPickOption = async (handle: string, attempts = 6): Promise<{ picked: boolean; sample?: string[] }> => {
      const safeAttempts = safeJsInt(attempts, 6, 1, 50)
      return (
        (await host
          .executeInView<{ picked: boolean; sample?: string[] }>(
            viewKey,
            buildViewIife(
              `async (handle, maxAttempts) => {
                const normH = s => String(s || '').toLowerCase().replace(/[-_\\s]+/g, '');
                const want = normH(handle);
                const sleep = ms => new Promise(r => setTimeout(r, ms));
                const getStyle = (n) => typeof getComputedStyle === 'function'
                  ? getComputedStyle(n)
                  : (typeof window !== 'undefined' && window && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(n) : null);
                const isVis = el => {
                  if (!el) return false;
                  const r = el.getBoundingClientRect();
                  const st = getStyle(el);
                  return (
                    el.getClientRects().length > 0 &&
                    r.width > 0 &&
                    r.height > 0 &&
                    (!st || (st.visibility !== 'hidden' && st.display !== 'none' && parseFloat(st.opacity || '1') > 0)) &&
                    !el.closest('[hidden],[inert],[aria-hidden="true"],nav,aside,[role="navigation"]')
                  );
                };
                const realisticClick = (target) => {
                  const r = target.getBoundingClientRect();
                  const evOpts = { bubbles: true, composed: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
                  try { target.dispatchEvent(new PointerEvent('pointerdown', { ...evOpts, pointerType: 'mouse', isPrimary: true })); } catch {}
                  try { target.dispatchEvent(new MouseEvent('mousedown', evOpts)); } catch {}
                  try { target.dispatchEvent(new PointerEvent('pointerup', { ...evOpts, pointerType: 'mouse', isPrimary: true })); } catch {}
                  try { target.dispatchEvent(new MouseEvent('mouseup', evOpts)); } catch {}
                  target.click();
                };
                const sel = [
                  '[role="option"]',
                  '[role="menuitem"]',
                  '[role="menuitemradio"]',
                  '[role="menuitemcheckbox"]',
                  '[cmdk-item]',
                  'button.mat-mdc-menu-item',
                  'gem-menu-item',
                  '.cdk-overlay-pane button',
                  '.cdk-overlay-container button',
                  '[role="listbox"] button',
                  '[role="menu"] button',
                ].join(', ');
                let lastSample = [];
                for (let i = 0; i < maxAttempts; i++) {
                  const cands = [...document.querySelectorAll(sel)].filter(isVis);
                  lastSample = cands
                    .slice(0, 12)
                    .map((b) => (b.innerText || b.getAttribute('aria-label') || '').trim().split('\\n')[0].slice(0, 32))
                    .filter(Boolean);
                  const exact = cands.find((b) => {
                    const firstLine = (b.innerText || b.getAttribute('aria-label') || '').trim().split('\\n')[0];
                    return normH(firstLine) === want;
                  });
                  const partial = exact || cands.find((b) => {
                    const full = (b.innerText || b.getAttribute('aria-label') || '').trim();
                    return normH(full).includes(want);
                  });
                  if (partial) {
                    realisticClick(partial);
                    await sleep(240);
                    return { picked: true };
                  }
                  await sleep(90);
                }
                return { picked: false, sample: lastSample };
              }`,
              handle,
              safeAttempts,
            ),
          )
          .catch(() => ({ picked: false }))) || { picked: false }
      )
    }

    const alreadyTypedFallbackHandles = new Set<string>()
    for (const handle of handlesToPick) {
      const append = pickedHandles.length > 0
      if (append) {
        await host.replaceFocusedTextInView(viewKey, ' ', GEMINI_COMPOSER_SELECTOR, {
          append: true,
          skipClick: true,
        })
        await new Promise((r) => setTimeout(r, 60))
      }
      await host.replaceFocusedTextInView(viewKey, '@', GEMINI_COMPOSER_SELECTOR, {
        append,
        skipClick: append,
      })
      await new Promise((r) => setTimeout(r, 180))
      let attemptRes = await tryPickOption(handle, 6)
      if (!attemptRes.picked) {
        await host.replaceFocusedTextInView(viewKey, handle, GEMINI_COMPOSER_SELECTOR, {
          append: true,
          skipClick: true,
        })
        attemptRes = await tryPickOption(handle, 6)
      }
      if (!attemptRes.picked && /[-_]/.test(handle)) {
        const prefix = handle.split(/[-_]/)[0] || handle
        if (append) {
          await stripTrailingGeminiMention(`@${handle}`)
          await host.replaceFocusedTextInView(viewKey, ` @${prefix}`, GEMINI_COMPOSER_SELECTOR, {
            append: true,
            skipClick: true,
          })
        } else {
          await host.replaceFocusedTextInView(viewKey, `@${prefix}`, GEMINI_COMPOSER_SELECTOR)
        }
        attemptRes = await tryPickOption(handle, 6)
        if (!attemptRes.picked && append) {
          const removed = await stripTrailingGeminiMention(`@${prefix}`)
          if (!removed) alreadyTypedFallbackHandles.add(handle)
        }
      }
      if (attemptRes.picked) {
        pickedHandles.push(handle)
      } else {
        if (attemptRes.sample?.length && atOverlaySamples.length < 10) {
          atOverlaySamples.push(`${handle}:[${attemptRes.sample.slice(0, 6).join(',')}]`)
        }
        if (typeof host.pressKeyInView === 'function') {
          await host.pressKeyInView(viewKey, 'Escape', GEMINI_COMPOSER_SELECTOR).catch(() => {})
        }
        if (append && !alreadyTypedFallbackHandles.has(handle)) {
          const removed = await stripTrailingGeminiMention(`@${handle}`)
          if (!removed) alreadyTypedFallbackHandles.add(handle)
        } else if (!append) {
          await host.replaceFocusedTextInView(viewKey, '', GEMINI_COMPOSER_SELECTOR).catch(() => {})
        }
      }
    }
    const cleanedPrompt =
      pickedHandles.length > 0 ? stripRequestedConnectorMentions(rawPrompt, pickedHandles) : rawPrompt
    const remainingHandles = handlesToPick.filter(
      (h) =>
        !pickedHandles.includes(h) &&
        !alreadyTypedFallbackHandles.has(h) &&
        !cleanedPrompt.toLowerCase().includes(`@${h.toLowerCase()}`),
    )
    const textAfterChips = remainingHandles.length
      ? `${remainingHandles.map((h) => `@${h}`).join(' ')} ${cleanedPrompt}`.trim()
      : cleanedPrompt

    if (pickedHandles.length > 0 && typeof host.replaceFocusedTextInView === 'function') {
      await host.replaceFocusedTextInView(viewKey, ` ${textAfterChips}`, GEMINI_COMPOSER_SELECTOR, {
        append: true,
        skipClick: true,
      })
    } else if (typeof host.replaceFocusedTextInView === 'function') {
      await host.replaceFocusedTextInView(viewKey, textAfterChips, GEMINI_COMPOSER_SELECTOR)
    }
    nativeTextResolved = textAfterChips
  }

  const cleanedFallbackPrompt =
    pickedHandles.length > 0 ? stripRequestedConnectorMentions(rawPrompt, pickedHandles) : rawPrompt
  const remainingHandles = handlesToPick.filter(
    (h) => !pickedHandles.includes(h) && !cleanedFallbackPrompt.toLowerCase().includes(`@${h.toLowerCase()}`),
  )
  const textAfterChips =
    typeof nativeTextResolved === 'string'
      ? nativeTextResolved
      : remainingHandles.length
        ? `${remainingHandles.map((h) => `@${h}`).join(' ')} ${cleanedFallbackPrompt}`.trim()
        : cleanedFallbackPrompt
  if (handlesToPick.length === 0 && typeof host.replaceFocusedTextInView === 'function') {
    await host.replaceFocusedTextInView(viewKey, textAfterChips, GEMINI_COMPOSER_SELECTOR)
  }

  return {
    pickedHandles,
    atOverlaySamples,
    nativeText: textAfterChips,
    hasPickedChips: pickedHandles.length > 0,
  }
}
