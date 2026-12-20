import type {
  ChatChromeConversation,
  ChatInteractiveAction,
} from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import {
  buildDomIsVisibleSnippet,
  DOM_TO_MARKDOWN_SNIPPET,
} from './dom-snippets'
import { buildViewIife, safeJsInt } from './js-eval'
import { stageNativeGeneratedImage, type NativeConversationMessage, type NativeProviderId } from './types'

export type NativeDomSnapshot = {
  count: number
  text: string
  streaming: boolean
  hasStop: boolean
  imageUrls: string[]
  url: string
}

export type NativePageBlocker = {
  kind: 'none' | 'login' | 'challenge'
  detail?: string
}

/**
 * Wait until at least one selector matches a visible element in the native WebView.
 * Uses adaptive fast polling (50ms -> 150ms) so already-hydrated warm views resolve immediately.
 */
export async function waitForNativeSelector(
  host: NativeWebHost,
  viewKey: string,
  selectors: readonly string[],
  timeoutMs = 15_000,
): Promise<boolean> {
  const safeTimeout = safeJsInt(timeoutMs, 15_000, 50, 300_000)
  const deadline = Date.now() + safeTimeout
  const script = buildViewIife(
    `(sels) => {
      for (const s of sels) {
        try {
          const el = document.querySelector(s);
          if (el) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 || r.height > 0 || el.isContentEditable || el.tagName === 'TEXTAREA') return true;
          }
        } catch {}
      }
      return false;
    }`,
    selectors,
  )
  let attempt = 0
  while (Date.now() < deadline) {
    try {
      const found = await host.executeInView<boolean>(viewKey, script)
      if (found) return true
    } catch {
      // View may still be navigating.
    }
    attempt += 1
    await new Promise((r) => setTimeout(r, attempt < 4 ? 50 : 150))
  }
  return false
}

/**
 * Snapshot the latest assistant message (as clean Markdown preserving newlines & code blocks),
 * streaming indicator state, and any newly generated images inside the response DOM.
 */
export async function snapshotNativeViewResponse(
  host: NativeWebHost,
  viewKey: string,
  opts: {
    responseSelectors: readonly string[]
    streamingSelectors: readonly string[]
    stopSelectors: readonly string[]
  },
): Promise<NativeDomSnapshot> {
  const script = buildViewIife(
    `(argRespSels, streamSels, stopSels) => {
      const respSels = argRespSels;
      const toMarkdown = ${DOM_TO_MARKDOWN_SNIPPET};

      let matched = [];
      for (const sel of respSels) {
        try {
          const list = Array.from(document.querySelectorAll(sel));
          if (list.length > 0) { matched = list; break; }
        } catch {}
      }
      const last = matched.length > 0 ? matched[matched.length - 1] : null;
      const text = last ? toMarkdown(last) : '';
      const imageUrls = [];
      if (last) {
        for (const img of Array.from(last.querySelectorAll('img'))) {
          const src = img.getAttribute('src') || '';
          const w = img.naturalWidth || img.getBoundingClientRect().width || 0;
          const h = img.naturalHeight || img.getBoundingClientRect().height || 0;
          if (/^https?:/i.test(src) && w >= 120 && h >= 120 && !imageUrls.includes(src)) {
            imageUrls.push(src);
          }
        }
      }
      const hasVisible = (sels) => {
        for (const s of sels) {
          try {
            const els = Array.from(document.querySelectorAll(s));
            for (const el of els) {
              const r = el.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) return true;
            }
          } catch {}
        }
        return false;
      };
      const hasStop = hasVisible(stopSels);
      const streaming = hasStop || hasVisible(streamSels);
      return {
        count: matched.length,
        text,
        streaming,
        hasStop,
        imageUrls,
        url: location.href,
      };
    }`,
    opts.responseSelectors,
    opts.streamingSelectors,
    opts.stopSelectors,
  )
  return host
    .executeInView<NativeDomSnapshot>(viewKey, script)
    .catch(() => ({ count: 0, text: '', streaming: false, hasStop: false, imageUrls: [], url: '' }))
}

/**
 * Click a matching stop button inside a native WebView.
 */
export async function clickStopInNativeView(
  host: NativeWebHost,
  viewKey: string,
  stopSelectors: readonly string[],
): Promise<boolean> {
  const script = buildViewIife(
    `(stopSels) => {
      for (const sel of stopSels) {
        try {
          const els = Array.from(document.querySelectorAll(sel));
          for (const el of els) {
            if (!(el instanceof HTMLElement)) continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) { el.click(); return true; }
          }
        } catch {}
      }
      return false;
    }`,
    stopSelectors,
  )
  return host.executeInView<boolean>(viewKey, script).catch(() => false)
}

/**
 * Extract sidebar conversations from a native WebView as a universal fallback.
 */
export async function listConversationsFromNativeView(
  host: NativeWebHost,
  viewKey: string,
  opts: {
    selectors: readonly string[]
    hrefPattern?: string
    limit?: number
    offset?: number
    query?: string
  },
): Promise<ChatChromeConversation[]> {
  const script = buildViewIife(
    `(sels, hrefPattern) => {
      let hrefRe = null;
      if (typeof hrefPattern === 'string' && hrefPattern.length > 0) {
        try {
          hrefRe = new RegExp(hrefPattern);
        } catch {
          return [];
        }
      }
      const seen = new Set();
      const items = [];
      for (const sel of sels) {
        let els = [];
        try { els = Array.from(document.querySelectorAll(sel)); } catch {}
        for (const el of els) {
          const a = el.tagName === 'A' ? el : el.closest('a') || el.querySelector('a');
          const href = a ? a.href : '';
          if (hrefRe && href && !hrefRe.test(href)) continue;
          const title = (el.innerText || el.getAttribute('title') || a?.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          if (!title || title.length > 160) continue;
          const id = href || ('title:' + title);
          if (seen.has(id)) continue;
          seen.add(id);
          items.push({ id, title, url: href });
        }
        if (items.length >= 40) break;
      }
      return items;
    }`,
    opts.selectors,
    opts.hrefPattern ?? null,
  )
  const raw = await host
    .executeInView<Array<{ id: string; title: string; url: string }>>(viewKey, script)
    .catch(() => [])

  const list = Array.isArray(raw) ? [...raw] : []
  const q = (opts.query || '').trim().toLowerCase()
  const filtered = q ? list.filter((r) => r.title.toLowerCase().includes(q)) : list
  const offset = safeJsInt(opts.offset, 0, 0, 100_000)
  const limit = safeJsInt(opts.limit, 50, 1, 100)
  return filtered.slice(offset, offset + limit).map((item) => ({
    id: item.id,
    title: item.title,
    url: item.url,
    active: false,
  }))
}

/**
 * Read user/assistant turn pairs from a native WebView DOM as fallback,
 * preserving Markdown formatting (code blocks, headings, lists, links, and inline images).
 */
export async function readConversationFromNativeView(
  host: NativeWebHost,
  viewKey: string,
  opts: {
    userSelectors: readonly string[]
    assistantSelectors: readonly string[]
  },
): Promise<{ title: string; url: string; messages: NativeConversationMessage[]; imageUrls?: string[] }> {
  const script = buildViewIife(
    `(userSels, asstSels) => {
      const allImageUrls = [];
      const rawToMarkdown = ${DOM_TO_MARKDOWN_SNIPPET};
      const toMarkdown = (root) => rawToMarkdown(root, (src) => {
        if (!allImageUrls.includes(src)) allImageUrls.push(src);
      });
      const findAll = (sels) => {
        for (const s of sels) {
          try {
            const list = Array.from(document.querySelectorAll(s));
            if (list.length > 0) return list;
          } catch {}
        }
        return [];
      };
      const users = findAll(userSels).map((el) => ({ role: 'user', el }));
      const assts = findAll(asstSels).map((el) => ({ role: 'assistant', el }));
      const combined = [...users, ...assts].sort((a, b) => {
        const pos = a.el.compareDocumentPosition(b.el);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
        if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
        return 0;
      });
      const messages = [];
      for (const item of combined) {
        const text = item.role === 'assistant' ? toMarkdown(item.el) : (item.el.innerText || '').trim();
        if (!text) continue;
        const prev = messages[messages.length - 1];
        if (prev && prev.role === item.role && prev.text === text) continue;
        messages.push({ role: item.role, text });
      }
      return {
        title: (document.title || '').replace(/\\s*[-|·].*$/, '').trim() || 'Chat',
        url: location.href,
        messages,
        imageUrls: allImageUrls.slice(0, 24),
      };
    }`,
    opts.userSelectors,
    opts.assistantSelectors,
  )
  return host
    .executeInView<{ title: string; url: string; messages: NativeConversationMessage[]; imageUrls?: string[] }>(
      viewKey,
      script,
    )
    .catch(() => ({ title: 'Chat', url: '', messages: [], imageUrls: [] }))
}

/**
 * Scan the latest assistant turn / confirmation widget inside a native WebView for
 * genuine clickable interactive buttons (confirmations, tool approvals, choice cards, follow-up suggestions),
 * filtering out standard message-footer toolbar buttons (Copy, Like, Dislike, Share, Regenerate, Edit, Read Aloud).
 */
export async function detectInteractiveButtonsInNativeView(
  host: NativeWebHost,
  viewKey: string,
  opts: {
    turnSelectors: readonly string[]
    extraContainerSelectors?: readonly string[]
  },
): Promise<ChatInteractiveAction[]> {
  const script = buildViewIife(
    `(turnSels, extraSels) => {
      const isVis = ${buildDomIsVisibleSnippet({ minWidth: 20, minHeight: 16 })};
      const TOOLBAR_NOISE_RE = /^(?:copy|copied|copy code|like|dislike|good response|bad response|thumbs up|thumbs down|share|regenerate|retry|try again|edit|speak|read aloud|listen|more|more actions|export|download|close|dismiss|hide|show|expand|collapse|sources?|citations?|view sources?|thinking|thought process|show thinking|hide thinking|复制|已复制|复制代码|点赞|点踩|赞|踩|分享|重新生成|重试|换一个|编辑|朗读|播报|更多|导出|下载|关闭|收起|展开|引用|来源|思考过程|查看来源)$/i;

      let latestTurn = null;
      for (const s of turnSels) {
        try {
          const list = Array.from(document.querySelectorAll(s));
          if (list.length > 0) { latestTurn = list[list.length - 1]; break; }
        } catch {}
      }

      const scopes = [];
      if (latestTurn) {
        scopes.push(latestTurn);
        const turnCard = latestTurn.closest(
          '[data-testid="receive_message"], [data-role="assistant"], .message-card-wrap, article, model-response, [class*="answerItem"], [class*="segment-content"], [class*="message-block-container"]'
        );
        if (turnCard && turnCard !== document.body && turnCard.tagName !== 'MAIN' && !scopes.includes(turnCard)) {
          scopes.push(turnCard);
        }
      }
      for (const es of extraSels) {
        try {
          for (const el of document.querySelectorAll(es)) {
            if (isVis(el) && !scopes.includes(el)) scopes.push(el);
          }
        } catch {}
      }
      if (!scopes.length) return [];

      const found = [];
      const seen = new Set();
      for (const scope of scopes) {
        const btns = Array.from(scope.querySelectorAll('button, [role="button"]')).filter((b) => {
          if (!isVis(b)) return false;
          if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
          if (b.closest('pre, code, .code-block, .chats-code-block, [data-testid="copy-turn-action-button"], [class*="action-bar"], [class*="message-actions"], .response-footer, message-actions, model-thoughts')) return false;
          return true;
        });
        for (const b of btns) {
          const rawText = (b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          if (!rawText || rawText.length < 2 || rawText.length > 88) continue;
          if (TOOLBAR_NOISE_RE.test(rawText)) continue;
          if (/^[\\d\\s.,·•+-]+$/.test(rawText)) continue;
          const key = rawText.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);

          let kind = 'choice';
          let primary = false;
          if (/start research|开始研究|begin research|confirm plan|确认计划|启动研究/i.test(rawText)) {
            kind = 'confirm_research';
            primary = true;
          } else if (/^(?:allow|approve|confirm|continue|proceed|run|execute|accept|yes|ok|允许|批准|确认|继续|执行|同意|确定)(?:\\b|\\s|$)/i.test(rawText)) {
            kind = 'approve';
            primary = true;
          } else if (/^(?:deny|reject|decline|cancel|skip|no|拒绝|取消|跳过|不允许)(?:\\b|\\s|$)/i.test(rawText)) {
            kind = 'reject';
          } else if (/edit plan|修改计划|调整计划/i.test(rawText)) {
            kind = 'choice';
          } else if (b.closest('[class*="suggest" i], [class*="follow" i], [data-testid*="follow" i], [class*="recommend" i]')) {
            kind = 'followup';
          }
          found.push({
            id: 'btn_' + found.length + '_' + key.replace(/[^a-z0-9\\u4e00-\\u9fa5]+/gi, '_').slice(0, 24),
            label: rawText,
            kind,
            nativeLabel: rawText,
            ...(kind === 'choice' || kind === 'followup' ? { replyText: rawText } : {}),
            ...(primary ? { primary: true } : {}),
          });
          if (found.length >= 8) break;
        }
        if (found.length >= 8) break;
      }
      return found;
    }`,
    opts.turnSelectors,
    opts.extraContainerSelectors ?? [],
  )
  const raw = await host.executeInView<ChatInteractiveAction[]>(viewKey, script).catch(() => [])
  return Array.isArray(raw) ? [...raw] : []
}

/**
 * Click a visible interactive button by its exact label/aria-label inside a native WebView.
 */
export async function clickInteractiveButtonInNativeView(
  host: NativeWebHost,
  viewKey: string,
  label: string,
  opts?: {
    turnSelectors?: readonly string[]
    extraContainerSelectors?: readonly string[]
  },
): Promise<boolean> {
  const script = buildViewIife(
    `(argTarget, turnSels, argExtraSels) => {
      const target = argTarget;
      const extraSels = argExtraSels;
      const isVis = ${buildDomIsVisibleSnippet({ minWidth: 11, minHeight: 11 })};
      const scopes = [];
      for (const s of turnSels) {
        try {
          const list = Array.from(document.querySelectorAll(s));
          if (list.length > 0) {
            const latest = list[list.length - 1];
            scopes.push(latest);
            const turnCard = latest.closest(
              '[data-testid="receive_message"], [data-role="assistant"], .message-card-wrap, article, model-response, [class*="answerItem"], [class*="segment-content"], [class*="message-block-container"]'
            );
            if (turnCard && turnCard !== document.body && turnCard.tagName !== 'MAIN' && !scopes.includes(turnCard)) {
              scopes.push(turnCard);
            }
            break;
          }
        } catch {}
      }
      for (const s of extraSels) {
        try {
          for (const el of document.querySelectorAll(s)) if (isVis(el)) scopes.push(el);
        } catch {}
      }
      scopes.push(document);
      for (const scope of scopes) {
        const btns = Array.from(scope.querySelectorAll('button, [role="button"]')).filter((b) => isVis(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
        const exact = btns.find((b) => (b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase() === target);
        const partial = exact || btns.find((b) => (b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase().includes(target));
        if (partial) {
          partial.click();
          return true;
        }
      }
      return false;
    }`,
    label.trim().toLowerCase(),
    opts?.turnSelectors ?? [],
    opts?.extraContainerSelectors ?? [],
  )
  return host.executeInView<boolean>(viewKey, script).catch(() => false)
}

/**
 * Stage any generated external image URLs locally and append Markdown image links if absent.
 */
export async function appendStagedNativeImages(
  host: NativeWebHost,
  providerId: NativeProviderId,
  text: string,
  imageUrls: readonly string[],
): Promise<string> {
  if (!imageUrls.length) return text
  let out = text
  const stagedLines: string[] = []
  for (let i = 0; i < Math.min(imageUrls.length, 4); i++) {
    const url = imageUrls[i]
    if (!url) continue
    const localUrl = await stageNativeGeneratedImage(host, providerId, url)
    if (localUrl) {
      if (out.includes(url)) {
        out = out.split(url).join(localUrl)
      } else if (!out.includes(localUrl)) {
        stagedLines.push(`![Generated Image ${i + 1}](${localUrl})`)
      }
    }
  }
  if (stagedLines.length > 0) {
    out = out ? `${out.trimEnd()}\n\n${stagedLines.join('\n')}` : stagedLines.join('\n')
  }
  return out
}

/**
 * Inspect visible modals/iframes inside a native WebView to fail fast when a site presents
 * an interactive login prompt or an anti-bot/WAF challenge (never bypasses challenges).
 */
export async function detectNativePageBlocker(
  host: NativeWebHost,
  viewKey: string,
): Promise<NativePageBlocker> {
  return host
    .executeInView<NativePageBlocker>(
      viewKey,
      `(() => {
        const isVis = ${buildDomIsVisibleSnippet({ minWidth: 40, minHeight: 30 })};
        const challengeIframe = document.querySelector(
          'iframe[src*="_____tmd_____"], iframe[src*="punish"], iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], iframe[src*="captcha"], .baxia-dialog, #baxia-dialog-content, .nc-container, .cf-turnstile'
        );
        if (challengeIframe && isVis(challengeIframe)) {
          return { kind: 'challenge', detail: 'Site security verification prompt detected' };
        }
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .ant-modal, [class*="modal"], [class*="Modal"], [class*="login-modal"], [class*="LoginModal"]')).filter(isVis);
        for (const d of dialogs) {
          const txt = (d.innerText || '').trim();
          if (!txt) continue;
          if (/滑动验证|安全验证|人机验证|拖动滑块|verify you are human|captcha|punish/i.test(txt)) {
            return { kind: 'challenge', detail: txt.slice(0, 100) };
          }
          if (/扫码登录|手机(?:号)?登录|验证码登录|立即登录|登录(?:后)?继续|登录或注册|sign in to continue|log in to/i.test(txt)) {
            return { kind: 'login', detail: txt.slice(0, 100) };
          }
        }
        return { kind: 'none' };
      })()`,
    )
    .catch(() => ({ kind: 'none' }))
}
