/**
 * Canonical inline DOM JavaScript snippets interpolated into `NativeWebHost.executeInView`
 * scripts across WebView helpers and native provider drivers.
 *
 * IMPORTANT: Every exported function expression below takes a fixed single primary parameter
 * (`(el) => ...` or `(root, onImageUrl) => ...`) so `Array.prototype.filter` / `.find` / `.some`
 * never pass an array index into an optional numeric threshold parameter.
 */

import { assertSafeEvalScript, buildViewIife, safeJsInt, serializeJsArg } from './js-eval'

export { assertSafeEvalScript, buildViewIife, safeJsInt, serializeJsArg }

export function buildDomIsVisibleSnippet(opts?: {
  minWidth?: number
  minHeight?: number
  checkHiddenAncestors?: boolean
}): string {
  const minW = safeJsInt(opts?.minWidth, 0, 0, 10_000)
  const minH = safeJsInt(opts?.minHeight, 0, 0, 10_000)
  const widthCond = minW > 0 ? `r.width >= ${minW}` : `r.width > 0`
  const heightCond = minH > 0 ? `r.height >= ${minH}` : `r.height > 0`
  const ancestorGuard = opts?.checkHiddenAncestors
    ? `if (typeof el.closest === 'function' && el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;\n  `
    : ''
  return `((el) => {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false;
  const r = el.getBoundingClientRect();
  if (!(${widthCond} && ${heightCond})) return false;
  const st = typeof getComputedStyle === 'function'
    ? getComputedStyle(el)
    : (typeof window !== 'undefined' && window && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null);
  if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0' || parseFloat(st.opacity || '1') <= 0)) return false;
  ${ancestorGuard}return true;
})`
}

/** Single canonical `(el) => boolean` visibility check for `executeInView` scripts. */
export const DOM_IS_VISIBLE_SNIPPET = buildDomIsVisibleSnippet()

/**
 * Single canonical `(root, onImageUrl?) => string` DOM-to-Markdown serializer for `executeInView` scripts,
 * preserving fenced code blocks with language tags, inline code, headings, ordered/unordered lists,
 * blockquotes, bold/italic, HTTP(S) links, and visible inline images.
 */
export const DOM_TO_MARKDOWN_SNIPPET = `((root, onImageUrl) => {
  if (!root) return '';
  const walk = (node) => {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue ?? node.textContent ?? '';
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'svg' || tag === 'button' || tag === 'mat-icon') return '';
    if (tag === 'br') return '\\n';
    if (tag === 'pre') {
      const codeEl = node.querySelector('code');
      const cls = codeEl?.className || '';
      const langMatch = cls.match(/language-([a-zA-Z0-9_+-]+)/);
      const lang = langMatch ? langMatch[1] : '';
      const code = (codeEl || node).textContent || '';
      return '\\n\`\`\`' + lang + '\\n' + code.replace(/\\n$/, '') + '\\n\`\`\`\\n\\n';
    }
    if (tag === 'code') {
      if (node.closest('pre')) return node.textContent || '';
      return '\`' + (node.textContent || '') + '\`';
    }
    if (tag === 'img') {
      const src = (node.currentSrc || node.getAttribute('src') || '').trim();
      const alt = (node.getAttribute('alt') || 'image').replace(/[\\[\\]]/g, '');
      const nw = node.naturalWidth || node.getBoundingClientRect().width || 0;
      const nh = node.naturalHeight || node.getBoundingClientRect().height || 0;
      if (src && /^https?:/i.test(src) && (nw === 0 || (nw >= 80 && (nh === 0 || nh >= 80)))) {
        if (typeof onImageUrl === 'function') onImageUrl(src);
        return '![' + alt + '](' + src + ')';
      }
      return '';
    }
    let inner = '';
    for (const child of node.childNodes) inner += walk(child);
    if (/^h[1-6]$/.test(tag)) {
      return '\\n' + '#'.repeat(Number(tag[1])) + ' ' + inner.trim() + '\\n\\n';
    }
    if (tag === 'li') {
      const parentTag = node.parentElement?.tagName?.toLowerCase();
      if (parentTag === 'ol') {
        const start = Number(node.parentElement?.getAttribute('start') || 1) || 1;
        let idx = 0;
        for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
          if (sib.tagName.toLowerCase() === 'li') idx += 1;
        }
        return (start + idx) + '. ' + inner.trim() + '\\n';
      }
      return '- ' + inner.trim() + '\\n';
    }
    if (tag === 'ul' || tag === 'ol') return '\\n' + inner + '\\n';
    if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'blockquote') {
      const trimmed = inner.trim();
      if (!trimmed) return '';
      return tag === 'blockquote'
        ? '\\n> ' + trimmed.replace(/\\n/g, '\\n> ') + '\\n\\n'
        : trimmed + '\\n\\n';
    }
    if (tag === 'strong' || tag === 'b') return inner.trim() ? '**' + inner.trim() + '**' : '';
    if (tag === 'em' || tag === 'i') return inner.trim() ? '*' + inner.trim() + '*' : '';
    if (tag === 'a') {
      const href = node.getAttribute('href') || '';
      return href && /^https?:/i.test(href) && inner.trim() ? '[' + inner.trim() + '](' + href + ')' : inner;
    }
    return inner;
  };
  const md = walk(root).replace(/\\n{3,}/g, '\\n\\n').trim();
  return md || (root.innerText || '').trim();
})`
