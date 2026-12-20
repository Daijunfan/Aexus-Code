import {
  memo, useCallback, useEffect, useMemo, useRef, useState,
  type CSSProperties, type MouseEvent as ReactMouseEvent,
} from 'react';
import { ArrowLeft, Plus, Search, Shield, X } from 'lucide-react';
import '../styles/message-categories.css';
import '../styles/message-sorting.css';
import type { LibraryOverview as OverviewData } from '../../../shared/library-api';
import type { LibraryCategory } from '../../../shared/preferences';
import type { CloudHost } from '../../../shared/remote';
import type { Store } from '../../../shared/types';
import { Icon } from '../components/Icon';
import { loadLibraryPrefs, saveLibraryPrefs } from './libraryCache';
import {
  LibrarySidebarCategoryMenu, LibrarySidebarRowMenu, LibrarySidebarStorageFooter,
} from './LibrarySidebarMenus';
import {
  LibrarySidebarRows, type ActiveLibraryCategoryId, type BuiltinLibraryCategoryId,
} from './LibrarySidebarRows';
import { lt, useI18n } from './libraryText';
import type { ShelfFolderCard } from './libraryViewModel';

export type { ActiveLibraryCategoryId, BuiltinLibraryCategoryId };

type StoredSession = Store['sessions'][number];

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
  collapsed = false, hasReturnTo, hasActiveSubView, currentFolderId, allCards,
  savedClipCount, cloudHosts = [], employeesById, overview, storageSegments,
  activeCategoryId, customCategories, onSelectCategory, onCreateCategory,
  onEditCategory, onDeleteCategory, onToggleItemInCategory, onBackToConversation,
  onCollapseSidebar, onExpandHosts, onNavigateToFolder, onOpenAccess,
  onOpenHostModal, onEditHost, onHostPermissions, onOpenStorageModal,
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

  const sessionStore = useMemo(() => ({ sessions: Array.from(employeesById.values()) }), [employeesById]);

  useEffect(() => {
    if (activeCategoryId === 'all' || activeCategoryId === 'hosts') {
      onExpandHosts?.();
    }
  }, [activeCategoryId, onExpandHosts]);

  useEffect(() => {
    const container = tabsRef.current;
    if (!container || activeCategoryId === 'all') return;
    const frame = requestAnimationFrame(() => {
      const btn = container.querySelector<HTMLElement>(`[data-library-category="${CSS.escape(activeCategoryId)}"]`);
      btn?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    });
    return () => cancelAnimationFrame(frame);
  }, [activeCategoryId, customCategories.length]);

  const builtinTabs = useMemo(
    () => [
      { id: 'hosts' as const, label: lt('Hosts', '主机'), title: lt('Hosts & Devices', '主机与设备') },
      { id: 'workspaces' as const, label: lt('Work', '工作区'), title: lt('Workspaces', '工作区') },
      { id: 'groups' as const, label: lt('Groups', '群组'), title: lt('Groups', '群组') },
      { id: 'channels' as const, label: lt('Channels', '频道'), title: lt('Channels', '频道') },
      { id: 'saved-clips' as const, label: lt('Saved', '收藏'), title: lt('Saved', '收藏'), count: savedClipCount },
    ],
    [savedClipCount],
  );

  const activeCustomCategory = useMemo(
    () => customCategories.find((c) => c.id === activeCategoryId) ?? null,
    [customCategories, activeCategoryId],
  );

  const orderedAllCards = useMemo(() => {
    const hosts = allCards.filter((c) => c.section === 'hosts');
    const workspaces = allCards.filter((c) => c.section === 'workspaces');
    const groups = allCards.filter((c) => c.section === 'groups');
    const channels = allCards.filter((c) => c.section === 'channels');
    return [...hosts, ...workspaces, ...groups, ...channels];
  }, [allCards]);

  const visibleCards = useMemo(() => {
    let base = orderedAllCards;
    if (activeCategoryId === 'hosts') base = base.filter((c) => c.section === 'hosts');
    else if (activeCategoryId === 'workspaces') base = base.filter((c) => c.section === 'workspaces');
    else if (activeCategoryId === 'groups') base = base.filter((c) => c.section === 'groups');
    else if (activeCategoryId === 'channels') base = base.filter((c) => c.section === 'channels');
    else if (activeCategoryId === 'saved-clips') base = [];
    else if (activeCustomCategory) {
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
  const openRowMenuAt = useCallback((card: ShelfFolderCard, x: number, y: number) => setRowMenu({ card, x, y }), []);
  const handleRowContext = useCallback((e: ReactMouseEvent<HTMLElement>, card: ShelfFolderCard) => {
    e.preventDefault();
    openRowMenuAt(card, e.clientX, e.clientY);
  }, [openRowMenuAt]);
  const closeCatMenu = useCallback(() => setCatMenu(null), []);
  const closeRowMenu = useCallback(() => setRowMenu(null), []);

  useEffect(() => {
    if (!collapsed) return;
    setCatMenu(null);
    setRowMenu(null);
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (activeEl instanceof HTMLElement && sidebarRef.current?.contains(activeEl)) {
      activeEl.blur();
    }
  }, [collapsed]);

  const sidebarStyle = { '--library-sidebar-width': `${sidebarWidth}px` } as CSSProperties;
  const isSavedClipsSelected = !hasActiveSubView && currentFolderId === 'saved-clips';
  const totalBadgeCount = activeCategoryId === 'saved-clips' ? (savedClipCount ?? 0) : visibleCards.length;

  return (
    <aside
      className="library-explorer-sidebar library-unified-sidebar"
      ref={sidebarRef}
      style={sidebarStyle}
      inert={collapsed || undefined}
      aria-hidden={collapsed || undefined}
    >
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
            <span className="library-sidebar-glyph" aria-hidden="true"><Icon name="library" /></span>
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

      <LibrarySidebarRows
        tabsRef={tabsRef}
        tabsOverflow={tabsOverflow}
        syncTabsOverflow={syncTabsOverflow}
        builtinTabs={builtinTabs}
        activeCategoryId={activeCategoryId}
        customCategories={customCategories}
        activeCustomCategory={activeCustomCategory}
        isSavedClipsSelected={isSavedClipsSelected}
        savedClipCount={savedClipCount}
        visibleCards={visibleCards}
        hasActiveSubView={hasActiveSubView}
        currentFolderId={currentFolderId}
        employeesById={employeesById}
        sessionStore={sessionStore}
        filterQuery={filterQuery}
        onSelectCategory={onSelectCategory}
        onCreateCategory={onCreateCategory}
        onOpenCategoryMenu={openCategoryMenu}
        onNavigateToFolder={onNavigateToFolder}
        onEditCategory={onEditCategory}
        onRowContext={handleRowContext}
        onOpenRowMenuAt={openRowMenuAt}
      />

      <LibrarySidebarStorageFooter
        overview={overview}
        storageSegments={storageSegments}
        cloudHostsCount={cloudHosts.length}
        onOpenStorageModal={onOpenStorageModal}
      />
      <LibrarySidebarCategoryMenu
        catMenu={catMenu}
        onClose={closeCatMenu}
        onEditCategory={onEditCategory}
        onDeleteCategory={onDeleteCategory}
      />
      <LibrarySidebarRowMenu
        rowMenu={rowMenu}
        customCategories={customCategories}
        onClose={closeRowMenu}
        onToggleItemInCategory={onToggleItemInCategory}
        onCreateCategory={onCreateCategory}
        onEditHost={onEditHost}
        onHostPermissions={onHostPermissions}
      />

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
