import { memo, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { Bookmark, Folder, FolderOpen, MoreHorizontal, Radio, Server, Users } from 'lucide-react';
import type { LibraryCategory } from '../../../shared/preferences';
import type { Store } from '../../../shared/types';
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../chat/telegramRipple';
import { BotGroupAvatar } from '../components/bots/BotGroupAvatar';
import { ChannelAvatar } from '../components/ChannelAvatar';
import { EmployeePortrait } from '../components/EmployeePortrait';
import { GroupAvatar } from '../components/GroupAvatar';
import { Icon } from '../components/Icon';
import { lt, useI18n } from './libraryText';
import { renderHostOSIcon, type ShelfFolderCard } from './libraryViewModel';

type StoredSession = Store['sessions'][number];

export type BuiltinLibraryCategoryId = 'all' | 'hosts' | 'workspaces' | 'groups' | 'channels' | 'saved-clips';
export type ActiveLibraryCategoryId = BuiltinLibraryCategoryId | string;
export type BuiltinLibraryTab = {
  id: Exclude<BuiltinLibraryCategoryId, 'all'>;
  label: string;
  title: string;
  count?: number;
};

export function renderVarietyLucideIcon(variety: ShelfFolderCard['variety']) {
  switch (variety) {
    case 'employee': return <FolderOpen size={17} aria-hidden="true" />;
    case 'group': return <Users size={17} aria-hidden="true" />;
    case 'channel': return <Radio size={17} aria-hidden="true" />;
    case 'host': return <Server size={17} aria-hidden="true" />;
    default: return <Folder size={17} aria-hidden="true" />;
  }
}

export type LibrarySidebarRowsProps = {
  tabsRef: RefObject<HTMLDivElement | null>;
  tabsOverflow: { left: boolean; right: boolean };
  syncTabsOverflow: () => void;
  builtinTabs: BuiltinLibraryTab[];
  activeCategoryId: ActiveLibraryCategoryId;
  customCategories: LibraryCategory[];
  activeCustomCategory: LibraryCategory | null;
  isSavedClipsSelected: boolean;
  savedClipCount?: number;
  visibleCards: ShelfFolderCard[];
  hasActiveSubView: boolean;
  currentFolderId: string;
  employeesById: Map<string, StoredSession>;
  sessionStore: { sessions: StoredSession[] };
  filterQuery: string;
  onSelectCategory: (categoryId: ActiveLibraryCategoryId) => void;
  onCreateCategory: (initialItemIds?: string[]) => void;
  onOpenCategoryMenu: (cat: LibraryCategory, el: HTMLElement) => void;
  onNavigateToFolder: (folderId: string, label: string) => void;
  onEditCategory: (category: LibraryCategory) => void;
  onRowContext: (e: ReactMouseEvent<HTMLElement>, card: ShelfFolderCard) => void;
  onOpenRowMenuAt: (card: ShelfFolderCard, x: number, y: number) => void;
};

export const LibrarySidebarRows = memo(function LibrarySidebarRows({
  tabsRef, tabsOverflow, syncTabsOverflow, builtinTabs, activeCategoryId,
  customCategories, activeCustomCategory, isSavedClipsSelected, savedClipCount,
  visibleCards, hasActiveSubView, currentFolderId, employeesById, sessionStore,
  filterQuery, onSelectCategory, onCreateCategory, onOpenCategoryMenu,
  onNavigateToFolder, onEditCategory, onRowContext, onOpenRowMenuAt,
}: LibrarySidebarRowsProps) {
  useI18n();
  return (
    <>
      <div
        className="message-category-bar library-category-bar"
        data-library-category-bar="true"
        onPointerDownCapture={(e) => handleTelegramRipplePointerDown(e, '.message-category-all, .message-category-select')}
        onClickCapture={(e) => handleTelegramRippleClick(e, '.message-category-all, .message-category-select')}
      >
        <button
          type="button"
          className="message-category-all"
          data-library-category="all"
          aria-pressed={activeCategoryId === 'all'}
          title={lt('All Spaces', '全部空间')}
          onClick={() => onSelectCategory('all')}
        >
          <span>{lt('All', '全部')}</span>
        </button>

        <div
          ref={tabsRef}
          className="message-category-tabs"
          data-overflow-left={tabsOverflow.left ? 'true' : undefined}
          data-overflow-right={tabsOverflow.right ? 'true' : undefined}
          role="group"
          aria-label={lt('Library categories', '资料库分类')}
          onScroll={syncTabsOverflow}
          onWheel={(event) => {
            const t = event.currentTarget;
            if (t.scrollWidth > t.clientWidth && Math.abs(event.deltaY) > Math.abs(event.deltaX)) t.scrollLeft += event.deltaY;
          }}
        >
          {builtinTabs.map((tab) => {
            const selected = activeCategoryId === tab.id;
            return (
              <div key={tab.id} className="message-category-chip" data-builtin="true" data-selected={selected}>
                <button
                  type="button"
                  className="message-category-select"
                  data-library-category={tab.id}
                  aria-pressed={selected}
                  aria-label={tab.title}
                  title={tab.title}
                  onClick={() => onSelectCategory(tab.id)}
                >
                  <span>{tab.label}</span>
                  {tab.count ? <i className="message-category-badge" aria-hidden="true">{tab.count}</i> : null}
                </button>
              </div>
            );
          })}

          {customCategories.map((cat) => {
            const selected = activeCategoryId === cat.id;
            return (
              <div
                key={cat.id}
                className="message-category-chip"
                data-library-custom-category={cat.id}
                data-selected={selected}
                onContextMenu={(e) => { e.preventDefault(); onOpenCategoryMenu(cat, e.currentTarget); }}
              >
                <button
                  type="button"
                  className="message-category-select"
                  data-library-category={cat.id}
                  aria-pressed={selected}
                  title={`${cat.name} (${cat.itemIds.length})`}
                  onClick={() => onSelectCategory(cat.id)}
                >
                  <span>{cat.name}</span>
                </button>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          className="message-category-add"
          data-library-category-add="true"
          aria-label={lt('Create category', '新建分类')}
          title={lt('Create category', '新建分类')}
          onClick={() => onCreateCategory()}
        >
          <Icon name="add" />
        </button>
      </div>

      <div className="library-contact-list" role="list" aria-label={lt('Library items', '资料库条目')}>
        {activeCategoryId === 'saved-clips' ? (
          <div className="library-contact-wrap" role="listitem">
            <button
              type="button"
              data-tree-id="saved-clips"
              className={`library-contact-row${isSavedClipsSelected ? ' selected' : ''}`}
              aria-current={isSavedClipsSelected ? 'true' : undefined}
              onClick={() => onNavigateToFolder('saved-clips', lt('Saved Clips', '已收藏情报'))}
            >
              <span className="library-contact-avatar is-glyph"><Bookmark size={18} aria-hidden="true" /></span>
              <span className="library-contact-content">
                <span className="library-contact-line">
                  <strong>{lt('Saved Clips', '已收藏情报')}</strong>
                  {savedClipCount ? <span className="library-contact-pill">{savedClipCount}</span> : null}
                </span>
                <span className="library-contact-sub">{lt('Bookmarked channel & chat excerpts', '来自频道与会话的收藏情报')}</span>
              </span>
            </button>
          </div>
        ) : visibleCards.length > 0 ? (
          visibleCards.map((card) => {
            const isSelected = !hasActiveSubView && (currentFolderId === card.id || currentFolderId.startsWith(card.id + '|'));
            const emp = card.employeeId ? employeesById.get(card.employeeId) : undefined;
            const hostState = card.isLocalHost ? 'online' : card.host?.status ? (card.host.status.connected ? 'online' : 'offline') : 'unknown';
            const isRemoteSpace = !card.host && Boolean(card.remoteHost);
            const rolePill = card.isLocalHost
              ? lt('Local', '本机')
              : card.host
                ? (card.host.os === 'windows' ? 'Win' : card.host.os === 'macos' ? 'Mac' : 'SSH')
                : isRemoteSpace
                  ? lt('Cloud', '云端')
                  : card.variety === 'shared' ? lt('Shared', '共享')
                  : card.variety === 'employee' ? lt('Workspace', '工作区')
                  : card.variety === 'channel' ? lt('Channel', '频道')
                  : card.variety === 'group' ? lt('Group', '群组')
                  : undefined;

            return (
              <div
                key={card.id}
                role="listitem"
                className="library-contact-wrap"
                data-selected={isSelected ? 'true' : undefined}
                onContextMenu={(e) => onRowContext(e, card)}
              >
                <button
                  type="button"
                  data-tree-id={card.id}
                  data-library-item-section={card.section}
                  data-storage-scope={card.remoteHost ? 'remote' : 'local'}
                  className={`library-contact-row${isSelected ? ' selected' : ''}`}
                  aria-current={isSelected ? 'true' : undefined}
                  title={
                    card.remoteHost && !card.host
                      ? lt(
                          `${card.title} · Cloud Host: ${card.remoteHost.name}${card.remoteHost.address ? ` (${card.remoteHost.address})` : ''}`,
                          `${card.title} · 云端主机：${card.remoteHost.name}${card.remoteHost.address ? ` (${card.remoteHost.address})` : ''}`,
                        )
                      : `${card.title} · ${card.subtitle}`
                  }
                  onClick={() => onNavigateToFolder(card.id, card.title)}
                >
                  <span
                    className={`library-contact-avatar${card.isLocalHost || card.host ? ' is-os' : emp ? ' is-portrait' : card.group?.bot ? ' is-bot' : card.group ? ' is-group' : card.channel ? ' is-channel' : ' is-glyph'}`}
                  >
                    {card.isLocalHost ? (
                      renderHostOSIcon({ os: card.localHostOs || 'macos', name: card.title })
                    ) : card.host ? (
                      renderHostOSIcon(card.host)
                    ) : emp ? (
                      <EmployeePortrait employeeId={emp.id} engine={emp.engine} avatar={emp.avatar} color={emp.color} />
                    ) : card.group?.bot ? (
                      <BotGroupAvatar group={card.group} />
                    ) : card.group ? (
                      <GroupAvatar group={card.group} store={sessionStore} />
                    ) : card.channel ? (
                      <ChannelAvatar kind={card.channel.kind} avatar={card.channel.avatar} name={card.channel.name} />
                    ) : (
                      renderVarietyLucideIcon(card.variety)
                    )}
                    {(card.isLocalHost || card.host) && (
                      <i className="library-contact-status-dot" data-state={hostState} aria-hidden="true" />
                    )}
                  </span>

                  <span className="library-contact-content">
                    <span className="library-contact-line">
                      <strong>{card.title}</strong>
                      {rolePill && (
                        <span className={`library-contact-pill${card.isLocalHost ? ' is-local' : card.host ? ' is-host' : isRemoteSpace ? ' is-remote-cloud' : ''}`}>
                          {rolePill}
                        </span>
                      )}
                    </span>
                    <span className="library-contact-sub">{card.subtitle}</span>
                  </span>
                </button>

                <button
                  type="button"
                  className="library-contact-menu-btn"
                  aria-label={lt(`Actions for ${card.title}`, `${card.title} 操作`)}
                  onClick={(e) => {
                    e.stopPropagation();
                    const box = e.currentTarget.getBoundingClientRect();
                    onOpenRowMenuAt(card, box.left, box.bottom + 4);
                  }}
                >
                  <MoreHorizontal size={14} aria-hidden="true" />
                </button>
              </div>
            );
          })
        ) : (
          <div className="library-sidebar-empty">
            <strong>
              {filterQuery ? lt('No matching items', '没有匹配项') : activeCustomCategory ? lt('Empty category', '当前分类暂无条目') : lt('No items in this view', '暂无条目')}
            </strong>
            {activeCustomCategory && !filterQuery && (
              <button type="button" className="library-sidebar-empty-btn" onClick={() => onEditCategory(activeCustomCategory)}>
                {lt('Add spaces & hosts', '添加空间或主机')}
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
});
