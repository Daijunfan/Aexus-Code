/* Serialize the visible message body selected by each provider adapter. */
(() => {
  const imageCache = new WeakMap();
  const generatedBlobs = new WeakMap();

  const AVATAR_OR_ICON_SEL =
    '[class*="avatar" i], [data-testid*="avatar" i], [class*="favicon" i], [class*="site-icon" i], [class*="source-icon" i], [class*="brand-icon" i]';
  const GENERATED_MEDIA_SEL =
    'generated-image, single-image, [data-testid*="image" i], [data-testid*="dalle" i], [class*="generated-image" i], [class*="image-gen" i], [class*="media-container" i], figure';
  const THINKING_NODE_SEL = [
    'model-thoughts',
    'thinking-overlay',
    'ms-thought-chunk',
    '[data-testid="conversation-trace"]',
    '[data-testid*="thought" i]',
    '[data-testid*="thinking" i]',
    '[data-testid*="reasoning" i]',
    '.thought-content',
    '.ds-think-content',
    '.thinking-content',
    '[class*="thought-container" i]',
    '[class*="thinking-content" i]',
    '[class*="reasoning-content" i]',
  ].join(', ');

  function isContentImage(img) {
    if (!img || img.tagName !== 'IMG') return false;
    const generated = Boolean(img.closest(GENERATED_MEDIA_SEL));
    if (generated) return true;
    if (img.closest(AVATAR_OR_ICON_SEL)) return false;
    const alt = (img.alt || '').toLowerCase();
    if (/^(?:avatar|icon|logo|favicon|profile|emoji)$/.test(alt.trim())) return false;
    const nw = img.naturalWidth || 0;
    const nh = img.naturalHeight || 0;
    if (nw > 0 && nh > 0 && nw <= 40 && nh <= 40) return false;
    const rect = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0 && rect.width <= 36 && rect.height <= 36) return false;
    return true;
  }

  function prepareGeneratedBlob(img) {
    const src = img.currentSrc || img.src;
    if (!src?.startsWith('blob:') || !isContentImage(img) || img.naturalWidth <= 1) return;
    const previous = generatedBlobs.get(img);
    if (previous?.src === src) return previous;
    const state = { src, data: '', error: '', ready: null };
    generatedBlobs.set(img, state);
    state.ready = (async () => {
      const response = await fetch(src, { credentials: 'same-origin' });
      if (!response.ok) throw Error('Original image is unavailable');
      const blob = await response.blob();
      if (!blob.size || blob.size > 16 * 1024 * 1024) throw Error('Original image exceeds preview size');
      let mime = sniffImageMime(new Uint8Array(await blob.slice(0, 16).arrayBuffer()), blob.type);
      if (!/^image\/(?:png|jpeg|webp|gif|avif)$/.test(mime)) {
        throw Error('Unsupported generated image format');
      }
      state.data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(Error('Could not read the generated image'));
        reader.readAsDataURL(blob.type === mime ? blob : new Blob([blob], { type: mime }));
      });
      imageCache.delete(img);
      img.dispatchEvent(new Event('aexus-relay-media-ready', { bubbles: true }));
    })().catch((cause) => {
      state.error = cause.message;
    });
    return state;
  }

  globalThis.aexusRelayIsContentImage = isContentImage;
  globalThis.aexusRelayPrepareMedia = async (root) => {
    if (!root?.querySelectorAll) return;
    const images = [...root.querySelectorAll('img')].filter(
      (img) => (img.currentSrc || img.src || '').startsWith('blob:') && isContentImage(img)
    );
    await Promise.all(images.map((img) => prepareGeneratedBlob(img)?.ready));
  };
  globalThis.aexusRelayMediaState = (img) => {
    const state = generatedBlobs.get(img);
    return state ? (state.data ? 'ready' : state.error || 'reading') : 'unread';
  };

  const KNOWN_LANG_RE =
    /^(js|javascript|ts|typescript|jsx|tsx|py|python|bash|sh|zsh|shell|json|yaml|yml|html|xml|css|scss|less|sql|swift|go|golang|rust|rs|java|kt|kotlin|c|cpp|c\+\+|cs|csharp|php|ruby|rb|r|dart|lua|markdown|md|diff|toml|ini|dockerfile|graphql|plaintext|text|txt)$/i;

  const cleanThoughtText = (node) => {
    if (!node) return '';
    try {
      const clone = node.cloneNode(true);
      clone.querySelectorAll('button, [role="button"], svg, mat-icon, style, script').forEach((n) => n.remove());
      const raw = (clone.innerText || clone.textContent || '')
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      if (!raw) return '';
      if (/^(?:Show thinking|Hide thinking|显示思路|隐藏思路|Thinking\.\.\.|正在思考|思考过程|Thought for \d+[sm]?)$/i.test(raw)) {
        return '';
      }
      return raw.replace(/^(?:Show thinking|Hide thinking|显示思路|隐藏思路|思考过程|Thinking)\s*\n+/i, '').trim();
    } catch {
      return '';
    }
  };

  const extractRichInternal = (root, rich = false) => {
    if (!root) return { markdown: '', thinkingText: '', imageUrls: [] };
    const skipTags = new Set(['SCRIPT', 'STYLE', 'SVG', 'NOSCRIPT', 'TEMPLATE']);
    const collectedThinking = [];
    const seenThinking = new Set();
    const collectedImageUrls = new Set();

    const recordThinking = (node) => {
      const txt = cleanThoughtText(node);
      if (!txt || seenThinking.has(txt)) return;
      seenThinking.add(txt);
      collectedThinking.push(txt);
    };

    const isActionButton = (el) => {
      if (el.tagName === 'BUTTON' || el.getAttribute?.('role') === 'button') return true;
      const cls = String(el.className || '');
      if (/sr-only|visually-hidden/i.test(cls)) return true;
      return false;
    };

    const extractCodeLang = (pre) => {
      const code = pre.querySelector('code');
      const cls = String(code?.className || pre.className || '');
      const m = cls.match(/(?:language-|lang-)([a-zA-Z0-9_+#-]+)/);
      if (m && m[1]) return m[1].toLowerCase();
      const attrLang =
        pre.getAttribute('data-language') ||
        code?.getAttribute('data-language') ||
        pre.parentElement?.getAttribute('data-language') ||
        '';
      if (attrLang && KNOWN_LANG_RE.test(attrLang.trim())) return attrLang.trim().toLowerCase();
      const header = pre.previousElementSibling || pre.parentElement?.firstElementChild;
      if (header && header !== pre && !header.contains(pre)) {
        const ht = (header.textContent || '').trim().split(/\s+/)[0] || '';
        if (ht && KNOWN_LANG_RE.test(ht)) return ht.toLowerCase();
      }
      const firstChild = pre.firstElementChild;
      if (firstChild && firstChild.tagName !== 'CODE' && !firstChild.contains(code)) {
        const ht = (firstChild.textContent || '').trim().split(/\s+/)[0] || '';
        if (ht && KNOWN_LANG_RE.test(ht)) return ht.toLowerCase();
      }
      return '';
    };

    const extractCleanCode = (pre) => {
      const codeEl = pre.querySelector('code') || pre;
      const clone = codeEl.cloneNode(true);
      try {
        clone
          .querySelectorAll(
            'button, [role="button"], .cm-gutters, .line-numbers, .hljs-ln-numbers, [class*="gutter"], [class*="line-number"], [class*="linenumber"], [class*="line-num"], [class*="lineNum"], [aria-hidden="true"]'
          )
          .forEach((n) => n.remove());
      } catch {}
      let raw = (clone.textContent || '').replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
      const lines = raw.split('\n');
      if (lines.length >= 2 && lines[0].trim() === '1') {
        const stripped = [];
        let expected = 1;
        let matchedNums = 0;
        for (const l of lines) {
          if (l.trim() === String(expected)) {
            expected++;
            matchedNums++;
            continue;
          }
          stripped.push(l);
        }
        if (matchedNums >= 2) {
          raw = stripped.join('\n').replace(/^\n+|\n+$/g, '');
        }
      }
      return raw;
    };

    const imageMarkdown = (img) => {
      const src = img.currentSrc || img.src;
      if (!src || !/^(?:https?:|blob:|data:image\/(?:png|jpeg|gif|webp|avif);base64,)/i.test(src)) return '';
      if (!isContentImage(img)) return '';
      const generated = Boolean(img.closest(GENERATED_MEDIA_SEL));
      if (generated) {
        if (img.naturalWidth <= 1 || img.naturalHeight <= 1) return '';
      } else if (img.closest('[aria-hidden="true"]')) {
        return '';
      }
      const alt = (img.alt || 'Image').replace(/[\[\]\n]/g, ' ').trim();
      const cached = imageCache.get(img);
      if (cached?.src === src && cached.width === img.naturalWidth) {
        if (cached.rawUrl) collectedImageUrls.add(cached.rawUrl);
        return cached.markdown;
      }

      const original = src.startsWith('blob:') ? prepareGeneratedBlob(img) : undefined;
      if (original && !original.data && !original.error) return '';
      let portable = original?.data || src;
      let rawUrl = '';

      if (img.naturalWidth > 1 && !portable.startsWith('data:')) {
        let canCanvas = false;
        try {
          canCanvas = src.startsWith('blob:') || new URL(src).origin === location.origin || Boolean(img.crossOrigin);
        } catch {}
        if (canCanvas) {
          try {
            const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
            canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
            portable = canvas.toDataURL('image/webp', 0.9);
          } catch {}
        }
      }

      if (/^blob:/i.test(portable)) {
        imageCache.set(img, { src, width: img.naturalWidth, markdown: '', rawUrl: '' });
        return '';
      }
      if (/^https:\/\//i.test(portable)) {
        rawUrl = portable;
        collectedImageUrls.add(rawUrl);
      } else if (/^http:\/\//i.test(portable)) {
        try {
          const parsed = new URL(portable);
          if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
            imageCache.set(img, { src, width: img.naturalWidth, markdown: '', rawUrl: '' });
            return '';
          }
          rawUrl = portable;
          collectedImageUrls.add(rawUrl);
        } catch {
          return '';
        }
      }

      const markdown = '![' + alt + '](' + portable.replace(/\(/g, '%28').replace(/\)/g, '%29') + ')';
      imageCache.set(img, { src, width: img.naturalWidth, markdown, rawUrl });
      return markdown;
    };

    const canvasMarkdown = (canvas) => {
      if (!canvas || canvas.width < 96 || canvas.height < 96) return '';
      if (canvas.closest(AVATAR_OR_ICON_SEL) || canvas.closest('[aria-hidden="true"]')) return '';
      const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
      if (rect && (rect.width < 64 || rect.height < 64)) return '';
      try {
        const dataUrl = canvas.toDataURL('image/webp', 0.9);
        if (!dataUrl || !dataUrl.startsWith('data:image/') || dataUrl.length < 128) return '';
        const alt = (canvas.getAttribute('aria-label') || 'Generated Image').replace(/[\[\]\n]/g, ' ').trim();
        return '![' + alt + '](' + dataUrl + ')';
      } catch {
        return '';
      }
    };

    const walk = (node, listDepth = 0) => {
      if (!node) return '';
      if (node.nodeType === 3) return node.nodeValue || '';
      if (node.nodeType !== 1) return '';
      const tag = node.tagName;
      if (skipTags.has(tag)) return '';
      if (tag === 'MS-THOUGHT-CHUNK' || (node.matches && node.matches(THINKING_NODE_SEL))) {
        recordThinking(node);
        return '';
      }
      if (rich && (node.hidden || node.getAttribute('aria-hidden') === 'true' || node.matches?.('mat-icon, .sr-only, .visually-hidden'))) {
        return '';
      }
      if (node.matches('.katex, math')) {
        const source = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent.trim();
        if (source) {
          const display = node.closest('.katex-display') || node.matches('math[display="block"]') || node.querySelector('math[display="block"]');
          return display ? `\n\n$$\n${source}\n$$\n\n` : `\\(${source.replace(/\s*\n\s*/g, ' ')}\\)`;
        }
      }
      if (node.localName === 'annotation') return '';
      if (node.matches('[data-markdown-card-group]:has([data-artifact-card="docs"])')) return '';
      if (rich && tag === 'IMG') return imageMarkdown(node);
      if (rich && tag === 'CANVAS') return canvasMarkdown(node);
      if (isActionButton(node)) {
        if (!rich) return '';
        const images = [...node.querySelectorAll('img')].map(imageMarkdown).filter(Boolean);
        if (images.length) return images.join('\n');
        if (node.matches('[role="radio"], [role="option"]') || node.closest('[role="radiogroup"], [data-testid*="clarif"], [data-testid*="question"]')) {
          const label = (node.innerText || node.getAttribute('aria-label') || '').trim();
          return label ? '\n- ' + label + '\n' : '';
        }
        return '';
      }
      if (tag === 'BR') return '\n';
      if (tag === 'HR') return '\n\n---\n\n';
      if (tag === 'PRE') {
        const lang = extractCodeLang(node);
        const rawCode = extractCleanCode(node);
        return '\n\n```' + lang + '\n' + rawCode + '\n```\n\n';
      }
      if (tag === 'CODE') {
        const txt = (node.textContent || '').trim();
        return txt ? '`' + txt.replace(/`/g, '\\`') + '`' : '';
      }
      if (tag === 'A') {
        const href = node.getAttribute('href') || '';
        const label = Array.from(node.childNodes).map((c) => walk(c, listDepth)).join('').trim();
        if (!label || (rich && label.startsWith('!['))) return label;
        if (!href || href.startsWith('javascript:') || href.startsWith('#')) return label;
        if (/^\[?(?:post|web|cite):\d+\]?$/i.test(label)) return '';
        // Provider-owned download and citation paths must resolve on the provider page.
        const destination = /^(?:\/|\.\.?\/)/.test(href) ? node.href : href;
        return `[${label}](${destination})`;
      }
      if (tag === 'STRONG' || tag === 'B') {
        const inner = Array.from(node.childNodes).map((c) => walk(c, listDepth)).join('').trim();
        return inner ? `**${inner}**` : '';
      }
      if (tag === 'EM' || tag === 'I') {
        const inner = Array.from(node.childNodes).map((c) => walk(c, listDepth)).join('').trim();
        return inner ? `*${inner}*` : '';
      }
      if (/^H[1-6]$/.test(tag)) {
        const level = Math.min(4, Number(tag[1]) || 2);
        const inner = Array.from(node.childNodes).map((c) => walk(c, listDepth)).join('').trim();
        return inner ? `\n\n${'#'.repeat(level)} ${inner}\n\n` : '';
      }
      if (tag === 'BLOCKQUOTE') {
        const inner = Array.from(node.childNodes).map((c) => walk(c, listDepth)).join('').trim();
        if (!inner) return '';
        return '\n\n' + inner.split('\n').map((l) => `> ${l}`).join('\n') + '\n\n';
      }
      if (tag === 'UL' || tag === 'OL') {
        const isOrd = tag === 'OL';
        let idx = isOrd ? node.start : 1;
        const lines = [];
        for (const child of node.children) {
          if (child.tagName !== 'LI') continue;
          const inner = Array.from(child.childNodes).map((c) => walk(c, listDepth + 1)).join('').trim();
          if (!inner) continue;
          if (isOrd && child.hasAttribute('value')) idx = child.value;
          const indent = '  '.repeat(listDepth);
          const prefix = isOrd ? `${idx++}. ` : '- ';
          lines.push(indent + prefix + inner.replace(/\n+/g, '\n' + indent + '  '));
        }
        return lines.length ? '\n' + lines.join('\n') + '\n' : '';
      }
      if (tag === 'TABLE') {
        const rows = Array.from(node.querySelectorAll('tr'))
          .map((tr) =>
            Array.from(tr.children).map((cell) =>
              (cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim()
            )
          )
          .filter((r) => r.length > 0);
        if (!rows.length) return '';
        const header = rows[0];
        const sep = header.map(() => '---');
        const body = rows.slice(1);
        return (
          '\n\n' +
          [
            '| ' + header.join(' | ') + ' |',
            '| ' + sep.join(' | ') + ' |',
            ...body.map((r) => '| ' + r.join(' | ') + ' |'),
          ].join('\n') +
          '\n\n'
        );
      }

      const children = node.shadowRoot ? Array.from(node.shadowRoot.childNodes) : Array.from(node.childNodes);
      const inner = children.map((c) => walk(c, listDepth)).join('');
      if (tag === 'P') {
        const t = inner.trim();
        return t ? `\n\n${t}\n\n` : '';
      }
      if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE') {
        const t = inner.trim();
        return t ? `\n${t}\n` : '';
      }
      return inner;
    };

    const md = walk(root, 0).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const thinkingText = collectedThinking.join('\n\n').trim();
    if (!rich) {
      return {
        markdown: md || (root.innerText || root.textContent || '').trim(),
        thinkingText,
        imageUrls: [],
      };
    }

    // Some providers (e.g. Gemini, ChatGPT) put visible generated bitmaps inside aria-hidden wrappers.
    const extraMedia = [...(root.querySelectorAll?.('img') || [])]
      .filter((img) => {
        if (!isContentImage(img)) return false;
        if (!img.getClientRects || img.getClientRects().length === 0) return false;
        if (img.checkVisibility && !img.checkVisibility({ checkVisibilityCSS: true })) return false;
        const rect = img.getBoundingClientRect();
        return Boolean(img.closest(GENERATED_MEDIA_SEL)) || (rect.width >= 96 && rect.height >= 96);
      })
      .map(imageMarkdown)
      .filter((value) => value && !md.includes(value));

    const markdown = [md, ...new Set(extraMedia)].filter(Boolean).join('\n\n');
    return {
      markdown,
      thinkingText,
      imageUrls: [...collectedImageUrls],
    };
  };

  function sniffImageMime(bytes, contentType = '') {
    const headerMime = String(contentType || '').split(';')[0].trim().toLowerCase();
    if (/^image\/(?:png|jpeg|jpg|webp|gif|avif|bmp|svg\+xml)$/.test(headerMime)) {
      return headerMime === 'image/jpg' ? 'image/jpeg' : headerMime;
    }
    if (bytes && bytes.length >= 12) {
      if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
      if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
      if (
        String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
        String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
      ) {
        return 'image/webp';
      }
      if (String.fromCharCode(...bytes.slice(0, 4)) === 'GIF8') return 'image/gif';
      if (String.fromCharCode(...bytes.slice(4, 12)).includes('ftypavif')) return 'image/avif';
    }
    return '';
  }

  function abortableSleep(ms, signal) {
    if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancelled);
        resolve();
      }, ms);
      const cancelled = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal.addEventListener('abort', cancelled, { once: true });
    });
  }

  function waitForDomCondition(check, maxMs = 600, signal, opts = {}) {
    signal?.throwIfAborted();
    try {
      const immediate = check();
      if (immediate) return Promise.resolve(opts.booleanResult ? true : immediate);
    } catch {}
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (opts.throwOnAbort && signal?.aborted) reject(signal.reason);
        else resolve(opts.booleanResult ? Boolean(value) : value);
      };
      const observer = new MutationObserver(() => {
        try {
          const val = check();
          if (val) finish(val);
        } catch {}
      });
      if (document?.body) {
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      }
      const timer = setTimeout(() => {
        try {
          finish(check() || null);
        } catch {
          finish(null);
        }
      }, maxMs);
      const cancel = () => finish(null);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  function isVisible(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const s = window.getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  }

  function geminiControlVisible(el) {
    if (!el || el.closest?.('[aria-hidden="true"], [hidden], [inert]')) return false;
    return typeof el.checkVisibility === 'function'
      ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      : isVisible(el);
  }

  function findFirstVisible(selectors = [], opts = {}) {
    if (!Array.isArray(selectors)) return null;
    const gemini = opts.gemini === true;
    for (const sel of selectors) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el) && (!gemini || geminiControlVisible(el))) return { el, selector: sel };
        }
      } catch {}
    }
    return null;
  }

  function readInputText(el) {
    if (!el) return '';
    const isCE = el.getAttribute?.('contenteditable') === 'true' || Boolean(el.isContentEditable);
    const raw = isCE ? el.innerText || el.textContent || '' : el.value || '';
    const placeholder = (el.getAttribute?.('data-placeholder') || el.getAttribute?.('placeholder') || '').trim();
    const cleaned = String(raw).replace(/\u200b|\ufeff/g, '').trim();
    if (placeholder && cleaned === placeholder) return '';
    return cleaned;
  }

  function realisticClick(el) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const common = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
    try {
      el.dispatchEvent(new PointerEvent('pointerover', { ...common, pointerType: 'mouse' }));
      el.dispatchEvent(new MouseEvent('mouseover', common));
      el.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerType: 'mouse', buttons: 1 }));
      el.dispatchEvent(new MouseEvent('mousedown', { ...common, buttons: 1 }));
      el.focus?.();
      el.dispatchEvent(new PointerEvent('pointerup', { ...common, pointerType: 'mouse', buttons: 0 }));
      el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }));
    } catch {}
    el.click();
  }

  function dispatchEnter(el, metaKey = false) {
    if (!el) return;
    const ev = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, metaKey, ctrlKey: false, bubbles: true, cancelable: true };
    el.focus?.();
    el.dispatchEvent(new KeyboardEvent('keydown', ev));
    el.dispatchEvent(new KeyboardEvent('keypress', ev));
    el.dispatchEvent(new KeyboardEvent('keyup', ev));
  }

  function buildFileDataTransfer(files = []) {
    const dt = new DataTransfer();
    let allImages = true;
    for (const f of files) {
      const mime = f.mimeType || 'application/octet-stream';
      if (!mime.startsWith('image/')) allImages = false;
      const bin = atob(f.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name, { type: mime, lastModified: Date.now() }));
    }
    return { dt, allImages };
  }

  async function mountLazyFileInput(adapter = {}, opts = {}) {
    if (document.querySelector('input[type="file"]')) return;
    const triggers = adapter?.uploadTriggerSelectors || [];
    if (!triggers.length) return;
    const signal = opts.signal;
    const interceptNativePicker = opts.interceptNativePicker !== false;
    const origClick = HTMLInputElement.prototype.click;
    let intercepted = false;
    if (interceptNativePicker) {
      HTMLInputElement.prototype.click = function () {
        if (this && this.type === 'file') {
          intercepted = true;
          return;
        }
        return origClick.apply(this, arguments);
      };
    }
    try {
      const trig = findFirstVisible(triggers, { gemini: adapter?.id === 'gemini' })?.el;
      if (!trig) return;
      realisticClick(trig);
      const mounted = await waitForDomCondition(
        () => Boolean(document.querySelector('input[type="file"]')) || intercepted,
        480,
        signal,
        { booleanResult: true, throwOnAbort: Boolean(signal) },
      );
      if (!mounted && Array.isArray(adapter?.uploadMenuItemNames) && adapter.uploadMenuItemNames.length > 0) {
        const menuNames = adapter.uploadMenuItemNames.map((n) => String(n).toLowerCase());
        const item = Array.from(
          document.querySelectorAll('[role="menuitem"], [role="option"], .cdk-overlay-pane button, [data-radix-popper-content-wrapper] button, button, li'),
        ).find((el) => {
          if (!isVisible(el)) return false;
          const txt = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase();
          return menuNames.some((n) => txt === n || txt.includes(n));
        });
        if (item) {
          realisticClick(item);
          await waitForDomCondition(
            () => Boolean(document.querySelector('input[type="file"]')) || intercepted,
            520,
            signal,
            { booleanResult: true, throwOnAbort: Boolean(signal) },
          );
        }
      }
      if (interceptNativePicker || document.querySelector('input[type="file"]')) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
        await abortableSleep(60, signal);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    } finally {
      if (interceptNativePicker) {
        HTMLInputElement.prototype.click = origClick;
      }
    }
  }

  async function injectPromptValue(el, prompt, opts = {}) {
    if (!el || !prompt) return;
    const signal = opts.signal;
    const isReady = typeof opts.isReady === 'function' ? opts.isReady : () => Boolean(readInputText(el));
    const preferPasteFirst = opts.preferPasteFirst === true;
    const isCE = el.getAttribute?.('contenteditable') === 'true' || Boolean(el.isContentEditable);

    if (!isCE) {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, prompt);
      else el.value = prompt;
      el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: prompt }));
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: prompt }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ' ', code: 'Space' }));
      if (opts.waitAfterNativeMs) {
        await waitForDomCondition(isReady, opts.waitAfterNativeMs, signal, { booleanResult: true, throwOnAbort: Boolean(signal) });
      }
      return;
    }

    const hadExisting = readInputText(el).length > 0;
    const placeCaretInside = () => {
      const sel = window.getSelection();
      const range = document.createRange();
      const inner = el.querySelector('p') || el;
      if (hadExisting) {
        range.selectNodeContents(el);
      } else {
        range.selectNodeContents(inner);
        range.collapse(false);
      }
      sel.removeAllRanges();
      sel.addRange(range);
    };

    const tryPaste = async () => {
      let pasteHandled = false;
      try {
        el.focus?.();
        placeCaretInside();
        if (hadExisting && preferPasteFirst) document.execCommand('delete', false);
        const dt = new DataTransfer();
        dt.setData('text/plain', prompt);
        const pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        el.dispatchEvent(pasteEv);
        pasteHandled = Boolean(pasteEv.defaultPrevented || readInputText(el));
      } catch {}
      if (pasteHandled) {
        await waitForDomCondition(isReady, 160, signal, { booleanResult: true, throwOnAbort: Boolean(signal) });
      }
    };

    const tryExecInsert = async () => {
      try {
        el.focus?.();
        const curText = readInputText(el);
        if (!curText || !curText.includes(prompt.slice(0, 6))) {
          placeCaretInside();
          if (hadExisting && !preferPasteFirst) document.execCommand('delete', false);
          document.execCommand('insertText', false, prompt);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
        }
      } catch {}
      await waitForDomCondition(isReady, 160, signal, { booleanResult: true, throwOnAbort: Boolean(signal) });
    };

    if (preferPasteFirst) {
      await tryPaste();
      if (!readInputText(el) || !isReady()) await tryExecInsert();
    } else {
      await tryExecInsert();
      if (!readInputText(el)) {
        try {
          el.focus?.();
          el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: prompt }));
        } catch {}
        await abortableSleep(100, signal);
      }
      if (!readInputText(el)) await tryPaste();
    }

    if (!readInputText(el)) {
      try {
        el.classList.remove('ql-blank');
        const p = document.createElement('p');
        p.textContent = prompt;
        el.replaceChildren(p);
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(p);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
        el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: prompt }));
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: prompt }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ' ', code: 'Space' }));
      } catch {}
      await waitForDomCondition(() => Boolean(readInputText(el)), 180, signal, { booleanResult: true, throwOnAbort: Boolean(signal) });
    }
  }

  async function waitForUploadsSettled(maxWaitMs = 9000, signal) {
    const deadline = Date.now() + maxWaitMs;
    await abortableSleep(700, signal);
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const body = (document.body?.innerText || '').slice(-1200);
      const uploading =
        /Uploading…|Uploading\.\.\.|正在上传|上传中/.test(body) ||
        Boolean(document.querySelector('button[aria-label*="when the upload finishes" i], button[aria-label*="上传中"]'));
      if (!uploading) break;
      await abortableSleep(400, signal);
    }
  }

  const domToMarkdown = (root, rich = false) => extractRichInternal(root, rich).markdown;

  globalThis.aexusRelayMarkdown = domToMarkdown;
  globalThis.aexusRelayExtractRich = (root) => extractRichInternal(root, true);
  globalThis.aexusRelayDom = {
    sniffImageMime,
    abortableSleep,
    waitForDomCondition,
    isVisible,
    geminiControlVisible,
    findFirstVisible,
    readInputText,
    realisticClick,
    dispatchEnter,
    buildFileDataTransfer,
    mountLazyFileInput,
    injectPromptValue,
    waitForUploadsSettled,
  };
})();
