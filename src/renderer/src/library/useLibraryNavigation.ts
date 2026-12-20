import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { HubNavigationIntent } from '../../../shared/hub-entity';
import type { LibrarySearchItem } from '../../../shared/library-api';
import type { ViewState } from '../../../shared/view';
import {
  consumeHubRouteTarget,
  recordHubHistoryLocation,
  registerHubContextActions,
  useHubRouteTarget,
} from '../navigation/hubActivityStore';
import { activeDialog } from '../office/useDialogFocus';
import type { LibraryListTableHandle } from './LibraryListTable';
import type { LibraryShelfGridHandle } from './LibraryShelfGrid';
import type { ActiveLibraryCategoryId } from './LibrarySidebar';
import { lt } from './libraryText';
import type { LibraryViewMode } from './libraryTypes';
import type { Action, Crumb, DocumentViewTarget, InspectTarget } from './libraryViewModel';
import {
  consumePendingLibraryFolderJump,
  consumePendingLibraryNavigationIntent,
  consumePendingLibrarySearchHit,
  HUB_NAVIGATION_INTENT_EVENT,
  LIBRARY_OPEN_FOLDER_EVENT,
  LIBRARY_OPEN_HIT_EVENT,
  type LibraryFolderJumpDetail,
} from './openChannelInLibrary';
import { openAssetNodeTarget, openSearchHitTarget, type OpenTargetDeps } from './resolveOpenTarget';

function safeDecodeAssetRelPath(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

export function consumePendingTargetFolder(): { folderId: string; label?: string } | null {
  const pendingIntent = consumePendingLibraryNavigationIntent();
  if (pendingIntent?.entityRef.kind === 'library') {
    const ref = pendingIntent.entityRef;
    const folderId =
      ref.folderId ||
      (ref.hostId
        ? `host:${ref.hostId}`
        : ref.section === 'saved-clips'
          ? 'saved-clips'
          : ref.section === 'hosts'
            ? 'hosts'
            : ref.section === 'overview'
              ? 'root'
              : undefined);
    if (folderId) {
      return { folderId, label: ref.title };
    }
  }
  return consumePendingLibraryFolderJump();
}

export function useLibraryNavigation({
  active,
  view,
  act,
  viewMode,
  navigationIntent,
  setActiveCategoryId,
  documentTarget,
  setDocumentTarget,
  inspectTarget,
  setInspectTarget,
  searchQuery,
  setSearchQuery,
  resetSearchResult,
  searchInputRef,
  setSelectedId,
  modalOpenRef,
  openDepsRef,
  openingAssetRef,
}: {
  active: boolean;
  view: ViewState;
  act: Action;
  viewMode: LibraryViewMode;
  navigationIntent: HubNavigationIntent | null;
  setActiveCategoryId: Dispatch<SetStateAction<ActiveLibraryCategoryId>>;
  documentTarget: DocumentViewTarget | null;
  setDocumentTarget: Dispatch<SetStateAction<DocumentViewTarget | null>>;
  inspectTarget: InspectTarget | null;
  setInspectTarget: Dispatch<SetStateAction<InspectTarget | null>>;
  searchQuery: string;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  resetSearchResult: () => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  setSelectedId: Dispatch<SetStateAction<string | null>>;
  modalOpenRef: MutableRefObject<boolean>;
  openDepsRef: MutableRefObject<OpenTargetDeps>;
  openingAssetRef: MutableRefObject<string | null>;
}) {
  const isLibraryViewTarget =
    view.kind === 'library' || (view.kind === 'settings' && view.settings === 'library');
  const initialPendingTarget = useRef<{ folderId: string; label?: string } | null>(null);
  if (initialPendingTarget.current === null && active) {
    initialPendingTarget.current = consumePendingTargetFolder();
  }
  const initialFolder = initialPendingTarget.current?.folderId
    ? initialPendingTarget.current.folderId
    : isLibraryViewTarget && view.libraryHostId
      ? `host:${view.libraryHostId}`
      : isLibraryViewTarget && view.librarySection === 'hosts'
        ? 'hosts'
        : 'root';
  const initialFolderLabel =
    initialPendingTarget.current?.label ||
    (initialFolder === 'hosts' ? lt('Cloud Hosts', '云主机') : initialFolder);
  const [history, setHistory] = useState<{ stack: Crumb[][]; index: number }>(() => ({
    stack: [
      initialFolder === 'root'
        ? [{ id: 'root', label: lt('All Spaces', '全部空间') }]
        : [
            { id: 'root', label: lt('All Spaces', '全部空间') },
            { id: initialFolder, label: initialFolderLabel },
          ],
    ],
    index: 0,
  }));

  const currentTrail = history.stack[history.index] ?? [{ id: 'root', label: lt('All Spaces', '全部空间') }];
  const currentCrumb = currentTrail[currentTrail.length - 1] ?? { id: 'root', label: lt('All Spaces', '全部空间') };
  const currentFolderId = currentCrumb.id;
  const isRootCategory = currentFolderId === 'root' || currentFolderId === 'hosts';

  const shelfScrollRef = useRef<HTMLDivElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const shelfGridRef = useRef<LibraryShelfGridHandle>(null);
  const listTableRef = useRef<LibraryListTableHandle>(null);
  const shelfScrollMapRef = useRef<Map<string, number>>(new Map());
  const pendingScrollRestoreRef = useRef<'reset' | 'restore'>('reset');
  const lastFolderNavAtRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;

  const saveCurrentShelfScroll = useCallback(() => {
    const el =
      viewMode === 'list' ? listScrollRef.current : shelfScrollRef.current;
    if (el && !documentTarget && !inspectTarget && !searchQuery.trim()) {
      shelfScrollMapRef.current.set(currentFolderId, el.scrollTop);
    }
  }, [currentFolderId, documentTarget, inspectTarget, isRootCategory, searchQuery, viewMode]);

  useEffect(() => {
    if (!active || documentTarget || inspectTarget || searchQuery.trim()) return;
    const el =
      viewMode === 'list' ? listScrollRef.current : shelfScrollRef.current;
    if (!el) return;
    const onScroll = () => {
      if (activeRef.current) {
        shelfScrollMapRef.current.set(currentFolderId, el.scrollTop);
      }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [active, currentFolderId, documentTarget, inspectTarget, isRootCategory, searchQuery, viewMode]);

  const wasActiveRef = useRef(active);
  useEffect(() => {
    const justActivated = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!active || documentTarget || inspectTarget || searchQuery.trim()) return;
    const mode = justActivated ? 'restore' : pendingScrollRestoreRef.current;
    const targetTop = mode === 'restore' ? (shelfScrollMapRef.current.get(currentFolderId) ?? 0) : 0;
    const raf = requestAnimationFrame(() => {
      const el =
        viewMode === 'list' ? listScrollRef.current : shelfScrollRef.current;
      if (el) el.scrollTop = targetTop;
    });
    return () => cancelAnimationFrame(raf);
  }, [active, currentFolderId, documentTarget, inspectTarget, isRootCategory, searchQuery, viewMode]);

  const pushTrail = useCallback(
    (nextTrail: Crumb[]) => {
      saveCurrentShelfScroll();
      pendingScrollRestoreRef.current = 'reset';
      lastFolderNavAtRef.current = performance.now();
      setDocumentTarget(null);
      setInspectTarget(null);
      setSearchQuery('');
      resetSearchResult();
      setSelectedId(null);
      setHistory((prev) => {
        const current = prev.stack[prev.index];
        if (current && current[current.length - 1]?.id === nextTrail[nextTrail.length - 1]?.id) {
          return prev;
        }
        const sliced = prev.stack.slice(0, prev.index + 1);
        return { stack: [...sliced, nextTrail], index: sliced.length };
      });
    },
    [resetSearchResult, saveCurrentShelfScroll, setDocumentTarget, setInspectTarget, setSearchQuery, setSelectedId],
  );

  const navigateToFolder = useCallback(
    (folderId: string, label: string, parentTrail?: Crumb[]) => {
      if (folderId === 'root') {
        pushTrail([{ id: 'root', label: lt('All Spaces', '全部空间') }]);
        return;
      }
      const base = parentTrail ?? [{ id: 'root', label: lt('All Spaces', '全部空间') }];
      const existingIdx = base.findIndex((c) => c.id === folderId);
      const nextTrail =
        existingIdx >= 0 ? base.slice(0, existingIdx + 1) : [...base, { id: folderId, label }];
      pushTrail(nextTrail);
    },
    [pushTrail],
  );

  useEffect(() => {
    if (!active || documentTarget || inspectTarget) return;
    recordHubHistoryLocation({
      kind: 'library',
      section:
        currentFolderId === 'saved-clips'
          ? 'saved-clips'
          : currentFolderId === 'hosts'
            ? 'hosts'
            : 'files',
      folderId: currentFolderId,
      title: currentCrumb.label,
    });
    return registerHubContextActions('library-shelf', [
      {
        id: 'library-shelf:saved-clips',
        title: lt('Open Saved Clips from Bots & Channels', '打开 Bots/频道已收藏情报'),
        subtitle: lt('Library · Saved Clips', '资源库 · 已收藏情报'),
        keywords: 'saved clips bookmark 收藏 情报',
        icon: 'bookmark',
        run: () => navigateToFolder('saved-clips', lt('Saved Clips', '已收藏情报')),
      },
      {
        id: 'library-shelf:cloud-hosts',
        title: lt('Browse Cloud Hosts', '浏览云主机'),
        subtitle: lt('Library · Cloud Hosts', '资源库 · 云主机'),
        keywords: 'cloud hosts ssh sftp 云主机',
        icon: 'server-environment',
        run: () => navigateToFolder('hosts', lt('Cloud Hosts', '云主机')),
      },
    ]);
  }, [active, currentCrumb.label, currentFolderId, documentTarget, inspectTarget, navigateToFolder]);

  const lastHandledIntentIdRef = useRef<number>(0);
  const applyNavigationIntent = useCallback(
    (intent: HubNavigationIntent | null | undefined) => {
      if (!intent || intent.domain !== 'library') return;
      if (intent.intentId && intent.intentId <= lastHandledIntentIdRef.current) return;
      lastHandledIntentIdRef.current = intent.intentId;
      const ref = intent.entityRef;
      if (ref.kind === 'library') {
        const rawAssetPath = ref.filePath ?? ref.assetPath;
        if (rawAssetPath && rawAssetPath.includes('|')) {
          const pipeIdx = rawAssetPath.indexOf('|');
          const assetRoot = rawAssetPath.slice(0, pipeIdx);
          const relDecoded = safeDecodeAssetRelPath(rawAssetPath.slice(pipeIdx + 1));
          const parts = relDecoded.split('/').filter(Boolean);
          const fileName = parts.pop() || relDecoded;
          const parentTrail: Crumb[] = [
            { id: 'root', label: lt('All Spaces', '全部空间') },
            { id: assetRoot, label: assetRoot },
          ];
          let relAcc = '';
          for (const segment of parts) {
            relAcc = relAcc ? `${relAcc}/${segment}` : segment;
            parentTrail.push({
              id: `${assetRoot}|${encodeURIComponent(relAcc)}`,
              label: segment,
            });
          }
          if (assetRoot.startsWith('channel:')) setActiveCategoryId('channels');
          else if (assetRoot.startsWith('group:')) setActiveCategoryId('groups');
          else if (assetRoot.startsWith('employee:')) setActiveCategoryId('workspaces');
          else if (assetRoot.startsWith('host:')) setActiveCategoryId('hosts');
          setSearchQuery('');
          resetSearchResult();
          setHistory((prev) => {
            const current = prev.stack[prev.index];
            const nextLeaf = parentTrail[parentTrail.length - 1]?.id;
            if (current && current[current.length - 1]?.id === nextLeaf) return prev;
            const sliced = prev.stack.slice(0, prev.index + 1);
            return { stack: [...sliced, parentTrail], index: sliced.length };
          });
          void openAssetNodeTarget(
            {
              id: rawAssetPath,
              name: fileName,
              directory: false,
              locked: false,
              location: { asset: assetRoot, path: relDecoded },
            },
            openDepsRef.current,
          );
          return;
        }
        setDocumentTarget(null);
        setInspectTarget(null);
        if (ref.query !== undefined) setSearchQuery(ref.query);
        const folderId =
          ref.folderId ||
          (ref.hostId
            ? `host:${ref.hostId}`
            : ref.section === 'saved-clips'
              ? 'saved-clips'
              : ref.section === 'hosts'
                ? 'hosts'
                : ref.section === 'overview'
                  ? 'root'
                  : undefined);
        if (folderId) {
          if (folderId.startsWith('channel:')) setActiveCategoryId('channels');
          else if (folderId.startsWith('group:')) setActiveCategoryId('groups');
          navigateToFolder(folderId, ref.title || folderId);
        }
      }
    },
    [navigateToFolder, openDepsRef, resetSearchResult, setActiveCategoryId, setDocumentTarget, setInspectTarget, setSearchQuery],
  );

  const navigateToFolderRef = useRef(navigateToFolder);
  navigateToFolderRef.current = navigateToFolder;
  const applyNavigationIntentRef = useRef(applyNavigationIntent);
  applyNavigationIntentRef.current = applyNavigationIntent;

  const deepLinkKey = isLibraryViewTarget
    ? `${view.revision}|${view.settings ?? ''}|${view.librarySection ?? ''}|${view.libraryHostId ?? ''}|${view.libraryQuery ?? ''}|${view.libraryDocument?.assetId ?? ''}|${view.libraryDocument?.path ?? ''}`
    : '';
  const lastAppliedDeepLinkKeyRef = useRef<string>(active && isLibraryViewTarget ? deepLinkKey : '');
  const suppressTrailingSectionRef = useRef<{
    section: string;
    hostId?: string;
    query?: string;
    at: number;
  } | null>(null);
  const hasMountedRef = useRef(false);
  const viewStateRef = useRef(view);
  viewStateRef.current = view;
  const isLibraryViewTargetRef = useRef(isLibraryViewTarget);
  isLibraryViewTargetRef.current = isLibraryViewTarget;

  const armSuppressTrailingViewChange = useCallback(
    (section: string, hostId?: string, query?: string) => {
      suppressTrailingSectionRef.current = { section, hostId, query, at: performance.now() };
    },
    [],
  );

  useEffect(() => {
    if (active && navigationIntent) {
      applyNavigationIntentRef.current(navigationIntent);
    }
  }, [active, navigationIntent]);

  useEffect(() => {
    if (!active) return;
    const pendingHit = consumePendingLibrarySearchHit();
    if (pendingHit) {
      if (isLibraryViewTarget) lastAppliedDeepLinkKeyRef.current = deepLinkKey;
      void openSearchHitTarget(pendingHit, openDepsRef.current);
      return;
    }
    const pendingIntent = consumePendingLibraryNavigationIntent();
    if (pendingIntent) {
      if (isLibraryViewTarget) lastAppliedDeepLinkKeyRef.current = deepLinkKey;
      applyNavigationIntentRef.current(pendingIntent);
      return;
    }
    const pendingFolder = consumePendingTargetFolder();
    if (pendingFolder) {
      if (isLibraryViewTarget) lastAppliedDeepLinkKeyRef.current = deepLinkKey;
      setDocumentTarget(null);
      setInspectTarget(null);
      if (pendingFolder.folderId.startsWith('channel:')) setActiveCategoryId('channels');
      else if (pendingFolder.folderId.startsWith('group:')) setActiveCategoryId('groups');
      navigateToFolderRef.current(pendingFolder.folderId, pendingFolder.label || pendingFolder.folderId);
      return;
    }
    if (!isLibraryViewTarget || !deepLinkKey || deepLinkKey === lastAppliedDeepLinkKeyRef.current) return;
    lastAppliedDeepLinkKeyRef.current = deepLinkKey;
    if (view.libraryDocument) {
      setInspectTarget(null);
      setDocumentTarget(view.libraryDocument);
      setSearchQuery('');
      resetSearchResult();
      return;
    }
    const suppressed = suppressTrailingSectionRef.current;
    if (
      suppressed &&
      performance.now() - suppressed.at < 500 &&
      view.librarySection === suppressed.section &&
      (view.libraryHostId ?? undefined) === suppressed.hostId &&
      (view.libraryQuery ?? undefined) === suppressed.query
    ) {
      suppressTrailingSectionRef.current = null;
      return;
    }
    suppressTrailingSectionRef.current = null;

    if (view.libraryHostId) {
      setDocumentTarget(null);
      setInspectTarget(null);
      navigateToFolderRef.current(`host:${view.libraryHostId}`, view.libraryHostId);
    } else if (view.librarySection === 'hosts') {
      setDocumentTarget(null);
      setInspectTarget(null);
      navigateToFolderRef.current('hosts', lt('Cloud Hosts', '云主机'));
    } else if (view.librarySection === 'overview' || view.librarySection === 'files') {
      setDocumentTarget(null);
      setInspectTarget(null);
      navigateToFolderRef.current('root', lt('All Spaces', '全部空间'));
    }
    if (view.libraryQuery !== undefined) {
      setSearchQuery(view.libraryQuery);
    } else if (view.librarySection === 'search') {
      setDocumentTarget(null);
      setInspectTarget(null);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    } else {
      setSearchQuery('');
      resetSearchResult();
    }
  }, [
    active,
    deepLinkKey,
    isLibraryViewTarget,
    openDepsRef,
    resetSearchResult,
    searchInputRef,
    setActiveCategoryId,
    setDocumentTarget,
    setInspectTarget,
    setSearchQuery,
    view.librarySection,
    view.libraryHostId,
    view.libraryQuery,
    view.libraryDocument,
  ]);

  useEffect(() => {
    const onOpenFolder = (event: Event) => {
      const detail = (event as CustomEvent<LibraryFolderJumpDetail>).detail;
      if (!detail?.folderId) return;
      if (activeRef.current) {
        consumePendingTargetFolder();
        armSuppressTrailingViewChange('files');
      }
      if (detail.folderId.startsWith('channel:')) setActiveCategoryId('channels');
      else if (detail.folderId.startsWith('group:')) setActiveCategoryId('groups');
      navigateToFolderRef.current(detail.folderId, detail.label || detail.folderId);
    };
    const onHubNavigationIntent = (event: Event) => {
      const intent = (event as CustomEvent<HubNavigationIntent | undefined>).detail;
      if (intent) {
        if (activeRef.current && intent.domain === 'library' && intent.entityRef.kind === 'library') {
          const ref = intent.entityRef;
          const sec =
            ref.section === 'hosts'
              ? 'hosts'
              : ref.section === 'search' || ref.query
                ? 'search'
                : ref.section === 'overview'
                  ? 'overview'
                  : 'files';
          armSuppressTrailingViewChange(sec, ref.hostId, ref.query);
        }
        applyNavigationIntentRef.current(intent);
      }
    };
    const onOpenHit = (event: Event) => {
      if (!activeRef.current) return;
      const hit = (event as CustomEvent<LibrarySearchItem>).detail;
      if (!hit) return;
      consumePendingLibrarySearchHit();
      armSuppressTrailingViewChange(hit.domain === 'hosts' ? 'hosts' : 'files');
      void openSearchHitTarget(hit, openDepsRef.current);
    };
    window.addEventListener(LIBRARY_OPEN_FOLDER_EVENT, onOpenFolder);
    window.addEventListener(HUB_NAVIGATION_INTENT_EVENT, onHubNavigationIntent);
    window.addEventListener(LIBRARY_OPEN_HIT_EVENT, onOpenHit);
    return () => {
      window.removeEventListener(LIBRARY_OPEN_FOLDER_EVENT, onOpenFolder);
      window.removeEventListener(HUB_NAVIGATION_INTENT_EVENT, onHubNavigationIntent);
      window.removeEventListener(LIBRARY_OPEN_HIT_EVENT, onOpenHit);
    };
  }, [armSuppressTrailingViewChange, openDepsRef, setActiveCategoryId]);

  const pendingLibraryRouteIntent = useHubRouteTarget('library');
  useEffect(() => {
    if (!active || !pendingLibraryRouteIntent) return;
    consumeHubRouteTarget('library', pendingLibraryRouteIntent.intentId);
    if (
      pendingLibraryRouteIntent.domain === 'library' &&
      pendingLibraryRouteIntent.entityRef.kind === 'library'
    ) {
      const ref = pendingLibraryRouteIntent.entityRef;
      const sec =
        ref.section === 'hosts'
          ? 'hosts'
          : ref.section === 'search' || ref.query
            ? 'search'
            : ref.section === 'overview'
              ? 'overview'
              : 'files';
      const currentView = viewStateRef.current;
      const alreadyAtTargetView =
        isLibraryViewTargetRef.current &&
        currentView.librarySection === sec &&
        (currentView.libraryHostId ?? undefined) === ref.hostId &&
        (currentView.libraryQuery ?? undefined) === ref.query;
      if (hasMountedRef.current || !alreadyAtTargetView) {
        armSuppressTrailingViewChange(sec, ref.hostId, ref.query);
      }
    }
    applyNavigationIntentRef.current(pendingLibraryRouteIntent);
  }, [active, pendingLibraryRouteIntent, armSuppressTrailingViewChange]);

  useEffect(() => {
    hasMountedRef.current = true;
    return () => {
      hasMountedRef.current = false;
    };
  }, []);

  const drillIntoSubfolder = useCallback(
    (folderId: string, label: string) => navigateToFolder(folderId, label, currentTrail),
    [currentTrail, navigateToFolder],
  );

  const canGoBack = Boolean(documentTarget || inspectTarget || history.index > 0 || currentTrail.length > 1);
  const canGoForward = !documentTarget && !inspectTarget && history.index < history.stack.length - 1;
  const activeViewerBackRef = useRef<(() => void) | null>(null);
  const registerViewerBack = useCallback((handler: (() => void) | null) => {
    activeViewerBackRef.current = handler;
  }, []);

  const closeViewerToShelf = useCallback(() => {
    openingAssetRef.current = null;
    pendingScrollRestoreRef.current = 'restore';
    if (view.libraryDocument && documentTarget?.assetId === view.libraryDocument.assetId) void act('view.close');
    setDocumentTarget(null);
    setInspectTarget(null);
  }, [act, documentTarget?.assetId, openingAssetRef, setDocumentTarget, setInspectTarget, view.libraryDocument]);

  const selectTrailFromViewer = useCallback(
    (trailIndex: number) => {
      openingAssetRef.current = null;
      const nextTrail = currentTrail.slice(0, trailIndex + 1);
      if (nextTrail.length === 0 || nextTrail.length >= currentTrail.length) {
        closeViewerToShelf();
        return;
      }
      pushTrail(nextTrail);
    },
    [closeViewerToShelf, currentTrail, openingAssetRef, pushTrail],
  );

  const goBack = useCallback(() => {
    openingAssetRef.current = null;
    setSearchQuery('');
    resetSearchResult();
    if (documentTarget || inspectTarget) {
      closeViewerToShelf();
      return;
    }
    saveCurrentShelfScroll();
    pendingScrollRestoreRef.current = 'restore';
    if (history.index > 0) {
      setHistory((prev) =>
        prev.index > 0 ? { ...prev, index: Math.max(0, prev.index - 1) } : prev,
      );
      setSelectedId(null);
      return;
    }
    if (currentTrail.length > 1) {
      const parentTrail = currentTrail.slice(0, -1);
      setHistory((prev) => ({ stack: [parentTrail, ...prev.stack], index: 0 }));
      setSelectedId(null);
    }
  }, [closeViewerToShelf, currentTrail, documentTarget, history.index, inspectTarget, openingAssetRef, resetSearchResult, saveCurrentShelfScroll, setSearchQuery, setSelectedId]);

  const goForward = useCallback(() => {
    setSearchQuery('');
    resetSearchResult();
    if (history.index < history.stack.length - 1) {
      saveCurrentShelfScroll();
      pendingScrollRestoreRef.current = 'restore';
      setHistory((prev) =>
        prev.index < prev.stack.length - 1
          ? { ...prev, index: Math.min(prev.stack.length - 1, prev.index + 1) }
          : prev,
      );
      setSelectedId(null);
    }
  }, [history.index, history.stack.length, resetSearchResult, saveCurrentShelfScroll, setSearchQuery, setSelectedId]);

  const libraryHistoryNavRef = useRef({
    canGoBack,
    canGoForward,
    hasViewer: Boolean(documentTarget || inspectTarget),
    goBack,
    goForward,
  });
  libraryHistoryNavRef.current = {
    canGoBack,
    canGoForward,
    hasViewer: Boolean(documentTarget || inspectTarget),
    goBack,
    goForward,
  };

  useEffect(() => {
    const hasViewer = Boolean(documentTarget || inspectTarget);
    window.dispatchEvent(
      new CustomEvent('library:nav-state', {
        detail: {
          canBack: active && (canGoBack || hasViewer),
          canForward: active && canGoForward,
        },
      }),
    );
  }, [active, canGoBack, canGoForward, documentTarget, inspectTarget]);

  useEffect(
    () => () => {
      window.dispatchEvent(
        new CustomEvent('library:nav-state', {
          detail: { canBack: false, canForward: false },
        }),
      );
    },
    [],
  );

  useEffect(() => {
    const onShellHistoryHotkey = (event: Event) => {
      const blocker = activeDialog();
      if (
        !activeRef.current ||
        modalOpenRef.current ||
        (blocker && !blocker.classList.contains('view-preferences-panel'))
      ) {
        return;
      }
      const delta = (event as CustomEvent<{ delta?: number }>).detail?.delta;
      const nav = libraryHistoryNavRef.current;
      if (delta === -1 && (nav.hasViewer || nav.canGoBack)) {
        event.preventDefault();
        if (nav.hasViewer) {
          if (activeViewerBackRef.current) activeViewerBackRef.current();
          else nav.goBack();
        } else {
          nav.goBack();
        }
      } else if (delta === 1 && nav.canGoForward) {
        event.preventDefault();
        nav.goForward();
      }
    };
    window.addEventListener('shell:history-hotkey', onShellHistoryHotkey);
    return () => window.removeEventListener('shell:history-hotkey', onShellHistoryHotkey);
  }, [modalOpenRef]);

  return {
    isLibraryViewTarget,
    currentTrail,
    currentCrumb,
    currentFolderId,
    isRootCategory,
    shelfScrollRef,
    listScrollRef,
    shelfGridRef,
    listTableRef,
    lastFolderNavAtRef,
    pushTrail,
    navigateToFolder,
    drillIntoSubfolder,
    canGoBack,
    canGoForward,
    registerViewerBack,
    closeViewerToShelf,
    selectTrailFromViewer,
    goBack,
    goForward,
  };
}
