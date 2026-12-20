import { interfaceLanguage, useI18n } from '../i18n';
import { resolveScopedPortalContainer, resolveScopedRoot } from '../runtime/hostContext';

/** Re-exported so Library components re-render when the interface language changes. */
export { useI18n };

/** Pick the English or Chinese literal for the current interface language. */
export function lt(en: string, zh: string): string {
  return interfaceLanguage() === 'zh-CN' ? zh : en;
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

/**
 * Format a byte count using binary units. `undefined`/invalid values render as
 * zero so overview cards never show "NaN".
 */
export function formatBytes(bytes?: number): string {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (value < 1024) return `${Math.round(value)} ${lt('B', '字节')}`;

  let amount = value;
  let unit = 0;
  while (amount >= 1024 && unit < BYTE_UNITS.length - 1) {
    amount /= 1024;
    unit += 1;
  }

  const digits = amount >= 100 ? 0 : amount >= 10 ? 1 : 2;
  const rounded = Number(amount.toFixed(digits));
  return `${rounded} ${BYTE_UNITS[unit]}`;
}

/**
 * Format a millisecond timestamp relative to now. Chinese and English use the
 * same thresholds but different wording.
 */
export function formatRelativeTime(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return lt('Unknown', '未知');

  const elapsed = Date.now() - ms;
  if (elapsed < 60_000) return lt('Just now', '刚刚');

  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return lt(`${minutes} min ago`, `${minutes} 分钟前`);

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return lt(`${hours} hr ago`, `${hours} 小时前`);

  const days = Math.floor(hours / 24);
  if (days < 7) return lt(`${days} day${days === 1 ? '' : 's'} ago`, `${days} 天前`);

  const weeks = Math.floor(days / 7);
  if (weeks < 5) return lt(`${weeks} week${weeks === 1 ? '' : 's'} ago`, `${weeks} 周前`);

  const months = Math.floor(days / 30);
  if (months < 12) return lt(`${months} month${months === 1 ? '' : 's'} ago`, `${months} 个月前`);

  const years = Math.max(1, Math.floor(days / 365));
  return lt(`${years} year${years === 1 ? '' : 's'} ago`, `${years} 年前`);
}

/**
 * Align a UTF-16 code-unit index so it never splits a valid high/low surrogate pair.
 */
export function alignUtf16Index(str: string, rawIndex: number, preferForward = false): number {
  const len = str.length;
  const idx = Math.max(0, Math.min(len, Math.floor(rawIndex)));
  if (idx <= 0 || idx >= len) return idx;
  const prev = str.charCodeAt(idx - 1);
  const curr = str.charCodeAt(idx);
  if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
    return preferForward ? idx + 1 : idx - 1;
  }
  return idx;
}

/**
 * UTF-16 surrogate-pair-safe length-bounded truncation (`maxLen` first, optional `start`).
 * Distinct from `chat/utf16Safe.ts`'s `sliceUtf16Safe(text, start, end)` index-slice API.
 */
export function truncateUtf16Safe(str: string, maxLen: number, start = 0): string {
  if (typeof str !== 'string' || !str) return '';
  if (!Number.isFinite(maxLen) || maxLen <= 0) return '';
  const len = str.length;
  let s = start <= 0 ? 0 : Math.min(len, Math.floor(start));
  while (s < len) {
    const code = str.charCodeAt(s);
    if (code >= 0xdc00 && code <= 0xdfff) {
      s += 1;
    } else {
      break;
    }
  }
  if (s >= len) return '';
  let e = Math.min(len, s + Math.floor(maxLen));
  while (e > s) {
    const code = str.charCodeAt(e - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      e -= 1;
    } else {
      break;
    }
  }
  return str.slice(s, e);
}

function isHiddenOrFrozenSurfaceNode(el: Element): boolean {
  if (
    el.hasAttribute('hidden') ||
    el.hasAttribute('inert') ||
    el.getAttribute('data-view-frozen') === 'true' ||
    el.getAttribute('data-host-visible') === 'false'
  ) {
    return true;
  }
  if (typeof el.closest === 'function') {
    if (el.closest('[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"]')) {
      return true;
    }
  }
  const root = resolveScopedRoot(el);
  if (root?.dataset?.hostVisible === 'false') return true;
  return false;
}

export function isLibrarySurfaceActive(el?: Element | null, activeProp?: boolean): boolean {
  if (activeProp === false) return false;
  if (typeof document === 'undefined') return true;
  if (el) {
    if (el.isConnected === false || isHiddenOrFrozenSurfaceNode(el)) return false;
    const scopedView = typeof el.closest === 'function' ? el.closest('.library-view') : null;
    if (scopedView) return !isHiddenOrFrozenSurfaceNode(scopedView);
  }
  const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
  const scopedRoot = resolveScopedRoot(el ?? activeEl);
  const isEmbedded =
    document.documentElement?.dataset?.aexusEmbedded === 'true' ||
    scopedRoot?.dataset?.hostMode === 'embedded';
  if (isEmbedded && scopedRoot?.dataset?.hostVisible === 'false') {
    return false;
  }
  const queryContainer: ParentNode | null = isEmbedded
    ? scopedRoot
    : document.documentElement ?? scopedRoot;
  const views =
    queryContainer && typeof queryContainer.querySelectorAll === 'function'
      ? Array.from(queryContainer.querySelectorAll('.library-view'))
      : queryContainer && typeof queryContainer.querySelector === 'function'
        ? [queryContainer.querySelector('.library-view')].filter((v): v is Element => Boolean(v))
        : [];
  if (views.length > 0) {
    return views.some((view) => view.isConnected !== false && !isHiddenOrFrozenSurfaceNode(view));
  }
  return true;
}

export function libraryPortalRoot(anchor?: Element | null): HTMLElement {
  if (anchor && typeof anchor.closest === 'function') {
    if (anchor.closest('.view-preferences-panel')) {
      return resolveScopedPortalContainer(anchor);
    }
    const scoped = anchor.closest('.library-view') as HTMLElement | null;
    if (scoped && !isHiddenOrFrozenSurfaceNode(scoped)) return scoped;
  }
  if (typeof document !== 'undefined') {
    const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
    if (activeEl?.closest?.('.view-preferences-panel')) {
      return resolveScopedPortalContainer(anchor ?? activeEl);
    }
    const searchRoot = resolveScopedRoot(anchor ?? activeEl);
    const view =
      searchRoot && typeof searchRoot.querySelector === 'function'
        ? (searchRoot.querySelector('.library-view') as HTMLElement | null)
        : null;
    if (view && !view.closest('.view-preferences-panel') && !isHiddenOrFrozenSurfaceNode(view)) {
      return view;
    }
    return resolveScopedPortalContainer(anchor ?? searchRoot);
  }
  return null as unknown as HTMLElement;
}
