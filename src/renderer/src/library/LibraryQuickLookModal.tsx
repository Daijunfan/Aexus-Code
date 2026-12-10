import '../styles/library-modals.css';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AssetNode, AssetPreview } from '../../../shared/asset-schema';
import { imageDragAttrs } from '../chat/nativeImageDrag';
import { api } from '../api';
import { emitAmbientFeedback } from '../chat/ambientFeedback';
import { Icon } from '../components/Icon';
import { downloadFile, revealFile } from '../file-actions';
import { translate as uiText, useI18n } from '../i18n';
import { activeDialog, useDialogFocus } from '../office/useDialogFocus';
import { peekFilePreview } from './LibraryFileThumbnail';
import { rememberInspectorPrefill } from './libraryCache';
import { formatBytes, formatRelativeTime, isLibrarySurfaceActive, libraryPortalRoot, truncateUtf16Safe } from './libraryText';

const PHOTO_EXT_RE = /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|aac|flac)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|webm|m4v|mkv)$/i;
const MARKDOWN_EXT_RE = /\.(md|markdown)$/i;
const TEXT_EXT_RE =
  /\.(md|markdown|txt|log|csv|tsv|json|ya?ml|toml|ini|conf|xml|html?|css|scss|less|js|jsx|mjs|cjs|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|zsh|bash|sql|dockerfile|makefile|env|gitignore)$/i;

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
};

type PreviewState =
  | { kind: 'loading' }
  | { kind: 'image'; src: string; dimensions?: string; ownedBlob?: boolean }
  | { kind: 'audio'; src: string; ownedBlob?: boolean }
  | { kind: 'video'; src: string; ownedBlob?: boolean }
  | { kind: 'text'; content: string; truncated: boolean }
  | { kind: 'meta'; reason?: string };

const MAX_QUICKLOOK_CACHE = 12;
const quickLookPreviewCache = new Map<string, PreviewState>();
const quickLookInFlight = new Map<string, Promise<PreviewState>>();

function quickLookCacheKey(entry: AssetNode): string {
  return `${entry.id}|${entry.bytes ?? 0}|${entry.modifiedAt ?? 0}`;
}

function rememberQuickLookPreview(key: string, value: PreviewState): void {
  const existing = quickLookPreviewCache.get(key);
  if (existing) {
    quickLookPreviewCache.delete(key);
    if (
      (existing.kind === 'image' || existing.kind === 'audio' || existing.kind === 'video') &&
      existing.ownedBlob &&
      existing.src.startsWith('blob:') &&
      (!('src' in value) || value.src !== existing.src)
    ) {
      try {
        URL.revokeObjectURL(existing.src);
      } catch {}
    }
  }
  quickLookPreviewCache.set(key, value);
  while (quickLookPreviewCache.size > MAX_QUICKLOOK_CACHE) {
    const oldest = quickLookPreviewCache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = quickLookPreviewCache.get(oldest);
    quickLookPreviewCache.delete(oldest);
    if (
      evicted &&
      (evicted.kind === 'image' || evicted.kind === 'audio' || evicted.kind === 'video') &&
      evicted.ownedBlob &&
      evicted.src.startsWith('blob:')
    ) {
      try {
        URL.revokeObjectURL(evicted.src);
      } catch {}
    }
  }
}

async function resolveQuickLookMediaUrl(entry: AssetNode): Promise<string | null> {
  if (!entry.location?.asset || !entry.location?.path) return null;
  if (api.mode === 'web') {
    const client = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('aexus-bot-client') : null;
    if (!client) return null;
    const url = new URL('/api/download', location.href);
    url.searchParams.set('from', JSON.stringify({ asset: entry.location.asset, path: entry.location.path }));
    url.searchParams.set('client', client);
    return url.href;
  }
  const maxBytes = 24 * 1024 * 1024;
  if (typeof entry.bytes === 'number' && entry.bytes > maxBytes) return null;
  try {
    const parts: BlobPart[] = [];
    let offset = 0;
    let total = 0;
    while (total < maxBytes) {
      const chunk = await api.call<{ data?: string; bytes?: number }>('assets.file', {
        id: entry.location.asset,
        operation: 'chunk',
        path: entry.location.path,
        offset,
      });
      if (!chunk?.data || !chunk.bytes) break;
      const bin = atob(chunk.data);
      const buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) buf[i] = bin.charCodeAt(i);
      parts.push(buf);
      total += chunk.bytes;
      offset += chunk.bytes;
      if (chunk.bytes < 262144) break;
    }
    if (!parts.length) return null;
    const extMatch = /\.[^.]+$/.exec(entry.name.toLowerCase());
    const mime = (extMatch && MEDIA_MIME_BY_EXT[extMatch[0]]) || 'application/octet-stream';
    return URL.createObjectURL(new Blob(parts, { type: mime }));
  } catch {
    return null;
  }
}

async function loadQuickLookPreview(entry: AssetNode): Promise<PreviewState> {
  const key = quickLookCacheKey(entry);
  const cached = quickLookPreviewCache.get(key);
  if (cached) {
    quickLookPreviewCache.delete(key);
    quickLookPreviewCache.set(key, cached);
    return cached;
  }
  const running = quickLookInFlight.get(key);
  if (running) return running;

  const task = (async (): Promise<PreviewState> => {
    const isPhoto = PHOTO_EXT_RE.test(entry.name);
    const isAudio = AUDIO_EXT_RE.test(entry.name) || entry.kind === 'audio';
    const isVideo = VIDEO_EXT_RE.test(entry.name) || entry.kind === 'video';
    const isText = TEXT_EXT_RE.test(entry.name) || entry.kind === 'code' || entry.kind === 'text';
    try {
      if (isText && entry.location?.asset && entry.location?.path) {
        const res = await api.call<{ content?: string; binary?: boolean }>('assets.file', {
          id: entry.location.asset,
          operation: 'read',
          path: entry.location.path,
        });
        if (!res?.binary && typeof res?.content === 'string') {
          const limit = 24000;
          const state: PreviewState = {
            kind: 'text',
            content: res.content.length > limit ? truncateUtf16Safe(res.content, limit) : res.content,
            truncated: res.content.length > limit,
          };
          rememberQuickLookPreview(key, state);
          return state;
        }
      }
      if ((isAudio || isVideo) && entry.location?.asset && entry.location?.path) {
        const mediaUrl = await resolveQuickLookMediaUrl(entry);
        if (mediaUrl) {
          const state: PreviewState = {
            kind: isVideo ? 'video' : 'audio',
            src: mediaUrl,
            ownedBlob: mediaUrl.startsWith('blob:'),
          };
          rememberQuickLookPreview(key, state);
          return state;
        }
      }
      if (isPhoto || entry.kind === 'pdf' || entry.kind === 'document' || entry.kind === 'image') {
        const res = await api.call<AssetPreview>('assets.preview', { id: entry.id });
        if (res?.kind === 'image' && res.data) {
          const src = res.data.startsWith('data:')
            ? res.data
            : `data:${res.mimeType || 'image/png'};base64,${res.data}`;
          const state: PreviewState = { kind: 'image', src, ownedBlob: false };
          rememberQuickLookPreview(key, state);
          return state;
        }
      }
      return { kind: 'meta' };
    } catch {
      return { kind: 'meta' };
    } finally {
      quickLookInFlight.delete(key);
    }
  })();
  quickLookInFlight.set(key, task);
  return task;
}

const SHIMMER_CODE_WIDTHS = [62, 88, 74, 92, 48, 84, 70, 95, 56, 78];

function renderInlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*')) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (match[2] && match[3]) {
      nodes.push(
        <a key={key++} href={match[3]} target="_blank" rel="noreferrer">
          {match[2]}
        </a>,
      );
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

function renderQuickLookMarkdown(content: string): ReactNode[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fenceMatch = /^```([\w+-]*)\s*$/.exec(line.trim());
    if (fenceMatch) {
      const lang = fenceMatch[1];
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <div key={key++} className="quicklook-md-codeblock">
          {lang && <span className="quicklook-md-codelang">{lang}</span>}
          <pre>
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>,
      );
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const body = renderInlineMarkdown(headingMatch[2]);
      if (level === 1) blocks.push(<h1 key={key++}>{body}</h1>);
      else if (level === 2) blocks.push(<h2 key={key++}>{body}</h2>);
      else if (level === 3) blocks.push(<h3 key={key++}>{body}</h3>);
      else blocks.push(<h4 key={key++}>{body}</h4>);
      i += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={key++}>
          {quoteLines.map((ql, idx) => (
            <Fragment key={idx}>
              {idx > 0 && <br />}
              {renderInlineMarkdown(ql)}
            </Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    if (/^[-*_]{3,}\s*$/.test(line.trim())) {
      blocks.push(<hr key={key++} />);
      i += 1;
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={key++}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={key++}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s+|>\s?|```|\s*[-*+]\s+|\s*\d+\.\s+|[-*_]{3,}\s*$)/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={key++}>
        {paraLines.map((pl, idx) => (
          <Fragment key={idx}>
            {idx > 0 && <br />}
            {renderInlineMarkdown(pl)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return blocks;
}

export function LibraryQuickLookModal({
  files,
  index,
  onIndexChange,
  onOpenFull,
  onClose,
}: {
  files: AssetNode[];
  index: number;
  onIndexChange: (nextIndex: number) => void;
  onOpenFull: (entry: AssetNode) => void;
  onClose: () => void;
}) {
  useI18n();
  const entry = files[index];
  const [preview, setPreview] = useState<PreviewState>({ kind: 'loading' });
  const [copiedContent, setCopiedContent] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [imageZoom, setImageZoom] = useState<'fit' | 'actual'>('fit');
  const closingRef = useRef(false);
  const skipFocusRestoreRef = useRef(false);
  const latestEntryIdRef = useRef<string | null>(entry?.id ?? null);
  latestEntryIdRef.current = entry?.id ?? null;

  useDialogFocus('.quicklook-dialog', Boolean(entry), () =>
    !skipFocusRestoreRef.current && latestEntryIdRef.current
      ? document.querySelector<HTMLElement>(`.library-content [data-nav-id="${CSS.escape(latestEntryIdRef.current)}"]`)
      : null,
  );

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    onClose();
  }, [onClose]);

  const canPrev = index > 0;
  const canNext = index < files.length - 1;
  const goPrev = useCallback(() => {
    if (index > 0) onIndexChange(index - 1);
  }, [index, onIndexChange]);
  const goNext = useCallback(() => {
    if (index < files.length - 1) onIndexChange(index + 1);
  }, [index, files.length, onIndexChange]);

  const toggleImageZoom = useCallback(() => {
    setImageZoom((cur) => (cur === 'fit' ? 'actual' : 'fit'));
  }, []);

  const isPhotoEntry = entry ? PHOTO_EXT_RE.test(entry.name) || entry.kind === 'image' : false;
  const isMarkdownEntry = entry ? MARKDOWN_EXT_RE.test(entry.name) : false;
  const isTextEntry = entry ? TEXT_EXT_RE.test(entry.name) || entry.kind === 'code' || entry.kind === 'text' : false;

  useEffect(() => {
    setCopiedContent(false);
    setCopiedPath(false);
    setImageZoom('fit');
    if (!entry) return;
    let alive = true;
    const key = quickLookCacheKey(entry);
    const cached = quickLookPreviewCache.get(key);
    if (cached) {
      setPreview(cached);
    } else {
      const canSeedThumb =
        !isTextEntry &&
        !isMarkdownEntry &&
        !AUDIO_EXT_RE.test(entry.name) &&
        !VIDEO_EXT_RE.test(entry.name);
      const thumb = canSeedThumb ? peekFilePreview(entry) : null;
      setPreview(thumb ? { kind: 'image', src: thumb.src, ownedBlob: false } : { kind: 'loading' });
      void loadQuickLookPreview(entry).then((next) => {
        if (alive) setPreview(next);
      });
    }
    const prefetchNeighbor = (neighbor: AssetNode | undefined) => {
      if (!neighbor || neighbor.directory || neighbor.document) return;
      if (neighbor.storage === 'remote' || neighbor.host?.kind === 'remote' || neighbor.id.startsWith('host:')) return;
      if (AUDIO_EXT_RE.test(neighbor.name) || VIDEO_EXT_RE.test(neighbor.name)) return;
      void loadQuickLookPreview(neighbor);
    };
    prefetchNeighbor(files[index + 1]);
    prefetchNeighbor(files[index - 1]);
    return () => {
      alive = false;
    };
  }, [entry?.id, files, index]);

  const openEntryFull = useCallback(() => {
    if (!entry) return;
    if (preview.kind === 'text' && !preview.truncated && entry.location?.asset && entry.location?.path) {
      rememberInspectorPrefill(entry.location.asset, entry.location.path, preview.content);
    }
    skipFocusRestoreRef.current = true;
    onOpenFull(entry);
  }, [entry, onOpenFull, preview]);

  useEffect(() => {
    if (!entry) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isLibrarySurfaceActive() || event.isComposing || event.keyCode === 229) return;
      const dialog = document.querySelector<HTMLElement>('.quicklook-dialog');
      if (dialog && activeDialog() !== dialog) return;
      if (event.key === 'Escape' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        requestClose();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        goPrev();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        goNext();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        openEntryFull();
      } else if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'z' &&
        preview.kind === 'image'
      ) {
        event.preventDefault();
        event.stopPropagation();
        toggleImageZoom();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [entry, goPrev, goNext, openEntryFull, preview.kind, requestClose, toggleImageZoom]);

  const renderedMarkdown = useMemo(
    () => (isMarkdownEntry && preview.kind === 'text' ? renderQuickLookMarkdown(preview.content) : null),
    [isMarkdownEntry, preview],
  );
  const codeLines = useMemo(
    () => (!isMarkdownEntry && preview.kind === 'text' ? preview.content.replace(/\r\n/g, '\n').split('\n') : null),
    [isMarkdownEntry, preview],
  );

  if (!entry) return null;

  const fullPath = entry.location?.path || entry.name;
  const copyContent = async () => {
    if (preview.kind !== 'text') return;
    try {
      await navigator.clipboard.writeText(preview.content);
      setCopiedContent(true);
      emitAmbientFeedback({ icon: 'check', tone: 'success', label: uiText('Copied to clipboard'), detail: entry.name });
      setTimeout(() => setCopiedContent(false), 1800);
    } catch {}
  };
  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(fullPath);
      setCopiedPath(true);
      emitAmbientFeedback({ icon: 'check', tone: 'success', label: uiText('Copied path'), detail: entry.name });
      setTimeout(() => setCopiedPath(false), 1800);
    } catch {}
  };

  return createPortal(
    <div
      className="spotlight-backdrop quicklook-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <section
        className="quicklook-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={uiText('Quick Look · {0}', [entry.name])}
      >
        <header className="quicklook-header">
          <div className="quicklook-title-wrap">
            <span className="spotlight-icon-badge" aria-hidden="true">
              <Icon name={isPhotoEntry ? 'file-media' : isTextEntry ? 'file-code' : 'file'} />
            </span>
            <div className="quicklook-title-copy">
              <strong>{entry.name}</strong>
              <small>
                {[
                  entry.bytes !== undefined ? formatBytes(entry.bytes) : '',
                  entry.modifiedAt ? formatRelativeTime(entry.modifiedAt) : '',
                  preview.kind === 'image' && preview.dimensions ? preview.dimensions : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            </div>
          </div>

          <div className="quicklook-nav-tools">
            {preview.kind === 'image' && (
              <div
                className="quicklook-zoom-toggle"
                role="group"
                aria-label={uiText('Toggle image zoom')}
              >
                <button
                  type="button"
                  className={imageZoom === 'fit' ? 'is-active' : ''}
                  aria-pressed={imageZoom === 'fit'}
                  title={uiText('Fit image')}
                  onClick={() => setImageZoom('fit')}
                >
                  {uiText('Fit')}
                </button>
                <button
                  type="button"
                  className={imageZoom === 'actual' ? 'is-active' : ''}
                  aria-pressed={imageZoom === 'actual'}
                  title={uiText('Actual size')}
                  onClick={() => setImageZoom('actual')}
                >
                  1×
                </button>
              </div>
            )}
            {files.length > 1 && (
              <div className="quicklook-stepper" aria-label={uiText('Quick Look navigation')}>
                <button
                  type="button"
                  disabled={!canPrev}
                  aria-label={uiText('Previous file')}
                  title={uiText('Previous file')}
                  onClick={goPrev}
                >
                  <Icon name="chevron-left" />
                </button>
                <span>
                  {index + 1} / {files.length}
                </span>
                <button
                  type="button"
                  disabled={!canNext}
                  aria-label={uiText('Next file')}
                  title={uiText('Next file')}
                  onClick={goNext}
                >
                  <Icon name="chevron-right" />
                </button>
              </div>
            )}
            <button
              type="button"
              className="shortcuts-close"
              aria-label={uiText('Close panel')}
              onClick={requestClose}
            >
              <Icon name="close" />
            </button>
          </div>
        </header>

        <div className="quicklook-body">
          <div key={entry.id} className="quicklook-stage">
            {preview.kind === 'loading' && (
              <div
                className="quicklook-shimmer-stage"
                data-kind={isTextEntry ? 'code' : isPhotoEntry ? 'image' : 'doc'}
                role="status"
                aria-label={uiText('Loading preview…')}
              >
                {isTextEntry ? (
                  <div className="quicklook-shimmer-code" aria-hidden="true">
                    {SHIMMER_CODE_WIDTHS.map((width, rowIdx) => (
                      <div key={rowIdx} className="quicklook-shimmer-row">
                        <span className="quicklook-shimmer-gutter" />
                        <span className="quicklook-shimmer-bar" style={{ width: `${width}%` }} />
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="quicklook-shimmer-canvas" aria-hidden="true">
                    <span className="quicklook-shimmer-badge">
                      <Icon name={isPhotoEntry ? 'file-media' : 'file'} />
                    </span>
                    <span className="quicklook-shimmer-label">{uiText('Loading preview…')}</span>
                  </div>
                )}
              </div>
            )}
            {preview.kind === 'image' && (
              <div
                className="quicklook-image-stage"
                data-zoom={imageZoom}
                title={uiText('Click image or press Z to toggle 1× / Fit')}
              >
                <img
                  src={preview.src}
                  alt={entry.name}
                  data-zoom={imageZoom}
                  {...imageDragAttrs({
                    name: entry.name,
                    location: entry.location,
                    enabled: isPhotoEntry && imageZoom === 'fit',
                  })}
                  onClick={toggleImageZoom}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth && img.naturalHeight) {
                      setPreview((cur) =>
                        cur.kind === 'image'
                          ? { ...cur, dimensions: `${img.naturalWidth} × ${img.naturalHeight}` }
                          : cur,
                      );
                    }
                  }}
                />
              </div>
            )}
            {preview.kind === 'text' && (
              <div className="quicklook-code-stage">
                {renderedMarkdown ? (
                  <article className="quicklook-markdown-stage">{renderedMarkdown}</article>
                ) : codeLines ? (
                  <div className="quicklook-numbered-code">
                    <div className="quicklook-code-gutter" aria-hidden="true">
                      {codeLines.map((_, lineIdx) => (
                        <span key={lineIdx}>{lineIdx + 1}</span>
                      ))}
                    </div>
                    <pre>
                      <code>{preview.content}</code>
                    </pre>
                  </div>
                ) : (
                  <pre>
                    <code>{preview.content}</code>
                  </pre>
                )}
                {preview.truncated && (
                  <div className="quicklook-truncated-note">
                    {uiText('Showing first 24 KB · Open full view to edit or read everything')}
                  </div>
                )}
              </div>
            )}
            {preview.kind === 'audio' && (
              <div className="quicklook-media-stage">
                <span className="quicklook-meta-icon" aria-hidden="true">
                  <Icon name="unmute" />
                </span>
                <strong>{entry.name}</strong>
                <audio controls src={preview.src} style={{ width: 'min(440px, 90%)' }} />
              </div>
            )}
            {preview.kind === 'video' && (
              <div className="quicklook-media-stage">
                <video
                  controls
                  playsInline
                  src={preview.src}
                  style={{ maxWidth: '100%', maxHeight: '62vh', borderRadius: 10 }}
                />
              </div>
            )}
            {preview.kind === 'meta' && (
              <div className="quicklook-meta-stage">
                <span className="quicklook-meta-icon" aria-hidden="true">
                  <Icon name="file" />
                </span>
                <strong>{entry.name}</strong>
                <small>{fullPath}</small>
              </div>
            )}
          </div>
        </div>

        <footer className="quicklook-footer">
          <div className="quicklook-actions">
            <button
              type="button"
              className="quicklook-primary-btn"
              onClick={openEntryFull}
            >
              <Icon name="open-preview" />
              <span>{uiText('Open full view')}</span>
              <kbd>↵</kbd>
            </button>
            {preview.kind === 'text' && (
              <button
                type="button"
                className="quicklook-secondary-btn"
                data-copied={copiedContent ? 'true' : undefined}
                onClick={() => void copyContent()}
              >
                <Icon name={copiedContent ? 'check' : 'copy'} />
                <span>{uiText(copiedContent ? 'Copied' : 'Copy text')}</span>
              </button>
            )}
            <button
              type="button"
              className="quicklook-secondary-btn"
              data-copied={copiedPath ? 'true' : undefined}
              onClick={() => void copyPath()}
            >
              <Icon name={copiedPath ? 'check' : 'link'} />
              <span>{uiText(copiedPath ? 'Copied' : 'Copy path')}</span>
            </button>
            {entry.location && (
              <button
                type="button"
                className="quicklook-secondary-btn"
                onClick={() => void downloadFile(entry.location!)}
              >
                <Icon name="cloud-download" />
                <span>{uiText('Download')}</span>
              </button>
            )}
            {entry.location && api.mode !== 'web' && entry.storage !== 'remote' && !(entry.location.asset ?? '').startsWith('host:') && (
              <button
                type="button"
                className="quicklook-secondary-btn"
                data-file-action="reveal"
                onClick={() => void revealFile(entry.location!)}
              >
                <Icon name="folder-opened" />
                <span>{uiText('Show in Finder')}</span>
              </button>
            )}
          </div>
          <span className="quicklook-hint" aria-hidden="true">
            {files.length > 1 && (
              <>
                <span className="quicklook-hint-group">
                  <kbd>←</kbd>
                  <kbd>→</kbd>
                  <span>{uiText('Switch')}</span>
                </span>
                <span className="quicklook-hint-sep">·</span>
              </>
            )}
            <span className="quicklook-hint-group">
              <kbd>↵</kbd>
              <span>{uiText('Open')}</span>
            </span>
            <span className="quicklook-hint-sep">·</span>
            <span className="quicklook-hint-group">
              <kbd>Space</kbd>
              <span>{uiText('Close')}</span>
            </span>
          </span>
        </footer>
      </section>
    </div>,
    libraryPortalRoot(),
  );
}
