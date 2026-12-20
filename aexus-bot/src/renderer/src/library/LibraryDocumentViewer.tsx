import '../styles/library-modals.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, PanelLeftClose, PanelLeftOpen, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { AssetPreview } from '../../../shared/asset-schema';
import { api } from '../api';
import { Icon } from '../components/Icon';
import { downloadFile, revealFile } from '../file-actions';
import { activeDialog } from '../office/useDialogFocus';
import { resolveScopedRoot, useHostRuntime } from '../runtime/hostContext';
import { buildWebDownloadUrl, downloadWebAsset, fetchWebAuthorized } from '../web/transport';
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
const PDF_PAGE_BUFFER_RADIUS = 2;
const PDF_MAX_INTERSECT_RADIUS = 3;

function fileExtensionBadge(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1, dot + 7).toUpperCase() : 'FILE';
}

async function readAssetBytes(assetRoot: string, path: string, knownBytes?: number): Promise<Uint8Array> {
  if (typeof knownBytes === 'number' && knownBytes > MAX_INLINE_BYTES) {
    throw new Error(lt('File is too large for inline preview (> 64 MB).', '文件超过 64 MB，请下载或在系统应用中打开。'));
  }
  if (api.mode === 'web') {
    return downloadWebAsset({ asset: assetRoot, path });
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

type PdfPageSubscriber = (active: boolean) => void;

class PdfViewportController {
  private observer: IntersectionObserver | null = null;
  private readonly getScrollRoot?: () => HTMLElement | null;
  private readonly onCurrentPage?: (page: number) => void;
  private readonly autoDisposeWhenEmpty: boolean;
  private readonly onEmptyDispose?: () => void;
  private readonly nodesByPage = new Map<number, HTMLElement>();
  private readonly pageByNode = new WeakMap<Element, number>();
  private readonly subscribers = new Map<number, PdfPageSubscriber>();
  private readonly intersecting = new Set<number>();
  private readonly activeStates = new Map<number, boolean>();
  private anchorPage = 1;
  private lockedTargetPage: number | null = null;
  private lockedScrollTop: number | null = null;
  private rafId: number | null = null;

  constructor(options?: {
    getScrollRoot?: () => HTMLElement | null;
    onCurrentPage?: (page: number) => void;
    autoDisposeWhenEmpty?: boolean;
    onEmptyDispose?: () => void;
  }) {
    this.getScrollRoot = options?.getScrollRoot;
    this.onCurrentPage = options?.onCurrentPage;
    this.autoDisposeWhenEmpty = Boolean(options?.autoDisposeWhenEmpty);
    this.onEmptyDispose = options?.onEmptyDispose;
  }

  getAnchorPage(): number {
    return this.anchorPage;
  }

  private ensureObserver(): IntersectionObserver | null {
    if (this.observer || typeof IntersectionObserver === 'undefined') return this.observer;
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const page = this.pageByNode.get(entry.target);
          if (page === undefined) continue;
          if (entry.isIntersecting) this.intersecting.add(page);
          else this.intersecting.delete(page);
        }
        this.recomputeAnchorAndNotify();
      },
      { root: null, rootMargin: '240px 0px', threshold: [0, 0.25, 0.6] },
    );
    return this.observer;
  }

  private isPageInWindow(page: number): boolean {
    const dist = Math.abs(page - this.anchorPage);
    return dist <= PDF_PAGE_BUFFER_RADIUS || (this.intersecting.has(page) && dist <= PDF_MAX_INTERSECT_RADIUS);
  }

  register(pageNumber: number, node: HTMLElement, onActiveChange: PdfPageSubscriber) {
    this.nodesByPage.set(pageNumber, node);
    this.pageByNode.set(node, pageNumber);
    this.subscribers.set(pageNumber, onActiveChange);
    this.ensureObserver()?.observe(node);
    const initialActive = this.isPageInWindow(pageNumber);
    this.activeStates.set(pageNumber, initialActive);
    return {
      initialActive,
      unregister: () => {
        this.observer?.unobserve(node);
        this.nodesByPage.delete(pageNumber);
        this.subscribers.delete(pageNumber);
        this.intersecting.delete(pageNumber);
        this.activeStates.delete(pageNumber);
        if (this.autoDisposeWhenEmpty && this.subscribers.size === 0) {
          this.dispose();
          this.onEmptyDispose?.();
        }
      },
    };
  }

  jumpTo(pageNumber: number): void {
    this.anchorPage = pageNumber;
    this.lockedTargetPage = pageNumber;
    const node = this.nodesByPage.get(pageNumber);
    node?.scrollIntoView({ behavior: 'instant', block: 'start' });
    const root = this.getScrollRoot?.() ?? null;
    this.lockedScrollTop = root ? root.scrollTop : null;
    this.onCurrentPage?.(pageNumber);
    this.flushActiveStates();
  }

  notifyScroll(): void {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.recomputeAnchorAndNotify();
    });
  }

  recomputeAnchorAndNotify(): void {
    const root = this.getScrollRoot?.() ?? null;
    if (
      this.lockedTargetPage !== null &&
      root &&
      this.lockedScrollTop !== null &&
      Math.abs(root.scrollTop - this.lockedScrollTop) <= 2
    ) {
      this.anchorPage = this.lockedTargetPage;
    } else {
      this.lockedTargetPage = null;
      this.lockedScrollTop = null;
      const winH = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
      const bounds = root ? root.getBoundingClientRect() : { top: 0, bottom: winH, height: winH };
      if (bounds.height > 0 && this.nodesByPage.size > 0) {
        const probeY = bounds.top + Math.min(140, Math.max(24, bounds.height * 0.35));
        const candidates = this.intersecting.size > 0 ? this.intersecting : this.nodesByPage.keys();
        let bestPage: number | null = null;
        let bestScore = Number.POSITIVE_INFINITY;
        for (const page of candidates) {
          const node = this.nodesByPage.get(page);
          if (!node) continue;
          const rect = node.getBoundingClientRect();
          if (rect.height <= 0) continue;
          const overlaps = rect.bottom > bounds.top + 2 && rect.top < bounds.bottom - 2;
          const dist =
            probeY >= rect.top && probeY <= rect.bottom
              ? 0
              : Math.min(Math.abs(probeY - rect.top), Math.abs(probeY - rect.bottom));
          const score = (overlaps ? 0 : 100_000) + dist + Math.abs(rect.top - bounds.top) * 0.001;
          if (score < bestScore) {
            bestScore = score;
            bestPage = page;
          }
        }
        if (bestPage !== null && bestPage !== this.anchorPage) {
          this.anchorPage = bestPage;
          this.onCurrentPage?.(bestPage);
        }
      }
    }
    this.flushActiveStates();
  }

  private flushActiveStates(): void {
    for (const [page, notify] of this.subscribers) {
      const nextActive = this.isPageInWindow(page);
      if (this.activeStates.get(page) !== nextActive) {
        this.activeStates.set(page, nextActive);
        notify(nextActive);
      }
    }
  }

  dispose(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.observer?.disconnect();
    this.observer = null;
    this.nodesByPage.clear();
    this.subscribers.clear();
    this.intersecting.clear();
    this.activeStates.clear();
  }
}

const standalonePdfControllers = new WeakMap<Element, PdfViewportController>();

function getStandalonePdfController(container: Element): PdfViewportController {
  let ctrl = standalonePdfControllers.get(container);
  if (!ctrl) {
    ctrl = new PdfViewportController({
      getScrollRoot: () => (container instanceof HTMLElement ? container.parentElement : null),
      autoDisposeWhenEmpty: true,
      onEmptyDispose: () => {
        standalonePdfControllers.delete(container);
      },
    });
    standalonePdfControllers.set(container, ctrl);
  }
  return ctrl;
}

function releaseCanvasBuffer(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  if (canvas.width !== 0 || canvas.height !== 0) {
    canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    canvas.height = 0;
  }
  canvas.style.width = '0px';
  canvas.style.height = '0px';
}

export function PdfPageCanvas({
  pdf,
  pageNumber,
  scale,
  controller,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  controller?: PdfViewportController;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [active, setActive] = useState(
    () => Math.abs(pageNumber - (controller?.getAnchorPage() ?? 1)) <= PDF_PAGE_BUFFER_RADIUS,
  );
  const [baseDimensions, setBaseDimensions] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    const hub = controller ?? getStandalonePdfController(node.parentElement ?? document.body);
    const { initialActive, unregister } = hub.register(pageNumber, node, setActive);
    setActive(initialActive);
    return unregister;
  }, [controller, pageNumber]);

  useEffect(() => {
    if (!active) {
      releaseCanvasBuffer(canvasRef.current);
      return;
    }
    let cancelled = false;
    let renderTask: { cancel?: () => void; promise: Promise<unknown> } | null = null;
    void pdf
      .getPage(pageNumber)
      .then((page) => {
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        const safeScale = scale > 0 ? scale : 1;
        setBaseDimensions((prev) => {
          const nextW = viewport.width / safeScale;
          const nextH = viewport.height / safeScale;
          return prev && Math.abs(prev.width - nextW) < 0.5 && Math.abs(prev.height - nextH) < 0.5
            ? prev
            : { width: nextW, height: nextH };
        });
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
  }, [pdf, pageNumber, scale, active]);

  useEffect(() => () => releaseCanvasBuffer(canvasRef.current), []);

  const boxWidth = Math.round((baseDimensions?.width ?? 612) * scale);
  const boxHeight = Math.round((baseDimensions?.height ?? 792) * scale);

  return (
    <div
      ref={hostRef}
      data-pdf-page={pageNumber}
      data-pdf-active={active ? 'true' : 'false'}
      style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', marginBottom: 16 }}
    >
      <div
        style={{
          background: '#fff',
          borderRadius: 6,
          boxShadow: '0 2px 12px rgba(0,0,0,0.12)',
          overflow: 'hidden',
          minWidth: boxWidth,
          minHeight: boxHeight,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <canvas ref={canvasRef} width={0} height={0} style={{ display: active ? 'block' : 'none' }} />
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
  const host = useHostRuntime();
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

  const pdfController = useMemo(
    () =>
      pdfDoc
        ? new PdfViewportController({
            getScrollRoot: () => scrollRef.current,
            onCurrentPage: (nextPage) => setCurrentPage(nextPage),
          })
        : null,
    [pdfDoc],
  );

  useEffect(() => () => pdfController?.dispose(), [pdfController]);

  const handleWorkspaceScroll = useCallback(() => {
    pdfController?.notifyScroll();
  }, [pdfController]);

  const handleWebMediaError = useCallback(() => {
    if (api.mode === 'web') void fetchWebAuthorized('/api/bootstrap').catch(() => {});
  }, []);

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
          const verifyVersion = async () => {
            if (!target.version) return;
            const info = await api.call<{ version?: string }>('assets.file', { id: target.assetId, operation: 'info' });
            if (info.version !== target.version) {
              throw new Error(lt('File changed. Reopen it from the group.', '文件已更改，请从群里重新打开。'));
            }
          };
          await verifyVersion();
          const bytes = await readAssetBytes(target.assetRoot, target.path, target.bytes);
          if (cancelled) return;
          await verifyVersion();
          const pdfjsLib = await import('pdfjs-dist');
          const worker = await import('pdfjs-dist/build/pdf.worker.mjs?url');
          pdfjsLib.GlobalWorkerOptions.workerSrc = worker.default;
          const doc = await pdfjsLib.getDocument({ data: bytes }).promise;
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
            if (!cancelled) setMediaUrl(buildWebDownloadUrl({ asset: target.assetRoot, path: target.path }));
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
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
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
      if (loadedPdf) void loadedPdf.destroy().catch(() => {});
    };
  }, [isAudio, isPdf, isVideo, target.assetId, target.assetRoot, target.bytes, target.name, target.path, target.version]);

  const jumpToPage = useCallback(
    (nextPage: number) => {
      const clamped = Math.max(1, Math.min(pageCount || 1, nextPage));
      setCurrentPage(clamped);
      if (pdfController) {
        pdfController.jumpTo(clamped);
      } else {
        scrollRef.current?.querySelector<HTMLElement>(`[data-pdf-page="${clamped}"]`)?.scrollIntoView({
          behavior: 'instant',
          block: 'start',
        });
      }
    },
    [pageCount, pdfController],
  );

  const shellRef = useRef<HTMLDivElement | null>(null);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        host.visible === false ||
        !isLibrarySurfaceActive(shellRef.current ?? scrollRef.current) ||
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229
      ) {
        return;
      }
      if (host.mode === 'embedded') {
        const scopeRoot = host.rootElement ?? resolveScopedRoot(shellRef.current);
        const root = scopeRoot !== document.documentElement ? scopeRoot : shellRef.current ?? scopeRoot;
        const checkNode = (n: Node | null) =>
          Boolean(
            n &&
              n !== document.body &&
              n !== document.documentElement &&
              (root.contains(n) || host.portalContainer?.contains(n)),
          );
        const targetNode = e.target instanceof Node ? e.target : null;
        const inScope =
          checkNode(targetNode) ||
          ((!targetNode || targetNode === document.body || targetNode === document.documentElement) &&
            checkNode(document.activeElement));
        if (!inScope) return;
      }
      if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        const topDialog = activeDialog();
        const scopeRoot = host.rootElement ?? resolveScopedRoot(shellRef.current);
        const topDialogInScope =
          !topDialog ||
          host.mode !== 'embedded' ||
          scopeRoot.contains(topDialog) ||
          Boolean(host.portalContainer?.contains(topDialog));
        if (
          topDialog &&
          topDialogInScope &&
          !topDialog.classList.contains('view-preferences-panel') &&
          (!shellRef.current || !topDialog.contains(shellRef.current))
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onBackRef.current();
        return;
      }
      if (!isPdf) return;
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
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, isPdf, host.mode, host.visible, host.rootElement, host.portalContainer]);

  const pageNumbers = useMemo(() => Array.from({ length: pageCount }, (_, i) => i + 1), [pageCount]);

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
    <div ref={shellRef} className="library-inspect-shell" data-library-document-viewer="true">
      <header className="library-shelf-topbar library-inspect-topbar">
        <div className="library-topbar-group">
          {onToggleSidebar && (
            <button
              type="button"
              className={`library-icon-btn${sidebarCollapsed ? ' is-sidebar-expand' : ''}`}
              data-library-sidebar-toggle="true"
              aria-expanded={!sidebarCollapsed}
              aria-pressed={!sidebarCollapsed}
              title={sidebarCollapsed ? lt('Expand sidebar ⌘\\', '展开侧边栏 ⌘\\') : lt('Collapse sidebar ⌘\\', '收起侧边栏 ⌘\\')}
              aria-label={sidebarCollapsed ? lt('Expand sidebar', '展开侧边栏') : lt('Collapse sidebar', '收起侧边栏')}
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
              target.version
                ? lt('Back to conversation', '返回会话')
                : parentFolderLabel
                  ? lt(`Back to ${parentFolderLabel}`, `返回上一级 · ${parentFolderLabel}`)
                  : lt('Back to Folder', '返回目录')
            }
            onClick={onBack}
          >
            <Icon name="arrow-left" />
            <span>{target.version ? lt('Back to conversation', '返回会话') : lt('Back to Folder', '返回目录')}</span>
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
                <span
                  data-pdf-page-indicator="true"
                  style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums', minWidth: 52, textAlign: 'center' }}
                >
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
        onScroll={isPdf ? handleWorkspaceScroll : undefined}
        style={{ overflow: 'auto', padding: 20, display: 'flex', flexDirection: 'column', alignItems: 'center' }}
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
              <PdfPageCanvas key={num} pdf={pdfDoc} pageNumber={num} scale={zoom} controller={pdfController ?? undefined} />
            ))}
          </div>
        ) : isVideo && mediaUrl ? (
          <video
            src={mediaUrl}
            controls
            onError={handleWebMediaError}
            style={{
              maxWidth: '100%',
              maxHeight: 'min(calc(var(--aexus-vh, var(--web-vh, 100dvh)) - 140px), calc(var(--web-vh, 100dvh) - 140px))',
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
            <audio
              src={mediaUrl}
              controls
              onError={handleWebMediaError}
              style={{ width: 'min(480px, calc(var(--aexus-vw, var(--web-vw, 100vw)) * 0.85))' }}
            />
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
