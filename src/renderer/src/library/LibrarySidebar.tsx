import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Folder,
  FolderOpen,
  MoreHorizontal,
  Plus,
  Radio,
  Search,
  Server,
  Shield,
  Users,
  X,
} from 'lucide-react';
import '../styles/message-categories.css';
import '../styles/message-sorting.css';
import type { LibraryOverview as OverviewData } from '../../../shared/library-api';
import type { LibraryCategory } from '../../../shared/preferences';
import type { CloudHost } from '../../../shared/remote';
import type { Store } from '../../../shared/types';
import { BotGroupAvatar } from '../components/bots/BotGroupAvatar';
import { ChannelAvatar } from '../components/ChannelAvatar';
import { EmployeePortrait } from '../components/EmployeePortrait';
import { GroupAvatar } from '../components/GroupAvatar';
import { Icon } from '../components/Icon';
import { MessageMenu } from '../components/MessageMenu';
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../chat/telegramRipple';
import { loadLibraryPrefs, saveLibraryPrefs } from './libraryCache';
import { formatBytes, lt, useI18n } from './libraryText';
import {
  DOMAIN_COLORS,
  englishCount,
  renderHostOSIcon,
  type ShelfFolderCard,
} from './libraryViewModel';

type StoredSession = Store['sessions'][number];

export type BuiltinLibraryCategoryId =
  | 'all'
  | 'hosts'
  | 'workspaces'
  | 'groups'
  | 'channels'
  | 'saved-clips';
export type ActiveLibraryCategoryId = BuiltinLibraryCategoryId | string;

function renderVarietyLucideIcon(variety: ShelfFolderCard['variety']) {
  switch (variety) {
    case 'employee':
      return <FolderOpen size={17} aria-hidden="true" />;
    case 'group':
      return <Users size={17} aria-hidden="true" />;
    case 'channel':
      return <Radio size={17} aria-hidden="true" />;
    case 'host':
      return <Server size={17} aria-hidden="true" />;
    default:
      return <Folder size={17} aria-hidden="true" />;
  }
}

export type LibrarySidebarProps = {
  collapsed?: boolean;
  hasReturnTo: boolean;
  hasActiveSubView: boolean;
  currentFolderId: string;
  allCards: ShelfFolderCard[];
  savedClipCount?: number;
  cloudHosts?: CloudHost[];
  employeesById: Map<string, StoredSession>;
  overview: OverviewData | null;
  storageSegments: Array<{ id: string; pct: number }>;
  activeCategoryId: ActiveLibraryCategoryId;
  customCategories: LibraryCategory[];
  onSelectCategory: (categoryId: ActiveLibraryCategoryId) => void;
  onCreateCategory: (initialItemIds?: string[]) => void;
  onEditCategory: (category: LibraryCategory) => void;
  onDeleteCategory: (categoryId: string) => void;
  onToggleItemInCategory: (categoryId: string, itemId: string) => void;
  onBackToConversation: () => void;
  onCollapseSidebar?: () => void;
  onExpandHosts?: () => void;
  onNavigateToFolder: (folderId: string, label: string) => void;
  onOpenAccess: (target: 'host') => void;
  onOpenHostModal?: (host?: CloudHost | null) => void;
  onEditHost?: (host: CloudHost) => void;
  onHostPermissions?: (host: CloudHost) => void;
  onOpenStorageModal: () => void;
};

export const LibrarySidebar = memo(function LibrarySidebar({
  collapsed = false,
  hasReturnTo,
  hasActiveSubView,
  currentFolderId,
  allCards,
  savedClipCount,
  cloudHosts = [],
  employeesById,
  overview,
  storageSegments,
  activeCategoryId,
  customCategories,
  onSelectCategory,
  onCreateCategory,
  onEditCategory,
  onDeleteCategory,
  onToggleItemInCategory,
  onBackToConversation,
  onCollapseSidebar,
  onExpandHosts,
  onNavigateToFolder,
  onOpenAccess,
  onOpenHostModal,
  onEditHost,
  onHostPermissions,
  onOpenStorageModal,
}: LibrarySidebarProps) {
  useI18n();

  const [sidebarWidth, setSidebarWidth] = useState(() => Math.max(272, loadLibraryPrefs().sidebarWidth));
  const [filterQuery, setFilterQuery] = useState('');
  const [catMenu, setCatMenu] = useState<{ category: LibraryCategory; x: number; y: number } | null>(null);
  const [rowMenu, setRowMenu] = useState<{ card: ShelfFolderCard; x: number; y: number } | null>(null);
  const [tabsOverflow, setTabsOverflow] = useState({ left: false, right: false });
  const sidebarRef = useRef<HTMLElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);

  const syncTabsOverflow = useCallback(() => {
    const el = tabsRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setTabsOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    syncTabsOverflow();
    const el = tabsRef.current;
    if (!el) return;
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(syncTabsOverflow) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [syncTabsOverflow, customCategories.length, sidebarWidth]);

  const sessionStore = useMemo(
    () => ({ sessions: Array.from(employeesById.values()) }),
    [employeesById],
  );

  // Ensure cloud hosts health/list is loaded when sidebar mounts or hosts category selected
  useEffect(() => {
    if (activeCategoryId === 'all' || activeCategoryId === 'hosts') {
      onExpandHosts?.();
    }
  }, [activeCategoryId, onExpandHosts]);

  // Auto-scroll active category pill into view when selecting or creating custom categories
  useEffect(() => {
    const container = tabsRef.current;
    if (!container || activeCategoryId === 'all') return;
    const frame = requestAnimationFrame(() => {
      const btn = container.querySelector<HTMLElement>(
        `[data-library-category="${CSS.escape(activeCategoryId)}"]`,
      );
      btn?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    });
    return () => cancelAnimationFrame(frame);
  }, [activeCategoryId, customCategories.length]);

  const builtinTabs = useMemo(
    () => [
      { id: 'hosts' as const, label: lt('Hosts', '主机') },
      { id: 'workspaces' as const, label: lt('Workspaces', '工作区') },
      { id: 'groups' as const, label: lt('Groups', '群组') },
      { id: 'channels' as const, label: lt('Channels', '频道') },
      { id: 'saved-clips' as const, label: lt('Saved', '收藏'), count: savedClipCount },
    ],
    [savedClipCount],
  );

  const activeCustomCategory = useMemo(
    () => customCategories.find((c) => c.id === activeCategoryId) ?? null,
    [customCategories, activeCategoryId],
  );

  // Order items cleanly: Hosts (This Mac first, then Cloud Hosts), Workspaces, Groups, Channels
  const orderedAllCards = useMemo(() => {
    const hosts = allCards.filter((c) => c.section === 'hosts');
    const workspaces = allCards.filter((c) => c.section === 'workspaces');
    const groups = allCards.filter((c) => c.section === 'groups');
    const channels = allCards.filter((c) => c.section === 'channels');
    return [...hosts, ...workspaces, ...groups, ...channels];
  }, [allCards]);

  const visibleCards = useMemo(() => {
    let base = orderedAllCards;
    if (activeCategoryId === 'hosts') {
      base = base.filter((c) => c.section === 'hosts');
    } else if (activeCategoryId === 'workspaces') {
      base = base.filter((c) => c.section === 'workspaces');
    } else if (activeCategoryId === 'groups') {
      base = base.filter((c) => c.section === 'groups');
    } else if (activeCategoryId === 'channels') {
      base = base.filter((c) => c.section === 'channels');
    } else if (activeCategoryId === 'saved-clips') {
      base = [];
    } else if (activeCustomCategory) {
      const allowed = new Set(activeCustomCategory.itemIds);
      base = base.filter((c) => allowed.has(c.id));
    }

    const q = filterQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        c.subtitle.toLowerCase().includes(q) ||
        (c.host?.host ?? '').toLowerCase().includes(q) ||
        (c.remoteHost?.name ?? '').toLowerCase().includes(q) ||
        (c.remoteHost && ('cloud remote 云端'.includes(q) || q.includes('cloud') || q.includes('云端'))) ||
        (c.isLocalHost && ('mac local 本机'.includes(q) || q.includes('mac') || q.includes('本机'))),
    );
  }, [orderedAllCards, activeCategoryId, activeCustomCategory, filterQuery]);

  const openCategoryMenu = useCallback((cat: LibraryCategory, el: HTMLElement) => {
    const box = el.getBoundingClientRect();
    setCatMenu({ category: cat, x: box.left, y: box.bottom + 6 });
  }, []);

  const openRowMenuAt = useCallback((card: ShelfFolderCard, x: number, y: number) => {
    setRowMenu({ card, x, y });
  }, []);

  const handleRowContext = useCallback(
    (e: ReactMouseEvent<HTMLElement>, card: ShelfFolderCard) => {
      e.preventDefault();
      openRowMenuAt(card, e.clientX, e.clientY);
    },
    [openRowMenuAt],
  );

  const sidebarStyle = {
    '--library-sidebar-width': `${sidebarWidth}px`,
  } as CSSProperties;

  const isSavedClipsSelected = !hasActiveSubView && currentFolderId === 'saved-clips';
  const totalBadgeCount = activeCategoryId === 'saved-clips' ? (savedClipCount ?? 0) : visibleCards.length;

  return (
    <aside
      className="library-explorer-sidebar library-unified-sidebar"
      ref={sidebarRef}
      style={sidebarStyle}
      aria-hidden={collapsed || undefined}
    >
      {/* 1. Unified Sidebar Header (matches Bots & Channels .message-list-header) */}
      <div className="library-sidebar-top">
        <div className="library-sidebar-title">
          {hasReturnTo && !hasActiveSubView ? (
            <button
              type="button"
              className="library-sidebar-back-btn"
              title={lt('Back to conversation', '返回会话')}
              aria-label={lt('Back to conversation', '返回会话')}
              onClick={onBackToConversation}
            >
              <ArrowLeft size={15} aria-hidden="true" />
            </button>
          ) : (
            <span className="library-sidebar-glyph" aria-hidden="true">
              <Icon name="library" />
            </span>
          )}
          <h2>{lt('Library', '资料库')}</h2>
          <small>{totalBadgeCount}</small>
        </div>

        <div className="library-sidebar-actions">
          <button
            type="button"
            className="library-sidebar-icon-btn"
            data-host-access="true"
            title={lt('Host Permissions', '主机授权')}
            aria-label={lt('Host Permissions', '主机授权')}
            onClick={() => onOpenAccess('host')}
          >
            <Shield size={15} aria-hidden="true" />
          </button>
          {onOpenHostModal && (
            <button
              type="button"
              className="library-sidebar-icon-btn"
              data-add-cloud-host="true"
              title={lt('Add Cloud Host', '添加云主机')}
              aria-label={lt('Add Cloud Host', '添加云主机')}
              onClick={() => onOpenHostModal(null)}
            >
              <Plus size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* 2. Unified Rounded Search Input (matches Bots & Channels .message-search) */}
      <label className="library-sidebar-search">
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          data-library-sidebar-search="true"
          value={filterQuery}
          placeholder={lt('Search hosts & spaces…', '搜索主机、工作空间与会话…')}
          aria-label={lt('Filter library sidebar', '筛选资料库列表')}
          onChange={(e) => setFilterQuery(e.target.value)}
        />
        {filterQuery && (
          <button
            type="button"
            className="library-sidebar-search-clear"
            aria-label={lt('Clear filter', '清空筛选')}
            onClick={() => setFilterQuery('')}
          >
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </label>

      {/* 3. Unified Horizontal Category Pill Bar (exact Bots & Channels .message-category-bar) */}
      <div
        className="message-category-bar library-category-bar"
        data-library-category-bar="true"
        onPointerDownCapture={(e) =>
          handleTelegramRipplePointerDown(e, '.message-category-all, .message-category-select')
        }
        onClickCapture={(e) =>
          handleTelegramRippleClick(e, '.message-category-all, .message-category-select')
        }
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
            const target = event.currentTarget;
            if (target.scrollWidth > target.clientWidth && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
              target.scrollLeft += event.deltaY;
            }
          }}
        >
          {builtinTabs.map((tab) => {
            const selected = activeCategoryId === tab.id;
            return (
              <div
                key={tab.id}
                className="message-category-chip"
                data-builtin="true"
                data-selected={selected}
              >
                <button
                  type="button"
                  className="message-category-select"
                  data-library-category={tab.id}
                  aria-pressed={selected}
                  title={tab.label}
                  onClick={() => onSelectCategory(tab.id)}
                >
                  <span>{tab.label}</span>
                  {tab.count ? (
                    <i className="message-category-badge" aria-hidden="true">
                      {tab.count}
                    </i>
                  ) : null}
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
                onContextMenu={(e) => {
                  e.preventDefault();
                  openCategoryMenu(cat, e.currentTarget);
                }}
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

      {/* 4. Unified Contact-Style Spaces & Hosts List (matches Bots & Channels .message-contacts) */}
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
              <span className="library-contact-avatar is-glyph">
                <Bookmark size={18} aria-hidden="true" />
              </span>
              <span className="library-contact-content">
                <span className="library-contact-line">
                  <strong>{lt('Saved Clips', '已收藏情报')}</strong>
                  {savedClipCount ? (
                    <span className="library-contact-pill">{savedClipCount}</span>
                  ) : null}
                </span>
                <span className="library-contact-sub">
                  {lt('Bookmarked channel & chat excerpts', '来自频道与会话的收藏情报')}
                </span>
              </span>
            </button>
          </div>
        ) : visibleCards.length > 0 ? (
          visibleCards.map((card) => {
            const isSelected =
              !hasActiveSubView &&
              (currentFolderId === card.id || currentFolderId.startsWith(card.id + '|'));
            const emp = card.employeeId ? employeesById.get(card.employeeId) : undefined;
            const hostState = card.isLocalHost
              ? 'online'
              : card.host?.status
                ? card.host.status.connected
                  ? 'online'
                  : 'offline'
                : 'unknown';
            const isRemoteSpace = !card.host && Boolean(card.remoteHost);
            const rolePill = card.isLocalHost
              ? lt('Local', '本机')
              : card.host
                ? card.host.os === 'windows'
                  ? 'Win'
                  : card.host.os === 'macos'
                    ? 'Mac'
                    : 'SSH'
                : isRemoteSpace
                  ? lt('Cloud', '云端')
                  : card.variety === 'shared'
                    ? lt('Shared', '共享')
                    : card.variety === 'employee'
                      ? lt('Workspace', '工作区')
                      : card.variety === 'channel'
                        ? lt('Channel', '频道')
                        : card.variety === 'group'
                          ? lt('Group', '群组')
                          : undefined;

            return (
              <div
                key={card.id}
                role="listitem"
                className="library-contact-wrap"
                data-selected={isSelected ? 'true' : undefined}
                onContextMenu={(e) => handleRowContext(e, card)}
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
                      <EmployeePortrait employeeId={emp.id} avatar={emp.avatar} color={emp.color} />
                    ) : card.group?.bot ? (
                      <BotGroupAvatar group={card.group} />
                    ) : card.group ? (
                      <GroupAvatar group={card.group} store={sessionStore} />
                    ) : card.channel ? (
                      <ChannelAvatar
                        kind={card.channel.kind}
                        avatar={card.channel.avatar}
                        name={card.channel.name}
                      />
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
                        <span
                          className={`library-contact-pill${card.isLocalHost ? ' is-local' : card.host ? ' is-host' : isRemoteSpace ? ' is-remote-cloud' : ''}`}
                        >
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
                    openRowMenuAt(card, box.left, box.bottom + 4);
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
              {filterQuery
                ? lt('No matching items', '没有匹配项')
                : activeCustomCategory
                  ? lt('Empty category', '当前分类暂无条目')
                  : lt('No items in this view', '暂无条目')}
            </strong>
            {activeCustomCategory && !filterQuery && (
              <button
                type="button"
                className="library-sidebar-empty-btn"
                onClick={() => onEditCategory(activeCustomCategory)}
              >
                {lt('Add spaces & hosts', '添加空间或主机')}
              </button>
            )}
          </div>
        )}
      </div>

      {/* 5. Compact Storage Overview Footer */}
      <button
        type="button"
        className="library-storage-meter"
        data-loading={!overview ? 'true' : undefined}
        data-library-overview-trigger="true"
        data-open-storage="true"
        onClick={onOpenStorageModal}
      >
        <div className="library-storage-meter-head">
          <span>{lt('Storage Overview', '存储空间总览')}</span>
          <strong>{overview ? formatBytes(overview.totalBytes) : '—'}</strong>
        </div>
        <div className="library-storage-meter-bar">
          {storageSegments.length > 0 ? (
            storageSegments.map((segment) => (
              <span
                key={segment.id}
                style={{
                  width: `${segment.pct}%`,
                  background:
                    (DOMAIN_COLORS as Record<string, string>)[segment.id] || 'var(--accent)',
                }}
              />
            ))
          ) : (
            <span className="library-storage-meter-shimmer" aria-hidden="true" />
          )}
        </div>
        <div className="library-storage-meter-meta">
          <span>
            {lt(
              englishCount(overview?.totalFiles ?? 0, 'file'),
              `共 ${overview?.totalFiles ?? 0} 个文件`,
            )}
          </span>
          <span>
            {lt(
              `${cloudHosts.length + 1} hosts`,
              `${cloudHosts.length + 1} 台主机`,
            )}
          </span>
        </div>
      </button>

      {/* Custom Category Context Menu */}
      {catMenu && (
        <MessageMenu
          anchor={{ x: catMenu.x, y: catMenu.y }}
          label={lt('Category options', '分类操作')}
          onClose={() => setCatMenu(null)}
        >
          <span className="messenger-menu-label">{catMenu.category.name}</span>
          <button
            role="menuitem"
            onClick={() => {
              const target = catMenu.category;
              setCatMenu(null);
              onEditCategory(target);
            }}
          >
            <Icon name="edit" />
            {lt('Edit category', '编辑分类')}
          </button>
          <button
            role="menuitem"
            data-danger="true"
            onClick={() => {
              const id = catMenu.category.id;
              setCatMenu(null);
              onDeleteCategory(id);
            }}
          >
            <Icon name="trash" />
            {lt('Delete category', '删除分类')}
          </button>
        </MessageMenu>
      )}

      {/* Row Item Context Menu */}
      {rowMenu && (
        <MessageMenu
          anchor={{ x: rowMenu.x, y: rowMenu.y }}
          label={lt('Item options', '条目操作')}
          onClose={() => setRowMenu(null)}
        >
          <span className="messenger-menu-label">{rowMenu.card.title}</span>
          {customCategories.map((cat) => {
            const included = cat.itemIds.includes(rowMenu.card.id);
            return (
              <button
                key={cat.id}
                role="menuitemcheckbox"
                aria-checked={included}
                onClick={() => {
                  const id = rowMenu.card.id;
                  setRowMenu(null);
                  onToggleItemInCategory(cat.id, id);
                }}
              >
                <Icon name={included ? 'check' : 'tag'} />
                {included
                  ? lt(`Remove from "${cat.name}"`, `移出「${cat.name}」`)
                  : lt(`Add to "${cat.name}"`, `加入「${cat.name}」`)}
              </button>
            );
          })}
          <button
            role="menuitem"
            onClick={() => {
              const id = rowMenu.card.id;
              setRowMenu(null);
              onCreateCategory([id]);
            }}
          >
            <Icon name="add" />
            {lt('New category with this item', '以此条目新建分类')}
          </button>
          {rowMenu.card.host && (
            <>
              <hr />
              {onEditHost && (
                <button
                  role="menuitem"
                  onClick={() => {
                    const h = rowMenu.card.host!;
                    setRowMenu(null);
                    onEditHost(h);
                  }}
                >
                  <Icon name="edit" />
                  {lt('Edit host', '编辑主机')}
                </button>
              )}
              {onHostPermissions && (
                <button
                  role="menuitem"
                  onClick={() => {
                    const h = rowMenu.card.host!;
                    setRowMenu(null);
                    onHostPermissions(h);
                  }}
                >
                  <Icon name="shield" />
                  {lt('Host permissions', '主机授权')}
                </button>
              )}
            </>
          )}
        </MessageMenu>
      )}

      <div
        className="library-sidebar-resizer"
        title={lt('Drag to resize · Drag left or double-click to collapse', '拖拽调整宽度 · 向左拖到底或双击收起')}
        onDoubleClick={() => onCollapseSidebar?.()}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          const startX = e.clientX;
          const startW = sidebarRef.current?.getBoundingClientRect().width ?? sidebarWidth;
          let latestWidth = startW;
          let collapseArmed = false;
          sidebarRef.current?.classList.add('is-resizing');
          const move = (ev: PointerEvent) => {
            if (ev.buttons === 0) {
              up();
              return;
            }
            const rawWidth = startW + ev.clientX - startX;
            collapseArmed = Boolean(onCollapseSidebar) && rawWidth < 115;
            sidebarRef.current?.classList.toggle('is-collapse-armed', collapseArmed);
            latestWidth = Math.max(250, Math.min(390, rawWidth));
            sidebarRef.current?.style.setProperty('--library-sidebar-width', `${latestWidth}px`);
          };
          const up = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
            window.removeEventListener('blur', up);
            sidebarRef.current?.classList.remove('is-resizing', 'is-collapse-armed');
            if (collapseArmed && onCollapseSidebar) {
              sidebarRef.current?.style.setProperty('--library-sidebar-width', `${sidebarWidth}px`);
              onCollapseSidebar();
              return;
            }
            const nextWidth = Math.round(latestWidth);
            setSidebarWidth(nextWidth);
            saveLibraryPrefs({ sidebarWidth: nextWidth });
          };
          window.addEventListener('pointermove', move);
          window.addEventListener('pointerup', up);
          window.addEventListener('pointercancel', up);
          window.addEventListener('blur', up);
        }}
      />
    </aside>
  );
});
