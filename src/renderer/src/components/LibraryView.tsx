import '../styles/library-native.css';
import '../styles/settings-library-craft.css';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AssetNode } from '../../../shared/asset-schema';
import type { HubNavigationIntent } from '../../../shared/hub-entity';
import type { LibrarySearchItem } from '../../../shared/library-api';
import type { LibraryCategory } from '../../../shared/preferences';
import type { StoredSession } from '../../../shared/types';
import type { ViewState } from '../../../shared/view';
import { emitAmbientFeedback } from '../chat/ambientFeedback';
import { MessageWallpaper, wallpaperColors, wallpaperIsDark } from '../chat/MessageWallpaper';
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../chat/telegramRipple';
import { interfaceLanguage } from '../i18n';
import { LibraryBulkActions, useLibraryBulkActions } from '../library/LibraryBulkActions';
import { LibraryDetailInspector } from '../library/LibraryDetailInspector';
import { LibraryDropOverlay } from '../library/LibraryDropOverlay';
import { LibraryFilterBar } from '../library/LibraryFilterBar';
import { LibrarySearchResults, type LibrarySearchResultsHandle } from '../library/LibrarySearchResults';
import { LibraryShelfStage } from '../library/LibraryShelfStage';
import { LibrarySidebar, type ActiveLibraryCategoryId } from '../library/LibrarySidebar';
import {
  invalidateLibraryFolderCache,
  loadLibraryPrefs,
  saveLibraryPrefs,
} from '../library/libraryCache';
import { lt, useI18n } from '../library/libraryText';
import {
  defaultSortDir,
  type FolderSort,
  type FolderSortDir,
  type LibraryViewMode,
} from '../library/libraryTypes';
import type {
  Action,
  DocumentViewTarget,
  InspectTarget,
  ShelfFolderCard,
} from '../library/libraryViewModel';
import { openAssetNodeTarget, openSearchHitTarget, type OpenTargetDeps } from '../library/resolveOpenTarget';
import { useLibraryNavigation } from '../library/useLibraryNavigation';
import { useLibraryQuery } from '../library/useLibraryQuery';
import { activeDialog } from '../office/useDialogFocus';
import {
  resolveScopedPortalContainer,
  resolveScopedRoot,
  useHostRuntime,
} from '../runtime/hostContext';
import { useEmployeesMap, usePreferencesSlice } from '../state/appStore';

const queryActiveDialog: (scopeEl?: Element | null) => HTMLElement | undefined = activeDialog;

export type LibraryViewProps = {
  view: ViewState;
  act: Action;
  active?: boolean;
  embeddedInSettings?: boolean;
  navigationIntent?: HubNavigationIntent | null;
};

const LibraryViewInner = memo(function LibraryViewInner({
  view,
  act,
  active = true,
  embeddedInSettings = false,
  navigationIntent = null,
  lang,
}: LibraryViewProps & { lang: ReturnType<typeof interfaceLanguage> }) {
  const host = useHostRuntime();
  const libRootRef = useRef<HTMLElement>(null);
  const [, setThemeTick] = useState(0);
  const preferences = usePreferencesSlice();
  useEffect(() => {
    if (preferences?.shellTheme !== 'system' || typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const target = host.rootElement ?? resolveScopedRoot(libRootRef.current);
    const observer = new MutationObserver(() => setThemeTick((v) => v + 1));
    observer.observe(target, { attributes: true, attributeFilter: ['data-shell-theme', 'data-theme'] });
    return () => observer.disconnect();
  }, [host.rootElement, preferences?.shellTheme]);
  const sliceEmployeesMap = useEmployeesMap();
  const employeesById = useMemo<Map<string, StoredSession>>(
    () => new Map(sliceEmployeesMap),
    [sliceEmployeesMap],
  );
  const sessions = useMemo<StoredSession[]>(
    () => Array.from(sliceEmployeesMap.values()),
    [sliceEmployeesMap],
  );

  const initialPrefs = useMemo(() => loadLibraryPrefs(), []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(initialPrefs.sidebarCollapsed);
  const [activeCategoryId, setActiveCategoryId] = useState<ActiveLibraryCategoryId>(() =>
    view.librarySection === 'hosts' || view.libraryHostId ? 'hosts' : 'all',
  );
  const [viewMode, setViewMode] = useState<LibraryViewMode>(initialPrefs.viewMode);
  const [folderSort, setFolderSort] = useState<FolderSort>(initialPrefs.folderSort);
  const [folderSortDir, setFolderSortDir] = useState<FolderSortDir>(initialPrefs.folderSortDir);
  const [showHidden, setShowHidden] = useState<boolean>(initialPrefs.showHidden);
  const [documentTarget, setDocumentTarget] = useState<DocumentViewTarget | null>(view.libraryDocument ?? null);
  const [inspectTarget, setInspectTarget] = useState<InspectTarget | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchResultsRef = useRef<LibrarySearchResultsHandle>(null);
  const modalOpenRef = useRef(false);
  const openDepsRef = useRef<OpenTargetDeps>(null as unknown as OpenTargetDeps);
  const openingAssetRef = useRef<string | null>(null);
  const openingReleaseTimerRef = useRef<number>(0);
  const openSeqRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(
    () => () => {
      if (openingReleaseTimerRef.current) window.clearTimeout(openingReleaseTimerRef.current);
    },
    [],
  );

  const isLibraryViewTarget =
    view.kind === 'library' || (view.kind === 'settings' && view.settings === 'library');
  const [searchQueryBridge, setSearchQueryBridge] = useState(
    isLibraryViewTarget ? (view.libraryQuery ?? '') : '',
  );
  const resetSearchBridgeRef = useRef<() => void>(() => {});

  const nav = useLibraryNavigation({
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
    searchQuery: searchQueryBridge,
    setSearchQuery: setSearchQueryBridge,
    resetSearchResult: () => resetSearchBridgeRef.current(),
    searchInputRef,
    setSelectedId,
    modalOpenRef,
    openDepsRef,
    openingAssetRef,
  });

  const persistedCategories = preferences?.libraryCategories;
  const [localCategories, setLocalCategories] = useState<LibraryCategory[] | null>(null);
  const effectiveCategories = useMemo<LibraryCategory[]>(
    () => localCategories ?? (persistedCategories ? [...persistedCategories] : []),
    [localCategories, persistedCategories],
  );
  const query = useLibraryQuery({
    active,
    lang,
    sessions,
    employeesById,
    persistedItemOrder: preferences?.libraryItemOrder,
    effectiveCategories,
    activeCategoryId,
    currentFolderId: nav.currentFolderId,
    currentCrumb: nav.currentCrumb,
    isRootCategory: nav.isRootCategory,
    folderSort,
    folderSortDir,
    showHidden,
    documentTarget,
    inspectTarget,
    initialSearchQuery: searchQueryBridge,
  });

  useEffect(() => {
    if (query.searchQuery !== searchQueryBridge) {
      query.setSearchQuery(searchQueryBridge);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQueryBridge]);

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchQueryBridge(next);
      query.setSearchQuery(next);
    },
    [query],
  );
  resetSearchBridgeRef.current = query.resetSearchResult;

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

  openDepsRef.current = {
    act,
    cloudHosts: query.cloudHosts,
    currentCrumb: nav.currentCrumb,
    currentFolderId: nav.currentFolderId,
    openSeqRef,
    resolveCrumbLabel: query.resolveCrumbLabel,
    drillIntoSubfolder: nav.drillIntoSubfolder,
    navigateToFolder: nav.navigateToFolder,
    loadCurrentFolder: query.loadCurrentFolder,
    refreshCatalogs: () => query.refreshCatalogs(true),
    loadOverview: query.loadOverview,
    setDocumentTarget: (target) => {
      if (target) setInspectTarget(null);
      setDocumentTarget(target);
    },
    setInspectTarget: (target) => {
      if (target) setDocumentTarget(null);
      setInspectTarget(target);
    },
    clearSearch: () => {
      handleSearchChange('');
      query.resetSearchResult();
    },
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

  const openSearchHit = useCallback(async (hit: LibrarySearchItem) => {
    await openSearchHitTarget(hit, openDepsRef.current);
  }, []);

  const bulk = useLibraryBulkActions({
    active,
    act,
    viewMode,
    currentFolderId: nav.currentFolderId,
    currentFolderIdRef: query.currentFolderIdRef,
    activeCategoryId,
    setActiveCategoryId,
    persistedCategories,
    localCategories,
    setLocalCategories,
    activeRemoteHost: query.activeRemoteHost,
    sortedFolderEntries: query.sortedFolderEntries,
    listTableRef: nav.listTableRef,
    shelfGridRef: nav.shelfGridRef,
    setSelectedId,
    setSearchQuery: handleSearchChange,
    resetSearchResult: query.resetSearchResult,
    handleExpandHosts: query.handleExpandHosts,
    navigateToFolder: nav.navigateToFolder,
    loadCurrentFolder: query.loadCurrentFolder,
    refreshCatalogs: query.refreshCatalogs,
    loadOverview: query.loadOverview,
    handleRefreshOverview: query.handleRefreshOverview,
    openAssetNode,
    openSearchHit,
    showToast,
  });
  modalOpenRef.current = bulk.modalOpen;

  const displayedRootCards = useMemo(() => {
    const customCat = bulk.effectiveCategories.find((c) => c.id === activeCategoryId);
    if (customCat && nav.currentFolderId !== 'hosts') {
      const allowed = new Set(customCat.itemIds);
      return query.unifiedShelfCards.filter((c) => allowed.has(c.id));
    }
    return query.displayedRootCards;
  }, [activeCategoryId, bulk.effectiveCategories, nav.currentFolderId, query.displayedRootCards, query.unifiedShelfCards]);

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

  useEffect(() => {
    if (host.mode === 'embedded' && !host.visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !activeRef.current || modalOpenRef.current) return;
      const libEl = libRootRef.current;
      if (libEl?.closest('[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"]')) {
        return;
      }
      const scopeRoot = host.rootElement ?? resolveScopedRoot(libEl);
      if (scopeRoot?.dataset.hostVisible === 'false') return;
      const portalRoot = host.portalContainer ?? resolveScopedPortalContainer(scopeRoot);
      if (host.mode === 'embedded' || scopeRoot?.dataset.hostMode === 'embedded') {
        if (!host.visible) return;
        const isTop = (n: Node | null) =>
          !n || n === document || n === document.body || n === document.documentElement;
        const inScope = (n: Node | null) =>
          Boolean(
            n &&
              !isTop(n) &&
              (scopeRoot?.contains(n) ||
                (portalRoot && portalRoot !== document.body && portalRoot.contains(n))),
          );
        const targetNode = e.target instanceof Node ? e.target : null;
        if (!(!isTop(targetNode) ? inScope(targetNode) : inScope(document.activeElement))) {
          return;
        }
      }
      const candidate = queryActiveDialog(scopeRoot);
      const blocker =
        candidate &&
        (host.mode !== 'embedded' ||
          scopeRoot?.contains(candidate) ||
          Boolean(portalRoot && portalRoot !== document.body && portalRoot.contains(candidate)))
          ? candidate
          : undefined;
      if (blocker && !blocker.classList.contains('view-preferences-panel')) {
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
  }, [host.mode, host.portalContainer, host.rootElement, host.visible]);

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
  const onBackToConversation = useCallback(() => void act('view.close'), [act]);
  const openShelfCard = useCallback(
    (card: ShelfFolderCard) => nav.drillIntoSubfolder(card.id, card.title),
    [nav],
  );
  const resolvedParentTrail = useMemo(
    () => nav.currentTrail.map((crumb) => ({ id: crumb.id, label: query.resolveCrumbLabel(crumb) })),
    [nav.currentTrail, query],
  );

  const scopedRoot =
    host.rootElement ?? (typeof document !== 'undefined' ? resolveScopedRoot(libRootRef.current) : null);
  const activeLibTheme = preferences?.viewAppearance?.library?.theme ?? preferences?.theme ?? '';
  const libThemeDark =
    host.themeSource === 'host' && host.hostTheme
      ? host.hostTheme === 'dark'
      : preferences?.shellTheme === 'dark' ||
        (preferences?.shellTheme === 'system'
          ? Boolean(scopedRoot && scopedRoot.dataset.shellTheme === 'dark')
          : ['default', 'black', 'space', 'midnight', 'sage'].includes(activeLibTheme));
  const wp = preferences?.messageWallpaper;
  const wallpaperPalette = wallpaperColors(wp, libThemeDark);
  const customWpDark = wallpaperIsDark(wallpaperPalette, libThemeDark);

  return (
    <section
      ref={libRootRef}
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

      <LibrarySidebar
        collapsed={sidebarCollapsed}
        hasReturnTo={!embeddedInSettings && Boolean(view.returnTo)}
        hasActiveSubView={Boolean(documentTarget || inspectTarget)}
        currentFolderId={nav.currentFolderId}
        allCards={query.unifiedShelfCards}
        savedClipCount={query.savedClips.length || undefined}
        onExpandHosts={query.handleExpandHosts}
        cloudHosts={query.cloudHosts}
        employeesById={employeesById}
        overview={query.overview}
        storageSegments={query.storageSegments}
        activeCategoryId={activeCategoryId}
        customCategories={bulk.effectiveCategories}
        onSelectCategory={bulk.handleSelectCategory}
        onCreateCategory={bulk.handleCreateCategory}
        onEditCategory={bulk.handleEditCategory}
        onDeleteCategory={(id) => void bulk.handleDeleteCategory(id)}
        onToggleItemInCategory={bulk.handleToggleItemInCategory}
        onBackToConversation={onBackToConversation}
        onCollapseSidebar={onCollapseSidebar}
        onNavigateToFolder={nav.navigateToFolder}
        onOpenAccess={bulk.onOpenAccess}
        onOpenHostModal={bulk.onOpenHostModal}
        onEditHost={bulk.onEditHost}
        onHostPermissions={bulk.onHostPermissions}
        onOpenStorageModal={bulk.onOpenStorageModal}
      />

      <LibraryDropOverlay
        disabled={Boolean(documentTarget || inspectTarget)}
        canWriteCurrentFolder={query.canWriteCurrentFolder}
        onUploadToCurrentFolder={bulk.handleUploadToCurrentFolder}
      >
        {documentTarget || inspectTarget ? (
          <LibraryDetailInspector
            active={active}
            documentTarget={documentTarget}
            inspectTarget={inspectTarget}
            sidebarCollapsed={sidebarCollapsed}
            resolvedParentTrail={resolvedParentTrail}
            onToggleSidebar={onToggleSidebar}
            onSelectParentTrail={nav.selectTrailFromViewer}
            onRegisterBackHandler={nav.registerViewerBack}
            onCloseToShelf={nav.closeViewerToShelf}
            onInspectorSaved={() => {
              invalidateLibraryFolderCache(nav.currentFolderId);
              void query.loadCurrentFolder();
              void query.refreshCatalogs(true);
            }}
          />
        ) : (
          <>
            <LibraryFilterBar
              sidebarCollapsed={sidebarCollapsed}
              currentTrail={nav.currentTrail}
              resolveCrumbLabel={query.resolveCrumbLabel}
              canGoBack={nav.canGoBack}
              canGoForward={nav.canGoForward}
              searchQuery={query.searchQuery}
              searchInputRef={searchInputRef}
              searchResultsRef={searchResultsRef}
              viewMode={viewMode}
              currentFolderId={nav.currentFolderId}
              canWriteCurrentFolder={query.canWriteCurrentFolder}
              activeHostInFolder={query.activeHostInFolder}
              busyAction={bulk.busyAction}
              savedClipsError={query.savedClipsError}
              onToggleSidebar={onToggleSidebar}
              onGoBack={nav.goBack}
              onGoForward={nav.goForward}
              onSelectTrail={nav.pushTrail}
              onSearchChange={handleSearchChange}
              onResetSearchResult={query.resetSearchResult}
              onViewModeChange={handleViewModeChange}
              onOpenInBots={bulk.onOpenInBots}
              onOpenHostSettings={bulk.onEditHost}
              onOpenMkdir={bulk.onOpenMkdir}
              onTriggerUpload={bulk.onTriggerUpload}
              onOpenAddHost={bulk.onOpenAddHost}
              onRetrySavedClips={() => void query.loadSavedClips()}
            />

            {query.searchQuery.trim() ? (
              <LibrarySearchResults
                ref={searchResultsRef}
                searchQuery={query.searchQuery}
                searchDomain={query.searchDomain}
                searchResult={query.searchResult}
                searching={query.searching}
                cloudHosts={query.cloudHosts}
                onDomainChange={query.setSearchDomain}
                onOpenHit={openSearchHit}
                onClearSearch={() => {
                  handleSearchChange('');
                  query.resetSearchResult();
                  searchResultsRef.current?.resetSelection();
                  searchInputRef.current?.focus();
                }}
              />
            ) : (
              <LibraryShelfStage
                isRootCategory={nav.isRootCategory}
                currentFolderId={nav.currentFolderId}
                pageHeaderInfo={query.pageHeaderInfo}
                viewMode={viewMode}
                displayedRootCards={displayedRootCards}
                folderEntries={query.sortedFolderEntries}
                folderLoading={query.folderLoading}
                folderLoadingMore={query.folderLoadingMore}
                folderNextOffset={query.folderNextOffset}
                folderSort={folderSort}
                folderSortDir={folderSortDir}
                showHidden={showHidden}
                folderError={query.folderError}
                selectedId={selectedId}
                canWriteCurrentFolder={query.canWriteCurrentFolder}
                activeEmployeeInFolder={query.activeEmployeeInFolder}
                activeGroupInFolder={query.activeGroupInFolder}
                activeChannelInFolder={query.activeChannelInFolder}
                activeHostInFolder={query.activeHostInFolder}
                activeRemoteHost={query.activeRemoteHost}
                cloudHosts={query.cloudHosts}
                employeesById={employeesById}
                channelsById={query.channelsById}
                shelfScrollRef={nav.shelfScrollRef}
                listScrollRef={nav.listScrollRef}
                shelfGridRef={nav.shelfGridRef}
                listTableRef={nav.listTableRef}
                lastFolderNavAtRef={nav.lastFolderNavAtRef}
                onSelectId={setSelectedId}
                onSortChange={handleFolderSortChange}
                onHeaderSort={handleHeaderSort}
                onShowHiddenChange={handleShowHiddenChange}
                onLoadMore={() => void query.loadMoreCurrentFolder()}
                onOpenShelfCard={openShelfCard}
                onOpenHostModal={bulk.onOpenHostModal}
                onEditHost={bulk.onEditHost}
                onHostPermissions={bulk.onHostPermissions}
                onOpenEntry={bulk.onOpenEntry}
                savedClips={query.savedClips}
                savedClipsLoading={query.savedClipsLoading}
                onOpenSavedClip={query.handleOpenSavedClip}
                onAskBotSavedClip={query.handleAskBotSavedClip}
                onQuickLookEntry={bulk.openQuickLookForEntry}
                onRenameEntry={bulk.onRenameEntry}
                onTrashEntry={bulk.onTrashEntry}
                onTriggerUpload={bulk.onTriggerUpload}
                showToast={showToast}
              />
            )}
          </>
        )}
      </LibraryDropOverlay>

      <LibraryBulkActions
        active={active}
        uploadInputRef={bulk.uploadInputRef}
        onUploadFiles={(list) => void bulk.handleUploadToCurrentFolder(list)}
        folderDialog={bulk.folderDialog}
        hostModal={bulk.hostModal}
        storageModalOpen={bulk.storageModalOpen}
        accessDialog={bulk.accessDialog}
        quickLook={bulk.quickLook}
        overview={query.overview}
        overviewLoading={query.overviewLoading}
        busyAction={bulk.busyAction}
        categoryModal={bulk.categoryModal}
        allCards={query.unifiedShelfCards}
        employeesById={employeesById}
        onCloseFolderDialog={bulk.onCloseFolderDialog}
        onSubmitFolderDialog={bulk.onSubmitFolderDialog}
        onCloseHostModal={bulk.onCloseHostModal}
        onSavedHost={bulk.onSavedHost}
        onRemovedHost={bulk.onRemovedHost}
        onOpenHostAccessFromModal={bulk.onOpenHostAccessFromModal}
        onCloseStorageModal={bulk.onCloseStorageModal}
        onRefreshOverview={bulk.onRefreshOverviewModal}
        onSelectOverviewDomain={bulk.handleSelectOverviewDomain}
        onSelectOverviewFile={bulk.handleSelectOverviewFile}
        onCloseAccessDialog={bulk.onCloseAccessDialog}
        onRefreshCatalogs={bulk.onRefreshCatalogsModal}
        onQuickLookOpenFull={bulk.onQuickLookOpenFull}
        onQuickLookClose={bulk.onQuickLookClose}
        onCloseCategoryModal={bulk.onCloseCategoryModal}
        onSaveCategory={bulk.handleSaveCategory}
        onDeleteCategory={bulk.handleDeleteCategory}
      />
    </section>
  );
});

export const LibraryView = memo(function LibraryView(props: LibraryViewProps) {
  const { language } = useI18n();
  const lang = language || interfaceLanguage();
  return <LibraryViewInner {...props} lang={lang} />;
});
