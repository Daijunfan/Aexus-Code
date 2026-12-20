import fs from 'node:fs/promises'
import type {
  ChatInteractiveAction,
  ChatProviderModelOption,
} from '../../../shared/chats'
import type { NativeNetworkTapEvent, NativeWebHost } from '../../bot-bridge/native-host'
import { beginVendorSendSlot } from '../../bot-bridge/provider-send'
import {
  buildChatGptPrepareScript,
  CHATGPT_COMPOSER_SELECTOR,
  pickChatGptOfficialMentions,
  type ChatGptPreparedViewResult,
} from './chatgpt-view-prep'
import { pollChatGptOfficialViewStream } from './chatgpt-view-stream'
import {
  buildChatGptUrl,
  type ChatGptOfficialViewSink,
} from './chatgpt-wire-stream'
import { DOM_IS_VISIBLE_SNIPPET } from './dom-snippets'
import { buildViewIife, safeJsInt } from './js-eval'
import {
  createSseParser,
  stripRequestedConnectorMentions,
  type NativeConversationHistory,
  type NativeSendRequest,
} from './types'

function isMainConversationStreamUrl(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl).pathname.replace(/\/+$/, '')
    return pathname === '/backend-api/f/conversation' || pathname === '/backend-api/conversation'
  } catch {
    return /\/backend-api\/(?:f\/)?conversation(?:\?|$)/.test(rawUrl)
  }
}

export async function runChatGptOfficialViewSend(ctx: {
  host: NativeWebHost
  viewKey: string
  req: NativeSendRequest
  conversationId: string | undefined
  requestedMentions: string[]
  signal: AbortSignal
  onSseData: (raw: string) => void
  sink: ChatGptOfficialViewSink
  cachedModels?: readonly ChatProviderModelOption[]
  readConversation: (remoteConversationId: string) => Promise<NativeConversationHistory>
}): Promise<{ confirmedMentions: string[]; interactiveActions: ChatInteractiveAction[]; imageUrls: string[] }> {
  const { host, viewKey, req, conversationId, requestedMentions, signal, onSseData, sink } = ctx
  const targetUrl = buildChatGptUrl(conversationId)
  await host.ensureView(viewKey, 'chatgpt', targetUrl)

  let streamFinished = false
  let sawExplicitDone = false
  let streamFinishedAt = 0
  let receivedStreamChunks = false
  let activeChunkReqId: string | undefined

  const markStreamFinished = (explicitDone = false) => {
    if (explicitDone) sawExplicitDone = true
    if (!streamFinished) {
      streamFinished = true
      streamFinishedAt = Date.now()
    }
  }
  const tapSseParser = createSseParser((data) => {
    if (data === '[DONE]') {
      onSseData('[DONE]')
      markStreamFinished(true)
      return
    }
    receivedStreamChunks = true
    onSseData(data)
  })

  const handleTapEvent = (ev: NativeNetworkTapEvent) => {
    if (!ev.url || !isMainConversationStreamUrl(ev.url)) return
    const piece = ev.chunk || ev.bodySnippet
    if (ev.kind === 'response' && ev.status) {
      sink.onStatus?.(ev.status)
    } else if (ev.kind === 'chunk' && typeof piece === 'string' && piece) {
      if (ev.requestId) activeChunkReqId = ev.requestId
      if (streamFinished && !sawExplicitDone) {
        streamFinished = false
        streamFinishedAt = 0
      }
      tapSseParser.push(piece)
    } else if (ev.kind === 'finished' || ev.kind === 'failed' || ev.kind === 'error') {
      if (activeChunkReqId) {
        if (ev.requestId && ev.requestId !== activeChunkReqId) return
      } else if (ev.requestId && !ev.requestId.startsWith('ft_') && !ev.requestId.startsWith('xhr_')) {
        return
      }
      tapSseParser.end()
      markStreamFinished(false)
    }
  }

  let removeTap = await host.installNetworkTap(
    viewKey,
    { urlPatterns: ['/backend-api/f/conversation', '/backend-api/conversation'], methods: ['POST'] },
    handleTapEvent,
  )

  try {
    const stagedFiles = await Promise.all(
      req.attachments.map(async (item) => ({
        name: item.name,
        mimeType: item.mimeType || 'application/octet-stream',
        base64: (await fs.readFile(item.path)).toString('base64'),
      })),
    )
    const requestedModelRaw = String(req.model || '').trim()
    const matchedModelOption = requestedModelRaw
      ? ctx.cachedModels?.find(
          (m) =>
            m.id.toLowerCase() === requestedModelRaw.toLowerCase() ||
            m.name.toLowerCase() === requestedModelRaw.toLowerCase(),
        )
      : undefined
    const wantModelCandidates = [
      ...new Set(
        [requestedModelRaw, matchedModelOption?.name, matchedModelOption?.id]
          .filter((s): s is string => Boolean(s && s.trim()))
          .map((s) => s.trim()),
      ),
    ]
    const prepareScript = buildChatGptPrepareScript({
      wantModel: matchedModelOption?.name || requestedModelRaw,
      wantModelCandidates,
      wantEffort: req.effort || '',
      wantTools: req.tools ?? [],
      files: stagedFiles,
    })

    let prepared: ChatGptPreparedViewResult | undefined
    try {
      prepared = await host.executeInView<ChatGptPreparedViewResult>(viewKey, prepareScript)
    } catch (prepErr) {
      if ((prepErr as { code?: string })?.code === 'VIEW_NAVIGATED' && !signal.aborted) {
        await new Promise((r) => setTimeout(r, 1500))
        if (signal.aborted) throw new Error('Stopped by user')
        removeTap()
        removeTap = await host.installNetworkTap(
          viewKey,
          { urlPatterns: ['/backend-api/f/conversation', '/backend-api/conversation'], methods: ['POST'] },
          handleTapEvent,
        )
        prepared = await host.executeInView<ChatGptPreparedViewResult>(viewKey, prepareScript)
      } else {
        throw prepErr
      }
    }
    if (!prepared?.ok) {
      throw new Error(prepared?.error || 'Failed to prepare ChatGPT in-app session.')
    }
    if (prepared.hasOpenMenu && typeof host.pressKeyInView === 'function') {
      await host.pressKeyInView(viewKey, 'Escape').catch(() => {})
      await new Promise((r) => setTimeout(r, 120))
    }

    const mentionsToPick = requestedMentions.filter(Boolean)
    const confirmedMentions = await pickChatGptOfficialMentions({
      host,
      viewKey,
      requestedMentions: mentionsToPick,
    })

    const cleanedPrompt =
      confirmedMentions.length > 0 ? stripRequestedConnectorMentions(req.prompt, confirmedMentions) : req.prompt
    const remainingMentions = mentionsToPick.filter(
      (m) => !confirmedMentions.includes(m) && !cleanedPrompt.toLowerCase().includes(`@${m.toLowerCase()}`),
    )
    const effectivePrompt = remainingMentions.length
      ? `${remainingMentions.map((m) => `@${m}`).join(' ')} ${cleanedPrompt}`.trim()
      : cleanedPrompt
    if (typeof host.replaceFocusedTextInView === 'function') {
      if (confirmedMentions.length > 0) {
        await host.replaceFocusedTextInView(viewKey, ` ${effectivePrompt}`, CHATGPT_COMPOSER_SELECTOR, {
          append: true,
        })
      } else {
        await host.replaceFocusedTextInView(viewKey, effectivePrompt, CHATGPT_COMPOSER_SELECTOR)
      }
    }

    const beforeCount = safeJsInt(prepared.beforeCount, 0, 0, 1_000_000)
    const beforeLastText = prepared.beforeLastText ?? ''
    const beforeUserCount = safeJsInt(prepared.beforeUserCount, 0, 0, 1_000_000)
    const beforeArticleCount = safeJsInt(prepared.beforeArticleCount, 0, 0, 1_000_000)
    const hasBoundMentions = confirmedMentions.length > 0

    const cgptViewSlot = await beginVendorSendSlot('chatgpt', req.signal, { maxHoldMs: 15000 })
    let submitted: { ok: boolean; error?: string; url?: string } | undefined
    try {
      const submitScript = buildViewIife(
        `async (params) => {
          const { prompt, hasBoundMentions, beforeCount, beforeUserCount, beforeArticleCount } = params;
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
          const isVisible = ${DOM_IS_VISIBLE_SNIPPET};
          const isInsideTurn = (node) => Boolean(
            node && node.closest('article[data-testid^="conversation-turn-"], section[data-turn], [data-message-author-role], [data-turn]')
          );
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
          const realisticClick = (target) => {
            if (!target) return;
            const r = target.getBoundingClientRect();
            const opts = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
            try { target.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch {}
            try { target.dispatchEvent(new MouseEvent('mousedown', opts)); } catch {}
            try { target.dispatchEvent(new PointerEvent('pointerup', opts)); } catch {}
            try { target.dispatchEvent(new MouseEvent('mouseup', opts)); } catch {}
            target.click();
          };
          let el = findInput();
          if (!el) return { ok: false, error: 'ChatGPT input was unmounted. Please try again.' };

          const getComposerText = () => (el.isContentEditable ? (el.innerText || el.textContent || '') : (el.value || '')).trim();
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

          const ensurePromptInComposer = async () => {
            const expected = norm(prompt);
            if (!expected) return true;
            if (hasBoundMentions ? norm(getComposerText()).includes(expected) : norm(getComposerText()) === expected) return true;

            el = findInput() || el;
            if (!el.isContentEditable) {
              const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(el, prompt);
              else el.value = prompt;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              await sleep(60);
              return norm(getComposerText()) === expected;
            }

            selectAllInEl();
            document.execCommand('selectAll', false);
            document.execCommand('delete', false);
            if (norm(getComposerText()).length > 0) {
              const emptyP = document.createElement('p');
              emptyP.appendChild(document.createElement('br'));
              el.replaceChildren(emptyP);
              el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
              await sleep(60);
            }
            selectAllInEl();
            try {
              const dt = new DataTransfer();
              dt.setData('text/plain', prompt);
              const pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
              el.dispatchEvent(pasteEv);
              await sleep(90);
            } catch {}
            if (norm(getComposerText()) === expected) return true;

            selectAllInEl();
            document.execCommand('selectAll', false);
            document.execCommand('delete', false);
            document.execCommand('insertText', false, prompt);
            await sleep(70);
            if (norm(getComposerText()) === expected) return true;

            const lines = prompt.split(/\\r?\\n/);
            const nodes = lines.map(line => {
              const p = document.createElement('p');
              if (line) p.textContent = line;
              else p.appendChild(document.createElement('br'));
              return p;
            });
            el.replaceChildren(...nodes);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
            await sleep(90);
            return norm(getComposerText()) === expected;
          };

          const synced = await ensurePromptInComposer();
          if (!synced) {
            return {
              ok: false,
              error: 'ChatGPT input text did not match the prompt (stale draft detected); send aborted.',
            };
          }

          const sendSelector = [
            'form button[type="submit"]:not([disabled])',
            'button[aria-label="Send"]:not([disabled])',
            'button[aria-label*="Send" i]:not([disabled])',
            'button[aria-label*="发送" i]:not([disabled])',
            'button[data-testid="send-button"]:not([disabled])',
            'button#composer-submit-button:not([disabled])',
          ].join(', ');
          const isExcludedButton = (b) => {
            const label = [
              b.getAttribute('aria-label') || '',
              b.getAttribute('data-testid') || '',
              b.getAttribute('title') || '',
              b.innerText || '',
            ].join(' ');
            return /(?:stop|停止|voice|语音|dictate|听写|speech|attach|upload|上传|add files|mic|microphone|麦克风)/i.test(label);
          };
          const findSendButton = () => {
            const formScope = el.closest('form');
            const scoped = formScope ? [...formScope.querySelectorAll(sendSelector)] : [];
            const inForm = scoped.find(b => isVisible(b) && !isInsideTurn(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && !isExcludedButton(b));
            if (inForm) return inForm;
            const candidates = [...document.querySelectorAll(sendSelector)];
            return candidates.find(b => isVisible(b) && !isInsideTurn(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && !isExcludedButton(b)) || null;
          };
          const hasVisibleStop = () =>
            [...document.querySelectorAll('button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止" i]')]
              .some((b) => isVisible(b) && !isInsideTurn(b));

          const hasTurnStarted = () => {
            if (norm(prompt).length > 0 && getComposerText().length === 0) return true;
            if (hasVisibleStop()) return true;
            if (getAssistantTurns().length > beforeCount) return true;
            if (document.querySelectorAll('[data-message-author-role="user"], section[data-turn="user"]').length > beforeUserCount) return true;
            if (getTurnContainers().length > beforeArticleCount) return true;
            return false;
          };
          const waitForTurnStart = async (timeoutMs) => {
            const until = Date.now() + timeoutMs;
            while (Date.now() < until) {
              if (hasTurnStarted()) return true;
              await sleep(80);
            }
            return hasTurnStarted();
          };

          let btn = null;
          const pollDeadline = Date.now() + 2500;
          while (!btn && Date.now() < pollDeadline) {
            btn = findSendButton();
            if (btn) break;
            await sleep(80);
          }

          let started = false;
          if (btn) {
            realisticClick(btn);
            started = await waitForTurnStart(1600);
          }
          if (!started) {
            if (!(await ensurePromptInComposer())) {
              return { ok: false, error: 'Failed to write prompt into ChatGPT input.' };
            }
            const retryBtn = findSendButton();
            if (retryBtn) {
              realisticClick(retryBtn);
              started = await waitForTurnStart(1000);
            }
          }
          if (!started) {
            el.focus();
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            started = await waitForTurnStart(900);
          }
          if (!started) {
            const formScope = el.closest('form');
            if (formScope && typeof formScope.requestSubmit === 'function') {
              try { formScope.requestSubmit(); } catch {}
              started = await waitForTurnStart(800);
            }
          }
          if (!started) {
            const formScope = el.closest('form');
            const btns = [...(formScope || document).querySelectorAll('button')]
              .filter(isVisible)
              .map(b => (b.getAttribute('data-testid') || b.id || '') + ':' + (b.getAttribute('aria-label') || b.innerText || '').trim().slice(0, 24) + (b.disabled ? '[disabled]' : ''))
              .slice(0, 8);
            const docBtns = [...document.querySelectorAll('button')]
              .filter(isVisible)
              .map(b => (b.getAttribute('data-testid') || b.id || '') + ':' + (b.getAttribute('aria-label') || b.innerText || '').trim().slice(0, 20))
              .slice(-10);
            const elRect = el.getBoundingClientRect();
            return {
              ok: false,
              needsTrustedEnter: true,
              composerLen: getComposerText().length,
              btnFound: Boolean(btn),
              formBtns: btns,
              docBtns,
              elMeta: el.tagName + '#' + el.id + '(' + Math.round(elRect.width) + 'x' + Math.round(elRect.height) + ')@' + window.innerWidth + 'x' + window.innerHeight + ' form=' + Boolean(formScope),
              error: 'ChatGPT send button was not ready (submission did not start generation).',
            };
          }
          return { ok: true, url: location.href };
        }`,
        {
          prompt: effectivePrompt,
          hasBoundMentions,
          beforeCount,
          beforeUserCount,
          beforeArticleCount,
        },
      )
      submitted = await host.executeInView<{ ok: boolean; error?: string; url?: string }>(viewKey, submitScript)
      if (!submitted?.ok && (submitted as { needsTrustedEnter?: boolean })?.needsTrustedEnter && typeof host.pressKeyInView === 'function') {
        await host.pressKeyInView(viewKey, 'Enter', CHATGPT_COMPOSER_SELECTOR)
        const afterEnter = await host.executeInView<{ started: boolean }>(
          viewKey,
          buildViewIife(
            `async (beforeCount, beforeUserCount, beforeArticleCount) => {
              const sleep = ms => new Promise(r => setTimeout(r, ms));
              const isVisible = ${DOM_IS_VISIBLE_SNIPPET};
              const findInput = () => {
                for (const sel of [
                  'div.ProseMirror[role="textbox"][contenteditable="true"]',
                  '#prompt-textarea[contenteditable="true"]',
                  'div.ProseMirror[contenteditable="true"]',
                  '#prompt-textarea',
                ]) {
                  for (const node of document.querySelectorAll(sel)) {
                    if (isVisible(node)) return node;
                  }
                }
                return null;
              };
              const hasStarted = () => {
                const el = findInput();
                const txt = el ? (el.isContentEditable ? (el.innerText || el.textContent || '') : (el.value || '')).trim() : '';
                if (txt.length === 0) return true;
                if ([...document.querySelectorAll('button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止" i]')].some(isVisible)) return true;
                if (document.querySelectorAll('article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"]').length > beforeCount) return true;
                if (document.querySelectorAll('[data-message-author-role="user"]').length > beforeUserCount) return true;
                if (document.querySelectorAll('article[data-testid^="conversation-turn-"]').length > beforeArticleCount) return true;
                return false;
              };
              const until = Date.now() + 2000;
              while (Date.now() < until) {
                if (hasStarted()) return { started: true };
                await sleep(80);
              }
              return { started: hasStarted() };
            }`,
            beforeCount,
            beforeUserCount,
            beforeArticleCount,
          ),
        )
        if (afterEnter?.started) {
          submitted = { ok: true }
        }
      }
    } finally {
      cgptViewSlot.release()
    }
    if (!submitted?.ok) {
      const diag = submitted as { btnFound?: boolean; composerLen?: number; formBtns?: string[]; docBtns?: string[]; elMeta?: string }
      const extra = diag?.formBtns || diag?.btnFound !== undefined
        ? ` [btn=${String(diag.btnFound)}, len=${String(diag.composerLen)}, el=${String(diag.elMeta)}, formBtns=${JSON.stringify(diag.formBtns || [])}, docBtns=${JSON.stringify(diag.docBtns || [])}]`
        : ''
      throw new Error(`${submitted?.error || 'ChatGPT in-app submission failed'}${extra}`)
    }

    const isHeavyTurn = requestedMentions.length > 0 || /extra|high/i.test(req.effort || '')
    const streamRes = await pollChatGptOfficialViewStream({
      host,
      viewKey,
      targetUrl,
      conversationId,
      beforeCount,
      beforeLastText,
      beforeArticleCount,
      isHeavyTurn,
      signal,
      sink,
      getStreamState: () => ({
        streamFinished,
        sawExplicitDone,
        streamFinishedAt,
        receivedStreamChunks,
      }),
      readConversation: ctx.readConversation,
    })
    return {
      confirmedMentions,
      interactiveActions: streamRes.interactiveActions,
      imageUrls: streamRes.imageUrls,
    }
  } finally {
    removeTap()
  }
}
