import { memo } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  FolderPlus,
  LayoutGrid,
  List,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings,
  Upload,
  X,
} from 'lucide-react';
import type { CloudHost } from '../../../shared/remote';
import type { LibraryViewMode } from './libraryTypes';
import { lt, useI18n } from './libraryText';
import type { Crumb } from './libraryViewModel';

export type LibraryTopbarProps = {
  sidebarCollapsed?: boolean;
  currentTrail: Crumb[];
  resolveCrumbLabel: (crumb: Crumb) => string;
  canGoBack: boolean;
  canGoForward: boolean;
  searchQuery: string;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  viewMode: LibraryViewMode;
  currentFolderId: string;
  canWriteCurrentFolder: boolean;
  activeHostInFolder: CloudHost | null;
  busyAction: boolean;
  onToggleSidebar: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onSelectTrail: (trail: Crumb[]) => void;
  onSearchChange: (value: string) => void;
  onSearchKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onClearSearch: () => void;
  onViewModeChange: (mode: LibraryViewMode) => void;
  onOpenInBots: (target: { kind: 'employee' | 'group'; id: string }) => void;
  onOpenHostSettings: (host: CloudHost) => void;
  onOpenMkdir: () => void;
  onTriggerUpload: () => void;
  onOpenAddHost: () => void;
};

export const LibraryTopbar = memo(function LibraryTopbar({
  sidebarCollapsed = false,
  currentTrail,
  resolveCrumbLabel,
  canGoBack,
  canGoForward,
  searchQuery,
  searchInputRef,
  viewMode,
  currentFolderId,
  canWriteCurrentFolder,
  activeHostInFolder,
  busyAction,
  onToggleSidebar,
  onGoBack,
  onGoForward,
  onSelectTrail,
  onSearchChange,
  onSearchKeyDown,
  onClearSearch,
  onViewModeChange,
  onOpenInBots,
  onOpenHostSettings,
  onOpenMkdir,
  onTriggerUpload,
  onOpenAddHost,
}: LibraryTopbarProps) {
  useI18n();

  const isSavedClips = currentFolderId === 'saved-clips';
  const rootNodeId = currentFolderId.split('|')[0];
  const botsTarget = rootNodeId.startsWith('employee:')
    ? { kind: 'employee' as const, id: rootNodeId.slice('employee:'.length) }
    : rootNodeId.startsWith('group:')
      ? { kind: 'group' as const, id: rootNodeId.slice('group:'.length) }
      : null;

  return (
    <header className="library-shelf-topbar">
      <div className="library-topbar-group">
        <button
          type="button"
          className={`library-icon-btn${sidebarCollapsed ? ' is-sidebar-expand' : ''}`}
          data-library-sidebar-toggle="true"
          aria-expanded={!sidebarCollapsed}
          aria-pressed={!sidebarCollapsed}
          title={
            sidebarCollapsed
              ? lt('Expand sidebar ⌘\\', '展开侧边栏 ⌘\\')
              : lt('Collapse sidebar ⌘\\', '收起侧边栏 ⌘\\')
          }
          aria-label={
            sidebarCollapsed
              ? lt('Expand sidebar', '展开侧边栏')
              : lt('Collapse sidebar', '收起侧边栏')
          }
          onClick={onToggleSidebar}
        >
          {sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
        </button>
        <button
          type="button"
          className="library-nav-arrow"
          data-shelf-back="true"
          aria-label={lt('Back', '后退')}
          disabled={!canGoBack}
          onClick={onGoBack}
        >
          <ArrowLeft size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="library-nav-arrow"
          data-shelf-forward="true"
          aria-label={lt('Forward', '前进')}
          disabled={!canGoForward}
          onClick={onGoForward}
        >
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      </div>

      {/* Interactive Breadcrumbs */}
      <nav className="library-breadcrumbs" aria-label={lt('Folder path', '目录路径')}>
        {currentTrail.map((crumb, idx) => {
          const isLast = idx === currentTrail.length - 1;
          return (
            <span key={crumb.id} style={{ display: 'inline-flex', alignItems: 'center', minWidth: 0 }}>
              {idx > 0 && <span className="library-crumb-sep">/</span>}
              <button
                type="button"
                className={`library-crumb${isLast ? ' is-current' : ''}`}
                onClick={() => {
                  if (!isLast) onSelectTrail(currentTrail.slice(0, idx + 1));
                }}
              >
                {resolveCrumbLabel(crumb)}
              </button>
            </span>
          );
        })}
      </nav>

      {/* Current Library Filter Omnibox */}
      <div className="library-omnibox">
        <Search size={14} aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          data-library-omnibox="true"
          value={searchQuery}
          placeholder={lt('Search files, content & hosts…', '搜索文件、全文与云主机…')}
          aria-label={lt('Search library', '搜索资源库')}
          onChange={(e) => onSearchChange(e.target.value)}
          onKeyDown={onSearchKeyDown}
        />
        {searchQuery ? (
          <button
            type="button"
            className="library-omnibox-clear"
            aria-label={lt('Clear search', '清空搜索')}
            onClick={onClearSearch}
          >
            <X size={13} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {/* Right Toolbar Controls */}
      <div className="library-topbar-actions">
        <div className="library-view-toggle" role="group" aria-label={lt('View mode', '视图模式')}>
          <button
            type="button"
            className={viewMode === 'grid' ? 'is-active' : ''}
            aria-pressed={viewMode === 'grid'}
            aria-label={lt('Grid view', '网格视图')}
            onClick={() => onViewModeChange('grid')}
          >
            <LayoutGrid size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={viewMode === 'list' ? 'is-active' : ''}
            aria-pressed={viewMode === 'list'}
            aria-label={lt('List view', '列表视图')}
            onClick={() => onViewModeChange('list')}
          >
            <List size={14} aria-hidden="true" />
          </button>
        </div>

        {botsTarget && (
          <button
            type="button"
            className="library-topbar-action"
            data-open-in-bots="true"
            title={lt('Open in Bots', '在 Bots 中打开')}
            aria-label={lt('Open in Bots', '在 Bots 中打开')}
            onClick={() => onOpenInBots(botsTarget)}
          >
            <MessageSquare size={14} aria-hidden="true" />
            <span>{lt('Open in Bots', '在 Bots 中打开')}</span>
          </button>
        )}

        {activeHostInFolder && (
          <button
            type="button"
            className="library-topbar-action"
            title={lt('Host Settings', '主机配置')}
            aria-label={lt('Host Settings', '主机配置')}
            onClick={() => onOpenHostSettings(activeHostInFolder)}
          >
            <Settings size={14} aria-hidden="true" />
            <span>{lt('Host Settings', '主机配置')}</span>
          </button>
        )}

        {canWriteCurrentFolder && !isSavedClips && (
          <button
            type="button"
            className="library-topbar-action"
            disabled={busyAction}
            title={lt('New Folder', '新建文件夹')}
            aria-label={lt('New Folder', '新建文件夹')}
            onClick={onOpenMkdir}
          >
            <FolderPlus size={14} aria-hidden="true" />
            <span>{lt('New Folder', '新建文件夹')}</span>
          </button>
        )}

        {canWriteCurrentFolder && !isSavedClips && (
          <button
            type="button"
            className="library-topbar-action"
            disabled={busyAction}
            title={lt('Upload', '上传')}
            aria-label={lt('Upload', '上传')}
            onClick={onTriggerUpload}
          >
            <Upload size={14} aria-hidden="true" />
            <span>{lt('Upload', '上传')}</span>
          </button>
        )}

        {(currentFolderId === 'root' || currentFolderId === 'hosts') && (
          <button
            type="button"
            className="library-topbar-action"
            data-topbar-add-host="true"
            onClick={onOpenAddHost}
          >
            <Plus size={14} aria-hidden="true" />
            <span>{lt('Add Cloud Host', '添加云主机')}</span>
          </button>
        )}
      </div>
    </header>
  );
});
