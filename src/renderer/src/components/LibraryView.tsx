import '../styles/library-native.css';
import '../styles/settings-library-craft.css';
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessageWallpaper, wallpaperColors, wallpaperIsDark } from '../chat/MessageWallpaper';
import { assetTitle } from '../../../shared/asset-presentation';
import type { AssetNode, AssetTree } from '../../../shared/asset-schema';
import type { ChannelView } from '../../../shared/channels';
import { isBotChannel, type ChatGroupView } from '../../../shared/chat-groups';
import type { HubNavigationIntent } from '../../../shared/hub-entity';
import type { LibraryCategory, LibraryItemOrder } from '../../../shared/preferences';
import type {
  LibraryDomainSummary,
  LibraryFileHighlight,
  LibraryOverview as OverviewData,
  LibrarySearchDomain,
  LibrarySearchItem,
  LibrarySearchResponse,
} from '../../../shared/library-api';
import type { CloudHost } from '../../../shared/remote';
import { affectsMembers } from '../../../shared/store-changes';
import type { Store } from '../../../shared/types';
import type { ViewState } from '../../../shared/view';
import { api } from '../api';
import { emitAmbientFeedback } from '../chat/ambientFeedback';
import { askBotWithContext } from '../chat/askBotWithContext';
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../chat/telegramRipple';
import { interfaceLanguage } from '../i18n';
import { LibraryCategoryModal } from '../library/LibraryCategoryModal';
import { LibraryDropOverlay } from '../library/LibraryDropOverlay';
import type { LibraryListTableHandle } from '../library/LibraryListTable';
import { LibraryModals } from '../library/LibraryModals';
import { LibrarySearchResults, type LibrarySearchResultsHandle } from '../library/LibrarySearchResults';
import type { LibraryShelfGridHandle } from '../library/LibraryShelfGrid';
import { LibraryShelfStage, type SavedClipItem } from '../library/LibraryShelfStage';
import { LibrarySidebar, type ActiveLibraryCategoryId } from '../library/LibrarySidebar';
import { LibraryTopbar } from '../library/LibraryTopbar';
import {
  clearLibraryWorkspaceCaches,
  entriesShallowEqual,
  fetchLibraryCatalog,
  folderCacheKey,
  getLibraryCatalogInvalidationEpoch,
  invalidateLibraryAssetRoot,
  invalidateLibraryChannelFolders,
  invalidateLibraryFolderCache,
  invalidateLibraryHostFolders,
  loadLibraryPrefs,
  patchLibraryCatalogCache,
  peekLibraryCatalogCache,
  peekLibraryFolderCache,
  saveLibraryPrefs,
  setLibraryFolderCache,
} from '../library/libraryCache';
import {
  submitFolderDialogMutation,
  trashNodeMutation,
  uploadToCurrentFolderMutation,
  type MutationDeps,
} from '../library/libraryMutations';
import { lt, useI18n } from '../library/libraryText';
import {
  defaultSortDir,
  type AccessDialogState,
  type FolderDialogState,
  type FolderSort,
  type FolderSortDir,
  type HostModalState,
  type LibraryViewMode,
  type PageHeaderInfo,
} from '../library/libraryTypes';
import {
  CATALOG_CHANNELS,
  employeeMatchesFolderName,
  englishCount,
  findNodeInTree,
  localizedCrumbLabel,
  sessionSignature,
  sortCardsByOrder,
  type Action,
  type Crumb,
  type DocumentViewTarget,
  type InspectTarget,
  type RemoteHostSummary,
  type ShelfFolderCard,
} from '../library/libraryViewModel';
import {
  consumePendingLibraryFolderJump,
  consumePendingLibraryNavigationIntent,
  consumePendingLibrarySearchHit,
  HUB_NAVIGATION_INTENT_EVENT,
  LIBRARY_OPEN_FOLDER_EVENT,
  LIBRARY_OPEN_HIT_EVENT,
  type LibraryFolderJumpDetail,
} from '../library/openChannelInLibrary';
import { openAssetNodeTarget, openSearchHitTarget, type OpenTargetDeps } from '../library/resolveOpenTarget';
import {
  consumeHubRouteTarget,
  recordHubHistoryLocation,
  registerHubContextActions,
  useHubRouteTarget,
} from '../navigation/hubActivityStore';
import { openHubEntity } from '../navigation/hubRouter';
import { activeDialog } from '../office/useDialogFocus';

const LibraryFileInspector = lazy(() =>
  import('../library/LibraryFileInspector').then((m) => ({ default: m.LibraryFileInspector })),
);
const LibraryDocumentViewer = lazy(() =>
  import('../library/LibraryDocumentViewer').then((m) => ({ default: m.LibraryDocumentViewer })),
);

function safeDecodeAssetRelPath(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function consumePendingTargetFolder(): { folderId: string; label?: string } | null {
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

function cloudHostsEqual(a: CloudHost[], b: CloudHost[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].name !== b[i].name ||
      a[i].host !== b[i].host ||
      a[i].defaultDirectory !== b[i].defaultDirectory ||
      a[i].status?.connected !== b[i].status?.connected
    ) {
      return false;
    }
  }
  return true;
}

function stringListEqual(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function libraryItemOrderEqual(a?: LibraryItemOrder, b?: LibraryItemOrder): boolean {
  if (a === b) return true;
  return (
    stringListEqual(a?.workspaces, b?.workspaces) &&
    stringListEqual(a?.messages, b?.messages)
  );
}

function libraryCategoriesEqual(a?: readonly LibraryCategory[], b?: readonly LibraryCategory[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id || a[i].name !== b[i].name || !stringListEqual(a[i].itemIds, b[i].itemIds)) {
      return false;
    }
  }
  return true;
}

function librarySessionsKey(sessions: Store['sessions']): string {
  return sessions
    .filter((s) => !s.deleting)
    .map(
      (s) =>
        `${s.id}:${s.title}:${s.avatar ?? ''}:${s.color ?? ''}:${s.cwd ?? ''}:${s.managementRole ?? ''}:${s.engine}:${s.workspaceMode ?? ''}:${s.hostId ?? ''}:${s.initialization?.status ?? ''}`,
    )
    .join('\n');
}

type LibraryViewProps = {
  store: Store;
  view: ViewState;
  act: Action;
  active?: boolean;
  embeddedInSettings?: boolean;
  navigationIntent?: HubNavigationIntent | null;
};

const LibraryViewInner = memo(function LibraryViewInner({
  store,
  view,
  act,
  active = true,
  embeddedInSettings = false,
  navigationIntent = null,
  lang,
}: LibraryViewProps & { lang: ReturnType<typeof interfaceLanguage> }) {
  const initialPrefs = useMemo(() => loadLibraryPrefs(), []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(initialPrefs.sidebarCollapsed);
  const [activeCategoryId, setActiveCategoryId] = useState<ActiveLibraryCategoryId>(() =>
    view.librarySection === 'hosts' || view.libraryHostId ? 'hosts' : 'all',
  );
  const [localCategories, setLocalCategories] = useState<LibraryCategory[] | null>(null);
  const [categoryModal, setCategoryModal] = useState<{
    open: boolean;
    mode: 'create' | 'edit';
    category?: LibraryCategory | null;
    initialItemIds?: string[];
  }>({ open: false, mode: 'create' });
  const [quickLook, setQuickLook] = useState<{ files: AssetNode[]; initialIndex: number } | null>(null);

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

  const [viewMode, setViewMode] = useState<LibraryViewMode>(initialPrefs.viewMode);
  const [folderSort, setFolderSort] = useState<FolderSort>(initialPrefs.folderSort);
  const [folderSortDir, setFolderSortDir] = useState<FolderSortDir>(initialPrefs.folderSortDir);
  const [showHidden, setShowHidden] = useState<boolean>(initialPrefs.showHidden);

  const handleViewModeChange = useCallback((mode: LibraryViewMode) => {
    setViewMode(mode);
    saveLibraryPrefs({ viewMode: mode });
  }, []);
  const handleFolderSortChange = useCallback((sort: FolderSort) => {
    const dir = defaultSortDir(sort);
    setFolderSort(sort);
    setFolderSortDir(dir);
    saveLibraryPrefs({ folderSort: sort, folderSortDir: dir });
  }, []);
  const handleHeaderSort = useCallback(
    (sort: FolderSort) => {
      if (sort === folderSort) {
        const nextDir: FolderSortDir = folderSortDir === 'asc' ? 'desc' : 'asc';
        setFolderSortDir(nextDir);
        saveLibraryPrefs({ folderSortDir: nextDir });
        return;
      }
      const nextDir = defaultSortDir(sort);
      setFolderSort(sort);
      setFolderSortDir(nextDir);
      saveLibraryPrefs({ folderSort: sort, folderSortDir: nextDir });
    },
    [folderSort, folderSortDir],
  );
  const handleShowHiddenChange = useCallback((hidden: boolean) => {
    setShowHidden(hidden);
    saveLibraryPrefs({ showHidden: hidden });
  }, []);

  const [documentTarget, setDocumentTarget] = useState<DocumentViewTarget | null>(null);
  const [inspectTarget, setInspectTarget] = useState<InspectTarget | null>(null);

  const [assetsTree, setAssetsTree] = useState<AssetTree | null>(() => peekLibraryCatalogCache()?.tree ?? null);
  const [cloudHosts, setCloudHosts] = useState<CloudHost[]>(() => peekLibraryCatalogCache()?.cloudHosts ?? []);
  const hostsRequestedRef = useRef<boolean>(false);
  const [savedClips, setSavedClips] = useState<SavedClipItem[]>([]);
  const [savedClipsLoading, setSavedClipsLoading] = useState(false);
  const [savedClipsError, setSavedClipsError] = useState('');
  const [hydratedRootCounts, setHydratedRootCounts] = useState<Record<string, number>>({});
  const [chatGroups, setChatGroups] = useState<ChatGroupView[]>(() => peekLibraryCatalogCache()?.chatGroups ?? []);
  const [channels, setChannels] = useState<ChannelView[]>(() => peekLibraryCatalogCache()?.channels ?? []);
  const [localItemOrder, setLocalItemOrder] = useState<LibraryItemOrder | null>(null);
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);

  useEffect(() => {
    setLocalCategories(null);
  }, [store.preferences?.libraryCategories]);

  const effectiveCategories = useMemo<LibraryCategory[]>(
    () => localCategories ?? store.preferences?.libraryCategories ?? [],
    [localCategories, store.preferences?.libraryCategories],
  );

  useEffect(() => {
    if (
      activeCategoryId !== 'all' &&
      activeCategoryId !== 'hosts' &&
      activeCategoryId !== 'workspaces' &&
      activeCategoryId !== 'groups' &&
      activeCategoryId !== 'channels' &&
      activeCategoryId !== 'saved-clips' &&
      !effectiveCategories.some((c) => c.id === activeCategoryId)
    ) {
      setActiveCategoryId('all');
    }
  }, [activeCategoryId, effectiveCategories]);

  const cloudHostsRef = useRef(cloudHosts);
  cloudHostsRef.current = cloudHosts;

  useEffect(() => {
    setLocalItemOrder(null);
  }, [store.preferences?.libraryItemOrder]);

  const currentFolderCacheKey = folderCacheKey(currentFolderId, folderSort, showHidden);
  const [folderState, setFolderState] = useState<{
    key: string;
    entries: AssetNode[];
    nextOffset: number | null;
  }>(() => {
    const cached = !isRootCategory
      ? peekLibraryFolderCache(currentFolderId, folderSort, showHidden)
      : null;
    return cached
      ? { key: cached.key, entries: cached.entries, nextOffset: cached.nextOffset }
      : { key: '', entries: [], nextOffset: null };
  });

  const cachedFolder =
    !isRootCategory && folderState.key !== currentFolderCacheKey
      ? peekLibraryFolderCache(currentFolderId, folderSort, showHidden)
      : null;
  const sameFolderFallback = useMemo(() => {
    if (
      isRootCategory ||
      cachedFolder ||
      folderState.key === currentFolderCacheKey ||
      folderState.entries.length === 0 ||
      !folderState.key.startsWith(`${currentFolderId}::`)
    ) {
      return false;
    }
    const suffix = folderState.key.slice(currentFolderId.length + 2);
    return /^(name|modified|size)::(0|1)$/.test(suffix);
  }, [
    isRootCategory,
    cachedFolder,
    folderState.key,
    folderState.entries.length,
    currentFolderCacheKey,
    currentFolderId,
  ]);
  const folderEntries = isRootCategory
    ? []
    : folderState.key === currentFolderCacheKey
      ? folderState.entries
      : (cachedFolder?.entries ?? (sameFolderFallback ? folderState.entries : []));
  const sortedFolderEntries = useMemo(() => {
    if (folderEntries.length <= 1) {
      return folderEntries;
    }
    if (!sameFolderFallback && folderSortDir === defaultSortDir(folderSort)) {
      return folderEntries;
    }
    const sign = folderSortDir === 'asc' ? 1 : -1;
    return [...folderEntries].sort((a, b) => {
      const dirDiff = Number(Boolean(b.directory)) - Number(Boolean(a.directory));
      if (dirDiff !== 0) return dirDiff;
      if (folderSort === 'size') {
        const diff = (a.bytes ?? 0) - (b.bytes ?? 0);
        if (diff !== 0) return diff * sign;
      } else if (folderSort === 'modified') {
        const diff = (a.modifiedAt ?? 0) - (b.modifiedAt ?? 0);
        if (diff !== 0) return diff * sign;
      } else {
        return a.name.localeCompare(b.name) * sign;
      }
      return a.name.localeCompare(b.name);
    });
  }, [folderEntries, folderSort, folderSortDir, sameFolderFallback]);
  const folderNextOffset = isRootCategory
    ? null
    : folderState.key === currentFolderCacheKey
      ? folderState.nextOffset
      : (cachedFolder?.nextOffset ?? (sameFolderFallback ? folderState.nextOffset : null));

  const [folderLoading, setFolderLoading] = useState(false);
  const [folderLoadingMore, setFolderLoadingMore] = useState(false);
  const [folderError, setFolderError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const folderReqSeqRef = useRef(0);

  const [searchQuery, setSearchQuery] = useState(isLibraryViewTarget ? (view.libraryQuery ?? '') : '');
  const [searchDomain, setSearchDomain] = useState<'all' | LibrarySearchDomain>('all');
  const [searchResult, setSearchResult] = useState<LibrarySearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchResultsRef = useRef<LibrarySearchResultsHandle>(null);

  const [hostModal, setHostModal] = useState<HostModalState>({ open: false });
  const [storageModalOpen, setStorageModalOpen] = useState(false);
  const [accessDialog, setAccessDialog] = useState<AccessDialogState>(null);
  const [folderDialog, setFolderDialog] = useState<FolderDialogState>(null);
  const [busyAction, setBusyAction] = useState(false);

  const uploadInputRef = useRef<HTMLInputElement>(null);
  const shelfScrollRef = useRef<HTMLDivElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const shelfGridRef = useRef<LibraryShelfGridHandle>(null);
  const listTableRef = useRef<LibraryListTableHandle>(null);
  const shelfScrollMapRef = useRef<Map<string, number>>(new Map());
  const pendingScrollRestoreRef = useRef<'reset' | 'restore'>('reset');
  const lastFolderNavAtRef = useRef(0);
  const openingAssetRef = useRef<string | null>(null);
  const openingReleaseTimerRef = useRef<number>(0);
  const openSeqRef = useRef(0);

  useEffect(
    () => () => {
      if (openingReleaseTimerRef.current) window.clearTimeout(openingReleaseTimerRef.current);
    },
    [],
  );

  const showToast = useCallback((text: string, undo?: () => void) => {
    emitAmbientFeedback({
      source: 'library',
      tone: undo ? 'info' : 'success',
      icon: undo ? 'history' : 'check',
      label: text,
      durationMs: undo ? 5200 : 3200,
      queue: true,
      ...(undo ? { action: { label: lt('Undo', '撤销'), onClick: undo } } : {}),
    });
  }, []);

  const storeRef = useRef(store);
  storeRef.current = store;
  const lastSessionSignatureRef = useRef('');
  const pendingStoreMemberChangeRef = useRef(false);
  const catalogEventTimerRef = useRef(0);
  const pendingCatalogChannelsRef = useRef<Set<string>>(new Set());
  const activeRef = useRef(active);
  activeRef.current = active;
  const currentFolderIdRef = useRef(currentFolderId);
  currentFolderIdRef.current = currentFolderId;
  const loadCurrentFolderRef = useRef<() => Promise<void>>(async () => {});

  const applyCatalogSnapshot = useCallback(
    (snap: {
      tree: AssetTree | null;
      cloudHosts: CloudHost[];
      chatGroups: ChatGroupView[];
      channels: ChannelView[];
    }) => {
      if (snap.tree) setAssetsTree((prev) => (prev === snap.tree ? prev : snap.tree));
      setCloudHosts((prev) => (cloudHostsEqual(prev, snap.cloudHosts) ? prev : snap.cloudHosts));
      setChatGroups(snap.chatGroups);
      setChannels(snap.channels);
    },
    [],
  );

  const refreshCatalogs = useCallback(
    async (force = true): Promise<void> => {
      const startEpoch = getLibraryCatalogInvalidationEpoch();
      const snap = await fetchLibraryCatalog(force, applyCatalogSnapshot);
      if (getLibraryCatalogInvalidationEpoch() !== startEpoch) {
        if (!snap.tree && activeRef.current) {
          return refreshCatalogs(true);
        }
        return;
      }
      applyCatalogSnapshot(snap);
      lastSessionSignatureRef.current = sessionSignature(storeRef.current.sessions);
    },
    [applyCatalogSnapshot],
  );

  const loadOverview = useCallback(async (refresh?: boolean) => {
    try {
      const ov = await api.call<OverviewData>('library.overview', refresh ? { refresh: true } : {});
      if (ov) setOverview(ov);
    } catch {
      /* Overview is supplementary; the shelf renders without it. */
    }
  }, []);

  useEffect(() => {
    if (active) return;
    setFolderDialog(null);
    setHostModal((prev) => (prev.open || prev.host !== undefined ? { open: false } : prev));
    setStorageModalOpen(false);
    setAccessDialog(null);
    setQuickLook(null);
  }, [active]);

  const refreshCatalogChannels = useCallback(async (eventChannels: Set<string>) => {
    if (!activeRef.current) return;
    const wantsTree =
      eventChannels.has('store:changed') ||
      eventChannels.has('access:changed') ||
      eventChannels.has('conversation:files-changed') ||
      eventChannels.has('chat:changed') ||
      eventChannels.has('channel:changed');
    const wantsHosts =
      eventChannels.has('hosts:changed') ||
      eventChannels.has('host:health') ||
      ((hostsRequestedRef.current ||
        currentFolderIdRef.current === 'hosts' ||
        currentFolderIdRef.current.startsWith('host:')) &&
        (eventChannels.has('store:changed') || eventChannels.has('access:changed')));
    const wantsGroups =
      eventChannels.has('chat:changed') ||
      eventChannels.has('store:changed') ||
      eventChannels.has('access:changed');
    const wantsChannelViews =
      eventChannels.has('channel:changed') || eventChannels.has('access:changed');
    if (!wantsTree && !wantsHosts && !wantsGroups && !wantsChannelViews) return;

    const storeOnly =
      eventChannels.has('store:changed') &&
      !eventChannels.has('access:changed') &&
      !eventChannels.has('hosts:changed') &&
      !eventChannels.has('host:health') &&
      !eventChannels.has('conversation:files-changed') &&
      !eventChannels.has('chat:changed') &&
      !eventChannels.has('channel:changed');
    if (storeOnly) {
      const next = sessionSignature(storeRef.current.sessions);
      if (next === lastSessionSignatureRef.current && !pendingStoreMemberChangeRef.current) return;
      pendingStoreMemberChangeRef.current = false;
      lastSessionSignatureRef.current = next;
    }

    const tasks: Promise<unknown>[] = [];
    if (wantsTree) {
      tasks.push(
        api
          .call<AssetTree>('assets.tree', {})
          .then((tree) => {
            if (tree) {
              patchLibraryCatalogCache({ tree });
              setAssetsTree((prev) => (prev === tree ? prev : tree));
            }
          })
          .catch(() => {}),
      );
    }
    if (wantsHosts) {
      tasks.push(
        api
          .call<CloudHost[]>('host.list', {})
          .then((hosts) => {
            const nextHosts = Array.isArray(hosts) ? hosts : [];
            patchLibraryCatalogCache({ cloudHosts: nextHosts });
            setCloudHosts((prev) => (cloudHostsEqual(prev, nextHosts) ? prev : nextHosts));
          })
          .catch(() => {}),
      );
    }
    if (wantsGroups) {
      tasks.push(
        api
          .call<ChatGroupView[]>('chat.list', {})
          .then((groups) => {
            if (Array.isArray(groups)) {
              patchLibraryCatalogCache({ chatGroups: groups });
              setChatGroups(groups);
            }
          })
          .catch(() => {}),
      );
    }
    if (wantsChannelViews) {
      tasks.push(
        api
          .call<ChannelView[]>('channel.list', {})
          .then((items) => {
            if (Array.isArray(items)) {
              patchLibraryCatalogCache({ channels: items });
              setChannels(items);
            }
          })
          .catch(() => {}),
      );
    }
    await Promise.all(tasks);
  }, []);

  useEffect(() => {
    void refreshCatalogs(true);
    void loadOverview();
    const flushPendingCatalogs = () => {
      if (!activeRef.current || !pendingCatalogChannelsRef.current.size) return;
      const pending = new Set(pendingCatalogChannelsRef.current);
      pendingCatalogChannelsRef.current.clear();
      void refreshCatalogChannels(pending);
    };
    const off = api.onEvent((e) => {
      if (e.channel === 'channel:changed' && !['channels', 'posts', 'sources'].includes(e.payload?.kind)) {
        return;
      }
      if (!CATALOG_CHANNELS.includes(e.channel)) return;

      if (e.channel === 'conversation:files-changed' && typeof e.payload?.conversation === 'string') {
        invalidateLibraryAssetRoot(e.payload.conversation);
      } else if (e.channel === 'channel:changed') {
        invalidateLibraryChannelFolders();
      } else if (e.channel === 'hosts:changed') {
        invalidateLibraryHostFolders();
        clearLibraryWorkspaceCaches();
      } else if (e.channel === 'access:changed') {
        invalidateLibraryFolderCache();
        clearLibraryWorkspaceCaches();
      } else if (e.channel === 'store:changed') {
        const memberChange = affectsMembers(e.payload);
        const nextSig = sessionSignature(storeRef.current.sessions);
        if (memberChange || nextSig !== lastSessionSignatureRef.current) {
          if (memberChange) pendingStoreMemberChangeRef.current = true;
          invalidateLibraryFolderCache();
          clearLibraryWorkspaceCaches();
        }
      }

      if (
        e.channel === 'conversation:files-changed' &&
        activeRef.current &&
        typeof e.payload?.conversation === 'string' &&
        currentFolderIdRef.current.split('|')[0] === e.payload.conversation
      ) {
        void loadCurrentFolderRef.current();
      }
      pendingCatalogChannelsRef.current.add(e.channel);
      if (catalogEventTimerRef.current) return;
      catalogEventTimerRef.current = window.setTimeout(() => {
        catalogEventTimerRef.current = 0;
        flushPendingCatalogs();
      }, 250);
    });
    return () => {
      off();
      if (catalogEventTimerRef.current) {
        window.clearTimeout(catalogEventTimerRef.current);
        catalogEventTimerRef.current = 0;
      }
    };
  }, [loadOverview, refreshCatalogChannels, refreshCatalogs]);

  useEffect(() => {
    if (!active || !pendingCatalogChannelsRef.current.size) return;
    const pending = new Set(pendingCatalogChannelsRef.current);
    pendingCatalogChannelsRef.current.clear();
    void refreshCatalogChannels(pending);
  }, [active, refreshCatalogChannels]);

  useEffect(() => {
    if (storageModalOpen) void loadOverview();
  }, [storageModalOpen, loadOverview]);

  const handleExpandHosts = useCallback(() => {
    if (hostsRequestedRef.current) return;
    hostsRequestedRef.current = true;
    void api
      .call<CloudHost[]>('host.list', {})
      .then((hosts) => {
        const nextHosts = Array.isArray(hosts) ? hosts : [];
        setCloudHosts((prev) => (cloudHostsEqual(prev, nextHosts) ? prev : nextHosts));
      })
      .catch(() => {});
  }, []);

  const loadSavedClips = useCallback(async () => {
    setSavedClipsLoading(true);
    setSavedClipsError('');
    try {
      const res = await api.call<any>('messenger.search', { filter: 'saved', limit: 100 });
      const rawItems: any[] = Array.isArray(res?.messages)
        ? res.messages
        : Array.isArray(res)
          ? res
          : Array.isArray(res?.items)
            ? res.items
            : Array.isArray(res?.results)
              ? res.results
              : [];
      const mapped: SavedClipItem[] = rawItems
        .filter((item) => item && typeof item === 'object')
        .map((item, idx) => {
          const news = item.news && typeof item.news === 'object' ? item.news : null;
          const conversation = String(
            item.conversation ??
              (news?.channelId || item.channelId
                ? `channel:${news?.channelId || item.channelId}`
                : item.chatId
                  ? `group:${item.chatId}`
                  : item.employeeId
                    ? `employee:${item.employeeId}`
                    : 'inbox'),
          );
          const title = String(
            news?.title ||
              item.title ||
              item.conversationTitle ||
              item.channelName ||
              item.author ||
              item.sender ||
              lt('Saved Clip', '收藏情报'),
          );
          const snippet = String(
            news?.body || item.text || item.snippet || item.body || item.preview || '',
          ).trim();
          const channelId =
            typeof news?.channelId === 'string'
              ? news.channelId
              : typeof item.channelId === 'string'
                ? item.channelId
                : conversation.startsWith('channel:')
                  ? conversation.slice(8)
                  : undefined;
          const rawTags: string[] = Array.isArray(item.tags)
            ? item.tags.filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
            : [];
          const hashtagMatches = snippet.match(/#([\p{L}\p{N}_-]{2,28})/gu) ?? [];
          const mergedTags = Array.from(
            new Set([...rawTags, ...hashtagMatches.map((h) => h.slice(1))]),
          ).slice(0, 8);
          return {
            id: String(item.id ?? item.messageId ?? `clip-${idx}`),
            conversation,
            title,
            snippet: snippet || title,
            author:
              typeof news?.authorName === 'string'
                ? news.authorName
                : typeof item.author === 'string'
                  ? item.author
                  : typeof item.sender === 'string'
                    ? item.sender
                    : undefined,
            time:
              typeof item.time === 'number'
                ? item.time
                : typeof item.createdAt === 'number'
                  ? item.createdAt
                  : typeof news?.publishedAt === 'number'
                    ? news.publishedAt
                    : undefined,
            url:
              typeof news?.url === 'string'
                ? news.url
                : typeof item.url === 'string'
                  ? item.url
                  : undefined,
            channelId,
            channelName:
              typeof item.channelName === 'string'
                ? item.channelName
                : typeof item.conversationTitle === 'string'
                  ? item.conversationTitle
                  : typeof news?.sourceName === 'string'
                    ? news.sourceName
                    : typeof item.sourceName === 'string'
                      ? item.sourceName
                      : undefined,
            channelAvatar:
              item.channelAvatar && typeof item.channelAvatar === 'object' ? item.channelAvatar : undefined,
            platform:
              typeof news?.plugin === 'string'
                ? news.plugin
                : typeof item.plugin === 'string'
                  ? item.plugin
                  : typeof item.platform === 'string'
                    ? item.platform
                    : undefined,
            tags: mergedTags.length > 0 ? mergedTags : undefined,
            read: typeof item.read === 'boolean' ? item.read : undefined,
          };
        });
      setSavedClips(mapped);
    } catch (err) {
      setSavedClipsError(
        err instanceof Error && err.message
          ? err.message
          : lt('Failed to load saved clips.', '加载已收藏情报失败。'),
      );
    } finally {
      setSavedClipsLoading(false);
    }
  }, []);

  const handleOpenSavedClip = useCallback(
    (clip: { id: string; conversation: string; title: string; channelId?: string }) => {
      void openHubEntity({
        kind: 'chat',
        conversation: clip.conversation,
        messageId: clip.id,
        ...(clip.channelId ? { channelId: clip.channelId } : {}),
        title: clip.title,
      });
    },
    [],
  );

  const handleAskBotSavedClip = useCallback(
    (clip: { id: string; conversation: string; title: string; snippet: string; url?: string; channelId?: string }) => {
      void askBotWithContext({
        title: clip.title,
        text: clip.snippet,
        url: clip.url,
        sessions: storeRef.current.sessions,
        sourceRef: {
          kind: 'chat',
          conversation: clip.conversation,
          messageId: clip.id,
          ...(clip.channelId ? { channelId: clip.channelId } : {}),
          title: clip.title,
        },
      }).catch(() => {});
    },
    [],
  );

  const loadCurrentFolder = useCallback(async () => {
    const seq = ++folderReqSeqRef.current;
    const cacheKey = folderCacheKey(currentFolderId, folderSort, showHidden);
    if (currentFolderId === 'saved-clips') {
      setFolderError('');
      setFolderLoading(false);
      setFolderLoadingMore(false);
      void loadSavedClips();
      return;
    }
    if (currentFolderId === 'root' || currentFolderId === 'hosts') {
      if (currentFolderId === 'hosts') handleExpandHosts();
      setFolderError('');
      setFolderLoading(false);
      setFolderLoadingMore(false);
      return;
    }
    if (currentFolderId.startsWith('host:')) {
      const hostId = currentFolderId.split('|')[0].slice(5);
      const targetHost = cloudHostsRef.current.find((item) => item.id === hostId);
      if (targetHost?.vm?.access && targetHost.vm.access !== 'ssh') {
        setFolderState({ key: cacheKey, entries: [], nextOffset: null });
        setFolderLoading(false);
        setFolderLoadingMore(false);
        setFolderError(
          lt(
            `SSH file access is not enabled for "${targetHost.name}" (VM access: ${targetHost.vm.access}). Configure SSH credentials to browse files.`,
            `云主机「${targetHost.name}」尚未启用 SSH 文件访问（当前访问方式：${targetHost.vm.access}），请先完成 SSH 配置。`,
          ),
        );
        return;
      }
    }

    const cached = peekLibraryFolderCache(currentFolderId, folderSort, showHidden);
    if (cached) {
      setFolderState({ key: cached.key, entries: cached.entries, nextOffset: cached.nextOffset });
      setFolderLoading(false);
      setFolderLoadingMore(false);
      setFolderError('');
    } else {
      setFolderLoading(true);
      setFolderLoadingMore(false);
      setFolderError('');
    }

    try {
      const res = await api.call<{ entries: AssetNode[]; nextOffset?: number | null }>('assets.children', {
        id: currentFolderId,
        hidden: showHidden,
        sort: folderSort,
        limit: 500,
      });
      if (seq !== folderReqSeqRef.current) return;
      const nextEntries = res.entries ?? [];
      const nextOffset = typeof res.nextOffset === 'number' ? res.nextOffset : null;
      setLibraryFolderCache(currentFolderId, folderSort, showHidden, nextEntries, nextOffset);
      if (!currentFolderId.includes('|')) {
        setHydratedRootCounts((prev) =>
          prev[currentFolderId] === nextEntries.length
            ? prev
            : { ...prev, [currentFolderId]: nextEntries.length },
        );
      }
      if (cached && entriesShallowEqual(cached.entries, nextEntries) && cached.nextOffset === nextOffset) {
        return;
      }
      setFolderState({ key: cacheKey, entries: nextEntries, nextOffset });
    } catch (err) {
      if (seq !== folderReqSeqRef.current) return;
      if (!cached) {
        setFolderError(err instanceof Error ? err.message : String(err));
        setFolderState({ key: cacheKey, entries: [], nextOffset: null });
      }
    } finally {
      if (seq === folderReqSeqRef.current) setFolderLoading(false);
    }
  }, [currentFolderId, folderSort, handleExpandHosts, loadSavedClips, showHidden]);
  loadCurrentFolderRef.current = loadCurrentFolder;

  const loadMoreCurrentFolder = useCallback(async () => {
    if (folderLoading || folderLoadingMore || folderNextOffset === null) return;
    const seq = folderReqSeqRef.current;
    const offset = folderNextOffset;
    const cacheKey = folderCacheKey(currentFolderId, folderSort, showHidden);
    setFolderLoadingMore(true);
    setFolderError('');
    try {
      const res = await api.call<{ entries: AssetNode[]; nextOffset?: number | null }>('assets.children', {
        id: currentFolderId,
        hidden: showHidden,
        sort: folderSort,
        offset,
        limit: 500,
      });
      if (seq !== folderReqSeqRef.current) return;
      const appended = res.entries ?? [];
      const nextOffset = typeof res.nextOffset === 'number' ? res.nextOffset : null;
      setFolderState((prev) => {
        const merged = prev.key === cacheKey ? [...prev.entries, ...appended] : appended;
        setLibraryFolderCache(currentFolderId, folderSort, showHidden, merged, nextOffset);
        return { key: cacheKey, entries: merged, nextOffset };
      });
    } catch (err) {
      if (seq !== folderReqSeqRef.current) return;
      setFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === folderReqSeqRef.current) setFolderLoadingMore(false);
    }
  }, [currentFolderId, folderLoading, folderLoadingMore, folderNextOffset, folderSort, showHidden]);

  useEffect(() => {
    if (!documentTarget && !inspectTarget && !isRootCategory) {
      void loadCurrentFolder();
    } else if (isRootCategory) {
      setFolderError('');
      setFolderLoading(false);
    }
  }, [loadCurrentFolder, documentTarget, inspectTarget, isRootCategory]);

  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchResult(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.call<LibrarySearchResponse>('library.search', {
          query: q,
          ...(searchDomain !== 'all' ? { domains: [searchDomain] } : {}),
          limit: 80,
        });
        if (!cancelled) setSearchResult(res);
      } catch {
        if (!cancelled) {
          setSearchResult({ query: q, total: 0, countsByDomain: {} as any, indexing: false, items: [] });
        }
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchQuery, searchDomain]);

  const modalOpen =
    folderDialog !== null ||
    hostModal.open ||
    storageModalOpen ||
    accessDialog !== null ||
    quickLook !== null;
  const modalOpenRef = useRef(modalOpen);
  modalOpenRef.current = modalOpen;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const blocker = activeDialog();
      if (
        !activeRef.current ||
        modalOpenRef.current ||
        (blocker && !blocker.classList.contains('view-preferences-panel'))
      ) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key === '\\') {
        e.preventDefault();
        setSidebarCollapsed((prev) => {
          const next = !prev;
          saveLibraryPrefs({ sidebarCollapsed: next });
          return next;
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const saveCurrentShelfScroll = useCallback(() => {
    const el =
      viewMode === 'list' && !isRootCategory ? listScrollRef.current : shelfScrollRef.current;
    if (el && !documentTarget && !inspectTarget && !searchQuery.trim()) {
      shelfScrollMapRef.current.set(currentFolderId, el.scrollTop);
    }
  }, [currentFolderId, documentTarget, inspectTarget, isRootCategory, searchQuery, viewMode]);

  useEffect(() => {
    if (documentTarget || inspectTarget || searchQuery.trim()) return;
    const mode = pendingScrollRestoreRef.current;
    const targetTop = mode === 'restore' ? (shelfScrollMapRef.current.get(currentFolderId) ?? 0) : 0;
    const raf = requestAnimationFrame(() => {
      const el =
        viewMode === 'list' && !isRootCategory ? listScrollRef.current : shelfScrollRef.current;
      if (el) el.scrollTop = targetTop;
    });
    return () => cancelAnimationFrame(raf);
  }, [currentFolderId, documentTarget, inspectTarget, isRootCategory, searchQuery, viewMode]);

  const pushTrail = useCallback(
    (nextTrail: Crumb[]) => {
      saveCurrentShelfScroll();
      pendingScrollRestoreRef.current = 'reset';
      lastFolderNavAtRef.current = performance.now();
      setDocumentTarget(null);
      setInspectTarget(null);
      setSearchQuery('');
      setSearchResult(null);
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
    [saveCurrentShelfScroll],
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
          const fileName = relDecoded.split('/').pop() || relDecoded;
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
        if (ref.query !== undefined) {
          setSearchQuery(ref.query);
        }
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
          if (folderId.startsWith('channel:')) {
            setActiveCategoryId('channels');
          } else if (folderId.startsWith('group:')) {
            setActiveCategoryId('groups');
          }
          navigateToFolder(folderId, ref.title || folderId);
        }
      }
    },
    [navigateToFolder],
  );

  const navigateToFolderRef = useRef(navigateToFolder);
  navigateToFolderRef.current = navigateToFolder;
  const applyNavigationIntentRef = useRef(applyNavigationIntent);
  applyNavigationIntentRef.current = applyNavigationIntent;

  const deepLinkKey = isLibraryViewTarget
    ? `${view.revision}|${view.settings ?? ''}|${view.librarySection ?? ''}|${view.libraryHostId ?? ''}|${view.libraryQuery ?? ''}`
    : '';
  const lastAppliedDeepLinkKeyRef = useRef<string>(
    active && isLibraryViewTarget ? deepLinkKey : '',
  );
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
      suppressTrailingSectionRef.current = {
        section,
        hostId,
        query,
        at: performance.now(),
      };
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
      if (pendingFolder.folderId.startsWith('channel:')) {
        setActiveCategoryId('channels');
      } else if (pendingFolder.folderId.startsWith('group:')) {
        setActiveCategoryId('groups');
      }
      navigateToFolderRef.current(pendingFolder.folderId, pendingFolder.label || pendingFolder.folderId);
      return;
    }
    if (!isLibraryViewTarget || !deepLinkKey || deepLinkKey === lastAppliedDeepLinkKeyRef.current) {
      return;
    }
    lastAppliedDeepLinkKeyRef.current = deepLinkKey;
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
      setSearchResult(null);
    }
  }, [active, deepLinkKey, isLibraryViewTarget, view.librarySection, view.libraryHostId, view.libraryQuery]);

  useEffect(() => {
    const onOpenFolder = (event: Event) => {
      const detail = (event as CustomEvent<LibraryFolderJumpDetail>).detail;
      if (!detail?.folderId) return;
      if (activeRef.current) {
        consumePendingTargetFolder();
        armSuppressTrailingViewChange('files');
      }
      if (detail.folderId.startsWith('channel:')) {
        setActiveCategoryId('channels');
      } else if (detail.folderId.startsWith('group:')) {
        setActiveCategoryId('groups');
      }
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
  }, [armSuppressTrailingViewChange]);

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
    setDocumentTarget(null);
    setInspectTarget(null);
  }, []);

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
    [closeViewerToShelf, currentTrail, pushTrail],
  );

  const goBack = useCallback(() => {
    openingAssetRef.current = null;
    setSearchQuery('');
    setSearchResult(null);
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
  }, [closeViewerToShelf, currentTrail, documentTarget, history.index, inspectTarget, saveCurrentShelfScroll]);

  const goForward = useCallback(() => {
    setSearchQuery('');
    setSearchResult(null);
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
  }, [history.index, history.stack.length, saveCurrentShelfScroll]);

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
    window.dispatchEvent(
      new CustomEvent('library:nav-state', {
        detail: {
          canBack: active && canGoBack,
          canForward: active && canGoForward,
        },
      }),
    );
  }, [active, canGoBack, canGoForward]);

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
      if (delta === -1 && nav.canGoBack) {
        event.preventDefault();
        if (nav.hasViewer && activeViewerBackRef.current) {
          activeViewerBackRef.current();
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
  }, []);

  const hostNameFor = useCallback(
    (hostId: string): string | null => {
      if (hostId === 'local') {
        return lt('This Mac', '本机 Mac');
      }
      const listed = cloudHosts.find((host) => host.id === hostId);
      if (listed?.name) return listed.name;
      return null;
    },
    [cloudHosts],
  );

  const resolveCrumbLabel = useCallback(
    (crumb: Crumb): string => {
      if (crumb.id.startsWith('host:')) {
        const hostId = crumb.id.split('|')[0].slice(5);
        if (crumb.label.startsWith('host:') || crumb.label === hostId || crumb.label === crumb.id) {
          const name = hostNameFor(hostId);
          if (name) return name;
        }
      }
      if (crumb.id.startsWith('channel:') || crumb.id.startsWith('group:')) {
        const rootId = crumb.id.split('|')[0];
        if (crumb.id.includes('|')) {
          const tail = crumb.id.slice(crumb.id.indexOf('|') + 1);
          if (!tail.includes('/') && crumb.label === tail) {
            for (const session of store.sessions) {
              if (!session.deleting && employeeMatchesFolderName(session, tail)) {
                return session.title;
              }
            }
          }
        }
        if (crumb.label === crumb.id || crumb.label === rootId) {
          const treeNode = findNodeInTree(assetsTree, rootId);
          if (treeNode) return assetTitle(treeNode);
        }
      }
      return localizedCrumbLabel(crumb.id, crumb.label);
    },
    [assetsTree, hostNameFor, store.sessions],
  );

  const resolvedParentTrail = useMemo(
    () => currentTrail.map((crumb) => ({ id: crumb.id, label: resolveCrumbLabel(crumb) })),
    [currentTrail, resolveCrumbLabel],
  );

  const employeesById = useMemo(
    () => new Map(store.sessions.filter((s) => !s.deleting).map((s) => [s.id, s])),
    [store.sessions],
  );
  const effectiveItemOrder = useMemo<LibraryItemOrder | undefined>(() => {
    const persisted = store.preferences?.libraryItemOrder;
    if (!localItemOrder) return persisted;
    return { ...(persisted ?? {}), ...localItemOrder };
  }, [localItemOrder, store.preferences?.libraryItemOrder]);

  useEffect(() => {
    if (!active || !assetsTree || currentFolderId !== 'root') return;
    const candidateIds: string[] = [];
    const agentsBranch = assetsTree.children?.find((n) => n.id === 'agents');
    for (const child of agentsBranch?.children ?? []) {
      if (child.host?.kind === 'remote') continue;
      if (child.id === 'shared' || child.id.startsWith('employee:')) {
        if (!child.fileCount) candidateIds.push(child.id);
      }
    }
    const messagesBranch = assetsTree.children?.find((n) => n.id === 'messages');
    for (const grp of messagesBranch?.children?.find((n) => n.id === 'groups')?.children ?? []) {
      if (grp.host?.kind === 'remote') continue;
      if (!grp.fileCount) candidateIds.push(grp.id);
    }
    for (const ch of messagesBranch?.children?.find((n) => n.id === 'channels')?.children ?? []) {
      if (ch.host?.kind === 'remote') continue;
      if (!ch.fileCount) candidateIds.push(ch.id);
    }
    if (!candidateIds.length) return;
    let cancelled = false;
    void Promise.all(
      candidateIds.slice(0, 24).map(async (id) => {
        const cached = peekLibraryFolderCache(id, folderSort, showHidden);
        if (cached) return [id, cached.entries.length] as const;
        try {
          const res = await api.call<{ entries?: AssetNode[] }>('assets.children', {
            id,
            hidden: showHidden,
            sort: folderSort,
            limit: 500,
          });
          const entries = res?.entries ?? [];
          setLibraryFolderCache(id, folderSort, showHidden, entries, null);
          return [id, entries.length] as const;
        } catch {
          return null;
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      const updates: Record<string, number> = {};
      for (const item of results) {
        if (item) updates[item[0]] = item[1];
      }
      if (Object.keys(updates).length > 0) {
        setHydratedRootCounts((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [k, v] of Object.entries(updates)) {
            if (next[k] !== v) {
              next[k] = v;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [active, assetsTree, currentFolderId, folderSort, showHidden]);

  const overviewCountsByRoot = useMemo(() => {
    const map = new Map<string, number>();
    if (!overview) return map;
    for (const domain of overview.domains ?? []) {
      const count = domain.fileCount ?? domain.itemCount ?? 0;
      if (domain.id === 'shared') map.set('shared', count);
      else if (domain.id === 'privateChats') map.set('direct', count);
      if (domain.assetRootId) {
        map.set(domain.assetRootId, Math.max(map.get(domain.assetRootId) ?? 0, count));
      }
    }
    const perAssetSeen = new Map<string, Set<string>>();
    for (const file of [...(overview.recentFiles ?? []), ...(overview.largestFiles ?? [])]) {
      const rootId = file.assetId?.split('|')[0];
      if (!rootId) continue;
      let seen = perAssetSeen.get(rootId);
      if (!seen) {
        seen = new Set();
        perAssetSeen.set(rootId, seen);
      }
      seen.add(file.id);
    }
    for (const [rootId, seen] of perAssetSeen.entries()) {
      map.set(rootId, Math.max(map.get(rootId) ?? 0, seen.size));
    }
    return map;
  }, [overview]);

  const resolveRootCardCount = useCallback(
    (id: string, nodeCount?: number): number | undefined => {
      const fromOverview = overviewCountsByRoot.get(id);
      const fromHydrated = hydratedRootCounts[id];
      const candidates = [nodeCount, fromOverview, fromHydrated].filter(
        (v): v is number => typeof v === 'number' && Number.isFinite(v),
      );
      if (!candidates.length) return undefined;
      return Math.max(...candidates);
    },
    [hydratedRootCounts, overviewCountsByRoot],
  );

  const cloudHostsById = useMemo(
    () => new Map(cloudHosts.map((host) => [host.id, host])),
    [cloudHosts],
  );

  const resolveRemoteHostForNode = useCallback(
    (node?: AssetNode | null, explicitHost?: CloudHost | null): RemoteHostSummary | undefined => {
      if (explicitHost) {
        return {
          id: explicitHost.id,
          name: explicitHost.name,
          os: explicitHost.os,
          distribution: explicitHost.distribution || explicitHost.status?.environment?.distribution,
          address: explicitHost.host,
          connected: explicitHost.status?.connected,
          cloudHost: explicitHost,
        };
      }
      if (!node) return undefined;
      if (node.host?.kind === 'remote' || node.storage === 'remote') {
        const hostId = node.host?.id || '';
        const matched = hostId ? cloudHostsById.get(hostId) : undefined;
        return {
          id: matched?.id || hostId || 'remote',
          name: matched?.name || node.host?.name || lt('Cloud Host', '云主机'),
          os: matched?.os || node.host?.os,
          distribution:
            matched?.distribution ||
            matched?.status?.environment?.distribution ||
            node.host?.distribution,
          address: matched?.host,
          connected: matched?.status?.connected,
          cloudHost: matched,
        };
      }
      return undefined;
    },
    [cloudHostsById],
  );

  const unifiedShelfCards = useMemo<ShelfFolderCard[]>(() => {
    const cards: ShelfFolderCard[] = [];
    const rawWorkspaces: ShelfFolderCard[] = [];
    const agentsBranch = assetsTree?.children?.find((n) => n.id === 'agents');
    for (const child of agentsBranch?.children ?? []) {
      if (child.id === 'shared') {
        rawWorkspaces.push({
          id: 'shared',
          title: lt('Shared Workspace', '团队共享空间'),
          subtitle: lt('Cross-agent shared files', '全体员工共享文件目录'),
          count: resolveRootCardCount('shared', child.fileCount),
          variety: 'shared',
          section: 'workspaces',
          node: child,
        });
      } else if (child.id.startsWith('employee:')) {
        const empId = child.id.slice('employee:'.length);
        const emp = employeesById.get(empId);
        const remoteHost = resolveRemoteHostForNode(child);
        rawWorkspaces.push({
          id: child.id,
          title: emp?.title || assetTitle(child),
          subtitle: remoteHost
            ? lt(`Cloud · ${remoteHost.name}`, `云端 · ${remoteHost.name}`)
            : lt('Local Mac', '本机工作区'),
          count: resolveRootCardCount(child.id, child.fileCount),
          variety: 'employee',
          section: 'workspaces',
          remoteHost,
          employeeId: empId,
          node: child,
        });
      }
    }
    cards.push(...sortCardsByOrder(rawWorkspaces, effectiveItemOrder?.workspaces));

    const rawGroups: ShelfFolderCard[] = [];
    const rawChannels: ShelfFolderCard[] = [];
    const groupsById = new Map(chatGroups.map((item) => [item.id, item]));
    const channelsById = new Map(channels.map((item) => [item.id, item]));
    const messagesBranch = assetsTree?.children?.find((n) => n.id === 'messages');
    for (const grp of messagesBranch?.children?.find((n) => n.id === 'groups')?.children ?? []) {
      const groupId = grp.id.startsWith('group:') ? grp.id.slice('group:'.length) : grp.id;
      const group = groupsById.get(groupId);
      // Cloud Bots (OpenAI Dot & Grok Bots) never have local working folders in Library.
      if (group?.bot) continue;
      const isChannel = isBotChannel(group);
      const remoteHost = resolveRemoteHostForNode(grp);
      const card: ShelfFolderCard = {
        id: grp.id,
        title: group?.name || assetTitle(grp),
        subtitle: remoteHost
          ? isChannel
            ? lt(`Cloud Channel · ${remoteHost.name}`, `云端频道 · ${remoteHost.name}`)
            : lt(`Cloud Group · ${remoteHost.name}`, `云端群组 · ${remoteHost.name}`)
          : isChannel
            ? lt('Channel shared files', '频道共享文件')
            : lt('Group shared files', '群组共享文件'),
        count: resolveRootCardCount(grp.id, grp.fileCount),
        variety: isChannel ? 'channel' : 'group',
        section: isChannel ? 'channels' : 'groups',
        remoteHost,
        group,
        node: grp,
      };
      if (isChannel) rawChannels.push(card);
      else rawGroups.push(card);
    }
    for (const ch of messagesBranch?.children?.find((n) => n.id === 'channels')?.children ?? []) {
      const channelId = ch.id.startsWith('channel:') ? ch.id.slice('channel:'.length) : ch.id;
      const channel = channelsById.get(channelId);
      const remoteHost = resolveRemoteHostForNode(ch);
      rawChannels.push({
        id: ch.id,
        title: channel?.name || assetTitle(ch),
        subtitle: remoteHost
          ? lt(`Cloud Channel · ${remoteHost.name}`, `云端频道 · ${remoteHost.name}`)
          : lt('Channel media & posts', '频道文件与归档'),
        count: resolveRootCardCount(ch.id, ch.fileCount),
        variety: 'channel',
        section: 'channels',
        remoteHost,
        channel,
        node: ch,
      });
    }
    const directFolder = messagesBranch?.children?.find((n) => n.id === 'direct');
    if (directFolder && (directFolder.children?.length ?? 0) > 0) {
      rawGroups.push({
        id: 'direct',
        title: lt('Private Chat Attachments', '私聊附件库'),
        subtitle: lt(
          `${englishCount(directFolder.children!.length, 'conversation')}`,
          `${directFolder.children!.length} 个私聊会话附件`,
        ),
        count: resolveRootCardCount('direct', directFolder.fileCount),
        variety: 'direct',
        section: 'groups',
        node: directFolder,
      });
    }
    cards.push(...sortCardsByOrder(rawGroups, effectiveItemOrder?.messages));
    cards.push(...sortCardsByOrder(rawChannels, effectiveItemOrder?.messages));

    // Always include Local Mac (Core host) at the top of Hosts & Devices
    const localHostNode = assetsTree?.children
      ?.find((n) => n.id === 'hosts')
      ?.children?.find((n) => n.id === 'host:local');
    const localHostOs =
      localHostNode?.host?.os ??
      (typeof navigator !== 'undefined' && /win/i.test(navigator.platform)
        ? 'windows'
        : typeof navigator !== 'undefined' && /linux/i.test(navigator.platform)
          ? 'linux'
          : 'macos');
    cards.push({
      id: 'host:local',
      title:
        localHostOs === 'macos'
          ? lt('This Mac', '本机 Mac')
          : localHostOs === 'windows'
            ? lt('This PC', '本机 Windows')
            : lt('This Machine', '本机'),
      subtitle:
        localHostOs === 'macos'
          ? lt('Local Mac · Home directory', '本机 · macOS 主目录')
          : lt(`Local machine · ${localHostOs}`, `本机 · ${localHostOs}`),
      meta: '~',
      variety: 'host',
      section: 'hosts',
      isLocalHost: true,
      localHostOs,
      node: localHostNode,
    });

    for (const host of cloudHosts) {
      cards.push({
        id: `host:${host.id}`,
        title: host.name,
        subtitle: `${host.host} · ${host.os}`,
        meta: host.defaultDirectory || '~',
        variety: 'host',
        section: 'hosts',
        remoteHost: resolveRemoteHostForNode(undefined, host),
        host,
      });
    }
    return cards;
  }, [assetsTree, channels, chatGroups, cloudHosts, effectiveItemOrder, employeesById, lang, resolveRemoteHostForNode, resolveRootCardCount]);

  const openDepsRef = useRef<OpenTargetDeps>(null as unknown as OpenTargetDeps);
  openDepsRef.current = {
    act,
    cloudHosts,
    currentCrumb,
    currentFolderId,
    openSeqRef,
    resolveCrumbLabel,
    drillIntoSubfolder,
    navigateToFolder,
    loadCurrentFolder,
    refreshCatalogs: () => refreshCatalogs(true),
    loadOverview,
    setDocumentTarget: (target) => {
      if (target) setInspectTarget(null);
      setDocumentTarget(target);
    },
    setInspectTarget: (target) => {
      if (target) setDocumentTarget(null);
      setInspectTarget(target);
    },
    clearSearch: () => {
      setSearchQuery('');
      setSearchResult(null);
    },
    showToast,
  };

  const mutationDepsRef = useRef<MutationDeps>(null as unknown as MutationDeps);
  mutationDepsRef.current = {
    currentFolderId,
    loadCurrentFolder,
    refreshCatalogs,
    loadOverview,
    setBusyAction,
    setFolderDialog,
    showToast,
  };

  const openAssetNode = useCallback(async (node: AssetNode) => {
    if (openingAssetRef.current === node.id) return;
    openingAssetRef.current = node.id;
    if (openingReleaseTimerRef.current) window.clearTimeout(openingReleaseTimerRef.current);
    try {
      await openAssetNodeTarget(node, openDepsRef.current);
    } catch (cause) {
      openDepsRef.current.showToast(cause instanceof Error ? cause.message : String(cause));
    } finally {
      openingReleaseTimerRef.current = window.setTimeout(() => {
        if (openingAssetRef.current === node.id) openingAssetRef.current = null;
      }, 320);
    }
  }, []);

  const openShelfCard = useCallback(
    (card: ShelfFolderCard) => {
      drillIntoSubfolder(card.id, card.title);
    },
    [drillIntoSubfolder],
  );

  const openSearchHit = useCallback(async (hit: LibrarySearchItem) => {
    await openSearchHitTarget(hit, openDepsRef.current);
  }, []);

  const openQuickLookForEntry = useCallback(
    (entry: AssetNode) => {
      if (entry.directory) return;
      const files = sortedFolderEntries.filter((item) => !item.directory);
      const idx = files.findIndex((item) => item.id === entry.id);
      if (idx >= 0) {
        setSelectedId(entry.id);
        setQuickLook({ files, initialIndex: idx });
      }
    },
    [sortedFolderEntries],
  );

  const handleUploadToCurrentFolder = useCallback(
    (files: FileList | File[] | null) => uploadToCurrentFolderMutation(files, mutationDepsRef.current),
    [],
  );

  const currentTreeNode = useMemo(
    () =>
      findNodeInTree(assetsTree, currentFolderId) ||
      folderEntries.find((n) => n.id === currentFolderId) ||
      null,
    [assetsTree, currentFolderId, folderEntries],
  );

  const activeRemoteHost = useMemo<RemoteHostSummary | null>(() => {
    if (
      isRootCategory ||
      currentFolderId === 'saved-clips' ||
      currentFolderId === 'host:local' ||
      currentFolderId.startsWith('host:local|')
    ) {
      return null;
    }
    const rootId = currentFolderId.split('|')[0];
    if (rootId.startsWith('host:')) {
      const hostId = rootId.slice(5);
      const matched = cloudHostsById.get(hostId);
      if (matched) return resolveRemoteHostForNode(undefined, matched) ?? null;
    }
    const rootNode = findNodeInTree(assetsTree, rootId);
    return (
      resolveRemoteHostForNode(currentTreeNode) ??
      resolveRemoteHostForNode(rootNode) ??
      null
    );
  }, [assetsTree, cloudHostsById, currentFolderId, currentTreeNode, isRootCategory, resolveRemoteHostForNode]);
  mutationDepsRef.current.remoteHostName = activeRemoteHost?.name;

  const canWriteCurrentFolder = useMemo(() => {
    if (isRootCategory) return false;
    if (currentFolderId === 'saved-clips' || currentFolderId.startsWith('published:')) {
      return false;
    }
    if (currentTreeNode?.readOnly) return false;
    return (
      currentFolderId === 'shared' ||
      currentFolderId.startsWith('shared|') ||
      currentFolderId.startsWith('employee:') ||
      currentFolderId.startsWith('host:') ||
      currentFolderId.startsWith('group:') ||
      currentFolderId.startsWith('channel:')
    );
  }, [currentFolderId, currentTreeNode?.readOnly, isRootCategory]);

  const handleRefreshOverview = useCallback(async () => {
    setOverviewLoading(true);
    try {
      const ov = await api.call<OverviewData>('library.overview', { refresh: true }).catch(() => null);
      if (ov) setOverview(ov);
    } finally {
      setOverviewLoading(false);
    }
  }, []);

  const handleSelectOverviewDomain = useCallback(
    (domain: LibraryDomainSummary) => {
      if (domain.id === 'hosts') navigateToFolder('hosts', lt('Cloud Hosts', '云主机'));
      else if (domain.assetRootId) navigateToFolder(domain.assetRootId, domain.name);
    },
    [navigateToFolder],
  );

  const handleSelectOverviewFile = useCallback(
    (file: LibraryFileHighlight) => {
      void openSearchHit({
        id: file.id,
        domain: 'files',
        title: file.name,
        subtitle: file.ownerLabel,
        kind: file.kind,
        bytes: file.bytes,
        modifiedAt: file.modifiedAt,
        assetId: file.assetId,
        assetPath: file.path,
        score: 1,
      });
    },
    [openSearchHit],
  );

  const pageHeaderInfo = useMemo<PageHeaderInfo>(() => {
    if (currentFolderId === 'root') {
      const customCat = effectiveCategories.find((c) => c.id === activeCategoryId);
      if (customCat) {
        return {
          title: customCat.name,
          subtitle: lt(
            `${englishCount(customCat.itemIds.length, 'space')} in this category`,
            `自定义分类 · 共 ${customCat.itemIds.length} 项空间与主机`,
          ),
        };
      }
      if (activeCategoryId === 'hosts') {
        return {
          title: lt('Hosts & Devices', '主机与设备'),
          subtitle: lt(
            'Browse This Mac and remote SSH cloud hosts in one place.',
            '统一浏览本机 Mac 与所有 SSH 云主机目录，管理凭据与员工访问授权。',
          ),
        };
      }
      if (activeCategoryId === 'workspaces') {
        return {
          title: lt('Workspaces', '工作空间'),
          subtitle: lt(
            'Team shared workspace and individual AI employee coding workspaces.',
            '团队共享空间与每位 AI 员工的独立工作区。',
          ),
        };
      }
      if (activeCategoryId === 'groups') {
        return {
          title: lt('Groups', '群组目录'),
          subtitle: lt(
            'Shared project folders for local AI employee collaboration groups.',
            '本地 AI 员工协作群组的共享项目目录与私聊附件库。',
          ),
        };
      }
      if (activeCategoryId === 'channels') {
        return {
          title: lt('Channels', '频道归档'),
          subtitle: lt(
            'Published channel files, media caches, and archived documents.',
            '各频道发布的文件、媒体缓存与归档资料。',
          ),
        };
      }
      return {
        title: lt('Library', '资料库'),
        subtitle: lt(
          'This Mac, SSH cloud hosts, employee workspaces, and conversation vaults.',
          '统一管理本机 Mac、SSH 云主机、员工工作空间与会话资料。',
        ),
      };
    }
    if (currentFolderId === 'saved-clips') {
      return {
        title: lt('Saved Clips', '已收藏情报'),
        subtitle: lt(
          'Bookmarked channel intel and conversation excerpts ready for AI follow-up.',
          '来自频道与会话的收藏情报，可一键派给 AI 员工分析。',
        ),
      };
    }
    if (currentFolderId === 'hosts') {
      return {
        title: lt('Hosts & Devices', '主机与设备'),
        subtitle: lt(
          'Browse This Mac and remote SSH servers as folders and manage host credentials & permissions.',
          '统一浏览本机 Mac 与远端 SSH 服务器目录，并管理主机凭据与员工访问授权。',
        ),
      };
    }
    if (currentFolderId === 'host:local' || currentFolderId.startsWith('host:local|')) {
      return {
        title: resolveCrumbLabel(currentCrumb),
        subtitle: lt('Local Mac · Direct filesystem access', '本机 Mac · 本地文件系统目录'),
      };
    }
    if (currentFolderId.startsWith('host:')) {
      const hostId = currentFolderId.split('|')[0].slice(5);
      const h = cloudHosts.find((item) => item.id === hostId);
      return {
        title: resolveCrumbLabel(currentCrumb),
        subtitle: h ? `${h.host} · ${h.defaultDirectory || '~'}` : lt('Remote SSH directory', '远端 SSH 目录'),
      };
    }
    return {
      title: resolveCrumbLabel(currentCrumb),
      subtitle: activeRemoteHost
        ? lt(
            `Cloud · ${activeRemoteHost.name} · ${englishCount(folderEntries.length, 'item')} in this folder`,
            `云端 · ${activeRemoteHost.name} · 当前目录共 ${folderEntries.length} 项内容`,
          )
        : lt(
            `${englishCount(folderEntries.length, 'item')} in this folder`,
            `当前目录共 ${folderEntries.length} 项内容`,
          ),
    };
  }, [activeCategoryId, activeRemoteHost, cloudHosts, currentCrumb, currentFolderId, effectiveCategories, folderEntries.length, lang, resolveCrumbLabel]);

  const displayedRootCards = useMemo(() => {
    if (currentFolderId === 'hosts' || activeCategoryId === 'hosts') {
      return unifiedShelfCards.filter((c) => c.section === 'hosts');
    }
    if (activeCategoryId === 'workspaces') {
      return unifiedShelfCards.filter((c) => c.section === 'workspaces');
    }
    if (activeCategoryId === 'groups') {
      return unifiedShelfCards.filter((c) => c.section === 'groups');
    }
    if (activeCategoryId === 'channels') {
      return unifiedShelfCards.filter((c) => c.section === 'channels');
    }
    const customCat = effectiveCategories.find((c) => c.id === activeCategoryId);
    if (customCat) {
      const allowed = new Set(customCat.itemIds);
      return unifiedShelfCards.filter((c) => allowed.has(c.id));
    }
    return unifiedShelfCards;
  }, [activeCategoryId, currentFolderId, effectiveCategories, unifiedShelfCards]);

  const activeHostInFolder = useMemo(() => {
    if (activeRemoteHost?.cloudHost) return activeRemoteHost.cloudHost;
    if (!currentFolderId.startsWith('host:')) return null;
    const hostId = currentFolderId.split('|')[0].slice(5);
    return cloudHosts.find((h) => h.id === hostId) ?? null;
  }, [activeRemoteHost, cloudHosts, currentFolderId]);

  const activeEmployeeInFolder = useMemo(() => {
    if (!currentFolderId.startsWith('employee:')) return null;
    const empId = currentFolderId.split('|')[0].slice('employee:'.length);
    return employeesById.get(empId) ?? null;
  }, [currentFolderId, employeesById]);

  const activeGroupInFolder = useMemo(() => {
    if (!currentFolderId.startsWith('group:')) return null;
    const groupId = currentFolderId.split('|')[0].slice('group:'.length);
    return chatGroups.find((g) => g.id === groupId) ?? null;
  }, [chatGroups, currentFolderId]);

  const activeChannelInFolder = useMemo(() => {
    if (!currentFolderId.startsWith('channel:')) return null;
    const channelId = currentFolderId.split('|')[0].slice('channel:'.length);
    return channels.find((c) => c.id === channelId) ?? null;
  }, [channels, currentFolderId]);

  const storageSegments = useMemo(() => {
    const domains = overview?.domains ?? [];
    if (!domains.length || !overview?.totalBytes) return [];
    const nonEmpty = domains.filter((domain) => domain.bytes > 0);
    if (!nonEmpty.length) return [];
    const segments = nonEmpty.map((domain) => ({
      id: domain.id,
      pct: Math.max(3, Math.round((domain.bytes / overview.totalBytes) * 100)),
    }));
    const sum = segments.reduce((total, segment) => total + segment.pct, 0);
    if (sum <= 100 || sum === 0) return segments;
    return segments.map((segment) => ({ ...segment, pct: (segment.pct / sum) * 100 }));
  }, [overview]);

  const channelsById = useMemo(
    () => new Map(channels.map((channel) => [channel.id, channel])),
    [channels],
  );

  const onBackToConversation = useCallback(() => void act('view.close'), [act]);
  const onOpenAccess = useCallback((target: 'host') => setAccessDialog({ target }), []);
  const onOpenHostModal = useCallback((host?: CloudHost | null) => setHostModal({ open: true, host }), []);
  const onOpenAddHost = useCallback(() => setHostModal({ open: true, host: null }), []);
  const onOpenStorageModal = useCallback(() => setStorageModalOpen(true), []);
  const persistCategories = useCallback(
    async (next: LibraryCategory[]) => {
      const previous = localCategories ?? storeRef.current.preferences?.libraryCategories ?? [];
      setLocalCategories(next);
      try {
        await api.call('settings.set', { libraryCategories: next });
      } catch (err) {
        setLocalCategories(previous);
        showToast(err instanceof Error ? err.message : String(err));
        throw err;
      }
    },
    [localCategories, showToast],
  );
  const handleSelectCategory = useCallback(
    (categoryId: ActiveLibraryCategoryId) => {
      setActiveCategoryId(categoryId);
      setSearchQuery('');
      setSearchResult(null);
      if (categoryId === 'saved-clips') {
        navigateToFolder('saved-clips', lt('Saved Clips', '已收藏情报'));
        return;
      }
      if (categoryId === 'hosts') {
        handleExpandHosts();
        navigateToFolder('hosts', lt('Hosts & Devices', '主机与设备'));
        return;
      }
      const customCat = effectiveCategories.find((c) => c.id === categoryId);
      navigateToFolder(
        'root',
        customCat ? customCat.name : lt('All Spaces', '全部空间'),
      );
    },
    [effectiveCategories, handleExpandHosts, navigateToFolder],
  );
  const handleCreateCategory = useCallback((initialItemIds?: string[]) => {
    setCategoryModal({ open: true, mode: 'create', category: null, initialItemIds });
  }, []);
  const handleEditCategory = useCallback((category: LibraryCategory) => {
    setCategoryModal({ open: true, mode: 'edit', category });
  }, []);
  const handleSaveCategory = useCallback(
    async (category: LibraryCategory) => {
      const current = localCategories ?? storeRef.current.preferences?.libraryCategories ?? [];
      const exists = current.some((c) => c.id === category.id);
      const next = exists
        ? current.map((c) => (c.id === category.id ? category : c))
        : [...current, category];
      await persistCategories(next);
      setActiveCategoryId(category.id);
      navigateToFolder('root', category.name);
    },
    [localCategories, navigateToFolder, persistCategories],
  );
  const handleDeleteCategory = useCallback(
    async (categoryId: string) => {
      const current = localCategories ?? storeRef.current.preferences?.libraryCategories ?? [];
      const next = current.filter((c) => c.id !== categoryId);
      await persistCategories(next);
      if (activeCategoryId === categoryId) {
        setActiveCategoryId('all');
        navigateToFolder('root', lt('All Spaces', '全部空间'));
      }
    },
    [activeCategoryId, localCategories, navigateToFolder, persistCategories],
  );
  const handleToggleItemInCategory = useCallback(
    (categoryId: string, itemId: string) => {
      const current = localCategories ?? storeRef.current.preferences?.libraryCategories ?? [];
      const next = current.map((cat) => {
        if (cat.id !== categoryId) return cat;
        const has = cat.itemIds.includes(itemId);
        return {
          ...cat,
          itemIds: has ? cat.itemIds.filter((id) => id !== itemId) : [...cat.itemIds, itemId],
        };
      });
      void persistCategories(next).catch(() => {});
    },
    [localCategories, persistCategories],
  );
  const onToggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      saveLibraryPrefs({ sidebarCollapsed: next });
      return next;
    });
  }, []);
  const onCollapseSidebar = useCallback(() => {
    setSidebarCollapsed(true);
    saveLibraryPrefs({ sidebarCollapsed: true });
  }, []);
  const onClearSearch = useCallback(() => {
    setSearchQuery('');
    setSearchResult(null);
    searchResultsRef.current?.resetSelection();
    searchInputRef.current?.focus();
  }, []);
  const onSearchKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Escape') {
        if (searchQuery) {
          e.stopPropagation();
          setSearchQuery('');
          setSearchResult(null);
          searchResultsRef.current?.resetSelection();
        } else {
          searchInputRef.current?.blur();
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        searchResultsRef.current?.moveSelection(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        searchResultsRef.current?.moveSelection(-1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        searchResultsRef.current?.openActive();
      }
    },
    [searchQuery],
  );
  const onOpenChannelFeed = useCallback(
    (channelId: string) => void act('view.open', { kind: 'news', channelId }),
    [act],
  );
  const onOpenMkdir = useCallback(
    () => setFolderDialog({ kind: 'mkdir', initialValue: '', remoteHostName: activeRemoteHost?.name }),
    [activeRemoteHost?.name],
  );
  const onTriggerUpload = useCallback(() => uploadInputRef.current?.click(), []);
  const onEditHost = useCallback((host: CloudHost) => setHostModal({ open: true, host }), []);
  const onHostPermissions = useCallback(
    (host: CloudHost) => setAccessDialog({ target: 'host', resourceIds: [`host:${host.id}`] }),
    [],
  );
  const onRenameEntry = useCallback(
    (entry: AssetNode) => {
      const remoteName =
        entry.host?.kind === 'remote' ? entry.host.name : activeRemoteHost?.name;
      setFolderDialog({ kind: 'rename', node: entry, initialValue: entry.name, remoteHostName: remoteName });
    },
    [activeRemoteHost?.name],
  );
  const onOpenEntry = useCallback((entry: AssetNode) => void openAssetNode(entry), [openAssetNode]);
  const onTrashEntry = useCallback(
    (entry: AssetNode) => {
      const isRemoteEntry =
        entry.storage === 'remote' || entry.host?.kind === 'remote' || Boolean(activeRemoteHost);
      if (isRemoteEntry) {
        const remoteName =
          (entry.host?.kind === 'remote' ? entry.host.name : undefined) ||
          activeRemoteHost?.name ||
          lt('Cloud Host', '云主机');
        setFolderDialog({
          kind: 'trash-remote',
          node: entry,
          initialValue: entry.name,
          remoteHostName: remoteName,
        });
        return;
      }
      void trashNodeMutation(entry, mutationDepsRef.current);
    },
    [activeRemoteHost],
  );

  const onQuickLookClose = useCallback(
    (lastId: string | null) => {
      setQuickLook(null);
      if (lastId) {
        setSelectedId(lastId);
        if (viewMode === 'list') listTableRef.current?.scrollToEntryId(lastId);
        else shelfGridRef.current?.scrollToEntryId(lastId);
      }
    },
    [viewMode],
  );

  const onQuickLookOpenFull = useCallback(
    (entry: AssetNode) => {
      setQuickLook(null);
      void openAssetNode(entry);
    },
    [openAssetNode],
  );

  const onCloseFolderDialog = useCallback(() => setFolderDialog(null), []);
  const onSubmitFolderDialog = useCallback(
    (dialog: NonNullable<FolderDialogState>, value: string) =>
      submitFolderDialogMutation(dialog, value, mutationDepsRef.current),
    [],
  );
  const onCloseHostModal = useCallback(() => setHostModal({ open: false }), []);
  const onSavedHost = useCallback(
    (saved: CloudHost) => {
      setHostModal({ open: false });
      invalidateLibraryHostFolders();
      void refreshCatalogs(true);
      showToast(lt(`Saved host "${saved.name}"`, `已保存云主机「${saved.name}」`));
    },
    [refreshCatalogs, showToast],
  );
  const onRemovedHost = useCallback(() => {
    setHostModal({ open: false });
    invalidateLibraryHostFolders();
    if (currentFolderIdRef.current.startsWith('host:')) {
      navigateToFolder('root', lt('All Spaces', '全部空间'));
    }
    void refreshCatalogs(true);
  }, [navigateToFolder, refreshCatalogs]);
  const onOpenHostAccessFromModal = useCallback((hostId: string) => {
    setHostModal({ open: false });
    setAccessDialog({ target: 'host', resourceIds: [`host:${hostId}`] });
  }, []);
  const onCloseStorageModal = useCallback(() => setStorageModalOpen(false), []);
  const onRefreshOverviewModal = useCallback(() => void handleRefreshOverview(), [handleRefreshOverview]);
  const onCloseAccessDialog = useCallback(() => setAccessDialog(null), []);
  const onRefreshCatalogsModal = useCallback(() => void refreshCatalogs(true), [refreshCatalogs]);

  const activeLibTheme =
    store.preferences?.viewAppearance?.library?.theme ?? store.preferences?.theme ?? '';
  const libThemeDark =
    store.preferences?.shellTheme === 'system'
      ? typeof document !== 'undefined' && document.documentElement.dataset.shellTheme === 'dark'
      : ['default', 'black', 'space', 'midnight', 'sage'].includes(activeLibTheme);
  const wp = store.preferences?.messageWallpaper;
  const wallpaperPalette = wallpaperColors(wp, libThemeDark);
  const customWpDark = wallpaperIsDark(wallpaperPalette, libThemeDark);

  return (
    <section
      className={`library-view${sidebarCollapsed ? ' is-sidebar-collapsed' : ''}`}
      data-tone={libThemeDark ? 'dark' : 'light'}
      data-wallpaper-tone={wallpaperPalette.length ? (customWpDark ? 'dark' : 'light') : undefined}
      data-view-frozen={!active ? 'true' : undefined}
      style={!active ? { contain: 'layout style paint' } : undefined}
      aria-label={lt('Library', '资源库')}
      hidden={!active}
      inert={!active}
      onPointerDownCapture={(event) => {
        if ((event.target as Element | null)?.closest('.library-card-actions')) return;
        handleTelegramRipplePointerDown(event, '.library-nav-row, .library-file-card, .library-folder-card');
      }}
      onClickCapture={(event) => {
        if ((event.target as Element | null)?.closest('.library-card-actions')) return;
        handleTelegramRippleClick(event, '.library-nav-row, .library-file-card, .library-folder-card');
      }}
    >
      <MessageWallpaper settings={wp} dark={libThemeDark} />
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const list = Array.from(e.target.files ?? []);
          e.target.value = '';
          void handleUploadToCurrentFolder(list);
        }}
      />

      <LibrarySidebar
        collapsed={sidebarCollapsed}
        hasReturnTo={!embeddedInSettings && Boolean(view.returnTo)}
        hasActiveSubView={Boolean(documentTarget || inspectTarget)}
        currentFolderId={currentFolderId}
        allCards={unifiedShelfCards}
        savedClipCount={savedClips.length || undefined}
        onExpandHosts={handleExpandHosts}
        cloudHosts={cloudHosts}
        employeesById={employeesById}
        overview={overview}
        storageSegments={storageSegments}
        activeCategoryId={activeCategoryId}
        customCategories={effectiveCategories}
        onSelectCategory={handleSelectCategory}
        onCreateCategory={handleCreateCategory}
        onEditCategory={handleEditCategory}
        onDeleteCategory={(id) => void handleDeleteCategory(id)}
        onToggleItemInCategory={handleToggleItemInCategory}
        onBackToConversation={onBackToConversation}
        onCollapseSidebar={onCollapseSidebar}
        onNavigateToFolder={navigateToFolder}
        onOpenAccess={onOpenAccess}
        onOpenHostModal={onOpenHostModal}
        onEditHost={onEditHost}
        onHostPermissions={onHostPermissions}
        onOpenStorageModal={onOpenStorageModal}
      />

      <LibraryDropOverlay
        disabled={Boolean(documentTarget || inspectTarget)}
        canWriteCurrentFolder={canWriteCurrentFolder}
        onUploadToCurrentFolder={handleUploadToCurrentFolder}
      >
        {documentTarget ? (
          <Suspense fallback={<div style={{ flex: 1, minWidth: 0, minHeight: 0 }} />}>
            <LibraryDocumentViewer
              key={`${documentTarget.assetId}`}
              target={documentTarget}
              active={active}
              sidebarCollapsed={sidebarCollapsed}
              onToggleSidebar={onToggleSidebar}
              parentTrail={resolvedParentTrail}
              onSelectParentTrail={selectTrailFromViewer}
              registerBackHandler={registerViewerBack}
              onBack={closeViewerToShelf}
            />
          </Suspense>
        ) : inspectTarget ? (
          <Suspense fallback={<div style={{ flex: 1, minWidth: 0, minHeight: 0 }} />}>
            <LibraryFileInspector
              key={`${inspectTarget.assetRoot}|${inspectTarget.initialFile}`}
              target={inspectTarget}
              active={active}
              sidebarCollapsed={sidebarCollapsed}
              onToggleSidebar={onToggleSidebar}
              parentTrail={resolvedParentTrail}
              onSelectParentTrail={selectTrailFromViewer}
              registerBackHandler={registerViewerBack}
              onBack={closeViewerToShelf}
              onSaved={() => {
                invalidateLibraryFolderCache(currentFolderId);
                void loadCurrentFolder();
                void refreshCatalogs(true);
              }}
            />
          </Suspense>
        ) : (
          <>
            <LibraryTopbar
              sidebarCollapsed={sidebarCollapsed}
              currentTrail={currentTrail}
              resolveCrumbLabel={resolveCrumbLabel}
              canGoBack={canGoBack}
              canGoForward={canGoForward}
              searchQuery={searchQuery}
              searchInputRef={searchInputRef}
              viewMode={viewMode}
              currentFolderId={currentFolderId}
              canWriteCurrentFolder={canWriteCurrentFolder}
              activeHostInFolder={activeHostInFolder}
              busyAction={busyAction}
              onToggleSidebar={onToggleSidebar}
              onGoBack={goBack}
              onGoForward={goForward}
              onSelectTrail={pushTrail}
              onSearchChange={setSearchQuery}
              onSearchKeyDown={onSearchKeyDown}
              onClearSearch={onClearSearch}
              onViewModeChange={handleViewModeChange}
              onOpenChannelFeed={onOpenChannelFeed}
              onOpenHostSettings={onEditHost}
              onOpenMkdir={onOpenMkdir}
              onTriggerUpload={onTriggerUpload}
              onOpenAddHost={onOpenAddHost}
            />

            {searchQuery.trim() ? (
              <LibrarySearchResults
                ref={searchResultsRef}
                searchQuery={searchQuery}
                searchDomain={searchDomain}
                searchResult={searchResult}
                searching={searching}
                cloudHosts={cloudHosts}
                onDomainChange={setSearchDomain}
                onOpenHit={openSearchHit}
                onClearSearch={onClearSearch}
              />
            ) : (
              <>
                {currentFolderId === 'saved-clips' && savedClipsError && (
                  <div className="library-saved-clips-error" role="alert">
                    <span>{savedClipsError}</span>
                    <button
                      type="button"
                      className="library-topbar-action"
                      onClick={() => void loadSavedClips()}
                    >
                      <span>{lt('Retry', '重试')}</span>
                    </button>
                  </div>
                )}
                <LibraryShelfStage
                isRootCategory={isRootCategory}
                currentFolderId={currentFolderId}
                pageHeaderInfo={pageHeaderInfo}
                viewMode={viewMode}
                displayedRootCards={displayedRootCards}
                folderEntries={sortedFolderEntries}
                folderLoading={folderLoading}
                folderLoadingMore={folderLoadingMore}
                folderNextOffset={folderNextOffset}
                folderSort={folderSort}
                folderSortDir={folderSortDir}
                showHidden={showHidden}
                folderError={folderError}
                selectedId={selectedId}
                canWriteCurrentFolder={canWriteCurrentFolder}
                activeEmployeeInFolder={activeEmployeeInFolder}
                activeGroupInFolder={activeGroupInFolder}
                activeChannelInFolder={activeChannelInFolder}
                activeHostInFolder={activeHostInFolder}
                activeRemoteHost={activeRemoteHost}
                cloudHosts={cloudHosts}
                employeesById={employeesById}
                channelsById={channelsById}
                shelfScrollRef={shelfScrollRef}
                listScrollRef={listScrollRef}
                shelfGridRef={shelfGridRef}
                listTableRef={listTableRef}
                lastFolderNavAtRef={lastFolderNavAtRef}
                onSelectId={setSelectedId}
                onSortChange={handleFolderSortChange}
                onHeaderSort={handleHeaderSort}
                onShowHiddenChange={handleShowHiddenChange}
                onLoadMore={() => void loadMoreCurrentFolder()}
                onOpenShelfCard={openShelfCard}
                onOpenHostModal={onOpenHostModal}
                onEditHost={onEditHost}
                onHostPermissions={onHostPermissions}
                onOpenEntry={onOpenEntry}
                savedClips={savedClips}
                savedClipsLoading={savedClipsLoading}
                onOpenSavedClip={handleOpenSavedClip}
                onAskBotSavedClip={handleAskBotSavedClip}
                onQuickLookEntry={openQuickLookForEntry}
                onRenameEntry={onRenameEntry}
                onTrashEntry={onTrashEntry}
                  onTriggerUpload={onTriggerUpload}
                  showToast={showToast}
                />
              </>
            )}
          </>
        )}
      </LibraryDropOverlay>

      <LibraryModals
        active={active}
        folderDialog={folderDialog}
        hostModal={hostModal}
        storageModalOpen={storageModalOpen}
        accessDialog={accessDialog}
        quickLook={quickLook}
        overview={overview}
        overviewLoading={overviewLoading}
        busyAction={busyAction}
        onCloseFolderDialog={onCloseFolderDialog}
        onSubmitFolderDialog={onSubmitFolderDialog}
        onCloseHostModal={onCloseHostModal}
        onSavedHost={onSavedHost}
        onRemovedHost={onRemovedHost}
        onOpenHostAccessFromModal={onOpenHostAccessFromModal}
        onCloseStorageModal={onCloseStorageModal}
        onRefreshOverview={onRefreshOverviewModal}
        onSelectOverviewDomain={handleSelectOverviewDomain}
        onSelectOverviewFile={handleSelectOverviewFile}
        onCloseAccessDialog={onCloseAccessDialog}
        onRefreshCatalogs={onRefreshCatalogsModal}
        onQuickLookOpenFull={onQuickLookOpenFull}
        onQuickLookClose={onQuickLookClose}
      />

      <LibraryCategoryModal
        open={categoryModal.open}
        mode={categoryModal.mode}
        initialCategory={categoryModal.category}
        initialItemIds={categoryModal.initialItemIds}
        allCards={unifiedShelfCards}
        employeesById={employeesById}
        onClose={() => setCategoryModal((prev) => ({ ...prev, open: false }))}
        onSave={handleSaveCategory}
        onDelete={handleDeleteCategory}
      />
    </section>
  );
}, (prev, next) => {
  if (!prev.active && !next.active) return true;
  return (
    prev.active === next.active &&
    prev.embeddedInSettings === next.embeddedInSettings &&
    prev.lang === next.lang &&
    prev.view === next.view &&
    prev.act === next.act &&
    prev.store.preferences?.language === next.store.preferences?.language &&
    prev.store.preferences?.shellTheme === next.store.preferences?.shellTheme &&
    prev.store.preferences?.theme === next.store.preferences?.theme &&
    prev.store.preferences?.themeColor === next.store.preferences?.themeColor &&
    prev.store.preferences?.viewAppearance?.library?.theme === next.store.preferences?.viewAppearance?.library?.theme &&
    prev.store.preferences?.viewAppearance?.library?.themeColor === next.store.preferences?.viewAppearance?.library?.themeColor &&
    prev.store.preferences?.messageWallpaper === next.store.preferences?.messageWallpaper &&
    prev.navigationIntent?.intentId === next.navigationIntent?.intentId &&
    libraryItemOrderEqual(
      prev.store.preferences?.libraryItemOrder,
      next.store.preferences?.libraryItemOrder,
    ) &&
    libraryCategoriesEqual(
      prev.store.preferences?.libraryCategories,
      next.store.preferences?.libraryCategories,
    ) &&
    librarySessionsKey(prev.store.sessions) === librarySessionsKey(next.store.sessions)
  );
});

export const LibraryView = memo(function LibraryView(props: LibraryViewProps) {
  const { language } = useI18n();
  const lang = language || interfaceLanguage();
  return <LibraryViewInner {...props} lang={lang} />;
});
