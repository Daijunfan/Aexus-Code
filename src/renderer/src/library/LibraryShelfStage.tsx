import './library-shelf-stage.css';
import { memo, useMemo } from 'react';
import type { AssetNode } from '../../../shared/asset-schema';
import type { ChannelView } from '../../../shared/channels';
import type { ChatGroupView } from '../../../shared/chat-groups';
import type { CloudHost } from '../../../shared/remote';
import type { Store } from '../../../shared/types';
import { Icon } from '../components/Icon';
import { LibraryListTable, type LibraryListTableHandle } from './LibraryListTable';
import {
  LibraryRootHostsEmptyState,
  LibrarySavedClipsStage,
  LibrarySubfolderStatusState,
  type SavedClipItem,
} from './LibraryShelfEmptyState';
import { LibraryShelfGrid, type LibraryShelfGridHandle } from './LibraryShelfGrid';
import {
  LibraryRemoteCloudBanner,
  LibraryShelfPageHeader,
  type GroupMemberRosterEntry,
} from './LibraryShelfToolbar';
import { lt, useI18n } from './libraryText';
import type {
  FolderSort,
  FolderSortDir,
  LibraryViewMode,
  PageHeaderInfo,
  ShowToastFn,
} from './libraryTypes';
import {
  employeeMatchesFolderName,
  type RemoteHostSummary,
  type ShelfFolderCard,
} from './libraryViewModel';

export type { SavedClipItem } from './LibraryShelfEmptyState';

type StoredSession = Store['sessions'][number];

export type LibraryShelfStageProps = {
  isRootCategory: boolean;
  currentFolderId: string;
  pageHeaderInfo: PageHeaderInfo;
  viewMode: LibraryViewMode;
  displayedRootCards: ShelfFolderCard[];
  folderEntries: AssetNode[];
  folderLoading: boolean;
  folderLoadingMore: boolean;
  folderNextOffset: number | null;
  folderSort: FolderSort;
  folderSortDir: FolderSortDir;
  showHidden: boolean;
  folderError: string;
  selectedId: string | null;
  canWriteCurrentFolder: boolean;
  activeEmployeeInFolder: StoredSession | null;
  activeGroupInFolder?: ChatGroupView | null;
  activeChannelInFolder?: ChannelView | null;
  activeHostInFolder: CloudHost | null;
  activeRemoteHost?: RemoteHostSummary | null;
  cloudHosts: CloudHost[];
  employeesById: Map<string, StoredSession>;
  channelsById?: Map<string, ChannelView>;
  shelfScrollRef: React.RefObject<HTMLDivElement | null>;
  listScrollRef: React.RefObject<HTMLDivElement | null>;
  shelfGridRef: React.RefObject<LibraryShelfGridHandle | null>;
  listTableRef: React.RefObject<LibraryListTableHandle | null>;
  lastFolderNavAtRef: React.MutableRefObject<number>;
  onSelectId: (id: string | null) => void;
  onSortChange: (sort: FolderSort) => void;
  onHeaderSort: (sort: FolderSort) => void;
  onShowHiddenChange: (hidden: boolean) => void;
  onLoadMore: () => void;
  onOpenShelfCard: (card: ShelfFolderCard) => void;
  onOpenHostModal: (host?: CloudHost | null) => void;
  onEditHost: (host: CloudHost) => void;
  onHostPermissions: (host: CloudHost) => void;
  onOpenEntry: (entry: AssetNode) => void;
  onQuickLookEntry: (entry: AssetNode) => void;
  onRenameEntry: (entry: AssetNode) => void;
  onTrashEntry: (entry: AssetNode) => void;
  onTriggerUpload: () => void;
  showToast: ShowToastFn;
  savedClips?: SavedClipItem[];
  savedClipsLoading?: boolean;
  onOpenSavedClip?: (clip: SavedClipItem) => void;
  onAskBotSavedClip?: (clip: SavedClipItem) => void;
};

export const LibraryShelfStage = memo(function LibraryShelfStage({
  isRootCategory,
  currentFolderId,
  pageHeaderInfo,
  viewMode,
  displayedRootCards,
  folderEntries,
  folderLoading,
  folderLoadingMore,
  folderNextOffset,
  folderSort,
  folderSortDir,
  showHidden,
  folderError,
  selectedId,
  canWriteCurrentFolder,
  activeEmployeeInFolder,
  activeGroupInFolder,
  activeChannelInFolder,
  activeHostInFolder,
  activeRemoteHost,
  cloudHosts,
  employeesById,
  channelsById,
  shelfScrollRef,
  listScrollRef,
  shelfGridRef,
  listTableRef,
  lastFolderNavAtRef,
  onSelectId,
  onSortChange,
  onHeaderSort,
  onShowHiddenChange,
  onLoadMore,
  onOpenShelfCard,
  onOpenHostModal,
  onEditHost,
  onHostPermissions,
  onOpenEntry,
  onQuickLookEntry,
  onRenameEntry,
  onTrashEntry,
  onTriggerUpload,
  showToast,
  savedClips,
  savedClipsLoading = false,
  onOpenSavedClip,
  onAskBotSavedClip,
}: LibraryShelfStageProps) {
  useI18n();

  const sessionStore = useMemo(
    () => ({ sessions: Array.from(employeesById.values()) }),
    [employeesById],
  );

  const groupMemberRoster = useMemo<GroupMemberRosterEntry[]>(() => {
    if (!activeGroupInFolder?.members?.length) return [];
    return activeGroupInFolder.members
      .map((member) => {
        const emp = employeesById.get(member.id);
        if (!emp) return null;
        const folderEntry = folderEntries.find(
          (entry) =>
            entry.directory &&
            !entry.id.startsWith('published:') &&
            (entry.owner?.employee === emp.id || employeeMatchesFolderName(emp, entry.name)),
        );
        return { emp, folderEntry };
      })
      .filter((item): item is GroupMemberRosterEntry => Boolean(item));
  }, [activeGroupInFolder, employeesById, folderEntries]);

  if (currentFolderId === 'saved-clips') {
    return (
      <LibrarySavedClipsStage
        pageHeaderInfo={pageHeaderInfo}
        shelfScrollRef={shelfScrollRef}
        savedClips={savedClips}
        savedClipsLoading={savedClipsLoading}
        channelsById={channelsById}
        employeesById={employeesById}
        onOpenSavedClip={onOpenSavedClip}
        onAskBotSavedClip={onAskBotSavedClip}
      />
    );
  }

  if (isRootCategory) {
    return (
      <div ref={shelfScrollRef} className="library-shelf-scroll">
        <LibraryShelfPageHeader
          isRootCategory={true}
          currentFolderId={currentFolderId}
          pageHeaderInfo={pageHeaderInfo}
          folderSort={folderSort}
          showHidden={showHidden}
          activeEmployeeInFolder={activeEmployeeInFolder}
          activeGroupInFolder={activeGroupInFolder}
          activeChannelInFolder={activeChannelInFolder}
          activeHostInFolder={activeHostInFolder}
          sessionStore={sessionStore}
          groupMemberRoster={groupMemberRoster}
          onSortChange={onSortChange}
          onShowHiddenChange={onShowHiddenChange}
          onOpenEntry={onOpenEntry}
        />

        {displayedRootCards.length === 0 ? (
          <LibraryRootHostsEmptyState onOpenHostModal={onOpenHostModal} />
        ) : viewMode === 'grid' ? (
          <LibraryShelfGrid
            ref={shelfGridRef}
            mode="root"
            currentFolderId={currentFolderId}
            shelfScrollRef={shelfScrollRef}
            displayedRootCards={displayedRootCards}
            employeesById={employeesById}
            selectedId={selectedId}
            onSelectId={onSelectId}
            onOpenShelfCard={onOpenShelfCard}
            onEditHost={onEditHost}
            onHostPermissions={onHostPermissions}
          />
        ) : (
          <LibraryListTable
            ref={listTableRef}
            mode="root"
            listScrollRef={listScrollRef}
            displayedRootCards={displayedRootCards}
            employeesById={employeesById}
            selectedId={selectedId}
            onSelectId={onSelectId}
            onOpenShelfCard={onOpenShelfCard}
            onEditHost={onEditHost}
            onHostPermissions={onHostPermissions}
          />
        )}
      </div>
    );
  }

  const showStatusState =
    Boolean(folderError) || (folderLoading && folderEntries.length === 0) || folderEntries.length === 0;

  return (
    <div ref={shelfScrollRef} className="library-shelf-scroll">
      <LibraryShelfPageHeader
        isRootCategory={false}
        currentFolderId={currentFolderId}
        pageHeaderInfo={pageHeaderInfo}
        folderSort={folderSort}
        showHidden={showHidden}
        activeEmployeeInFolder={activeEmployeeInFolder}
        activeGroupInFolder={activeGroupInFolder}
        activeChannelInFolder={activeChannelInFolder}
        activeHostInFolder={activeHostInFolder}
        sessionStore={sessionStore}
        groupMemberRoster={groupMemberRoster}
        onSortChange={onSortChange}
        onShowHiddenChange={onShowHiddenChange}
        onOpenEntry={onOpenEntry}
      />

      {activeRemoteHost && (
        <LibraryRemoteCloudBanner activeRemoteHost={activeRemoteHost} onEditHost={onEditHost} />
      )}

      {showStatusState ? (
        <LibrarySubfolderStatusState
          folderError={folderError}
          folderLoading={folderLoading}
          folderEntries={folderEntries}
          viewMode={viewMode}
          canWriteCurrentFolder={canWriteCurrentFolder}
          activeHostInFolder={activeHostInFolder}
          onEditHost={onEditHost}
          onTriggerUpload={onTriggerUpload}
        />
      ) : (
        <>
          {viewMode === 'grid' ? (
            <LibraryShelfGrid
              ref={shelfGridRef}
              mode="subfolder"
              folderEntries={folderEntries}
              folderLoading={folderLoading}
              selectedId={selectedId}
              activeEmployeeInFolder={activeEmployeeInFolder}
              activeGroupInFolder={activeGroupInFolder}
              activeHostInFolder={activeHostInFolder}
              cloudHosts={cloudHosts}
              employeesById={employeesById}
              shelfScrollRef={shelfScrollRef}
              lastFolderNavAtRef={lastFolderNavAtRef}
              onSelectId={onSelectId}
              onOpenEntry={onOpenEntry}
              onQuickLookEntry={onQuickLookEntry}
              onRenameEntry={onRenameEntry}
              onTrashEntry={onTrashEntry}
              showToast={showToast}
            />
          ) : (
            <LibraryListTable
              ref={listTableRef}
              mode="subfolder"
              folderEntries={folderEntries}
              folderLoading={folderLoading}
              folderSort={folderSort}
              folderSortDir={folderSortDir}
              selectedId={selectedId}
              activeEmployeeInFolder={activeEmployeeInFolder}
              activeGroupInFolder={activeGroupInFolder}
              employeesById={employeesById}
              listScrollRef={listScrollRef}
              lastFolderNavAtRef={lastFolderNavAtRef}
              onHeaderSort={onHeaderSort}
              onSelectId={onSelectId}
              onOpenEntry={onOpenEntry}
              onQuickLookEntry={onQuickLookEntry}
              onRenameEntry={onRenameEntry}
              onTrashEntry={onTrashEntry}
              showToast={showToast}
            />
          )}
          {folderNextOffset !== null && (
            <div className="library-folder-load-more">
              <button
                type="button"
                className="library-topbar-action"
                data-folder-load-more="true"
                disabled={folderLoadingMore || folderLoading}
                onClick={onLoadMore}
              >
                <Icon name={folderLoadingMore ? 'loading' : 'chevron-down'} />
                <span>
                  {folderLoadingMore ? lt('Loading…', '加载中…') : lt('Load more', '加载更多')}
                </span>
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
});
