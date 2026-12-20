import { memo, useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { AssetNode } from '../../../shared/asset-schema';
import type {
  LibraryDomainSummary,
  LibraryFileHighlight,
  LibraryOverview as OverviewData,
  LibrarySearchItem,
} from '../../../shared/library-api';
import type { LibraryCategory } from '../../../shared/preferences';
import type { CloudHost } from '../../../shared/remote';
import type { StoredSession } from '../../../shared/types';
import { api } from '../api';
import { LibraryCategoryModal } from './LibraryCategoryModal';
import type { LibraryListTableHandle } from './LibraryListTable';
import { LibraryModals } from './LibraryModals';
import type { LibraryShelfGridHandle } from './LibraryShelfGrid';
import type { ActiveLibraryCategoryId } from './LibrarySidebar';
import { invalidateLibraryHostFolders } from './libraryCache';
import {
  submitFolderDialogMutation,
  trashNodeMutation,
  uploadToCurrentFolderMutation,
  type MutationDeps,
} from './libraryMutations';
import { lt } from './libraryText';
import type {
  AccessDialogState,
  FolderDialogState,
  HostModalState,
  LibraryViewMode,
} from './libraryTypes';
import type { Action, Crumb, RemoteHostSummary, ShelfFolderCard } from './libraryViewModel';

export function useLibraryBulkActions({
  active,
  act,
  viewMode,
  currentFolderId,
  currentFolderIdRef,
  activeCategoryId,
  setActiveCategoryId,
  persistedCategories,
  localCategories,
  setLocalCategories,
  activeRemoteHost,
  sortedFolderEntries,
  listTableRef,
  shelfGridRef,
  setSelectedId,
  setSearchQuery,
  resetSearchResult,
  handleExpandHosts,
  navigateToFolder,
  loadCurrentFolder,
  refreshCatalogs,
  loadOverview,
  handleRefreshOverview,
  openAssetNode,
  openSearchHit,
  showToast,
}: {
  active: boolean;
  act: Action;
  viewMode: LibraryViewMode;
  currentFolderId: string;
  currentFolderIdRef: RefObject<string>;
  activeCategoryId: ActiveLibraryCategoryId;
  setActiveCategoryId: Dispatch<SetStateAction<ActiveLibraryCategoryId>>;
  persistedCategories: readonly LibraryCategory[] | undefined;
  localCategories: LibraryCategory[] | null;
  setLocalCategories: Dispatch<SetStateAction<LibraryCategory[] | null>>;
  activeRemoteHost: RemoteHostSummary | null;
  sortedFolderEntries: AssetNode[];
  listTableRef: RefObject<LibraryListTableHandle | null>;
  shelfGridRef: RefObject<LibraryShelfGridHandle | null>;
  setSelectedId: Dispatch<SetStateAction<string | null>>;
  setSearchQuery: (next: string) => void;
  resetSearchResult: () => void;
  handleExpandHosts: () => void;
  navigateToFolder: (folderId: string, label: string, parentTrail?: Crumb[]) => void;
  loadCurrentFolder: () => Promise<void>;
  refreshCatalogs: (force?: boolean) => Promise<void>;
  loadOverview: (refresh?: boolean) => Promise<void>;
  handleRefreshOverview: () => Promise<void>;
  openAssetNode: (node: AssetNode) => Promise<void>;
  openSearchHit: (hit: LibrarySearchItem) => Promise<void>;
  showToast: (text: string, undo?: () => void) => void;
}) {
  const [categoryModal, setCategoryModal] = useState<{
    open: boolean;
    mode: 'create' | 'edit';
    category?: LibraryCategory | null;
    initialItemIds?: string[];
  }>({ open: false, mode: 'create' });
  const [quickLook, setQuickLook] = useState<{ files: AssetNode[]; initialIndex: number } | null>(null);
  const [hostModal, setHostModal] = useState<HostModalState>({ open: false });
  const [storageModalOpen, setStorageModalOpen] = useState(false);
  const [accessDialog, setAccessDialog] = useState<AccessDialogState>(null);
  const [folderDialog, setFolderDialog] = useState<FolderDialogState>(null);
  const [busyAction, setBusyAction] = useState(false);
  const uploadInputRef = useRef<HTMLInputElement>(null);

  const persistedCategoriesRef = useRef(persistedCategories);
  persistedCategoriesRef.current = persistedCategories;

  useEffect(() => {
    setLocalCategories(null);
  }, [persistedCategories]);

  const effectiveCategories = useMemo<LibraryCategory[]>(
    () => localCategories ?? (persistedCategories ? [...persistedCategories] : []),
    [localCategories, persistedCategories],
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
  }, [activeCategoryId, effectiveCategories, setActiveCategoryId]);

  useEffect(() => {
    if (active) return;
    setFolderDialog(null);
    setHostModal((prev) => (prev.open || prev.host !== undefined ? { open: false } : prev));
    setStorageModalOpen(false);
    setAccessDialog(null);
    setQuickLook(null);
  }, [active]);

  useEffect(() => {
    if (storageModalOpen) void loadOverview();
  }, [storageModalOpen, loadOverview]);

  const modalOpen =
    folderDialog !== null ||
    hostModal.open ||
    storageModalOpen ||
    accessDialog !== null ||
    quickLook !== null;

  const mutationDepsRef = useRef<MutationDeps>(null as unknown as MutationDeps);
  mutationDepsRef.current = {
    currentFolderId,
    remoteHostName: activeRemoteHost?.name,
    loadCurrentFolder,
    refreshCatalogs,
    loadOverview,
    setBusyAction,
    setFolderDialog,
    showToast,
  };

  const handleUploadToCurrentFolder = useCallback(
    (files: FileList | File[] | null) => uploadToCurrentFolderMutation(files, mutationDepsRef.current),
    [],
  );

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
    [setSelectedId, sortedFolderEntries],
  );

  const persistCategories = useCallback(
    async (next: LibraryCategory[]) => {
      const previous = localCategories ?? [...(persistedCategoriesRef.current ?? [])];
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
      resetSearchResult();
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
      navigateToFolder('root', customCat ? customCat.name : lt('All Spaces', '全部空间'));
    },
    [effectiveCategories, handleExpandHosts, navigateToFolder, resetSearchResult, setActiveCategoryId, setSearchQuery],
  );

  const handleCreateCategory = useCallback((initialItemIds?: string[]) => {
    setCategoryModal({ open: true, mode: 'create', category: null, initialItemIds });
  }, []);
  const handleEditCategory = useCallback((category: LibraryCategory) => {
    setCategoryModal({ open: true, mode: 'edit', category });
  }, []);

  const handleSaveCategory = useCallback(
    async (category: LibraryCategory) => {
      const current = localCategories ?? [...(persistedCategoriesRef.current ?? [])];
      const exists = current.some((c) => c.id === category.id);
      const next = exists
        ? current.map((c) => (c.id === category.id ? category : c))
        : [...current, category];
      await persistCategories(next);
      setActiveCategoryId(category.id);
      navigateToFolder('root', category.name);
    },
    [localCategories, navigateToFolder, persistCategories, setActiveCategoryId],
  );

  const handleDeleteCategory = useCallback(
    async (categoryId: string) => {
      const current = localCategories ?? [...(persistedCategoriesRef.current ?? [])];
      const next = current.filter((c) => c.id !== categoryId);
      await persistCategories(next);
      if (activeCategoryId === categoryId) {
        setActiveCategoryId('all');
        navigateToFolder('root', lt('All Spaces', '全部空间'));
      }
    },
    [activeCategoryId, localCategories, navigateToFolder, persistCategories, setActiveCategoryId],
  );

  const handleToggleItemInCategory = useCallback(
    (categoryId: string, itemId: string) => {
      const current = localCategories ?? [...(persistedCategoriesRef.current ?? [])];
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

  const onOpenInBots = useCallback(
    (target: { kind: 'employee' | 'group'; id: string }) => {
      if (target.kind === 'employee') {
        void act('view.open', { kind: 'messages', employee: target.id });
      } else {
        void act('view.open', { kind: 'messages', chatId: target.id });
      }
    },
    [act],
  );

  const onOpenAccess = useCallback((target: 'host') => setAccessDialog({ target }), []);
  const onOpenHostModal = useCallback((host?: CloudHost | null) => setHostModal({ open: true, host }), []);
  const onOpenAddHost = useCallback(() => setHostModal({ open: true, host: null }), []);
  const onOpenStorageModal = useCallback(() => setStorageModalOpen(true), []);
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
      const remoteName = entry.host?.kind === 'remote' ? entry.host.name : activeRemoteHost?.name;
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
    [listTableRef, setSelectedId, shelfGridRef, viewMode],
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
  }, [currentFolderIdRef, navigateToFolder, refreshCatalogs]);
  const onOpenHostAccessFromModal = useCallback((hostId: string) => {
    setHostModal({ open: false });
    setAccessDialog({ target: 'host', resourceIds: [`host:${hostId}`] });
  }, []);
  const onCloseStorageModal = useCallback(() => setStorageModalOpen(false), []);
  const onRefreshOverviewModal = useCallback(() => void handleRefreshOverview(), [handleRefreshOverview]);
  const onCloseAccessDialog = useCallback(() => setAccessDialog(null), []);
  const onRefreshCatalogsModal = useCallback(() => void refreshCatalogs(true), [refreshCatalogs]);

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

  const onCloseCategoryModal = useCallback(
    () => setCategoryModal((prev) => ({ ...prev, open: false })),
    [],
  );

  return {
    effectiveCategories,
    categoryModal,
    quickLook,
    hostModal,
    storageModalOpen,
    accessDialog,
    folderDialog,
    busyAction,
    modalOpen,
    uploadInputRef,
    handleUploadToCurrentFolder,
    openQuickLookForEntry,
    handleSelectCategory,
    handleCreateCategory,
    handleEditCategory,
    handleSaveCategory,
    handleDeleteCategory,
    handleToggleItemInCategory,
    onOpenInBots,
    onOpenAccess,
    onOpenHostModal,
    onOpenAddHost,
    onOpenStorageModal,
    onOpenMkdir,
    onTriggerUpload,
    onEditHost,
    onHostPermissions,
    onRenameEntry,
    onOpenEntry,
    onTrashEntry,
    onQuickLookClose,
    onQuickLookOpenFull,
    onCloseFolderDialog,
    onSubmitFolderDialog,
    onCloseHostModal,
    onSavedHost,
    onRemovedHost,
    onOpenHostAccessFromModal,
    onCloseStorageModal,
    onRefreshOverviewModal,
    onCloseAccessDialog,
    onRefreshCatalogsModal,
    handleSelectOverviewDomain,
    handleSelectOverviewFile,
    onCloseCategoryModal,
  };
}

export const LibraryBulkActions = memo(function LibraryBulkActions({
  active,
  uploadInputRef,
  onUploadFiles,
  folderDialog,
  hostModal,
  storageModalOpen,
  accessDialog,
  quickLook,
  overview,
  overviewLoading,
  busyAction,
  categoryModal,
  allCards,
  employeesById,
  onCloseFolderDialog,
  onSubmitFolderDialog,
  onCloseHostModal,
  onSavedHost,
  onRemovedHost,
  onOpenHostAccessFromModal,
  onCloseStorageModal,
  onRefreshOverview,
  onSelectOverviewDomain,
  onSelectOverviewFile,
  onCloseAccessDialog,
  onRefreshCatalogs,
  onQuickLookOpenFull,
  onQuickLookClose,
  onCloseCategoryModal,
  onSaveCategory,
  onDeleteCategory,
}: {
  active: boolean;
  uploadInputRef: RefObject<HTMLInputElement | null>;
  onUploadFiles: (files: File[]) => void;
  folderDialog: FolderDialogState;
  hostModal: HostModalState;
  storageModalOpen: boolean;
  accessDialog: AccessDialogState;
  quickLook: { files: AssetNode[]; initialIndex: number } | null;
  overview: OverviewData | null;
  overviewLoading: boolean;
  busyAction: boolean;
  categoryModal: {
    open: boolean;
    mode: 'create' | 'edit';
    category?: LibraryCategory | null;
    initialItemIds?: string[];
  };
  allCards: ShelfFolderCard[];
  employeesById: Map<string, StoredSession>;
  onCloseFolderDialog: () => void;
  onSubmitFolderDialog: (dialog: NonNullable<FolderDialogState>, value: string) => Promise<void>;
  onCloseHostModal: () => void;
  onSavedHost: (saved: CloudHost) => void;
  onRemovedHost: () => void;
  onOpenHostAccessFromModal: (hostId: string) => void;
  onCloseStorageModal: () => void;
  onRefreshOverview: () => void;
  onSelectOverviewDomain: (domain: LibraryDomainSummary) => void;
  onSelectOverviewFile: (file: LibraryFileHighlight) => void;
  onCloseAccessDialog: () => void;
  onRefreshCatalogs: () => void;
  onQuickLookOpenFull: (entry: AssetNode) => void;
  onQuickLookClose: (lastId: string | null) => void;
  onCloseCategoryModal: () => void;
  onSaveCategory: (category: LibraryCategory) => Promise<void>;
  onDeleteCategory: (categoryId: string) => Promise<void>;
}) {
  return (
    <>
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const list = Array.from(e.target.files ?? []);
          e.target.value = '';
          onUploadFiles(list);
        }}
      />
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
        onRefreshOverview={onRefreshOverview}
        onSelectOverviewDomain={onSelectOverviewDomain}
        onSelectOverviewFile={onSelectOverviewFile}
        onCloseAccessDialog={onCloseAccessDialog}
        onRefreshCatalogs={onRefreshCatalogs}
        onQuickLookOpenFull={onQuickLookOpenFull}
        onQuickLookClose={onQuickLookClose}
      />
      <LibraryCategoryModal
        open={categoryModal.open}
        mode={categoryModal.mode}
        initialCategory={categoryModal.category}
        initialItemIds={categoryModal.initialItemIds}
        allCards={allCards}
        employeesById={employeesById}
        onClose={onCloseCategoryModal}
        onSave={onSaveCategory}
        onDelete={onDeleteCategory}
      />
    </>
  );
});
