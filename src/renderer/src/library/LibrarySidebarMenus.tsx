import { memo } from 'react';
import type { LibraryOverview as OverviewData } from '../../../shared/library-api';
import type { LibraryCategory } from '../../../shared/preferences';
import type { CloudHost } from '../../../shared/remote';
import { Icon } from '../components/Icon';
import { MessageMenu } from '../components/MessageMenu';
import { formatBytes, lt, useI18n } from './libraryText';
import { DOMAIN_COLORS, englishCount, type ShelfFolderCard } from './libraryViewModel';

export const LibrarySidebarStorageFooter = memo(function LibrarySidebarStorageFooter({
  overview, storageSegments, cloudHostsCount, onOpenStorageModal,
}: {
  overview: OverviewData | null;
  storageSegments: Array<{ id: string; pct: number }>;
  cloudHostsCount: number;
  onOpenStorageModal: () => void;
}) {
  useI18n();
  return (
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
                background: (DOMAIN_COLORS as Record<string, string>)[segment.id] || 'var(--accent)',
              }}
            />
          ))
        ) : (
          <span className="library-storage-meter-shimmer" aria-hidden="true" />
        )}
      </div>
      <div className="library-storage-meter-meta">
        <span>{lt(englishCount(overview?.totalFiles ?? 0, 'file'), `共 ${overview?.totalFiles ?? 0} 个文件`)}</span>
        <span>{lt(`${cloudHostsCount + 1} hosts`, `${cloudHostsCount + 1} 台主机`)}</span>
      </div>
    </button>
  );
});

export const LibrarySidebarCategoryMenu = memo(function LibrarySidebarCategoryMenu({
  catMenu, onClose, onEditCategory, onDeleteCategory,
}: {
  catMenu: { category: LibraryCategory; x: number; y: number } | null;
  onClose: () => void;
  onEditCategory: (category: LibraryCategory) => void;
  onDeleteCategory: (categoryId: string) => void;
}) {
  useI18n();
  if (!catMenu) return null;
  return (
    <MessageMenu anchor={{ x: catMenu.x, y: catMenu.y }} label={lt('Category options', '分类操作')} onClose={onClose}>
      <span className="messenger-menu-label">{catMenu.category.name}</span>
      <button
        role="menuitem"
        onClick={() => {
          const target = catMenu.category;
          onClose();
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
          onClose();
          onDeleteCategory(id);
        }}
      >
        <Icon name="trash" />
        {lt('Delete category', '删除分类')}
      </button>
    </MessageMenu>
  );
});

export const LibrarySidebarRowMenu = memo(function LibrarySidebarRowMenu({
  rowMenu, customCategories, onClose, onToggleItemInCategory, onCreateCategory, onEditHost, onHostPermissions,
}: {
  rowMenu: { card: ShelfFolderCard; x: number; y: number } | null;
  customCategories: LibraryCategory[];
  onClose: () => void;
  onToggleItemInCategory: (categoryId: string, itemId: string) => void;
  onCreateCategory: (initialItemIds?: string[]) => void;
  onEditHost?: (host: CloudHost) => void;
  onHostPermissions?: (host: CloudHost) => void;
}) {
  useI18n();
  if (!rowMenu) return null;
  return (
    <MessageMenu anchor={{ x: rowMenu.x, y: rowMenu.y }} label={lt('Item options', '条目操作')} onClose={onClose}>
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
              onClose();
              onToggleItemInCategory(cat.id, id);
            }}
          >
            <Icon name={included ? 'check' : 'tag'} />
            {included ? lt(`Remove from "${cat.name}"`, `移出「${cat.name}」`) : lt(`Add to "${cat.name}"`, `加入「${cat.name}」`)}
          </button>
        );
      })}
      <button
        role="menuitem"
        onClick={() => {
          const id = rowMenu.card.id;
          onClose();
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
                onClose();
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
                onClose();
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
  );
});
