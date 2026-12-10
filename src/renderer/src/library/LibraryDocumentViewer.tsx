import '../styles/library-modals.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { AssetPreview } from '../../../shared/asset-schema';
import { api } from '../api';
import { Icon } from '../components/Icon';
import { downloadFile, revealFile } from '../file-actions';
import { formatBytes, isLibrarySurfaceActive, lt, useI18n } from './libraryText';
import type { DocumentViewTarget } from './libraryViewModel';

const PDF_EXT_RE = /\.pdf$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|aac|flac)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|webm|m4v|mkv)$/i;

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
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

const MAX_INLINE_BYTES = 64 * 1024 * 1024;

function fileExtensionBadge(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1, dot + 7).toUpperCase();
  }
  return 'FILE';
}

async function readAssetBytes(assetRoot: string, path: string, knownBytes?: number): Promise<Uint8Array> {
  if (typeof knownBytes === 'number' && knownBytes > MAX_INLINE_BYTES) {
    throw new Error(lt('File is too large for inline preview (> 64 MB).', '文件超过 64 MB，请下载或在系统应用中打开。'));
  }
  if (api.mode === 'web') {
    const client = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('aexus-bot-client') : null;
    const url = new URL('/api/download', location.href);
    url.searchParams.set('from', JSON.stringify({ asset: assetRoot, path }));
    if (client) url.searchParams.set('client', client);
    const resp = await fetch(url.href);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return new Uint8Array(await resp.arrayBuffer());
  }
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let total = 0;
  while (total < MAX_INLINE_BYTES) {
    const chunk = await api.call<{ data?: string; bytes?: number }>('assets.file', {
      id: assetRoot,
      operation: 'chunk',
      path,
      offset,
    });
    if (!chunk?.data || !chunk.bytes) break;
    const bin = atob(chunk.data);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) buf[i] = bin.charCodeAt(i);
    chunks.push(buf);
    total += chunk.bytes;
    offset += chunk.bytes;
    if (chunk.bytes < 262144) break;
  }
  const combined = new Uint8Array(total);
  let cursor = 0;
  for (const part of chunks) {
    combined.set(part, cursor);
    cursor += part.byteLength;
  }
  return combined;
}

function PdfPageCanvas({
  pdf,
  pageNumber,
  scale,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [visible, setVisible] = useState(pageNumber <= 3);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const node = hostRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
        }
      },
      { rootMargin: '400px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let renderTask: { cancel?: () => void; promise: Promise<unknown> } | null = null;
    void pdf
      .getPage(pageNumber)
      .then((page) => {
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        setDimensions({ width: Math.round(viewport.width), height: Math.round(viewport.height) });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${Math.round(viewport.width)}px`;
        canvas.style.height = `${Math.round(viewport.height)}px`;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        renderTask = page.render({ canvasContext: ctx, viewport, canvas });
        return renderTask.promise.catch(() => {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      try {
        renderTask?.cancel?.();
      } catch {
        /* ignore cancel errors */
      }
    };
  }, [pdf, pageNumber, scale, visible]);

  return (
    <div
      ref={hostRef}
      data-pdf-page={pageNumber}
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        marginBottom: 16,
      }}
    >
      <div
        style={{
          background: '#fff',
          borderRadius: 6,
          boxShadow: '0 2px 12px rgba(0,0,0,0.12)',
          overflow: 'hidden',
          minWidth: dimensions?.width ?? Math.round(612 * scale),
          minHeight: dimensions?.height ?? Math.round(792 * scale),
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <canvas ref={canvasRef} style={{ display: 'block' }} />
      </div>
    </div>
  );
}

export function LibraryDocumentViewer({
  target,
  active = true,
  sidebarCollapsed = false,
  onToggleSidebar,
  parentTrail,
  onSelectParentTrail,
  registerBackHandler,
  onBack,
}: {
  target: DocumentViewTarget;
  active?: boolean;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  parentTrail?: Array<{ id: string; label: string }>;
  onSelectParentTrail?: (trailIndex: number) => void;
  registerBackHandler?: (handler: (() => void) | null) => void;
  onBack: () => void;
}) {
  useI18n();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [zoom, setZoom] = useState(1.15);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const isPdf = PDF_EXT_RE.test(target.name);
  const isAudio = AUDIO_EXT_RE.test(target.name) || target.kind === 'audio';
  const isVideo = VIDEO_EXT_RE.test(target.name) || target.kind === 'video';
  const extBadge = fileExtensionBadge(target.name || target.title);
  const showReveal = !target.remote && api.mode !== 'web';
  const parentFolderLabel =
    parentTrail && parentTrail.length > 0
      ? parentTrail[parentTrail.length - 1]?.label || target.folderName || ''
      : target.folderName || '';

  useEffect(() => {
    if (!registerBackHandler) return;
    registerBackHandler(onBack);
    return () => registerBackHandler(null);
  }, [onBack, registerBackHandler]);

  useEffect(() => {
    let cancelled = false;
    let ownedBlobUrl: string | null = null;
    let loadedPdf: PDFDocumentProxy | null = null;

    setLoading(true);
    setError('');
    setPdfDoc(null);
    setPageCount(0);
    setCurrentPage(1);
    setMediaUrl(null);
    setPreviewSrc(null);

    const run = async () => {
      try {
        if (isPdf) {
          const bytes = await readAssetBytes(target.assetRoot, target.path, target.bytes);
          if (cancelled) return;
          const pdfjsLib = await import('pdfjs-dist');
          const worker = await import('pdfjs-dist/build/pdf.worker.mjs?url');
          pdfjsLib.GlobalWorkerOptions.workerSrc = worker.default;
          const task = pdfjsLib.getDocument({ data: bytes });
          const doc = await task.promise;
          if (cancelled) {
            void doc.destroy().catch(() => {});
            return;
          }
          loadedPdf = doc;
          setPdfDoc(doc);
          setPageCount(doc.numPages);
          setCurrentPage(1);
          return;
        }

        if (isAudio || isVideo) {
          if (api.mode === 'web') {
            const client = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('aexus-bot-client') : null;
            const url = new URL('/api/download', location.href);
            url.searchParams.set('from', JSON.stringify({ asset: target.assetRoot, path: target.path }));
            if (client) url.searchParams.set('client', client);
            if (!cancelled) setMediaUrl(url.href);
            return;
          }
          const bytes = await readAssetBytes(target.assetRoot, target.path, target.bytes);
          if (cancelled) return;
          const extMatch = /\.[^.]+$/.exec(target.name.toLowerCase());
          const mime = (extMatch && MEDIA_MIME_BY_EXT[extMatch[0]]) || 'application/octet-stream';
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          const blobUrl = URL.createObjectURL(new Blob([copy], { type: mime }));
          ownedBlobUrl = blobUrl;
          setMediaUrl(blobUrl);
          return;
        }

        const res = await api.call<AssetPreview>('assets.preview', { id: target.assetId });
        if (cancelled) return;
        if (res?.kind === 'image' && res.data) {
          const src = res.data.startsWith('data:')
            ? res.data
            : `data:${res.mimeType || 'image/png'};base64,${res.data}`;
          setPreviewSrc(src);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void run();

    return () => {
      cancelled = true;
      if (ownedBlobUrl) {
        try {
          URL.revokeObjectURL(ownedBlobUrl);
        } catch {
          /* ignore */
        }
      }
      if (loadedPdf) {
        void loadedPdf.destroy().catch(() => {});
      }
    };
  }, [isAudio, isPdf, isVideo, target.assetId, target.assetRoot, target.bytes, target.name, target.path]);

  const jumpToPage = useCallback(
    (nextPage: number) => {
      const clamped = Math.max(1, Math.min(pageCount || 1, nextPage));
      setCurrentPage(clamped);
      const node = scrollRef.current?.querySelector<HTMLElement>(`[data-pdf-page="${clamped}"]`);
      node?.scrollIntoView({ behavior: 'instant', block: 'start' });
    },
    [pageCount],
  );

  useEffect(() => {
    if (!active || !isPdf) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isLibrarySurfaceActive(scrollRef.current) || e.defaultPrevented || e.isComposing) return;
      if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        setZoom((z) => Math.min(2.6, Number((z + 0.15).toFixed(2))));
      } else if ((e.metaKey || e.ctrlKey) && e.key === '-') {
        e.preventDefault();
        setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))));
      } else if ((e.metaKey || e.ctrlKey) && e.key === '0') {
        e.preventDefault();
        setZoom(1.15);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, isPdf]);

  const pageNumbers = useMemo(
    () => Array.from({ length: pageCount }, (_, i) => i + 1),
    [pageCount],
  );

  const handleSelectParentTrail = useCallback(
    (trailIndex: number) => {
      if (!parentTrail || trailIndex >= parentTrail.length - 1 || !onSelectParentTrail) {
        onBack();
        return;
      }
      onSelectParentTrail(trailIndex);
    },
    [onBack, onSelectParentTrail, parentTrail],
  );

  return (
    <div className="library-inspect-shell" data-library-document-viewer="true">
      <header className="library-shelf-topbar library-inspect-topbar">
        <div className="library-topbar-group">
          {onToggleSidebar && (
            <button
              type="button"
              className={`library-icon-btn${sidebarCollapsed ? ' is-sidebar-expand' : ''}`}
              data-library-sidebar-toggle="true"
              aria-expanded={!sidebarCollapsed}
              aria-pressed={!sidebarCollapsed}
              title={
                sidebarCollapsed
                  ? lt('Expand sidebar ⌘\\', '展开侧边栏 ⌘\\')
                  : lt('Collapse sidebar ⌘\\', '收起侧边栏 ⌘\\')
              }
              aria-label={
                sidebarCollapsed ? lt('Expand sidebar', '展开侧边栏') : lt('Collapse sidebar', '收起侧边栏')
              }
              onClick={onToggleSidebar}
            >
              {sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
            </button>
          )}
          <button
            type="button"
            className="library-topbar-action"
            data-inspector-back-parent="true"
            title={
              parentFolderLabel
                ? lt(`Back to ${parentFolderLabel}`, `返回上一级 · ${parentFolderLabel}`)
                : lt('Back to Folder', '返回目录')
            }
            onClick={onBack}
          >
            <Icon name="arrow-left" />
            <span>{lt('Back to Folder', '返回目录')}</span>
          </button>
        </div>

        <nav className="library-breadcrumbs library-inspect-breadcrumbs" aria-label={lt('Folder path', '目录路径')}>
          {parentTrail && parentTrail.length > 0 ? (
            parentTrail.map((crumb, idx) => (
              <span
                key={`${crumb.id}-${idx}`}
                className={`library-inspect-crumb-item${crumb.id === 'root' && parentTrail.length > 1 ? ' is-root' : ''}${idx === parentTrail.length - 1 ? ' is-parent' : ' is-ancestor'}`}
              >
                <button
                  type="button"
                  className="library-crumb"
                  data-inspector-crumb-index={idx}
                  title={crumb.label}
                  onClick={() => handleSelectParentTrail(idx)}
                >
                  {crumb.label}
                </button>
                <span className="library-crumb-sep" aria-hidden="true">/</span>
              </span>
            ))
          ) : (
            target.folderName && (
              <span style={{ display: 'inline-flex', alignItems: 'center', minWidth: 0 }}>
                <button type="button" className="library-crumb" title={target.folderName} onClick={onBack}>
                  {target.folderName}
                </button>
                <span className="library-crumb-sep" aria-hidden="true">/</span>
              </span>
            )
          )}
          <span className="library-crumb is-current" title={target.path}>
            {target.title}
          </span>
          <span className="library-inspect-ext-pill" aria-hidden="true">
            {extBadge}
          </span>
        </nav>

        <div className="library-topbar-actions">
          {isPdf && pageCount > 0 && (
            <>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="library-icon-btn"
                  disabled={currentPage <= 1}
                  aria-label={lt('Previous page', '上一页')}
                  onClick={() => jumpToPage(currentPage - 1)}
                >
                  <ChevronLeft size={14} />
                </button>
                <span style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums', minWidth: 52, textAlign: 'center' }}>
                  {currentPage} / {pageCount}
                </span>
                <button
                  type="button"
                  className="library-icon-btn"
                  disabled={currentPage >= pageCount}
                  aria-label={lt('Next page', '下一页')}
                  onClick={() => jumpToPage(currentPage + 1)}
                >
                  <ChevronRight size={14} />
                </button>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="library-icon-btn"
                  aria-label={lt('Zoom out', '缩小')}
                  onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
                >
                  <ZoomOut size={14} />
                </button>
                <span style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums', minWidth: 42, textAlign: 'center' }}>
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  className="library-icon-btn"
                  aria-label={lt('Zoom in', '放大')}
                  onClick={() => setZoom((z) => Math.min(2.6, Number((z + 0.15).toFixed(2))))}
                >
                  <ZoomIn size={14} />
                </button>
                <button
                  type="button"
                  className="library-icon-btn"
                  aria-label={lt('Reset zoom', '重置缩放')}
                  onClick={() => setZoom(1.15)}
                >
                  <RotateCcw size={13} />
                </button>
              </div>
            </>
          )}
          {showReveal && (
            <button
              type="button"
              className="library-topbar-action"
              title={lt('Reveal', '定位文件')}
              aria-label={lt('Reveal', '定位文件')}
              onClick={() => void revealFile({ asset: target.assetRoot, path: target.path })}
            >
              <Icon name="folder-opened" />
              <span>{lt('Reveal', '定位文件')}</span>
            </button>
          )}
          <button
            type="button"
            className="library-topbar-action"
            title={lt('Download', '下载')}
            aria-label={lt('Download', '下载')}
            onClick={() => void downloadFile({ asset: target.assetRoot, path: target.path })}
          >
            <Icon name="cloud-download" />
            <span>{lt('Download', '下载')}</span>
          </button>
        </div>
      </header>

      <div
        ref={scrollRef}
        className="library-inspect-workspace"
        style={{
          overflow: 'auto',
          padding: 20,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
        }}
      >
        {loading ? (
          <div className="library-empty-state" role="status" style={{ margin: 'auto' }}>
            <Icon name="loading" />
            <strong>{lt('Loading document…', '正在加载文件…')}</strong>
            <span>{target.name}</span>
          </div>
        ) : error ? (
          <div className="library-empty-state" role="alert" style={{ margin: 'auto' }}>
            <span className="library-empty-icon" aria-hidden="true">
              <Icon name="warning" />
            </span>
            <strong>{lt('Unable to preview file', '无法预览此文件')}</strong>
            <span>{error}</span>
          </div>
        ) : isPdf && pdfDoc ? (
          <div style={{ width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            {pageNumbers.map((num) => (
              <PdfPageCanvas key={num} pdf={pdfDoc} pageNumber={num} scale={zoom} />
            ))}
          </div>
        ) : isVideo && mediaUrl ? (
          <video
            src={mediaUrl}
            controls
            style={{
              maxWidth: '100%',
              maxHeight: 'calc(100vh - 140px)',
              borderRadius: 10,
              background: '#000',
              margin: 'auto',
            }}
          />
        ) : isAudio && mediaUrl ? (
          <div className="library-empty-state" style={{ margin: 'auto', gap: 16 }}>
            <span className="library-empty-icon" aria-hidden="true">
              <Icon name="unmute" />
            </span>
            <strong>{target.name}</strong>
            {typeof target.bytes === 'number' && <span>{formatBytes(target.bytes)}</span>}
            <audio src={mediaUrl} controls style={{ width: 'min(480px, 85vw)' }} />
          </div>
        ) : previewSrc ? (
          <div className="library-inspect-image-stage" style={{ margin: 'auto' }}>
            <img
              className="file-preview-image"
              alt={target.name}
              src={previewSrc}
              draggable={false}
              style={{ maxWidth: '100%', borderRadius: 8, boxShadow: '0 4px 18px rgba(0,0,0,0.12)' }}
            />
          </div>
        ) : (
          <div className="library-empty-state" style={{ margin: 'auto' }}>
            <span className="library-empty-icon" aria-hidden="true">
              <Icon name="file" />
            </span>
            <strong>{target.name}</strong>
            <span>
              {lt('Inline preview is not available for this file format.', '当前文件格式暂不支持内联预览。')}
              {typeof target.bytes === 'number' ? ` · ${formatBytes(target.bytes)}` : ''}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
