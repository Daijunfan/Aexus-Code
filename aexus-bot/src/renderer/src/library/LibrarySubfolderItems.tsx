import { memo, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject } from 'react';
import type { AssetNode } from '../../../shared/asset-schema';
import type { Store } from '../../../shared/types';
import { EmployeePortrait } from '../components/EmployeePortrait';
import { Icon } from '../components/Icon';
import { LibraryFileThumbnail } from './LibraryFileThumbnail';
import { EntryActions, LibrarySculptedFolder, type RemoteHostChip, type VirtualMeasureProps } from './LibraryShelfActions';
import { formatBytes, formatRelativeTime, lt, useI18n } from './libraryText';
import type { ShowToastFn } from './libraryTypes';
import { fileIconName, localizedEntryTitle, localizedFileKind, renderHostOSIcon } from './libraryViewModel';

type StoredSession = Store['sessions'][number];
const CARD_BTN_STYLE: CSSProperties = {
  position: 'absolute', inset: 0, zIndex: 0, padding: 0, margin: 0,
  border: 0, borderRadius: 'inherit', background: 'transparent', cursor: 'pointer',
};

export const SubfolderEntryCardItem = memo(function SubfolderEntryCardItem({
  entry, index, virtualRowIndex, measureRef, isSelected, ownerEmp, isMemberSubfolder = false,
  remoteHostForChip, lastFolderNavAtRef, onSelect, onOpenEntry, onQuickLookEntry,
  onKeyDown, onRenameEntry, onTrashEntry, showToast,
}: VirtualMeasureProps & {
  entry: AssetNode;
  index: number;
  isSelected: boolean;
  ownerEmp: StoredSession | null;
  isMemberSubfolder?: boolean;
  remoteHostForChip: RemoteHostChip | null;
  lastFolderNavAtRef: MutableRefObject<number>;
  onSelect: (id: string) => void;
  onOpenEntry: (entry: AssetNode) => void;
  onQuickLookEntry: (entry: AssetNode) => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>, entry: AssetNode, index: number) => void;
  onRenameEntry: (entry: AssetNode) => void;
  onTrashEntry: (entry: AssetNode) => void;
  showToast: ShowToastFn;
}) {
  useI18n();
  const isDir = entry.directory;
  const isPublishedDir = Boolean(
    isDir && (entry.kind === 'published' || entry.id.startsWith('published:')),
  );
  const hasOwnerAvatar = Boolean(
    isDir && !isPublishedDir && (ownerEmp || entry.owner?.employee || entry.owner?.avatar),
  );
  const rawTitle = localizedEntryTitle(entry);
  const title = isDir && isMemberSubfolder && ownerEmp?.title ? ownerEmp.title : rawTitle;
  const folderKind = isDir
    ? isPublishedDir
      ? 'published'
      : hasOwnerAvatar
        ? 'employee'
        : 'folder'
    : undefined;
  const subtitle = !isDir
    ? formatBytes(entry.bytes)
    : isPublishedDir
      ? lt('Shared media & attachments', '共享媒体与附件归档')
      : isMemberSubfolder && ownerEmp
        ? entry.name && entry.name !== title
          ? lt(`Role folder · ${entry.name}`, `角色目录 · ${entry.name}`)
          : lt('Role workspace folder', '角色工作目录')
        : hasOwnerAvatar
          ? lt('Workspace folder', '工作区文件夹')
          : remoteHostForChip?.name
            ? lt(`${remoteHostForChip.name} · Folder`, `${remoteHostForChip.name} · 远端目录`)
            : lt('Folder', '文件夹');
  const metaText =
    typeof entry.modifiedAt === 'number' && Number.isFinite(entry.modifiedAt)
      ? formatRelativeTime(entry.modifiedAt)
      : isPublishedDir
        ? lt('Auto-archived', '自动归档')
        : isDir
          ? lt('Workspace folder', '工作区目录')
          : formatRelativeTime(entry.modifiedAt);

  const activateEntry = (detail: number) => {
    if (detail >= 2 && performance.now() - lastFolderNavAtRef.current < 500) return;
    onOpenEntry(entry);
  };
  const activateDouble = (e: { preventDefault: () => void; stopPropagation: () => void }) => {
    e.preventDefault();
    e.stopPropagation();
    if (performance.now() - lastFolderNavAtRef.current < 500) return;
    onOpenEntry(entry);
  };

  return (
    <div
      ref={measureRef}
      data-index={virtualRowIndex}
      tabIndex={-1}
      style={{ position: 'relative' }}
      className={`${
        isDir ? 'library-folder-card is-subfolder-entry' : 'library-file-card'
      }${isSelected ? ' is-selected' : ''}`}
      data-nav-card="true"
      data-nav-id={entry.id}
      data-folder-kind={folderKind}
      data-entry-name={entry.name}
      onFocus={() => onSelect(entry.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        onSelect(entry.id);
      }}
      onClick={(e) => {
        if (!(e.target as Element | null)?.closest('button, a')) activateEntry(e.detail);
      }}
      onDoubleClick={(e) => {
        if (!(e.target as Element | null)?.closest('.library-card-actions')) activateDouble(e);
      }}
      onKeyDown={(e) => onKeyDown(e, entry, index)}
    >
      <button
        type="button"
        className="library-card-primary-btn"
        aria-label={title}
        style={CARD_BTN_STYLE}
        onFocus={() => onSelect(entry.id)}
        onClick={(e) => activateEntry(e.detail)}
        onDoubleClick={activateDouble}
        onKeyDown={(e) => onKeyDown(e as unknown as ReactKeyboardEvent<HTMLDivElement>, entry, index)}
      />
      {isDir ? (
        <div className="library-folder-stage">
          {isPublishedDir ? (
            <LibrarySculptedFolder emblemKind="glyph">
              <Icon name="file-media" />
            </LibrarySculptedFolder>
          ) : hasOwnerAvatar ? (
            <LibrarySculptedFolder emblemKind="avatar">
              <EmployeePortrait
                employeeId={ownerEmp?.id ?? entry.owner?.employee}
                avatar={ownerEmp?.avatar ?? entry.owner?.avatar}
                color={ownerEmp?.color ?? entry.owner?.color}
              />
            </LibrarySculptedFolder>
          ) : remoteHostForChip ? (
            <LibrarySculptedFolder emblemKind="os">
              {renderHostOSIcon(remoteHostForChip)}
            </LibrarySculptedFolder>
          ) : (
            <LibrarySculptedFolder />
          )}
        </div>
      ) : (
        <LibraryFileThumbnail entry={entry} />
      )}

      <EntryActions
        entry={entry}
        onOpenEntry={onOpenEntry}
        onQuickLookEntry={onQuickLookEntry}
        onRenameEntry={onRenameEntry}
        onTrashEntry={onTrashEntry}
        showToast={showToast}
      />

      <strong className="library-card-title">{title}</strong>
      <span className="library-card-subtitle">{subtitle}</span>
      <div className="library-card-meta">
        <span>{metaText}</span>
        {entry.fileCount !== undefined && (
          <span className="library-card-count">{entry.fileCount}</span>
        )}
      </div>
    </div>
  );
});

export const SubfolderEntryRowItem = memo(function SubfolderEntryRowItem({
  entry,
  index,
  virtualRowIndex,
  measureRef,
  isSelected,
  ownerEmp,
  isMemberSubfolder = false,
  lastFolderNavAtRef,
  onSelect,
  onOpenEntry,
  onQuickLookEntry,
  onKeyDown,
  onRenameEntry,
  onTrashEntry,
  showToast,
}: VirtualMeasureProps & {
  entry: AssetNode;
  index: number;
  isSelected: boolean;
  ownerEmp: StoredSession | null;
  isMemberSubfolder?: boolean;
  lastFolderNavAtRef: MutableRefObject<number>;
  onSelect: (id: string) => void;
  onOpenEntry: (entry: AssetNode) => void;
  onQuickLookEntry: (entry: AssetNode) => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLTableRowElement>, entry: AssetNode, index: number) => void;
  onRenameEntry: (entry: AssetNode) => void;
  onTrashEntry: (entry: AssetNode) => void;
  showToast: ShowToastFn;
}) {
  useI18n();
  const isDir = entry.directory;
  const isPublishedDir = Boolean(
    isDir && (entry.kind === 'published' || entry.id.startsWith('published:')),
  );
  const hasOwnerAvatar = Boolean(
    isDir && !isPublishedDir && (ownerEmp || entry.owner?.employee || entry.owner?.avatar),
  );
  const rawTitle = localizedEntryTitle(entry);
  const displayTitle = isDir && isMemberSubfolder && ownerEmp?.title ? ownerEmp.title : rawTitle;
  const metaText =
    typeof entry.modifiedAt === 'number' && Number.isFinite(entry.modifiedAt)
      ? formatRelativeTime(entry.modifiedAt)
      : isPublishedDir
        ? lt('Auto-archived', '自动归档')
        : isDir
          ? '—'
          : formatRelativeTime(entry.modifiedAt);

  return (
    <tr
      ref={measureRef}
      data-index={virtualRowIndex}
      tabIndex={0}
      className={isSelected ? 'is-selected' : undefined}
      data-nav-row="true"
      data-nav-id={entry.id}
      data-entry-name={entry.name}
      onFocus={() => onSelect(entry.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        onSelect(entry.id);
      }}
      onClick={(e) => {
        if (e.detail >= 2 && performance.now() - lastFolderNavAtRef.current < 500) {
          return;
        }
        onOpenEntry(entry);
      }}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (performance.now() - lastFolderNavAtRef.current < 500) return;
        onOpenEntry(entry);
      }}
      onKeyDown={(e) => onKeyDown(e, entry, index)}
    >
      <td className="is-name">
        <div className="library-list-cell-name">
          {isDir ? (
            isPublishedDir ? (
              <span className="library-list-cell-icon">
                <Icon name="file-media" />
              </span>
            ) : hasOwnerAvatar ? (
              <span className="library-nav-avatar">
                <EmployeePortrait
                  employeeId={ownerEmp?.id ?? entry.owner?.employee}
                  avatar={ownerEmp?.avatar ?? entry.owner?.avatar}
                  color={ownerEmp?.color ?? entry.owner?.color}
                />
              </span>
            ) : (
              <span className="library-list-cell-icon">
                <Icon name={fileIconName(entry)} />
              </span>
            )
          ) : (
            <LibraryFileThumbnail entry={entry} compact />
          )}
          <span className="library-list-cell-label">{displayTitle}</span>
        </div>
      </td>
      <td>
        {isPublishedDir
          ? lt('Attachment Vault', '共享附件库')
          : isMemberSubfolder && ownerEmp
            ? lt('Role Folder', '角色目录')
            : localizedFileKind(entry)}
      </td>
      <td className="is-numeric">{entry.directory ? '—' : formatBytes(entry.bytes)}</td>
      <td className="is-numeric">{metaText}</td>
      <td className="is-numeric">
        <EntryActions
          entry={entry}
          inline
          onOpenEntry={onOpenEntry}
          onQuickLookEntry={onQuickLookEntry}
          onRenameEntry={onRenameEntry}
          onTrashEntry={onTrashEntry}
          showToast={showToast}
        />
      </td>
    </tr>
  );
});
