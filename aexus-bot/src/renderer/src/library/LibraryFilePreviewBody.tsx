import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ZoomIn, ZoomOut } from 'lucide-react';
import { Icon } from '../components/Icon';
import { downloadFile } from '../file-actions';
import { translate as uiText } from '../i18n';
import { renderInspectorMarkdown, type LoadedFile } from './LibraryFilePreviewMarkdown';
import { formatBytes, lt, useI18n } from './libraryText';
import type { InspectTarget } from './libraryViewModel';

export { LibraryFileInspectorHeader } from './LibraryFileInspectorHeader';
export {
  countTextLines,
  countTextWords,
  fileExtensionBadge,
  IMAGE_FILE_RE,
  LARGE_TEXT_THRESHOLD,
  MARKDOWN_FILE_RE,
  renderInspectorMarkdown,
  type LoadedFile,
} from './LibraryFilePreviewMarkdown';

const LINE_HEIGHT_PX = 23;
const GUTTER_PADDING_TOP_PX = 20;
const GUTTER_OVERSCAN_LINES = 20;
const GUTTER_DIRECT_LIMIT = 120;

export function LibraryFilePreviewBody({
  target, doc, draft, lines, loading, saving, readOnly, softWrap,
  isMarkdown, markdownMode, progressTrackRef, progressFillRef,
  onDraftEdit, onSaveShortcut,
}: {
  target: InspectTarget; doc: LoadedFile | null; draft: string; lines: number;
  loading: boolean; saving: boolean; readOnly: boolean; softWrap: boolean;
  isMarkdown: boolean; markdownMode: 'preview' | 'source';
  progressTrackRef: RefObject<HTMLDivElement | null>;
  progressFillRef: RefObject<HTMLSpanElement | null>;
  onDraftEdit: (next: string) => void; onSaveShortcut: () => void;
}) {
  useI18n();
  const [imageDimensions, setImageDimensions] = useState<{ width: number; height: number } | null>(
    null,
  );
  const [imageZoom, setImageZoom] = useState<number>(1);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const viewportLinesRef = useRef(40);
  const [gutterWindow, setGutterWindow] = useState<{ start: number; end: number }>({
    start: 0,
    end: 80,
  });
  const gutterWindowRef = useRef(gutterWindow);
  gutterWindowRef.current = gutterWindow;

  useEffect(() => {
    setImageDimensions(null);
    setImageZoom(1);
  }, [target.assetRoot, target.initialFile]);

  const syncGutterWindow = useCallback((scrollTop: number, totalLines: number, force = false) => {
    if (totalLines <= GUTTER_DIRECT_LIMIT) {
      if (gutterWindowRef.current.start !== 0 || gutterWindowRef.current.end !== totalLines) {
        setGutterWindow({ start: 0, end: totalLines });
      }
      return;
    }
    const firstVisible = Math.max(
      0,
      Math.floor(Math.max(0, scrollTop - GUTTER_PADDING_TOP_PX) / LINE_HEIGHT_PX),
    );
    const lastVisible = firstVisible + viewportLinesRef.current;
    const cur = gutterWindowRef.current;
    if (
      force ||
      cur.end > totalLines ||
      (firstVisible < cur.start + 5 && cur.start > 0) ||
      (lastVisible > cur.end - 5 && cur.end < totalLines)
    ) {
      const nextStart = Math.max(0, firstVisible - GUTTER_OVERSCAN_LINES);
      const nextEnd = Math.min(totalLines, lastVisible + GUTTER_OVERSCAN_LINES);
      if (nextStart !== cur.start || nextEnd !== cur.end) {
        setGutterWindow({ start: nextStart, end: nextEnd });
      }
    }
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      syncGutterWindow(0, lines, true);
      return;
    }
    const measure = () => {
      viewportLinesRef.current = Math.max(20, Math.ceil(el.clientHeight / LINE_HEIGHT_PX));
      syncGutterWindow(el.scrollTop, lines, true);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [lines, syncGutterWindow, markdownMode, isMarkdown, loading]);

  const visibleStart =
    lines <= GUTTER_DIRECT_LIMIT ? 0 : Math.min(gutterWindow.start, Math.max(0, lines - 1));
  const visibleEnd =
    lines <= GUTTER_DIRECT_LIMIT
      ? lines
      : Math.min(lines, Math.max(visibleStart + 1, gutterWindow.end));
  const gutterWidth = Math.max(52, String(lines).length * 8 + 26);
  const gutterText = useMemo(() => {
    const count = Math.max(1, visibleEnd - visibleStart);
    const rows: number[] = [];
    for (let i = 0; i < count; i += 1) rows.push(visibleStart + i + 1);
    return rows.join('\n');
  }, [visibleStart, visibleEnd]);

  const updateScrollMetrics = useCallback(
    (el: HTMLTextAreaElement) => {
      if (gutterRef.current) {
        gutterRef.current.scrollTop = el.scrollTop;
      }
      syncGutterWindow(el.scrollTop, lines);
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const ratio = maxScroll > 40 ? Math.max(0, Math.min(1, el.scrollTop / maxScroll)) : 0;
      if (progressFillRef.current) {
        progressFillRef.current.style.transform = `scaleX(${ratio.toFixed(4)})`;
      }
      if (progressTrackRef.current) {
        progressTrackRef.current.dataset.active = maxScroll > 40 && ratio > 0.004 ? 'true' : 'false';
      }
    },
    [lines, progressFillRef, progressTrackRef, syncGutterWindow],
  );

  if (loading && !doc) {
    return (
      <div
        className="library-inspect-shimmer"
        role="status"
        aria-label={lt('Loading file…', '正在加载文件…')}
      >
        {[52, 84, 68, 91, 44, 78, 63, 88, 56, 72].map((w, idx) => (
          <div key={idx} className="quicklook-shimmer-row">
            <span className="quicklook-shimmer-gutter" />
            <span className="quicklook-shimmer-bar" style={{ width: `${w}%` }} />
          </div>
        ))}
      </div>
    );
  }

  if (doc?.mimeType && doc?.data) {
    return (
      <div className="library-inspect-image-wrap">
        <div className="library-inspect-image-toolbar">
          <span className="library-inspect-image-meta">
            {imageDimensions
              ? `${imageDimensions.width} × ${imageDimensions.height} px · ${formatBytes(doc.bytes)}`
              : formatBytes(doc.bytes)}
          </span>
          <div className="library-inspect-image-controls">
            <button
              type="button"
              className="library-topbar-action"
              aria-label={lt('Zoom out', '缩小')}
              onClick={() => setImageZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
            >
              <ZoomOut size={13} />
            </button>
            <button
              type="button"
              className="library-topbar-action"
              title={lt('Reset zoom', '重置缩放')}
              onClick={() => setImageZoom(1)}
            >
              <span>{`${Math.round(imageZoom * 100)}%`}</span>
            </button>
            <button
              type="button"
              className="library-topbar-action"
              aria-label={lt('Zoom in', '放大')}
              onClick={() => setImageZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
            >
              <ZoomIn size={13} />
            </button>
            <button
              type="button"
              className="library-topbar-action"
              title={lt('Download', '下载')}
              aria-label={lt('Download', '下载')}
              onClick={() =>
                void downloadFile({
                  asset: target.assetRoot,
                  path: target.initialFile,
                })
              }
            >
              <Icon name="cloud-download" />
              <span>{lt('Download', '下载')}</span>
            </button>
          </div>
        </div>
        <div className="library-inspect-image-stage">
          <img
            className="file-preview-image"
            alt={target.initialFile}
            src={`data:${doc.mimeType};base64,${doc.data}`}
            style={
              imageZoom !== 1
                ? { transform: `scale(${imageZoom})`, transformOrigin: 'center center' }
                : undefined
            }
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth && img.naturalHeight) {
                setImageDimensions({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
          />
        </div>
      </div>
    );
  }

  if (doc?.binary) {
    return (
      <div className="file-empty library-empty-state">
        <span className="library-empty-icon" aria-hidden="true">
          <Icon name="file-binary" />
        </span>
        <strong>{target.title}</strong>
        <span>
          {uiText('Text preview is not available for this file.')} · {formatBytes(doc.bytes)}
        </span>
      </div>
    );
  }

  if (isMarkdown && markdownMode === 'preview') {
    return (
      <article className="library-inspect-md-preview" data-inspector-md-preview="true">
        {renderInspectorMarkdown(draft)}
      </article>
    );
  }

  return (
    <div className={`library-code-editor-surface${softWrap ? ' is-wrapped' : ''}`}>
      <div
        ref={gutterRef}
        className="library-code-gutter"
        aria-hidden="true"
        style={{ width: gutterWidth }}
        hidden={softWrap}
      >
        <div
          className="library-code-gutter-track"
          style={{ height: lines * LINE_HEIGHT_PX, position: 'relative' }}
        >
          <pre
            className="library-code-gutter-pre"
            style={{
              margin: 0,
              transform: `translate3d(0, ${visibleStart * LINE_HEIGHT_PX}px, 0)`,
              font: 'inherit',
              lineHeight: `${LINE_HEIGHT_PX}px`,
            }}
          >
            {gutterText}
          </pre>
        </div>
      </div>
      <textarea
        ref={textareaRef}
        className={`library-code-textarea${softWrap ? ' is-wrapped' : ''}`}
        readOnly={readOnly || loading || saving}
        aria-busy={loading || saving || undefined}
        aria-label={uiText('File content')}
        spellCheck={false}
        value={draft}
        onChange={(e) => onDraftEdit(e.target.value)}
        onScroll={(e) => updateScrollMetrics(e.currentTarget)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
            e.preventDefault();
            e.stopPropagation();
            onSaveShortcut();
            return;
          }
          if (
            e.key === 'Tab' &&
            !readOnly &&
            !loading &&
            !saving &&
            !e.shiftKey &&
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey
          ) {
            e.preventDefault();
            const el = e.currentTarget;
            const start = el.selectionStart ?? 0;
            const end = el.selectionEnd ?? start;
            const next = draft.slice(0, start) + '  ' + draft.slice(end);
            onDraftEdit(next);
            window.requestAnimationFrame(() => {
              if (textareaRef.current) {
                textareaRef.current.selectionStart = start + 2;
                textareaRef.current.selectionEnd = start + 2;
              }
            });
          }
        }}
      />
    </div>
  );
}
