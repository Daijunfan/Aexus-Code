import { memo, useEffect, useRef, useState } from 'react';
import type { AssetNode, AssetPreview } from '../../../shared/asset-schema';
import { api } from '../api';
import { truncateUtf16Safe } from './libraryText';

const PHOTO_FILE_RE = /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i;
const TEXT_CARD_PREVIEW_RE =
  /\.(md|markdown|txt|json|jsonc|ya?ml|toml|ts|tsx|js|jsx|mjs|cjs|py|css|scss|less|html?|xml|csv|tsv|sh|bash|zsh|rs|go|java|c|cpp|h|hpp|cs|rb|php|swift|kt|sql|ini|conf|cfg|log|vue|svelte|astro|graphql|proto|tf)$/i;
const MARKDOWN_PREVIEW_RE = /\.(md|markdown)$/i;
const TEXTLESS_DOC_RE = /^(?:readme|license|copying|changelog|authors|notice|dockerfile|makefile)$/i;
const NON_RASTER_PREVIEW_RE =
  /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|dmg|iso|pkg|deb|rpm|mp3|wav|m4a|flac|ogg|aac|mp4|mov|mkv|webm|avi|exe|dll|so|dylib|bin|wasm)$/i;
const SENSITIVE_PREVIEW_RE =
  /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|authorized_keys|known_hosts|credentials|secrets?\.ya?ml|\.npmrc|\.pypirc|\.netrc)$/i;
const SENSITIVE_PREVIEW_EXT_RE = /\.(?:pem|key|p12|pfx|kdbx|asc|keystore|jks)$/i;

type CachedPreviewEntry = {
  kind: 'image' | 'text' | 'fallback';
  src?: string;
  mimeType?: string;
  pageCount?: number;
  text?: string;
  isMarkdown?: boolean;
  reason?: string;
};

const filePreviewMemoryCache = new Map<string, CachedPreviewEntry>();
const filePreviewInFlight = new Map<string, Promise<CachedPreviewEntry>>();
let activeFilePreviewFetches = 0;
const filePreviewWaiters: Array<() => void> = [];

function base64ToBlobUrl(rawData: string, mimeType: string): string {
  if (rawData.startsWith('data:')) return rawData;
  try {
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof atob === 'function') {
      const bin = atob(rawData);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return URL.createObjectURL(new Blob([bytes], { type: mimeType || 'image/png' }));
    }
  } catch {
    /* Fall back to data URL if Blob conversion fails */
  }
  return `data:${mimeType || 'image/png'};base64,${rawData}`;
}

function rememberFilePreview(key: string, value: CachedPreviewEntry): void {
  const existing = filePreviewMemoryCache.get(key);
  if (existing) {
    filePreviewMemoryCache.delete(key);
    if (existing.src && existing.src !== value.src && existing.src.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(existing.src);
      } catch {}
    }
  }
  filePreviewMemoryCache.set(key, value);
  while (filePreviewMemoryCache.size > 260) {
    const oldest = filePreviewMemoryCache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = filePreviewMemoryCache.get(oldest);
    filePreviewMemoryCache.delete(oldest);
    if (evicted?.src && evicted.src.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(evicted.src);
      } catch {}
    }
  }
}

function previewCacheKey(entry: AssetNode): string {
  return `${entry.id}|${entry.bytes ?? 0}|${entry.modifiedAt ?? 0}`;
}

export function peekFilePreview(
  entry: AssetNode,
): { kind: 'image'; src: string; pageCount?: number } | null {
  const hit = filePreviewMemoryCache.get(previewCacheKey(entry));
  if (hit?.kind === 'image' && hit.src) {
    return { kind: 'image', src: hit.src, pageCount: hit.pageCount };
  }
  return null;
}

function canFetchTextCardPreview(entry: AssetNode): boolean {
  if (entry.directory) return false;
  if (!entry.location?.asset || !entry.location?.path) return false;
  if (entry.host?.kind === 'remote' && !entry.id.startsWith('group:')) return false;
  if (SENSITIVE_PREVIEW_RE.test(entry.name) || SENSITIVE_PREVIEW_EXT_RE.test(entry.name)) return false;
  return TEXT_CARD_PREVIEW_RE.test(entry.name) || TEXTLESS_DOC_RE.test(entry.name);
}

function canFetchRasterPreview(entry: AssetNode): boolean {
  if (entry.directory) return false;
  if (entry.host?.kind === 'remote' && !entry.id.startsWith('group:')) return false;
  if (entry.kind === 'archive' || entry.kind === 'audio' || entry.kind === 'video') return false;
  if (NON_RASTER_PREVIEW_RE.test(entry.name)) return false;
  return true;
}

function fetchTextCardPreviewCached(cacheKey: string, entry: AssetNode): Promise<CachedPreviewEntry> {
  const hit = filePreviewMemoryCache.get(cacheKey);
  if (hit) return Promise.resolve(hit);
  const running = filePreviewInFlight.get(cacheKey);
  if (running) return running;
  const task = (async (): Promise<CachedPreviewEntry> => {
    if (activeFilePreviewFetches >= 4) {
      await new Promise<void>((resolve) => filePreviewWaiters.push(resolve));
    } else {
      activeFilePreviewFetches += 1;
    }
    try {
      const res = await api.call<{ content?: string; binary?: boolean }>('assets.file', {
        id: entry.location!.asset,
        operation: 'read',
        path: entry.location!.path,
      });
      if (!res || res.binary || typeof res.content !== 'string') {
        const fallback: CachedPreviewEntry = { kind: 'fallback', reason: 'Binary or unreadable' };
        rememberFilePreview(cacheKey, fallback);
        return fallback;
      }
      const normalized: CachedPreviewEntry = {
        kind: 'text',
        text: res.content.slice(0, 960),
        isMarkdown: MARKDOWN_PREVIEW_RE.test(entry.name),
      };
      rememberFilePreview(cacheKey, normalized);
      return normalized;
    } catch {
      return { kind: 'fallback', reason: 'Preview unavailable' };
    } finally {
      const next = filePreviewWaiters.shift();
      if (next) next();
      else activeFilePreviewFetches = Math.max(0, activeFilePreviewFetches - 1);
    }
  })().finally(() => {
    filePreviewInFlight.delete(cacheKey);
  });
  filePreviewInFlight.set(cacheKey, task);
  return task;
}

function renderMarkdownThumbLines(raw: string): Array<{ kind: 'h' | 'p'; text: string }> {
  const rows: Array<{ kind: 'h' | 'p'; text: string }> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^```/.test(trimmed) || /^---+$/.test(trimmed)) continue;
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)/);
    if (headingMatch) {
      rows.push({ kind: 'h', text: headingMatch[1].replace(/[*_`~]/g, '').trim() });
    } else {
      const cleaned = trimmed
        .replace(/^[-*+]\s+/, '• ')
        .replace(/^>\s+/, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_`~]/g, '')
        .trim();
      if (cleaned) rows.push({ kind: 'p', text: cleaned });
    }
    if (rows.length >= 9) break;
  }
  return rows;
}

function fetchFilePreviewCached(cacheKey: string, assetId: string): Promise<CachedPreviewEntry> {
  const hit = filePreviewMemoryCache.get(cacheKey);
  if (hit) return Promise.resolve(hit);
  const running = filePreviewInFlight.get(cacheKey);
  if (running) return running;
  const task = (async (): Promise<CachedPreviewEntry> => {
    if (activeFilePreviewFetches >= 4) {
      await new Promise<void>((resolve) => filePreviewWaiters.push(resolve));
    } else {
      activeFilePreviewFetches += 1;
    }
    try {
      const result = await api.call<AssetPreview>('assets.preview', { id: assetId });
      const normalized: CachedPreviewEntry =
        result && result.kind === 'image' && result.data
          ? {
              kind: 'image',
              src: base64ToBlobUrl(result.data, result.mimeType || 'image/png'),
              mimeType: result.mimeType || 'image/png',
              pageCount: result.pageCount,
            }
          : { kind: 'fallback', reason: result?.reason ?? 'Preview unavailable' };
      const isTransient =
        normalized.kind === 'fallback' &&
        /timed out|renderer stopped|renderer unavailable|closed/i.test(normalized.reason ?? '');
      if (!isTransient) rememberFilePreview(cacheKey, normalized);
      return normalized;
    } catch {
      const fallback: CachedPreviewEntry = { kind: 'fallback', reason: 'Preview unavailable' };
      return fallback;
    } finally {
      const next = filePreviewWaiters.shift();
      if (next) next();
      else activeFilePreviewFetches = Math.max(0, activeFilePreviewFetches - 1);
    }
  })().finally(() => {
    filePreviewInFlight.delete(cacheKey);
  });
  filePreviewInFlight.set(cacheKey, task);
  return task;
}

export function fileFormatBadge(entry: AssetNode): string {
  const name = entry.name || '';
  if (name.startsWith('.') && name.indexOf('.', 1) === -1) {
    return truncateUtf16Safe(name, 6, 1).toUpperCase() || 'CONF';
  }
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toUpperCase();
    if (ext === 'MARKDOWN') return 'MD';
    if (ext === 'JPEG') return 'JPG';
    return truncateUtf16Safe(ext, 6);
  }
  if (entry.kind === 'code') return 'CODE';
  if (entry.kind === 'image') return 'IMG';
  if (entry.kind === 'document') return 'DOC';
  return 'FILE';
}

type GraphicPreviewKind = 'archive' | 'audio' | 'video' | 'remote' | 'protected' | 'sheet';

function graphicKindForEntry(entry: AssetNode): GraphicPreviewKind {
  const name = entry.name || '';
  if (SENSITIVE_PREVIEW_RE.test(name) || SENSITIVE_PREVIEW_EXT_RE.test(name)) return 'protected';
  if (entry.kind === 'archive' || /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|dmg|iso|pkg)$/i.test(name)) return 'archive';
  if (entry.kind === 'audio' || /\.(mp3|wav|m4a|flac|ogg|aac)$/i.test(name)) return 'audio';
  if (entry.kind === 'video' || /\.(mp4|mov|mkv|webm|avi)$/i.test(name)) return 'video';
  if (entry.host?.kind === 'remote') return 'remote';
  return 'sheet';
}

const sharedThumbObservers = new WeakMap<
  Element | Document,
  { observer: IntersectionObserver; callbacks: Map<Element, () => void> }
>();

function observeThumbnailVisibility(el: Element, onVisible: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onVisible();
    return () => {};
  }
  const scrollRoot = el.closest('.library-shelf-scroll, .library-list-scroll');
  const rootKey: Element | Document = scrollRoot instanceof Element ? scrollRoot : document;
  let shared = sharedThumbObservers.get(rootKey);
  if (!shared) {
    const callbacks = new Map<Element, () => void>();
    const observer = new IntersectionObserver(
      (items) => {
        for (const item of items) {
          if (item.isIntersecting || item.intersectionRatio > 0) {
            const cb = callbacks.get(item.target);
            if (cb) {
              callbacks.delete(item.target);
              observer.unobserve(item.target);
              cb();
            }
          }
        }
      },
      { root: scrollRoot instanceof Element ? scrollRoot : null, rootMargin: '280px 0px' },
    );
    shared = { observer, callbacks };
    sharedThumbObservers.set(rootKey, shared);
  }
  shared.callbacks.set(el, onVisible);
  shared.observer.observe(el);
  return () => {
    shared!.callbacks.delete(el);
    shared!.observer.unobserve(el);
  };
}

export const LibraryFileThumbnail = memo(function LibraryFileThumbnail({
  entry,
  compact = false,
}: {
  entry: AssetNode;
  compact?: boolean;
}) {
  const cacheKey = previewCacheKey(entry);
  const useTextCard = !compact && canFetchTextCardPreview(entry);
  const fetchable = useTextCard || canFetchRasterPreview(entry);
  const [preview, setPreview] = useState<CachedPreviewEntry | null>(() => {
    if (!fetchable) return { kind: 'fallback', reason: 'client-graphic' };
    return filePreviewMemoryCache.get(cacheKey) ?? null;
  });
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!fetchable) {
      setPreview({ kind: 'fallback', reason: 'client-graphic' });
      return;
    }
    const existing = filePreviewMemoryCache.get(cacheKey);
    if (existing) {
      setPreview(existing);
      return;
    }
    setPreview(null);
    const el = hostRef.current;
    if (!el) return;
    let cancelled = false;
    const stopObserving = observeThumbnailVisibility(el, () => {
      const loader = useTextCard
        ? fetchTextCardPreviewCached(cacheKey, entry)
        : fetchFilePreviewCached(cacheKey, entry.id);
      void loader.then((res) => {
        if (!cancelled) setPreview(res);
      });
    });
    return () => {
      cancelled = true;
      stopObserving();
    };
  }, [cacheKey, entry, fetchable, useTextCard]);

  const badge = fileFormatBadge(entry);
  const isPhoto = PHOTO_FILE_RE.test(entry.name);
  const graphicKind = graphicKindForEntry(entry);
  const state =
    preview === null
      ? 'pending'
      : preview.kind === 'image' && preview.src
        ? 'image'
        : preview.kind === 'text' && preview.text !== undefined
          ? 'text'
          : 'graphic';

  if (compact) {
    return (
      <div
        ref={hostRef}
        className={`library-list-cell-thumb is-${state}${isPhoto ? ' is-photo' : ''}`}
        data-preview={state}
        data-graphic-kind={state === 'graphic' ? graphicKind : undefined}
        aria-hidden="true"
      >
        {state === 'image' && preview?.src ? (
          <img
            className="library-file-thumb-img"
            src={preview.src}
            alt=""
            decoding="async"
          />
        ) : state === 'pending' ? (
          <span className="library-list-cell-thumb-shimmer" aria-hidden="true" />
        ) : (
          <span className="library-list-cell-thumb-tag">{truncateUtf16Safe(badge, 4)}</span>
        )}
      </div>
    );
  }

  return (
    <div
      ref={hostRef}
      className={`library-file-thumb is-${state}${isPhoto ? ' is-photo' : ' is-document'}`}
      data-preview={state}
      data-graphic-kind={state === 'graphic' ? graphicKind : undefined}
      data-format={badge.toLowerCase()}
      aria-hidden="true"
    >
      {state === 'image' && preview?.src ? (
        <div className="library-file-thumb-sheet">
          <img
            className="library-file-thumb-img"
            src={preview.src}
            alt=""
            decoding="async"
          />
        </div>
      ) : state === 'text' && preview?.text !== undefined ? (
        <div className={`library-file-thumb-sheet is-text-sheet${preview.isMarkdown ? ' is-markdown' : ' is-code'}`}>
          {preview.isMarkdown ? (
            <div className="library-thumb-md-preview">
              {renderMarkdownThumbLines(preview.text).map((row, idx) => (
                <div
                  key={idx}
                  className={row.kind === 'h' ? 'library-thumb-md-heading' : 'library-thumb-md-line'}
                >
                  {row.text}
                </div>
              ))}
            </div>
          ) : (
            <pre className="library-thumb-code-preview">
              {preview.text.split(/\r?\n/).slice(0, 11).join('\n')}
            </pre>
          )}
        </div>
      ) : state === 'pending' ? (
        <div className="library-file-thumb-skeleton">
          <span className="library-file-thumb-skeleton-bar is-title" />
          <span className="library-file-thumb-skeleton-bar" />
          <span className="library-file-thumb-skeleton-bar is-mid" />
          <span className="library-file-thumb-skeleton-bar" />
          <span className="library-file-thumb-skeleton-bar is-short" />
        </div>
      ) : (
        <div className={`library-file-thumb-graphic is-${graphicKind}`}>
          {graphicKind === 'archive' ? (
            <svg viewBox="0 0 160 104" className="library-file-thumb-art">
              <rect x="26" y="12" width="108" height="80" rx="10" fill="currentColor" fillOpacity="0.08" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.5" />
              <line x1="80" y1="12" x2="80" y2="92" stroke="currentColor" strokeOpacity="0.32" strokeWidth="1.5" strokeDasharray="4 3" />
              <rect x="72" y="38" width="16" height="22" rx="4" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeOpacity="0.45" strokeWidth="1.4" />
              <circle cx="80" cy="52" r="2.5" fill="currentColor" fillOpacity="0.55" />
            </svg>
          ) : graphicKind === 'audio' ? (
            <svg viewBox="0 0 160 104" className="library-file-thumb-art">
              {[24, 34, 44, 54, 64, 74, 84, 94, 104, 114, 124, 134].map((x, idx) => {
                const heights = [18, 34, 26, 48, 62, 40, 56, 30, 44, 24, 36, 16];
                const h = heights[idx % heights.length];
                return (
                  <rect
                    key={x}
                    x={x}
                    y={(104 - h) / 2}
                    width="5"
                    height={h}
                    rx="2.5"
                    fill="currentColor"
                    fillOpacity={idx % 3 === 0 ? 0.68 : 0.34}
                  />
                );
              })}
            </svg>
          ) : graphicKind === 'video' ? (
            <svg viewBox="0 0 160 104" className="library-file-thumb-art">
              <rect x="20" y="16" width="120" height="72" rx="9" fill="currentColor" fillOpacity="0.09" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.5" />
              <circle cx="80" cy="52" r="16" fill="currentColor" fillOpacity="0.18" />
              <polygon points="76,44 90,52 76,60" fill="currentColor" fillOpacity="0.72" />
            </svg>
          ) : graphicKind === 'protected' ? (
            <svg viewBox="0 0 160 104" className="library-file-thumb-art">
              <rect x="34" y="14" width="92" height="76" rx="9" fill="currentColor" fillOpacity="0.07" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1.4" />
              <path d="M68 46V38a12 12 0 0 1 24 0v8" fill="none" stroke="currentColor" strokeOpacity="0.55" strokeWidth="2" strokeLinecap="round" />
              <rect x="62" y="46" width="36" height="26" rx="6" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeOpacity="0.48" strokeWidth="1.5" />
            </svg>
          ) : (
            <div className="library-file-thumb-ruled">
              <div className="library-file-thumb-ruled-head">
                <span />
                <span />
                <span />
              </div>
              <div className="library-file-thumb-ruled-lines">
                <i className="is-strong" />
                <i />
                <i className="is-mid" />
                <i />
                <i className="is-short" />
              </div>
            </div>
          )}
        </div>
      )}

      <div className="library-file-thumb-badges">
        {preview?.kind === 'image' && typeof preview.pageCount === 'number' && preview.pageCount > 0 && (
          <span className="library-file-thumb-pill is-pages">{`${preview.pageCount}p`}</span>
        )}
        <span className="library-file-thumb-pill is-format">{badge}</span>
      </div>
    </div>
  );
});
