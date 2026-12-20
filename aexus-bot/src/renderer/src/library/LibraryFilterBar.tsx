import { memo, useCallback, type KeyboardEvent, type RefObject } from 'react';
import type { CloudHost } from '../../../shared/remote';
import type { LibrarySearchResultsHandle } from './LibrarySearchResults';
import { LibraryTopbar } from './LibraryTopbar';
import { lt } from './libraryText';
import type { LibraryViewMode } from './libraryTypes';
import type { Crumb } from './libraryViewModel';

export type LibraryFilterBarProps = {
  sidebarCollapsed: boolean;
  currentTrail: Crumb[];
  resolveCrumbLabel: (crumb: Crumb) => string;
  canGoBack: boolean;
  canGoForward: boolean;
  searchQuery: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchResultsRef: RefObject<LibrarySearchResultsHandle | null>;
  viewMode: LibraryViewMode;
  currentFolderId: string;
  canWriteCurrentFolder: boolean;
  activeHostInFolder: CloudHost | null;
  busyAction: boolean;
  savedClipsError: string;
  onToggleSidebar: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onSelectTrail: (trail: Crumb[]) => void;
  onSearchChange: (q: string) => void;
  onResetSearchResult: () => void;
  onViewModeChange: (mode: LibraryViewMode) => void;
  onOpenInBots: (target: { kind: 'employee' | 'group'; id: string }) => void;
  onOpenHostSettings: (host: CloudHost) => void;
  onOpenMkdir: () => void;
  onTriggerUpload: () => void;
  onOpenAddHost: () => void;
  onRetrySavedClips: () => void;
};

export const LibraryFilterBar = memo(function LibraryFilterBar({
  sidebarCollapsed,
  currentTrail,
  resolveCrumbLabel,
  canGoBack,
  canGoForward,
  searchQuery,
  searchInputRef,
  searchResultsRef,
  viewMode,
  currentFolderId,
  canWriteCurrentFolder,
  activeHostInFolder,
  busyAction,
  savedClipsError,
  onToggleSidebar,
  onGoBack,
  onGoForward,
  onSelectTrail,
  onSearchChange,
  onResetSearchResult,
  onViewModeChange,
  onOpenInBots,
  onOpenHostSettings,
  onOpenMkdir,
  onTriggerUpload,
  onOpenAddHost,
  onRetrySavedClips,
}: LibraryFilterBarProps) {
  const onClearSearch = useCallback(() => {
    onSearchChange('');
    onResetSearchResult();
    searchResultsRef.current?.resetSelection();
    searchInputRef.current?.focus();
  }, [onResetSearchResult, onSearchChange, searchInputRef, searchResultsRef]);

  const onSearchKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Escape') {
        if (searchQuery) {
          e.stopPropagation();
          onSearchChange('');
          onResetSearchResult();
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
    [onResetSearchResult, onSearchChange, searchInputRef, searchQuery, searchResultsRef],
  );

  return (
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
        onGoBack={onGoBack}
        onGoForward={onGoForward}
        onSelectTrail={onSelectTrail}
        onSearchChange={onSearchChange}
        onSearchKeyDown={onSearchKeyDown}
        onClearSearch={onClearSearch}
        onViewModeChange={onViewModeChange}
        onOpenInBots={onOpenInBots}
        onOpenHostSettings={onOpenHostSettings}
        onOpenMkdir={onOpenMkdir}
        onTriggerUpload={onTriggerUpload}
        onOpenAddHost={onOpenAddHost}
      />
      {!searchQuery.trim() && currentFolderId === 'saved-clips' && savedClipsError && (
        <div className="library-saved-clips-error" role="alert">
          <span>{savedClipsError}</span>
          <button
            type="button"
            className="library-topbar-action"
            onClick={onRetrySavedClips}
          >
            <span>{lt('Retry', '重试')}</span>
          </button>
        </div>
      )}
    </>
  );
});
