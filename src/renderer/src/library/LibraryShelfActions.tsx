import { memo, type CSSProperties, type ReactNode } from 'react';
import { Eye, FolderOpen } from 'lucide-react';
import type { AssetNode } from '../../../shared/asset-schema';
import type { CloudHost } from '../../../shared/remote';
import { api } from '../api';
import { Icon } from '../components/Icon';
import { downloadFile, revealFile } from '../file-actions';
import { lt, useI18n } from './libraryText';
import type { ShowToastFn } from './libraryTypes';
import type { ShelfFolderCard } from './libraryViewModel';

export type VirtualMeasureProps = {
  virtualRowIndex?: number;
  measureRef?: (node: Element | null) => void;
};

export type RemoteHostChip = {
  os?: 'linux' | 'macos' | 'windows';
  distribution?: string;
  name?: string;
  status?: { environment?: { distribution?: string } };
};

export const INLINE_ACTIONS_STYLE: CSSProperties = {
  position: 'static',
  opacity: 1,
  transform: 'none',
  background: 'transparent',
  border: 0,
  padding: 0,
  boxShadow: 'none',
  justifyContent: 'flex-end',
};

export type ShelfCardActionsProps = {
  card: ShelfFolderCard;
  inline?: boolean;
  onEditHost: (host: CloudHost) => void;
  onHostPermissions: (host: CloudHost) => void;
};

export const ShelfCardActions = memo(function ShelfCardActions({
  card,
  inline = false,
  onEditHost,
  onHostPermissions,
}: ShelfCardActionsProps) {
  useI18n();
  if (card.host) {
    const host = card.host;
    return (
      <div
        className="library-card-actions"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        style={inline ? INLINE_ACTIONS_STYLE : undefined}
      >
        <button
          type="button"
          title={lt('Edit Host', '编辑云主机')}
          aria-label={lt('Edit Host', '编辑云主机')}
          onClick={() => onEditHost(host)}
        >
          <Icon name="edit" />
        </button>
        <button
          type="button"
          title={lt('Host Permissions', '云主机授权')}
          aria-label={lt('Host Permissions', '云主机授权')}
          onClick={() => onHostPermissions(host)}
        >
          <Icon name="shield" />
        </button>
      </div>
    );
  }
  return null;
});

export type EntryActionsProps = {
  entry: AssetNode;
  inline?: boolean;
  onOpenEntry: (entry: AssetNode) => void;
  onQuickLookEntry: (entry: AssetNode) => void;
  onRenameEntry: (entry: AssetNode) => void;
  onTrashEntry: (entry: AssetNode) => void;
  showToast: ShowToastFn;
};

export const EntryActions = memo(function EntryActions({
  entry,
  inline = false,
  onOpenEntry,
  onQuickLookEntry,
  onRenameEntry,
  onTrashEntry,
  showToast,
}: EntryActionsProps) {
  useI18n();
  if (entry.document && !entry.location) {
    return (
      <div
        className="library-card-actions"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        style={inline ? INLINE_ACTIONS_STYLE : undefined}
      >
        <button
          type="button"
          title={lt('Download to channel folder', '下载到频道文件夹')}
          aria-label={lt('Download to channel folder', '下载到频道文件夹')}
          onClick={() => onOpenEntry(entry)}
        >
          <Icon name="cloud-download" />
        </button>
      </div>
    );
  }
  if (!entry.location) return null;
  if (entry.readOnly) {
    if (entry.directory) return null;
    const canRevealReadOnly =
      api.mode !== 'web' &&
      entry.storage !== 'remote' &&
      !(entry.location.asset ?? '').startsWith('host:');
    return (
      <div
        className="library-card-actions"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        style={inline ? INLINE_ACTIONS_STYLE : undefined}
      >
        {canRevealReadOnly && (
          <button
            type="button"
            data-file-action="reveal"
            title={lt('Show in Finder', '在访达中显示')}
            aria-label={lt('Show in Finder', '在访达中显示')}
            onClick={() =>
              void revealFile(entry.location!).catch((err) =>
                showToast(err instanceof Error ? err.message : String(err)),
              )
            }
          >
            <FolderOpen size={13} />
          </button>
        )}
        <button
          type="button"
          title={lt('Download', '下载')}
          aria-label={lt('Download', '下载')}
          onClick={() => void downloadFile(entry.location!)}
        >
          <Icon name="cloud-download" />
        </button>
      </div>
    );
  }
  return (
    <div
      className="library-card-actions"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      style={inline ? INLINE_ACTIONS_STYLE : undefined}
    >
      {!entry.directory && !inline && (
        <button
          type="button"
          title={lt('Quick Look · Space', '快速预览 · 空格')}
          aria-label={lt('Quick Look', '快速预览')}
          onClick={() => onQuickLookEntry(entry)}
        >
          <Eye size={13} />
        </button>
      )}
      {!entry.directory && api.mode !== 'web' && entry.storage !== 'remote' && !(entry.location.asset ?? '').startsWith('host:') && (
        <button
          type="button"
          title={lt('Reveal in Finder', '在访达中显示')}
          aria-label={lt('Reveal in Finder', '在访达中显示')}
          onClick={() =>
            void revealFile(entry.location!).catch((err) =>
              showToast(err instanceof Error ? err.message : String(err)),
            )
          }
        >
          <FolderOpen size={13} />
        </button>
      )}
      <button
        type="button"
        title={lt('Rename', '重命名')}
        aria-label={lt('Rename', '重命名')}
        onClick={() => onRenameEntry(entry)}
      >
        <Icon name="edit" />
      </button>
      {!entry.directory && (
        <button
          type="button"
          title={lt('Download', '下载')}
          aria-label={lt('Download', '下载')}
          onClick={() => void downloadFile(entry.location!)}
        >
          <Icon name="cloud-download" />
        </button>
      )}
      <button
        type="button"
        title={lt('Move to Trash', '移入回收站')}
        aria-label={lt('Move to Trash', '移入回收站')}
        onClick={() => onTrashEntry(entry)}
      >
        <Icon name="trash" />
      </button>
    </div>
  );
});

export const LibrarySculptedFolder = memo(function LibrarySculptedFolder({
  emblemKind,
  children,
}: {
  emblemKind?: 'os' | 'avatar' | 'channel' | 'glyph';
  children?: ReactNode;
}) {
  return (
    <span className="library-sculpted-folder" data-emblem-kind={emblemKind || 'plain'}>
      <svg
        className="library-sculpted-folder-svg"
        viewBox="0 0 112 88"
        fill="none"
        aria-hidden="true"
      >
        <path
          className="library-folder-svg-back"
          d="M10 18C10 13.03 14.03 9 19 9H41C44.6 9 47.95 10.82 49.92 13.84L53.2 18.88C54.15 20.34 55.78 21.22 57.52 21.22H93C97.97 21.22 102 25.25 102 30.22V70C102 74.97 97.97 79 93 79H19C14.03 79 10 74.97 10 70V18Z"
        />
        <rect
          className="library-folder-svg-sheet"
          x="17"
          y="22.5"
          width="78"
          height="18"
          rx="4.5"
        />
        <rect
          className="library-folder-svg-front"
          x="7"
          y="27.5"
          width="98"
          height="53.5"
          rx="11"
        />
        <rect
          className="library-folder-svg-rim"
          x="7.75"
          y="28.25"
          width="96.5"
          height="52"
          rx="10.25"
        />
      </svg>
      {children ? (
        <span className="library-folder-embedded-badge" data-emblem-kind={emblemKind || 'glyph'}>
          {children}
        </span>
      ) : null}
    </span>
  );
});
