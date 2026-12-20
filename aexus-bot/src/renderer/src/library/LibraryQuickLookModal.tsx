import '../styles/library-modals.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AssetNode } from '../../../shared/asset-schema';
import { emitAmbientFeedback } from '../chat/ambientFeedback';
import { Icon } from '../components/Icon';
import { translate as uiText, useI18n } from '../i18n';
import { activeDialog, useDialogFocus } from '../office/useDialogFocus';
import { peekFilePreview } from './LibraryFileThumbnail';
import { rememberInspectorPrefill } from './libraryCache';
import {
  AUDIO_EXT_RE,
  LibraryQuickLookFooter,
  LibraryQuickLookStageBody,
  loadQuickLookPreview,
  MARKDOWN_EXT_RE,
  peekQuickLookPreview,
  PHOTO_EXT_RE,
  TEXT_EXT_RE,
  VIDEO_EXT_RE,
  type PreviewState,
} from './LibraryQuickLookSidebar';
import { resolveScopedRoot, useHostRuntime, usePortalContainer } from '../runtime/hostContext';
import {
  formatBytes,
  formatRelativeTime,
  isLibrarySurfaceActive,
} from './libraryText';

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
  const host = useHostRuntime();
  const portalContainer = usePortalContainer();
  const entry = files[index];
  const [preview, setPreview] = useState<PreviewState>({ kind: 'loading' });
  const [copiedContent, setCopiedContent] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [imageZoom, setImageZoom] = useState<'fit' | 'actual'>('fit');
  const closingRef = useRef(false);
  const skipFocusRestoreRef = useRef(false);
  const latestEntryIdRef = useRef<string | null>(entry?.id ?? null);
  latestEntryIdRef.current = entry?.id ?? null;

  useDialogFocus('.quicklook-dialog', Boolean(entry), () => {
    if (skipFocusRestoreRef.current || !latestEntryIdRef.current) return null;
    const scopedRoot = resolveScopedRoot(host.rootElement);
    return scopedRoot.querySelector<HTMLElement>(
      `.library-content [data-nav-id="${CSS.escape(latestEntryIdRef.current)}"]`,
    );
  });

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

  const handleImageDimensions = useCallback((dimensions: string) => {
    setPreview((cur) => (cur.kind === 'image' ? { ...cur, dimensions } : cur));
  }, []);

  const isPhotoEntry = entry ? PHOTO_EXT_RE.test(entry.name) || entry.kind === 'image' : false;
  const isMarkdownEntry = entry ? MARKDOWN_EXT_RE.test(entry.name) : false;
  const isTextEntry = entry
    ? TEXT_EXT_RE.test(entry.name) || entry.kind === 'code' || entry.kind === 'text'
    : false;

  useEffect(() => {
    setCopiedContent(false);
    setCopiedPath(false);
    setImageZoom('fit');
    if (!entry) return;
    let alive = true;
    const cached = peekQuickLookPreview(entry);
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
      if (
        neighbor.storage === 'remote' ||
        neighbor.host?.kind === 'remote' ||
        neighbor.id.startsWith('host:')
      ) {
        return;
      }
      if (AUDIO_EXT_RE.test(neighbor.name) || VIDEO_EXT_RE.test(neighbor.name)) return;
      void loadQuickLookPreview(neighbor);
    };
    prefetchNeighbor(files[index + 1]);
    prefetchNeighbor(files[index - 1]);
    return () => {
      alive = false;
    };
  }, [entry, files, index, isMarkdownEntry, isTextEntry]);

  const openEntryFull = useCallback(() => {
    if (!entry) return;
    if (
      preview.kind === 'text' &&
      !preview.truncated &&
      entry.location?.asset &&
      entry.location?.path
    ) {
      rememberInspectorPrefill(entry.location.asset, entry.location.path, preview.content);
    }
    skipFocusRestoreRef.current = true;
    onOpenFull(entry);
  }, [entry, onOpenFull, preview]);

  useEffect(() => {
    if (!entry) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!host.visible || !isLibrarySurfaceActive() || event.isComposing || event.keyCode === 229) return;
      const scopedRoot = resolveScopedRoot(host.rootElement);
      const dialog =
        scopedRoot.querySelector<HTMLElement>('.quicklook-dialog') ??
        portalContainer?.querySelector<HTMLElement>('.quicklook-dialog') ??
        null;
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
  }, [entry, goPrev, goNext, host.rootElement, host.visible, openEntryFull, portalContainer, preview.kind, requestClose, toggleImageZoom]);

  if (!entry) return null;

  const fullPath = entry.location?.path || entry.name;
  const copyContent = async () => {
    if (preview.kind !== 'text') return;
    try {
      await navigator.clipboard.writeText(preview.content);
      setCopiedContent(true);
      emitAmbientFeedback({
        icon: 'check',
        tone: 'success',
        label: uiText('Copied to clipboard'),
        detail: entry.name,
      });
      setTimeout(() => setCopiedContent(false), 1800);
    } catch {}
  };
  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(fullPath);
      setCopiedPath(true);
      emitAmbientFeedback({
        icon: 'check',
        tone: 'success',
        label: uiText('Copied path'),
        detail: entry.name,
      });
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

        <LibraryQuickLookStageBody
          entry={entry}
          preview={preview}
          isPhotoEntry={isPhotoEntry}
          isMarkdownEntry={isMarkdownEntry}
          isTextEntry={isTextEntry}
          imageZoom={imageZoom}
          fullPath={fullPath}
          onToggleImageZoom={toggleImageZoom}
          onImageDimensions={handleImageDimensions}
        />

        <LibraryQuickLookFooter
          entry={entry}
          fileCount={files.length}
          previewKind={preview.kind}
          copiedContent={copiedContent}
          copiedPath={copiedPath}
          onOpenFull={openEntryFull}
          onCopyContent={() => void copyContent()}
          onCopyPath={() => void copyPath()}
        />
      </section>
    </div>,
    portalContainer,
  );
}
