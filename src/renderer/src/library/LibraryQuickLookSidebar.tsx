import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AssetNode, AssetPreview } from '../../../shared/asset-schema';
import { api } from '../api';
import { imageDragAttrs } from '../chat/nativeImageDrag';
import { Icon } from '../components/Icon';
import { downloadFile, revealFile } from '../file-actions';
import { translate as uiText, useI18n } from '../i18n';
import { buildWebDownloadUrl, fetchWebAuthorized, onWebState } from '../web/transport';
import { truncateUtf16Safe } from './libraryText';

export const PHOTO_EXT_RE = /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i;
export const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|aac|flac)$/i;
export const VIDEO_EXT_RE = /\.(mp4|mov|webm|m4v|mkv)$/i;
export const MARKDOWN_EXT_RE = /\.(md|markdown)$/i;
export const TEXT_EXT_RE =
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

export type PreviewState =
  | { kind: 'loading' }
  | { kind: 'image'; src: string; dimensions?: string; ownedBlob?: boolean }
  | { kind: 'audio'; src: string; ownedBlob?: boolean }
  | { kind: 'video'; src: string; ownedBlob?: boolean }
  | { kind: 'text'; content: string; truncated: boolean }
  | { kind: 'meta'; reason?: string };

const MAX_QUICKLOOK_CACHE = 12;
const quickLookPreviewCache = new Map<string, PreviewState>();
const quickLookInFlight = new Map<string, Promise<PreviewState>>();
const SHIMMER_CODE_WIDTHS = [62, 88, 74, 92, 48, 84, 70, 95, 56, 78];

export function quickLookCacheKey(entry: AssetNode): string {
  return `${entry.id}|${entry.bytes ?? 0}|${entry.modifiedAt ?? 0}`;
}

function refreshQuickLookMediaState(entry: AssetNode, state: PreviewState): PreviewState {
  if (
    api.mode === 'web' &&
    (state.kind === 'audio' || state.kind === 'video') &&
    !state.ownedBlob &&
    !state.src.startsWith('blob:') &&
    entry.location?.asset &&
    entry.location?.path
  ) {
    const freshSrc = buildWebDownloadUrl({
      asset: entry.location.asset,
      path: entry.location.path,
    });
    return freshSrc === state.src ? state : { ...state, src: freshSrc };
  }
  return state;
}

export function peekQuickLookPreview(entry: AssetNode): PreviewState | undefined {
  const key = quickLookCacheKey(entry);
  const cached = quickLookPreviewCache.get(key);
  if (!cached) return undefined;
  const next = refreshQuickLookMediaState(entry, cached);
  if (next !== cached) quickLookPreviewCache.set(key, next);
  return next;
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
    return buildWebDownloadUrl({
      asset: entry.location.asset,
      path: entry.location.path,
    });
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

export async function loadQuickLookPreview(entry: AssetNode): Promise<PreviewState> {
  const key = quickLookCacheKey(entry);
  const cached = quickLookPreviewCache.get(key);
  if (cached) {
    const next = refreshQuickLookMediaState(entry, cached);
    quickLookPreviewCache.delete(key);
    quickLookPreviewCache.set(key, next);
    return next;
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
            content:
              res.content.length > limit ? truncateUtf16Safe(res.content, limit) : res.content,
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
      if (
        isPhoto ||
        entry.kind === 'pdf' ||
        entry.kind === 'document' ||
        entry.kind === 'image'
      ) {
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

function resolveSafeExternalHref(rawHref: string): string | null {
  try {
    const parsed = new URL(rawHref.trim());
    if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\(((?:[^()]+|\([^()]*\))+)\))/g;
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
      const safeHref = resolveSafeExternalHref(match[3]);
      if (safeHref) {
        const openSafe = (e: { preventDefault: () => void }) => {
          e.preventDefault();
          void api.openExternal(safeHref).catch(() => {});
        };
        nodes.push(
          <a
            key={key++}
            href={safeHref}
            rel="noreferrer"
            onClick={openSafe}
            onAuxClick={(e) => {
              if (e.button === 1) openSafe(e);
            }}
          >
            {match[2]}
          </a>,
        );
      } else {
        nodes.push(<span key={key++}>{match[2]}</span>);
      }
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

export function renderQuickLookMarkdown(content: string): ReactNode[] {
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

export function LibraryQuickLookStageBody({
  entry,
  preview,
  isPhotoEntry,
  isMarkdownEntry,
  isTextEntry,
  imageZoom,
  fullPath,
  onToggleImageZoom,
  onImageDimensions,
}: {
  entry: AssetNode;
  preview: PreviewState;
  isPhotoEntry: boolean;
  isMarkdownEntry: boolean;
  isTextEntry: boolean;
  imageZoom: 'fit' | 'actual';
  fullPath: string;
  onToggleImageZoom: () => void;
  onImageDimensions: (dimensions: string) => void;
}) {
  useI18n();
  const [, setWebStateTick] = useState(0);
  useEffect(
    () => (api.mode === 'web' ? onWebState(() => setWebStateTick((n) => n + 1)) : undefined),
    [],
  );
  const renderedMarkdown = useMemo(
    () =>
      isMarkdownEntry && preview.kind === 'text'
        ? renderQuickLookMarkdown(preview.content)
        : null,
    [isMarkdownEntry, preview],
  );
  const codeLines = useMemo(
    () =>
      !isMarkdownEntry && preview.kind === 'text'
        ? preview.content.replace(/\r\n/g, '\n').split('\n')
        : null,
    [isMarkdownEntry, preview],
  );
  const refreshedMedia =
    preview.kind === 'audio' || preview.kind === 'video'
      ? refreshQuickLookMediaState(entry, preview)
      : null;
  const mediaSrc =
    refreshedMedia && (refreshedMedia.kind === 'audio' || refreshedMedia.kind === 'video')
      ? refreshedMedia.src
      : '';
  const handleMediaError = () => {
    if (api.mode === 'web') {
      void fetchWebAuthorized('/api/bootstrap').catch(() => {});
    }
  };

  return (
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
              onClick={onToggleImageZoom}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth && img.naturalHeight) {
                  onImageDimensions(`${img.naturalWidth} × ${img.naturalHeight}`);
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
            <audio
              controls
              src={mediaSrc}
              onError={handleMediaError}
              style={{ width: 'min(440px, 90%)' }}
            />
          </div>
        )}
        {preview.kind === 'video' && (
          <div className="quicklook-media-stage">
            <video
              controls
              playsInline
              src={mediaSrc}
              onError={handleMediaError}
              style={{
                maxWidth: '100%',
                maxHeight:
                  'min(calc(var(--aexus-vh, var(--web-vh, 100dvh)) * 0.62), min(62dvh, calc(var(--web-vh, 100dvh) * 0.62)))',
                borderRadius: 10,
              }}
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
  );
}

export function LibraryQuickLookFooter({
  entry,
  fileCount,
  previewKind,
  copiedContent,
  copiedPath,
  onOpenFull,
  onCopyContent,
  onCopyPath,
}: {
  entry: AssetNode;
  fileCount: number;
  previewKind: PreviewState['kind'];
  copiedContent: boolean;
  copiedPath: boolean;
  onOpenFull: () => void;
  onCopyContent: () => void;
  onCopyPath: () => void;
}) {
  useI18n();
  return (
    <footer className="quicklook-footer">
      <div className="quicklook-actions">
        <button type="button" className="quicklook-primary-btn" onClick={onOpenFull}>
          <Icon name="open-preview" />
          <span>{uiText('Open full view')}</span>
          <kbd>↵</kbd>
        </button>
        {previewKind === 'text' && (
          <button
            type="button"
            className="quicklook-secondary-btn"
            data-copied={copiedContent ? 'true' : undefined}
            onClick={onCopyContent}
          >
            <Icon name={copiedContent ? 'check' : 'copy'} />
            <span>{uiText(copiedContent ? 'Copied' : 'Copy text')}</span>
          </button>
        )}
        <button
          type="button"
          className="quicklook-secondary-btn"
          data-copied={copiedPath ? 'true' : undefined}
          onClick={onCopyPath}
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
        {entry.location &&
          api.mode !== 'web' &&
          entry.storage !== 'remote' &&
          !(entry.location.asset ?? '').startsWith('host:') && (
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
        {fileCount > 1 && (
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
  );
}
