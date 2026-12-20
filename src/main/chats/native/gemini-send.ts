import type { NativeWebHost } from '../../bot-bridge/native-host'
import { beginVendorSendSlot } from '../../bot-bridge/provider-send'
import {
  buildGeminiUrl,
  extractGeminiConversationId,
  GEMINI_APP_URL,
  GEMINI_AUTH_REQUIRED_MSG,
  GEMINI_ORIGIN,
  GEMINI_SEND_BUTTON_SELECTORS,
  GEMINI_SLOT_MAX_HOLD_MS,
  GEMINI_STOP_BUTTON_SELECTORS,
  GEMINI_STREAM_ENDPOINT,
} from './gemini-protocol'
import {
  GEMINI_COMPOSER_SELECTOR,
  insertGeminiPromptAndMentions,
  prepareGeminiComposer,
} from './gemini-send-prep'
import {
  createGeminiStreamTapController,
  pollGeminiResponseStream,
} from './gemini-send-stream'
import type { NativeDriverStreamState } from './interactive-action'
import { buildViewIife, safeJsInt } from './js-eval'
import {
  createMetricsTracker,
  resolveRequestedConnectors,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import { applySlashSelectionsToTools } from './webview-helper'

async function submitGeminiPreparedPrompt(opts: {
  host: NativeWebHost
  viewKey: string
  signal: AbortSignal
  activeUrl: string
  nativeText: string
  hasPickedChips: boolean
  beforeCount: number
  beforeUserCount: number
  taskModeActive: boolean
  taskModeDetail: string
  pickedHandles: readonly string[]
  atOverlaySamples: readonly string[]
  isRpcRequestSeen: () => boolean
  markSubmitPhaseStarted: () => void
  releaseFocusEmulation: () => Promise<void>
}): Promise<void> {
  const { host, viewKey, signal } = opts
  const beforeCountForCheck = safeJsInt(opts.beforeCount, 0, 0, 1_000_000)
  const beforeUserCountForCheck = safeJsInt(opts.beforeUserCount, 0, 0, 1_000_000)
  const geminiSlot = await beginVendorSendSlot('gemini', signal, { maxHoldMs: GEMINI_SLOT_MAX_HOLD_MS })
  opts.markSubmitPhaseStarted()
  let sent:
    | {
        ok: boolean
        needsTrustedClick?: boolean
        matchedSendSelector?: string
        needsTrustedEnter?: boolean
        error?: string
        url?: string
      }
    | undefined
  try {
    const submitScript = buildViewIife(
      `async (params) => {
        const {
          targetText,
          hasChips,
          beforeCount,
          beforeUserCount,
          sendSelectors,
          stopSelectors,
          taskFlag,
          taskDetail,
          chipsInfo,
          overlayDebug,
        } = params;
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
        const getStyle = (n) => typeof getComputedStyle === 'function'
          ? getComputedStyle(n)
          : (typeof window !== 'undefined' && window && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(n) : null);
        const matchesTarget = (actual, expected) => {
          const a = norm(actual);
          const e = norm(expected);
          if (!e) return true;
          if (a.includes(e)) return true;
          if (e.length > 140) {
            const head = e.slice(0, 48);
            const tail = e.slice(-48);
            if (head && tail && a.includes(head) && a.includes(tail)) return true;
          }
          return false;
        };
        const isVisible = node => {
          if (!node) return false;
          const r = node.getBoundingClientRect();
          const st = getStyle(node);
          return (
            r.width > 0 &&
            r.height > 0 &&
            (!st || (st.visibility !== 'hidden' && st.display !== 'none' && parseFloat(st.opacity || '1') > 0 && st.pointerEvents !== 'none')) &&
            !node.closest('[hidden],[inert],[aria-hidden="true"]')
          );
        };
        const realisticClick = (target) => {
          if (!target) return;
          const r = target.getBoundingClientRect();
          const evOpts = { bubbles: true, composed: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
          try { target.dispatchEvent(new PointerEvent('pointerdown', { ...evOpts, pointerType: 'mouse', isPrimary: true })); } catch {}
          try { target.dispatchEvent(new MouseEvent('mousedown', evOpts)); } catch {}
          try { target.dispatchEvent(new PointerEvent('pointerup', { ...evOpts, pointerType: 'mouse', isPrimary: true })); } catch {}
          try { target.dispatchEvent(new MouseEvent('mouseup', evOpts)); } catch {}
          target.click();
        };
        const backdrop = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-backdrop');
        if (backdrop && isVisible(backdrop)) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          try { backdrop.click(); } catch {}
          await sleep(100);
        }
        const beforeUrl = location.href;
        const findVisibleInput = () => {
          for (const sel of [
            'div.ql-editor[role="textbox"][contenteditable="true"]',
            'rich-textarea .ql-editor[contenteditable="true"]',
            '.ql-editor[contenteditable="true"]',
            '[role="textbox"][contenteditable="true"]',
            'textarea',
          ]) {
            for (const node of document.querySelectorAll(sel)) {
              if (isVisible(node)) return node;
            }
          }
          return document.querySelector('rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
        };
        const el = findVisibleInput();
        if (!el) return { ok: false, error: 'Gemini input was unmounted. Please try again.' };
        const composerScope = el.closest('input-area-v2, input-container, .input-area-container, form') || document;
        const getElText = () => (el.tagName === 'TEXTAREA' ? (el.value || '') : (el.innerText || el.textContent || '')).trim();
        const wakeEditor = () => {
          try { el.focus(); } catch {}
          try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' })); } catch {}
          try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch {}
        };
        if (norm(targetText).length > 0 && !matchesTarget(getElText(), targetText)) {
          el.focus();
          try {
            const sel = window.getSelection();
            const range = document.createRange();
            const targetNode = hasChips && el.lastElementChild?.tagName === 'P' ? el.lastElementChild : el;
            range.selectNodeContents(targetNode);
            if (hasChips) range.collapse(false);
            sel?.removeAllRanges();
            sel?.addRange(range);
          } catch {}
          try {
            const dt = new DataTransfer();
            dt.setData('text/plain', hasChips ? ' ' + targetText : targetText);
            el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
            await sleep(120);
          } catch {}
          if (!matchesTarget(getElText(), targetText)) {
            if (hasChips) {
              const lastP = el.lastElementChild?.tagName === 'P' ? el.lastElementChild : el;
              lastP.appendChild(document.createTextNode(' ' + targetText));
              el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ' ' + targetText }));
            } else {
              const nodes = targetText.split(/\\r?\\n/).map(line => {
                const p = document.createElement('p');
                if (line) p.textContent = line;
                else p.appendChild(document.createElement('br'));
                return p;
              });
              el.replaceChildren(...nodes);
              el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: targetText }));
            }
            await sleep(100);
          }
        }
        if (norm(targetText).length > 0 && !matchesTarget(getElText(), targetText)) {
          return { ok: false, error: 'Gemini input verification failed; send aborted.' };
        }
        const isNonSendControl = (node) => {
          const label = (node.getAttribute('aria-label') || node.getAttribute('title') || node.textContent || '').trim();
          if (/stop|停止|mic|microphone|语音|麦克风|live|cancel|取消/i.test(label)) return true;
          if (node.classList?.contains('stop-button') || node.classList?.contains('stop')) return true;
          return false;
        };
        const isBtnDisabled = (node) =>
          Boolean(
            node.disabled ||
              node.getAttribute('aria-disabled') === 'true' ||
              node.classList?.contains('mat-mdc-button-disabled') ||
              node.classList?.contains('disabled'),
          );
        const findSendBtn = () => {
          for (const sel of sendSelectors) {
            let candidates = [];
            try {
              candidates = [...composerScope.querySelectorAll(sel), ...document.querySelectorAll(sel)];
            } catch {
              continue;
            }
            for (const candidate of candidates) {
              if (isVisible(candidate) && !isBtnDisabled(candidate) && !isNonSendControl(candidate)) {
                const scoped = composerScope !== document && composerScope.contains(candidate)
                  ? 'input-area-v2 ' + sel + ', input-container ' + sel + ', ' + sel
                  : sel;
                return { btn: candidate, selector: scoped };
              }
            }
          }
          const byText = [...composerScope.querySelectorAll('button, [role="button"]')].find((b) => {
            if (!isVisible(b) || isBtnDisabled(b) || isNonSendControl(b)) return false;
            const txt = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).trim();
            return /^(?:发送|提交|开始|开始任务|执行|运行|Send|Submit|Start|Start task|Run)$/i.test(txt);
          });
          if (byText) return { btn: byText, selector: 'input-area-v2 button, input-container button, button' };
          return null;
        };
        const countVisibleSpinners = () =>
          [...document.querySelectorAll('mat-progress-spinner, mat-progress-bar')].filter(isVisible).length;
        const beforeSpinnerCount = countVisibleSpinners();
        const hasStarted = () => {
          if (location.href !== beforeUrl && /\\/(?:app|task|tasks|work|agent)\\/[a-zA-Z0-9_-]{6,}/i.test(location.href)) return true;
          if (el && el.isConnected && norm(targetText).length > 0 && norm(getElText()).length === 0) return true;
          if (document.querySelectorAll('user-query').length > beforeUserCount) return true;
          if (document.querySelectorAll('model-response').length > beforeCount) return true;
          if ([...document.querySelectorAll(stopSelectors)].some(isVisible)) return true;
          if ([...document.querySelectorAll('.response-container-content.generating, .response-container-content[data-streaming="true"], message-content .pending')].some(isVisible)) return true;
          if (countVisibleSpinners() > beforeSpinnerCount) return true;
          return false;
        };
        const waitStarted = async (ms) => {
          const until = Date.now() + ms;
          while (Date.now() < until) {
            if (hasStarted()) return true;
            await sleep(80);
          }
          return hasStarted();
        };
        let found = findSendBtn();
        if (!found) wakeEditor();
        let nudgedAgain = false;
        const startedFindingAt = Date.now();
        const deadline = startedFindingAt + 3500;
        while (!found && Date.now() < deadline) {
          if (!nudgedAgain && Date.now() - startedFindingAt >= 700) {
            nudgedAgain = true;
            wakeEditor();
          }
          found = findSendBtn();
          if (found) break;
          await sleep(80);
        }
        let started = false;
        if (found?.btn) {
          realisticClick(found.btn);
          started = await waitStarted(2200);
        }
        if (!started) {
          el.focus();
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          started = await waitStarted(900);
        }
        if (!started) {
          const scopeBtns = [...composerScope.querySelectorAll('button, [role="button"]')]
            .filter(isVisible)
            .slice(0, 14)
            .map((b) => {
              const st = getStyle(b);
              return (
                (b.getAttribute('aria-label') || b.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 32) +
                '[dis=' + String(isBtnDisabled(b)) +
                ',op=' + (st ? st.opacity : '1') +
                ',cls=' + String(b.className || '').slice(0, 28) + ']'
              );
            });
          const toasts = [...document.querySelectorAll('snack-bar-container, simple-snack-bar, [role="alert"], [role="dialog"]')]
            .filter(isVisible)
            .map((n) => (n.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 120))
            .filter(Boolean)
            .slice(0, 3);
          return {
            ok: false,
            needsTrustedClick: Boolean(found?.btn),
            matchedSendSelector: found?.selector,
            needsTrustedEnter: true,
            error:
              'Gemini send button did not trigger submission. [url=' + location.href +
              ', task=' + String(taskFlag) +
              ', taskDetail=' + taskDetail +
              ', chips=' + JSON.stringify(chipsInfo) +
              ', atOverlay=' + JSON.stringify(overlayDebug) +
              ', elLen=' + getElText().length +
              ', btn=' + (found ? (found.btn.getAttribute('aria-label') || found.btn.innerText || found.selector).trim().slice(0, 32) : 'NONE') +
              ', btns=' + JSON.stringify(scopeBtns) +
              (toasts.length ? ', toasts=' + JSON.stringify(toasts) : '') + ']',
          };
        }
        return { ok: true, url: location.href };
      }`,
      {
        targetText: opts.nativeText,
        hasChips: opts.hasPickedChips,
        beforeCount: beforeCountForCheck,
        beforeUserCount: beforeUserCountForCheck,
        sendSelectors: [...GEMINI_SEND_BUTTON_SELECTORS],
        stopSelectors: GEMINI_STOP_BUTTON_SELECTORS,
        taskFlag: Boolean(opts.taskModeActive),
        taskDetail: opts.taskModeDetail || '',
        chipsInfo: opts.pickedHandles,
        overlayDebug: opts.atOverlaySamples,
      },
    )
    sent = await host.executeInView(viewKey, submitScript)

    const startedProbeScript = buildViewIife(
      `(beforeCount, beforeUserCount, stopSelectors) => {
        const getStyle = (n) => typeof getComputedStyle === 'function'
          ? getComputedStyle(n)
          : (typeof window !== 'undefined' && window && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(n) : null);
        const isVisible = node => {
          if (!node) return false;
          const r = node.getBoundingClientRect();
          const st = getStyle(node);
          return (
            r.width > 0 &&
            r.height > 0 &&
            (!st || (st.visibility !== 'hidden' && st.display !== 'none' && parseFloat(st.opacity || '1') > 0)) &&
            !node.closest('[hidden],[inert],[aria-hidden="true"]')
          );
        };
        const el = [...document.querySelectorAll('div.ql-editor[role="textbox"][contenteditable="true"], rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea')].find(isVisible);
        const getElText = () => (el ? (el.tagName === 'TEXTAREA' ? (el.value || '') : (el.innerText || el.textContent || '')).trim() : '');
        const started =
          (Boolean(el) && !getElText()) ||
          /\\/(?:app|task|tasks|work|agent)\\/[a-zA-Z0-9_-]{6,}/i.test(location.href) ||
          document.querySelectorAll('user-query').length > beforeUserCount ||
          document.querySelectorAll('model-response').length > beforeCount ||
          [...document.querySelectorAll(stopSelectors)].some(isVisible) ||
          [...document.querySelectorAll('.response-container-content.generating, .response-container-content[data-streaming="true"], message-content .pending')].some(isVisible);
        return { started };
      }`,
      beforeCountForCheck,
      beforeUserCountForCheck,
      GEMINI_STOP_BUTTON_SELECTORS,
    )

    const pollSubmissionStarted = async (timeoutMs: number): Promise<boolean> => {
      if (opts.isRpcRequestSeen()) return true
      const until = Date.now() + timeoutMs
      while (Date.now() < until && !signal.aborted) {
        if (opts.isRpcRequestSeen()) return true
        const snap = await host
          .executeInView<{ started: boolean }>(viewKey, startedProbeScript)
          .catch(() => ({ started: false }))
        if (snap?.started || opts.isRpcRequestSeen()) return true
        await new Promise((r) => setTimeout(r, 120))
      }
      return opts.isRpcRequestSeen()
    }

    if (!sent?.ok && !opts.isRpcRequestSeen() && sent?.needsTrustedClick && typeof host.clickInView === 'function') {
      const clicked = await host
        .clickInView(viewKey, sent.matchedSendSelector || GEMINI_SEND_BUTTON_SELECTORS.join(', '))
        .catch(() => false)
      if (clicked && (await pollSubmissionStarted(2400))) {
        sent = { ok: true, url: opts.activeUrl }
      }
    }
    if (!sent?.ok && !opts.isRpcRequestSeen() && sent?.needsTrustedEnter && typeof host.pressKeyInView === 'function') {
      await host.pressKeyInView(viewKey, 'Enter', GEMINI_COMPOSER_SELECTOR)
      if (await pollSubmissionStarted(3000)) {
        sent = { ok: true, url: opts.activeUrl }
      }
    }
    if (!sent?.ok && !opts.isRpcRequestSeen()) {
      await new Promise((r) => setTimeout(r, 350))
    }
  } finally {
    geminiSlot.release()
    await opts.releaseFocusEmulation()
  }
  if (!sent?.ok && !opts.isRpcRequestSeen()) {
    throw new Error(sent?.error || 'Gemini send failed (page submission did not start). Check sign-in or page status.')
  }
}

export async function runGeminiSendPrompt(ctx: {
  host: NativeWebHost
  viewKey: string
  req: NativeSendRequest
  callbacks: NativeSendCallbacks
  driverState: NativeDriverStreamState
}): Promise<NativeSendResult> {
  const { host, req, callbacks, driverState, viewKey } = ctx
  const tracker = createMetricsTracker('gemini-stream-generate', `${GEMINI_ORIGIN}${GEMINI_STREAM_ENDPOINT}`)
  driverState.incrementActiveStreams()

  const targetUrl = req.newChat ? GEMINI_APP_URL : req.sessionUrl || buildGeminiUrl(req.remoteConversationId)
  const effectiveTools = applySlashSelectionsToTools(req.tools, req.composerSelections)
  const taskModeRequested =
    req.providerMode === 'task' || req.providerMode === 'work' || effectiveTools.includes('task')
  const deepResearchRequested = effectiveTools.includes('deep_research')
  const canvasRequested = effectiveTools.includes('canvas')
  const imageRequested = effectiveTools.includes('image')
  const tempChatRequested = effectiveTools.includes('temp_chat')
  const requestedConnectors = resolveRequestedConnectors(req.prompt, req.connectors, req.composerSelections)

  const stopFn = async () => {
    await host
      .executeInView(
        viewKey,
        buildViewIife(
          `(stopSel) => {
            const btn = document.querySelector(stopSel);
            btn?.click();
          }`,
          GEMINI_STOP_BUTTON_SELECTORS,
        ),
      )
      .catch(() => {})
  }
  driverState.activeStops.set(req.characterId, stopFn)

  let removeTap: (() => void) | undefined
  let focusEmulationActive = false
  const releaseFocusEmulation = async () => {
    if (!focusEmulationActive) return
    focusEmulationActive = false
    await host.setViewFocusEmulation?.(viewKey, false).catch(() => {})
  }

  try {
    const auth = await host.getAuthStatus('gemini')
    if (!auth.authenticated) {
      tracker.setError('NATIVE_AUTH_REQUIRED')
      throw Object.assign(new Error(GEMINI_AUTH_REQUIRED_MSG), {
        code: 'NATIVE_AUTH_REQUIRED',
        status: 401,
      })
    }

    await host.ensureView(viewKey, 'gemini', targetUrl)
    if (typeof host.setViewFocusEmulation === 'function') {
      await host.setViewFocusEmulation(viewKey, true).catch(() => {})
      focusEmulationActive = true
    }

    const tapCtrl = createGeminiStreamTapController({
      host,
      viewKey,
      taskModeRequested,
      deepResearchRequested,
      callbacks,
      markChunk: () => tracker.markChunk(),
      setStatus: (code) => tracker.setStatus(code),
    })
    removeTap = await tapCtrl.installTap()

    const connectorHandles = requestedConnectors.map((c) =>
      c === 'djf-mac' ? 'djf_mac' : c === 'djf-GPU' ? 'djf_gpu' : c,
    )
    const connectorPrefix = connectorHandles
      .map((h) => (req.prompt.includes(`@${h}`) ? '' : `@${h}`))
      .filter(Boolean)
      .join(' ')
    const effectivePrompt = connectorPrefix ? `${connectorPrefix} ${req.prompt}`.trim() : req.prompt

    callbacks.onStatus(taskModeRequested ? 'Preparing…' : 'waiting_reply')
    const preferNativeImeInsert = typeof host.replaceFocusedTextInView === 'function'

    const prep = await prepareGeminiComposer({
      host,
      viewKey,
      req,
      effectivePrompt,
      preferNativeImeInsert,
      taskModeRequested,
      deepResearchRequested,
      canvasRequested,
      imageRequested,
      tempChatRequested,
      connectorHandles,
    })

    if (!prep?.ok) {
      if (prep?.authRequired) {
        tracker.setError('NATIVE_AUTH_REQUIRED')
        throw Object.assign(new Error(prep.error || GEMINI_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }
      throw new Error(prep?.error || 'Gemini send failed')
    }

    let pickedHandles: string[] = []
    if (prep.needsNativeInsert) {
      const inserted = await insertGeminiPromptAndMentions({
        host,
        viewKey,
        rawPrompt: req.prompt,
        connectorHandles,
      })
      pickedHandles = inserted.pickedHandles

      await submitGeminiPreparedPrompt({
        host,
        viewKey,
        signal: req.signal,
        activeUrl: targetUrl,
        nativeText: inserted.nativeText,
        hasPickedChips: inserted.hasPickedChips,
        beforeCount: prep.beforeCount ?? 0,
        beforeUserCount: prep.beforeUserCount ?? 0,
        taskModeActive: Boolean(prep.taskModeActive),
        taskModeDetail: prep.taskModeDetail || '',
        pickedHandles: inserted.pickedHandles,
        atOverlaySamples: inserted.atOverlaySamples,
        isRpcRequestSeen: () => tapCtrl.isRpcRequestSeen(),
        markSubmitPhaseStarted: () => tapCtrl.markSubmitPhaseStarted(),
        releaseFocusEmulation,
      })
    }

    if (req.signal.aborted) throw new Error('Stopped by user')

    const streamed = await pollGeminiResponseStream({
      host,
      viewKey,
      targetUrl,
      initialActiveUrl: targetUrl,
      beforeCount: prep.beforeCount ?? 0,
      beforeUserCount: prep.beforeUserCount ?? 0,
      taskModeRequested,
      deepResearchRequested,
      taskModeDetail: prep.taskModeDetail || '',
      pickedHandles,
      requestedConnectors,
      signal: req.signal,
      callbacks,
      markChunk: () => tracker.markChunk(),
      setError: (code) => tracker.setError(code),
      ctrl: tapCtrl,
    })

    const nativeSelections = [
      ...new Set([
        ...pickedHandles,
        ...(req.composerSelections ?? [])
          .filter((s) => s.trigger !== '@' || pickedHandles.length === 0)
          .map((s) => s.label)
          .filter(Boolean),
      ]),
    ]

    const metrics = tracker.finish()
    driverState.onMetrics(metrics)

    return {
      fullText: streamed.fullText,
      currentUrl: streamed.activeUrl,
      ...(extractGeminiConversationId(streamed.activeUrl)
        ? { remoteConversationId: extractGeminiConversationId(streamed.activeUrl) }
        : {}),
      ...(streamed.thinkingText ? { thinkingText: streamed.thinkingText } : {}),
      ...(streamed.researchState ? { researchState: streamed.researchState } : {}),
      ...(streamed.interactiveActions.length ? { interactiveActions: streamed.interactiveActions } : {}),
      ...(nativeSelections.length ? { nativeSelections } : {}),
      ...(streamed.toolCalls.length ? { toolCalls: streamed.toolCalls } : {}),
      ...(streamed.citations.length ? { citations: streamed.citations } : {}),
      protocolMetrics: metrics,
    }
  } finally {
    await releaseFocusEmulation()
    removeTap?.()
    driverState.decrementActiveStreams()
    if (driverState.activeStops.get(req.characterId) === stopFn) {
      driverState.activeStops.delete(req.characterId)
    }
  }
}
