import { lazy, memo, Suspense, useEffect, useState } from 'react';
import type { AssetNode } from '../../../shared/asset-schema';
import type {
  LibraryDomainSummary,
  LibraryFileHighlight,
  LibraryOverview as OverviewData,
} from '../../../shared/library-api';
import type { CloudHost } from '../../../shared/remote';
import type {
  AccessDialogState,
  FolderDialogState,
  HostModalState,
} from './libraryTypes';

const LibraryDialogs = lazy(() =>
  import('./LibraryDialogs').then((m) => ({ default: m.LibraryDialogs })),
);
const CloudHostModal = lazy(() =>
  import('./CloudHostModal').then((m) => ({ default: m.CloudHostModal })),
);
const StorageBreakdownModal = lazy(() =>
  import('./StorageBreakdownModal').then((m) => ({ default: m.StorageBreakdownModal })),
);
const LibraryAccessDialog = lazy(() =>
  Promise.all([
    import('../components/LibraryAccessDialog'),
    import('../styles/library-modals.css'),
  ]).then(([m]) => ({ default: m.LibraryAccessDialog })),
);
const LibraryQuickLookModal = lazy(() =>
  import('./LibraryQuickLookModal').then((m) => ({ default: m.LibraryQuickLookModal })),
);

function LibraryQuickLookHost({
  session,
  onOpenFull,
  onClose,
}: {
  session: { files: AssetNode[]; initialIndex: number };
  onOpenFull: (entry: AssetNode) => void;
  onClose: (lastId: string | null) => void;
}) {
  const [index, setIndex] = useState(session.initialIndex);

  useEffect(() => {
    setIndex(session.initialIndex);
  }, [session]);

  const activeId = session.files[index]?.id ?? null;

  return (
    <Suspense fallback={null}>
      <LibraryQuickLookModal
        files={session.files}
        index={index}
        onIndexChange={setIndex}
        onOpenFull={onOpenFull}
        onClose={() => onClose(activeId)}
      />
    </Suspense>
  );
}

export type LibraryModalsProps = {
  active: boolean;
  folderDialog: FolderDialogState;
  hostModal: HostModalState;
  storageModalOpen: boolean;
  accessDialog: AccessDialogState;
  quickLook: { files: AssetNode[]; initialIndex: number } | null;
  overview: OverviewData | null;
  overviewLoading: boolean;
  busyAction: boolean;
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
};

export const LibraryModals = memo(function LibraryModals({
  active,
  folderDialog,
  hostModal,
  storageModalOpen,
  accessDialog,
  quickLook,
  overview,
  overviewLoading,
  busyAction,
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
}: LibraryModalsProps) {
  if (!active) return null;

  return (
    <>
      {folderDialog && (
        <Suspense fallback={null}>
          <LibraryDialogs
            folderDialog={folderDialog}
            busyAction={busyAction}
            onCloseFolderDialog={onCloseFolderDialog}
            onSubmitFolderDialog={onSubmitFolderDialog}
          />
        </Suspense>
      )}

      {hostModal.open && (
        <Suspense fallback={null}>
          <CloudHostModal
            open={active && hostModal.open}
            host={hostModal.host}
            onClose={onCloseHostModal}
            onSaved={onSavedHost}
            onRemoved={onRemovedHost}
            onOpenAccess={onOpenHostAccessFromModal}
          />
        </Suspense>
      )}

      {storageModalOpen && (
        <Suspense fallback={null}>
          <StorageBreakdownModal
            open={active && storageModalOpen}
            overview={overview}
            loading={overviewLoading}
            onRefresh={onRefreshOverview}
            onSelectDomain={onSelectOverviewDomain}
            onSelectFile={onSelectOverviewFile}
            onClose={onCloseStorageModal}
          />
        </Suspense>
      )}

      {accessDialog && (
        <Suspense fallback={null}>
          <LibraryAccessDialog
            target={accessDialog.target}
            workspace={accessDialog.workspace}
            initialResourceIds={accessDialog.resourceIds}
            onClose={onCloseAccessDialog}
            onSaved={onRefreshCatalogs}
          />
        </Suspense>
      )}

      {quickLook && (
        <LibraryQuickLookHost
          session={quickLook}
          onOpenFull={onQuickLookOpenFull}
          onClose={onQuickLookClose}
        />
      )}
    </>
  );
});
