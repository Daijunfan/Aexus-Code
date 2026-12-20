import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  ChatAttachmentDescriptor,
  ChatComposerChoice,
} from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import { resolveStagedAttachment } from '../attachments'
import { getChatsConfig } from '../config'
import { buildViewIife } from './js-eval'

export * from './webview-dom'
export * from './webview-composer'

/**
 * Merge `/` composerSelections (e.g. `/深度研究`, `/生成图片`, `/任务模式`) into the canonical tool list.
 */
export function applySlashSelectionsToTools(
  baseTools?: readonly string[],
  composerSelections?: readonly ChatComposerChoice[],
): string[] {
  const out = new Set<string>(baseTools ?? [])
  if (!Array.isArray(composerSelections)) return [...out]
  for (const sel of composerSelections) {
    if (!sel || sel.trigger !== '/') continue
    const label = String(sel.label || '').trim().toLowerCase()
    if (!label) continue
    if (/deep\s*research|deep\s*search|深度研究|深入研究|深度搜索/.test(label)) out.add('deep_research')
    else if (/任务模式|task\s*mode|^task$|^任务$/.test(label)) out.add('task')
    else if (/deep\s*think|深度思考|推理|^think$|^r1$/.test(label)) out.add('think')
    else if (/web\s*search|google\s*搜索|联网搜索|^search$|^搜索$/.test(label)) out.add('web_search')
    else if (/create\s*image|image|生成图|创建图|生图|画图|ai生图/.test(label)) out.add('image')
    else if (/video|视频/.test(label)) out.add('video')
    else if (/canvas|画布/.test(label)) out.add('canvas')
    else if (/temp|temporary|临时|无痕|private/.test(label)) out.add('temp_chat')
    else if (/word|docx/.test(label)) out.add('docx')
    else if (/excel|xlsx/.test(label)) out.add('xlsx')
    else if (/ppt|slides|powerpoint/.test(label)) out.add('pptx')
  }
  return [...out]
}

export type WakeSignal = {
  wake: () => void
  wait: (ms: number, signal?: AbortSignal) => Promise<void>
}

/**
 * Event-driven wakeup signal for streaming loops so wire SSE completion, abort, or challenge
 * events resume in 0ms without polling lag or fixed post-completion sleeps.
 */
export function createWakeSignal(): WakeSignal {
  let pendingResolve: (() => void) | null = null
  let woken = false
  return {
    wake() {
      if (pendingResolve) {
        const fn = pendingResolve
        pendingResolve = null
        fn()
      } else {
        woken = true
      }
    },
    wait(ms: number, signal?: AbortSignal): Promise<void> {
      if (woken || signal?.aborted) {
        woken = false
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', done)
          if (pendingResolve === done) pendingResolve = null
          resolve()
        }
        pendingResolve = done
        const timer = setTimeout(done, ms)
        signal?.addEventListener('abort', done, { once: true })
      })
    },
  }
}

/**
 * Upload staged local files into a native WebView via `<input type="file">`.
 */
export async function uploadAttachmentsInNativeView(
  host: NativeWebHost,
  viewKey: string,
  attachments: readonly ChatAttachmentDescriptor[],
  uploadTriggerSelectors: readonly string[] = [],
): Promise<number> {
  if (!attachments.length) return 0
  const cfg = getChatsConfig()
  const files: Array<{ name: string; mimeType: string; dataBase64: string }> = []
  for (const att of attachments) {
    try {
      const filePath = att.path || resolveStagedAttachment(att.storedName, cfg.attachmentsDir).fullPath
      const buf = await fs.readFile(filePath)
      files.push({
        name: att.name || path.basename(filePath),
        mimeType: att.mimeType || 'application/octet-stream',
        dataBase64: buf.toString('base64'),
      })
    } catch {
      // Skip unreadable attachment.
    }
  }
  if (!files.length) return 0

  const hasInput = await host
    .executeInView<boolean>(viewKey, `Boolean(document.querySelector('input[type="file"]'))`)
    .catch(() => false)
  if (!hasInput && uploadTriggerSelectors.length > 0) {
    await host
      .executeInView(
        viewKey,
        buildViewIife(
          `(triggers) => {
            for (const sel of triggers) {
              try {
                const btn = document.querySelector(sel);
                if (btn && btn instanceof HTMLElement) { btn.click(); return true; }
              } catch {}
            }
            return false;
          }`,
          uploadTriggerSelectors,
        ),
      )
      .catch(() => false)
    await new Promise((r) => setTimeout(r, 400))
  }

  const uploaded = await host
    .executeInView<number>(
      viewKey,
      buildViewIife(
        `async (payload) => {
          const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
          const input = inputs.find((el) => !el.disabled) || inputs[0];
          if (!input) return 0;
          const dt = new DataTransfer();
          for (const f of payload) {
            const bin = atob(f.dataBase64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            dt.items.add(new File([bytes], f.name, { type: f.mimeType }));
          }
          try {
            input.files = dt.files;
          } catch {
            Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
          }
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return dt.files.length;
        }`,
        files,
      ),
    )
    .catch(() => 0)

  if (uploaded > 0) {
    await new Promise((r) => setTimeout(r, 1400))
  }
  return uploaded
}

/**
 * Inject prompt text into a textarea or contenteditable composer using trusted Electron input
 * (`replaceFocusedTextInView` / `pressKeyInView`) so React/Slate/Lexical/ProseMirror editors
 * accept text and submit reliably.
 */
export async function submitPromptInNativeView(
  host: NativeWebHost,
  viewKey: string,
  prompt: string,
  opts: {
    inputSelectors: readonly string[]
    sendSelectors: readonly string[]
    submitMode?: 'button_or_enter' | 'enter_or_button'
  },
): Promise<{ ok: boolean; reason?: string }> {
  const located = await host
    .executeInView<{ found: boolean; selector?: string; isTextArea?: boolean }>(
      viewKey,
      buildViewIife(
        `(inputSels) => {
          for (const sel of inputSels) {
            try {
              const cands = Array.from(document.querySelectorAll(sel));
              for (const el of cands) {
                const r = el.getBoundingClientRect();
                if (r.width > 10 && r.height > 10) {
                  el.focus();
                  return { found: true, selector: sel, isTextArea: el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' };
                }
              }
            } catch {}
          }
          for (const sel of inputSels) {
            try {
              const el = document.querySelector(sel);
              if (el) {
                el.focus();
                return { found: true, selector: sel, isTextArea: el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' };
              }
            } catch {}
          }
          return { found: false };
        }`,
        opts.inputSelectors,
      ),
    )
    .catch((): { found: boolean; selector?: string; isTextArea?: boolean } => ({ found: false }))

  if (!located.found || !located.selector) {
    return { ok: false, reason: 'composer_not_found' }
  }

  await host
    .executeInView(
      viewKey,
      `(async () => {
        if (document.readyState !== 'complete') {
          await new Promise((res) => {
            const done = () => res(true);
            window.addEventListener('load', done, { once: true });
            setTimeout(done, 2000);
          });
        }
      })()`,
    )
    .catch(() => undefined)

  const insertPromptText = async (): Promise<void> => {
    let textInserted = false
    if (typeof host.replaceFocusedTextInView === 'function') {
      try {
        await host.replaceFocusedTextInView(viewKey, prompt, located.selector)
        textInserted = true
      } catch {
        textInserted = false
      }
    }

    if (!textInserted) {
      await host
        .executeInView<boolean>(
          viewKey,
          buildViewIife(
            `(selector, text) => {
              const el = document.querySelector(selector);
              if (!el) return false;
              el.focus();
              if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
                const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                if (setter) setter.call(el, text);
                else el.value = text;
                el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                return true;
              }
              try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(el);
                sel?.removeAllRanges();
                sel?.addRange(range);
                document.execCommand('delete', false);
                document.execCommand('insertText', false, text);
              } catch {
                el.textContent = text;
                el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
              }
              return true;
            }`,
            located.selector,
            prompt,
          ),
        )
        .catch(() => false)
    }
  }

  await insertPromptText()

  const clickSendButton = async (): Promise<boolean> =>
    host
      .executeInView<boolean>(
        viewKey,
        buildViewIife(
          `(sendSels) => {
            for (const sel of sendSels) {
              try {
                const btns = Array.from(document.querySelectorAll(sel));
                for (const btn of btns) {
                  if (!(btn instanceof HTMLElement)) continue;
                  const r = btn.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0) continue;
                  const cls = typeof btn.className === 'string' ? btn.className : '';
                  const disabled =
                    Boolean(btn.disabled) ||
                    btn.hasAttribute('disabled') ||
                    btn.getAttribute('aria-disabled') === 'true' ||
                    /(?:^|\\s)(?:is-disabled|disabled|btn-disabled|send-disabled)(?:\\s|$)/i.test(cls);
                  if (disabled) continue;
                  btn.click();
                  return true;
                }
              } catch {}
            }
            return false;
          }`,
          opts.sendSelectors,
        ),
      )
      .catch(() => false)

  const pressTrustedEnter = async (): Promise<void> => {
    if (typeof host.pressKeyInView === 'function') {
      await host.pressKeyInView(viewKey, 'Enter', located.selector).catch(() => undefined)
      return
    }
    await host
      .executeInView(
        viewKey,
        buildViewIife(
          `(selector) => {
            const el = document.querySelector(selector);
            if (!el) return;
            el.focus();
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          }`,
          located.selector,
        ),
      )
      .catch(() => undefined)
  }

  const readRemainingText = async (): Promise<string> =>
    host
      .executeInView<string>(
        viewKey,
        buildViewIife(
          `(selector) => {
            const el = document.querySelector(selector);
            if (!el) return '';
            const raw = String(el.value ?? el.innerText ?? '');
            const cleaned = raw.replace(/[\\u200b\\ufeff]/g, '').trim();
            const ph = (el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '').trim();
            if (ph && cleaned === ph) return '';
            return cleaned;
          }`,
          located.selector,
        ),
      )
      .catch(() => '')

  const waitComposerCleared = async (maxWaitMs: number): Promise<boolean> => {
    const threshold = Math.min(prompt.trim().length, 4)
    const endAt = Date.now() + maxWaitMs
    while (Date.now() < endAt) {
      const rem = await readRemainingText()
      if (rem.length < threshold) return true
      await new Promise((r) => setTimeout(r, 45))
    }
    return (await readRemainingText()).length < threshold
  }

  const preferEnter = opts.submitMode === 'enter_or_button'
  if (preferEnter) {
    await new Promise((r) => setTimeout(r, 40))
    if (prompt.trim().length > 0 && (await readRemainingText()).length === 0) {
      await new Promise((r) => setTimeout(r, 350))
      await insertPromptText()
      await new Promise((r) => setTimeout(r, 60))
    }
    await pressTrustedEnter()
    const cleared = await waitComposerCleared(280)
    if (!cleared) {
      await clickSendButton()
    }
  } else {
    let clicked = false
    let reinserted = false
    const clickDeadline = Date.now() + 2_000
    while (Date.now() < clickDeadline) {
      clicked = await clickSendButton()
      if (clicked) break
      if (!reinserted && prompt.trim().length > 0 && (await readRemainingText()).length === 0) {
        reinserted = true
        await new Promise((r) => setTimeout(r, 300))
        await insertPromptText()
      }
      await new Promise((r) => setTimeout(r, 45))
    }
    if (!clicked) {
      await pressTrustedEnter()
    } else {
      const cleared = await waitComposerCleared(240)
      if (!cleared) {
        await pressTrustedEnter()
      }
    }
  }

  return { ok: true }
}
