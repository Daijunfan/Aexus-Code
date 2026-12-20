import '../styles/library-modals.css';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { emitAmbientFeedback } from '../chat/ambientFeedback';
import { Icon } from '../components/Icon';
import { translate as uiText } from '../i18n';
import { activeDialog } from '../office/useDialogFocus';
import { onPluginFlush } from '../plugins';
import { resolveScopedRoot, useHostRuntime } from '../runtime/hostContext';
import { consumeInspectorPrefill } from './libraryCache';
import {
  countTextLines,
  countTextWords,
  fileExtensionBadge,
  IMAGE_FILE_RE,
  LARGE_TEXT_THRESHOLD,
  LibraryFileInspectorHeader,
  LibraryFilePreviewBody,
  MARKDOWN_FILE_RE,
  type LoadedFile,
} from './LibraryFilePreviewBody';
import { isLibrarySurfaceActive, lt, useI18n } from './libraryText';
import type { InspectTarget } from './libraryViewModel';

export function LibraryFileInspector({
  target,
  sidebarCollapsed = false,
  onToggleSidebar,
  parentTrail,
  onSelectParentTrail,
  registerBackHandler,
  onBack,
  onSaved,
}: {
  target: InspectTarget;
  active?: boolean;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  parentTrail?: Array<{ id: string; label: string }>;
  onSelectParentTrail?: (trailIndex: number) => void;
  registerBackHandler?: (handler: (() => void) | null) => void;
  onBack: () => void;
  onSaved?: () => void;
}) {
  useI18n();
  const host = useHostRuntime();
  const openInEditor = host.callbacks.onOpenFileInEditor;
  const [doc, setDoc] = useState<LoadedFile | null>(null);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [softWrap, setSoftWrap] = useState(false);
  const [markdownMode, setMarkdownMode] = useState<'preview' | 'source'>('preview');
  const shellRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const docRef = useRef<LoadedFile | null>(null);
  docRef.current = doc;
  const draftRef = useRef('');
  draftRef.current = draft;
  const targetTitleRef = useRef(target.title);
  targetTitleRef.current = target.title;
  const readSeqRef = useRef(0);
  const userEditedRef = useRef(false);
  const pendingSaveRef = useRef<{ key: string; promise: Promise<boolean> } | null>(null);
  const lastSaveErrorRef = useRef('');
  const progressTrackRef = useRef<HTMLDivElement | null>(null);
  const progressFillRef = useRef<HTMLSpanElement | null>(null);

  const isMacPlatform =
    typeof navigator !== 'undefined' &&
    /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
  const readOnly = Boolean(target.readOnly);
  const isImage = IMAGE_FILE_RE.test(target.initialFileName || target.initialFile);
  const isMarkdown = MARKDOWN_FILE_RE.test(target.initialFileName || target.initialFile);
  const dirty =
    !readOnly && Boolean(doc) && !doc?.binary && !doc?.data && draft !== (doc?.content ?? '');

  const lines = useMemo(() => countTextLines(draft), [draft]);
  const deferredDraft = useDeferredValue(draft);
  const [deferredWords, setDeferredWords] = useState<number>(0);

  useEffect(() => {
    if (deferredDraft.length <= LARGE_TEXT_THRESHOLD) return;
    const timer = window.setTimeout(() => {
      setDeferredWords(countTextWords(deferredDraft));
    }, 120);
    return () => window.clearTimeout(timer);
  }, [deferredDraft]);

  const words = useMemo(
    () =>
      deferredDraft.length <= LARGE_TEXT_THRESHOLD
        ? countTextWords(deferredDraft)
        : deferredWords,
    [deferredDraft, deferredWords],
  );

  const stats = useMemo(
    () => ({
      words,
      lines: countTextLines(deferredDraft),
      chars: deferredDraft.length,
    }),
    [words, deferredDraft],
  );

  const loadFile = useCallback(
    async (forceReset = false) => {
      const seq = ++readSeqRef.current;
      if (forceReset) userEditedRef.current = false;
      const prefilled =
        !forceReset && !isImage
          ? consumeInspectorPrefill(target.assetRoot, target.initialFile)
          : null;
      if (prefilled !== null) {
        const prefilledDoc: LoadedFile = {
          path: target.initialFile,
          content: prefilled,
          bytes: prefilled.length,
          binary: false,
        };
        docRef.current = prefilledDoc;
        draftRef.current = prefilled;
        setDoc(prefilledDoc);
        setDraft(prefilled);
        setLoading(false);
      } else {
        setLoading(true);
      }
      setError('');
      try {
        const res = await api.call<LoadedFile>('assets.file', {
          id: target.assetRoot,
          operation: isImage ? 'image' : 'read',
          path: target.initialFile,
        });
        if (seq !== readSeqRef.current || !mountedRef.current) return;
        const loaded: LoadedFile = {
          path: target.initialFile,
          content: typeof res?.content === 'string' ? res.content : '',
          hash: res?.hash,
          bytes: typeof res?.bytes === 'number' ? res.bytes : 0,
          binary: Boolean(res?.binary),
          mimeType: res?.mimeType,
          data: res?.data,
        };
        docRef.current = loaded;
        setDoc(loaded);
        if (forceReset || !userEditedRef.current) {
          draftRef.current = loaded.content ?? '';
          setDraft(loaded.content ?? '');
          if (progressFillRef.current) progressFillRef.current.style.transform = 'scaleX(0)';
          if (progressTrackRef.current) progressTrackRef.current.dataset.active = 'false';
        }
      } catch (cause) {
        if (seq === readSeqRef.current && prefilled === null && mountedRef.current) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (seq === readSeqRef.current && mountedRef.current) setLoading(false);
      }
    },
    [isImage, target.assetRoot, target.initialFile],
  );

  useEffect(() => {
    userEditedRef.current = false;
    void loadFile(false);
    return () => {
      readSeqRef.current += 1;
    };
  }, [loadFile]);

  const isCurrentlyDirty = useCallback(() => {
    const curDoc = docRef.current;
    return (
      !readOnly &&
      Boolean(curDoc) &&
      !curDoc?.binary &&
      !curDoc?.data &&
      draftRef.current !== (curDoc?.content ?? '')
    );
  }, [readOnly]);

  const saveFile = useCallback(
    async (opts?: { notifyIfClean?: boolean }): Promise<boolean> => {
      const initialDoc = docRef.current;
      const initialDraft = draftRef.current;
      if (readOnly || !initialDoc || initialDoc.binary || initialDoc.data) return true;
      const initialKey = `${initialDoc.path}:${initialDraft}`;
      if (pendingSaveRef.current) {
        if (pendingSaveRef.current.key === initialKey) return pendingSaveRef.current.promise;
        await pendingSaveRef.current.promise;
      }
      const snapshot = docRef.current;
      const nextContent = draftRef.current;
      if (readOnly || !snapshot || snapshot.binary || snapshot.data) return true;
      if (nextContent === (snapshot.content ?? '')) {
        if (opts?.notifyIfClean && mountedRef.current) {
          emitAmbientFeedback({
            icon: 'check',
            tone: 'success',
            label: uiText('All changes saved'),
            detail: targetTitleRef.current,
          });
        }
        return true;
      }
      const saveKey = `${snapshot.path}:${nextContent}`;
      if (mountedRef.current) {
        setSaving(true);
        setError('');
      }
      const work = (async () => {
        try {
          const writeRes = await api.call<{ hash?: string }>('assets.file', {
            id: target.assetRoot,
            operation: 'write',
            path: snapshot.path,
            content: nextContent,
            ...(snapshot.hash ? { hash: snapshot.hash } : {}),
          });
          const optimisticDoc: LoadedFile = {
            ...snapshot,
            content: nextContent,
            bytes: nextContent.length,
            hash: typeof writeRes?.hash === 'string' ? writeRes.hash : undefined,
          };
          docRef.current = optimisticDoc;
          if (mountedRef.current) {
            setDoc(optimisticDoc);
            emitAmbientFeedback({
              icon: 'check',
              tone: 'success',
              label: uiText('File saved'),
              detail: targetTitleRef.current,
            });
            onSaved?.();
          }
          if (!optimisticDoc.hash && mountedRef.current) {
            const seqAtSave = readSeqRef.current;
            void api
              .call<LoadedFile>('assets.file', {
                id: target.assetRoot,
                operation: 'read',
                path: snapshot.path,
              })
              .then((fresh) => {
                if (seqAtSave !== readSeqRef.current || !fresh?.hash) return;
                if (docRef.current && docRef.current.content === nextContent) {
                  docRef.current = {
                    ...docRef.current,
                    hash: fresh.hash,
                    bytes: fresh.bytes ?? docRef.current.bytes,
                  };
                }
                if (mountedRef.current) {
                  setDoc((cur) =>
                    cur && cur.content === nextContent
                      ? { ...cur, hash: fresh.hash, bytes: fresh.bytes ?? cur.bytes }
                      : cur,
                  );
                }
              })
              .catch(() => {});
          }
          lastSaveErrorRef.current = '';
          return true;
        } catch (cause) {
          const msg = cause instanceof Error ? cause.message : String(cause);
          lastSaveErrorRef.current = msg;
          if (mountedRef.current) setError(msg);
          emitAmbientFeedback({
            icon: 'warning',
            tone: 'error',
            role: 'alert',
            source: 'library',
            dedupeKey: `inspector-save-error:${target.assetRoot}:${snapshot.path}`,
            label: uiText('Failed to save file'),
            detail: `${targetTitleRef.current}: ${msg}`,
          });
          return false;
        } finally {
          if (mountedRef.current) setSaving(false);
        }
      })();
      pendingSaveRef.current = { key: saveKey, promise: work };
      try {
        return await work;
      } finally {
        if (pendingSaveRef.current?.promise === work) pendingSaveRef.current = null;
      }
    },
    [onSaved, readOnly, target.assetRoot],
  );

  const latestSaveRef = useRef(saveFile);
  latestSaveRef.current = saveFile;
  const latestDirtyCheckRef = useRef(isCurrentlyDirty);
  latestDirtyCheckRef.current = isCurrentlyDirty;

  useEffect(
    () =>
      onPluginFlush(async () => {
        if (!latestDirtyCheckRef.current()) return;
        const ok = await latestSaveRef.current();
        if (!ok) throw new Error(lastSaveErrorRef.current || uiText('Failed to save file'));
      }),
    [],
  );
  useEffect(
    () => () => {
      mountedRef.current = false;
      if (latestDirtyCheckRef.current()) {
        void latestSaveRef.current().catch((cause) => {
          const msg = cause instanceof Error ? cause.message : String(cause);
          emitAmbientFeedback({
            icon: 'warning',
            tone: 'error',
            role: 'alert',
            source: 'library',
            label: uiText('Failed to save file'),
            detail: `${targetTitleRef.current}: ${msg}`,
          });
        });
      }
    },
    [],
  );

  const handleBack = useCallback(async () => {
    if (isCurrentlyDirty()) {
      const ok = await saveFile();
      if (!ok) return;
    }
    onBack();
  }, [isCurrentlyDirty, onBack, saveFile]);

  const handleBackRef = useRef(handleBack);
  handleBackRef.current = handleBack;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isLibrarySurfaceActive(shellRef.current) || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (host.mode === 'embedded') {
        if (host.visible === false) return;
        const scopeRoot = host.rootElement ?? resolveScopedRoot(shellRef.current);
        const root = scopeRoot !== document.documentElement ? scopeRoot : shellRef.current ?? scopeRoot;
        const checkNode = (n: Node | null) =>
          Boolean(n && n !== document.body && n !== document.documentElement && (root.contains(n) || host.portalContainer?.contains(n)));
        const targetNode = event.target instanceof Node ? event.target : null;
        const inScope =
          checkNode(targetNode) ||
          ((!targetNode || targetNode === document.body || targetNode === document.documentElement) && checkNode(document.activeElement));
        if (!inScope) return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void latestSaveRef.current({ notifyIfClean: true });
        return;
      }
      if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        const topDialog = activeDialog();
        const scopeRoot = host.rootElement ?? resolveScopedRoot(shellRef.current);
        const topDialogInScope = !topDialog || host.mode !== 'embedded' || scopeRoot.contains(topDialog) || Boolean(host.portalContainer?.contains(topDialog));
        if (topDialog && topDialogInScope && !topDialog.classList.contains('view-preferences-panel') && (!shellRef.current || !topDialog.contains(shellRef.current))) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        void handleBackRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [host.mode, host.visible, host.rootElement, host.portalContainer]);

  const handleSelectParentTrail = useCallback(
    async (trailIndex: number) => {
      if (isCurrentlyDirty()) {
        const ok = await saveFile();
        if (!ok) return;
      }
      if (!parentTrail || trailIndex >= parentTrail.length - 1 || !onSelectParentTrail) {
        onBack();
        return;
      }
      onSelectParentTrail(trailIndex);
    },
    [isCurrentlyDirty, onBack, onSelectParentTrail, parentTrail, saveFile],
  );

  useEffect(() => {
    if (!registerBackHandler) return;
    registerBackHandler(() => {
      void handleBack();
    });
    return () => {
      registerBackHandler(null);
    };
  }, [handleBack, registerBackHandler]);

  const handleDraftEdit = useCallback((next: string) => {
    userEditedRef.current = true;
    draftRef.current = next;
    setDraft(next);
  }, []);

  const handleSaveShortcut = useCallback(() => {
    void saveFile({ notifyIfClean: true });
  }, [saveFile]);

  const extBadge = fileExtensionBadge(target.initialFileName || target.title);
  const canEditText = Boolean(doc && !doc.binary && !doc.data);
  const showReveal = !target.remote && api.mode !== 'web';
  const parentFolderLabel =
    parentTrail && parentTrail.length > 0
      ? parentTrail[parentTrail.length - 1]?.label || target.folderName || ''
      : target.folderName || '';

  return (
    <div ref={shellRef} className="library-inspect-shell">
      <LibraryFileInspectorHeader
        target={target}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={onToggleSidebar}
        parentTrail={parentTrail}
        parentFolderLabel={parentFolderLabel}
        extBadge={extBadge}
        canEditText={canEditText}
        readOnly={readOnly}
        saving={saving}
        loading={loading}
        dirty={dirty}
        stats={stats}
        isMarkdown={isMarkdown}
        markdownMode={markdownMode}
        softWrap={softWrap}
        isMacPlatform={isMacPlatform}
        showReveal={showReveal}
        progressTrackRef={progressTrackRef}
        progressFillRef={progressFillRef}
        onBack={() => void handleBack()}
        onSelectParentTrail={(idx) => void handleSelectParentTrail(idx)}
        onToggleMarkdownMode={() =>
          setMarkdownMode((cur) => (cur === 'preview' ? 'source' : 'preview'))
        }
        onToggleSoftWrap={() => setSoftWrap((cur) => !cur)}
        onReload={() => void loadFile(true)}
        onSave={() => void saveFile()}
      />

      <div className="library-inspect-workspace">
        <div className="file-workspace">
          {/* Hidden compatibility markers preserved for layout contract checks */}
          <div className="file-toolbar" aria-hidden="true" />
          {openInEditor && (
            <div className="library-inspect-editor-bar" style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', padding: '6px 14px', borderBottom: '1px solid var(--border-soft)', flex: 'none' }}>
              <button
                type="button"
                className="library-topbar-action"
                data-file-action="open-in-editor"
                title={lt('Open in Editor', '在编辑器中打开')}
                aria-label={lt('Open in Editor', '在编辑器中打开')}
                onClick={() => openInEditor({ path: target.initialFile })}
              >
                <Icon name="file-code" />
                <span>{lt('Open in Editor', '在编辑器中打开')}</span>
              </button>
            </div>
          )}
          {error && (
            <div className="workspace-error" role="alert">
              {error}
            </div>
          )}
          <div className="file-split">
            <div className="file-list" aria-hidden="true" />
            <div className="file-main-column">
              <div className="file-preview library-inspect-preview">
                <LibraryFilePreviewBody
                  target={target}
                  doc={doc}
                  draft={draft}
                  lines={lines}
                  loading={loading}
                  saving={saving}
                  readOnly={readOnly}
                  softWrap={softWrap}
                  isMarkdown={isMarkdown}
                  markdownMode={markdownMode}
                  progressTrackRef={progressTrackRef}
                  progressFillRef={progressFillRef}
                  onDraftEdit={handleDraftEdit}
                  onSaveShortcut={handleSaveShortcut}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
