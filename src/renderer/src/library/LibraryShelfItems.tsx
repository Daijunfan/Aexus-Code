import { memo, type CSSProperties, type ReactNode } from 'react';
import { Cloud, Eye, FolderOpen } from 'lucide-react';
import type { AssetNode } from '../../../shared/asset-schema';
import type { CloudHost } from '../../../shared/remote';
import type { Store } from '../../../shared/types';
import { api } from '../api';
import { BotGroupAvatar } from '../components/bots/BotGroupAvatar';
import { ChannelAvatar } from '../components/ChannelAvatar';
import { EmployeePortrait } from '../components/EmployeePortrait';
import { GroupAvatar } from '../components/GroupAvatar';
import { Icon } from '../components/Icon';
import { downloadFile, revealFile } from '../file-actions';
import { LibraryFileThumbnail } from './LibraryFileThumbnail';
import { formatBytes, formatRelativeTime, lt, useI18n } from './libraryText';
import type { ShowToastFn } from './libraryTypes';
import {
  fileIconName,
  localizedEntryTitle,
  localizedFileKind,
  localizedVariety,
  renderHostOSIcon,
  varietyIcon,
  type ShelfFolderCard,
} from './libraryViewModel';

type StoredSession = Store['sessions'][number];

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

const LibrarySculptedFolder = memo(function LibrarySculptedFolder({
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

export const RootFolderCardItem = memo(function RootFolderCardItem({
  card,
  employee,
  sessionStore,
  isSelected,
  onSelect,
  onOpen,
  onKeyDown,
  onEditHost,
  onHostPermissions,
}: {
  card: ShelfFolderCard;
  employee?: StoredSession;
  sessionStore?: Pick<Store, 'sessions'>;
  isSelected: boolean;
  onSelect: (id: string) => void;
  onOpen: (card: ShelfFolderCard) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>, card: ShelfFolderCard) => void;
  onEditHost: (host: CloudHost) => void;
  onHostPermissions: (host: CloudHost) => void;
}) {
  useI18n();
  const hostState = card.isLocalHost
    ? 'online'
    : card.host?.status
      ? card.host.status.connected
        ? 'online'
        : 'offline'
      : 'unknown';

  return (
    <div
      role="button"
      tabIndex={0}
      className={`library-folder-card${isSelected ? ' is-selected' : ''}${card.remoteHost && !card.host ? ' is-remote-space' : ''}`}
      data-nav-card="true"
      data-nav-id={card.id}
      data-folder-kind={card.variety}
      data-storage-scope={card.remoteHost ? 'remote' : 'local'}
      data-channel-platform={card.channel?.kind || undefined}
      data-folder-id={card.id}
      onFocus={() => onSelect(card.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        onSelect(card.id);
      }}
      onClick={() => onOpen(card)}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpen(card);
      }}
      onKeyDown={(e) => onKeyDown(e, card)}
    >
      <div className="library-folder-stage">
        {employee ? (
          <LibrarySculptedFolder emblemKind="avatar">
            <EmployeePortrait
              employeeId={employee.id}
              avatar={employee.avatar}
              color={employee.color}
            />
          </LibrarySculptedFolder>
        ) : card.group?.bot ? (
          <LibrarySculptedFolder emblemKind="avatar">
            <BotGroupAvatar group={card.group} />
          </LibrarySculptedFolder>
        ) : card.group && sessionStore ? (
          <LibrarySculptedFolder emblemKind="avatar">
            <GroupAvatar group={card.group} store={sessionStore} />
          </LibrarySculptedFolder>
        ) : card.channel ? (
          <LibrarySculptedFolder emblemKind="channel">
            <ChannelAvatar
              kind={card.channel.kind}
              avatar={card.channel.avatar}
              name={card.channel.name}
            />
          </LibrarySculptedFolder>
        ) : card.isLocalHost ? (
          <LibrarySculptedFolder emblemKind="os">
            {renderHostOSIcon({ os: card.localHostOs || 'macos', name: card.title })}
          </LibrarySculptedFolder>
        ) : card.host ? (
          <LibrarySculptedFolder emblemKind="os">
            {renderHostOSIcon(card.host)}
          </LibrarySculptedFolder>
        ) : (
          <LibrarySculptedFolder emblemKind="glyph">
            <Icon name={varietyIcon(card.variety)} />
          </LibrarySculptedFolder>
        )}
      </div>

      {(card.host || card.isLocalHost) && <span className="library-host-dot" data-state={hostState} />}

      <ShelfCardActions
        card={card}
        onEditHost={onEditHost}
        onHostPermissions={onHostPermissions}
      />

      <strong className="library-card-title">{card.title}</strong>
      <span className="library-card-subtitle">{card.subtitle}</span>
      {(card.variety !== 'shared' || card.count !== undefined) && (
        <div className="library-card-meta">
          {card.remoteHost && !card.host ? (
            <span
              className="library-card-remote-chip"
              title={lt(
                `Operates directly on cloud host "${card.remoteHost.name}"`,
                `直接操作云端主机「${card.remoteHost.name}」上的文件`,
              )}
            >
              <Cloud size={11} aria-hidden="true" />
              <span>{lt(`Cloud · ${card.remoteHost.name}`, `云端 · ${card.remoteHost.name}`)}</span>
            </span>
          ) : (
            card.variety !== 'shared' && (
              <span>
                {card.isLocalHost
                  ? lt('Local Host', '本机设备')
                  : localizedVariety(card.variety)}
              </span>
            )
          )}
          {card.count !== undefined && <span className="library-card-count">{card.count}</span>}
        </div>
      )}
    </div>
  );
});

export const RootFolderRowItem = memo(function RootFolderRowItem({
  card,
  employee,
  sessionStore,
  isSelected,
  onSelect,
  onOpen,
  onKeyDown,
  onEditHost,
  onHostPermissions,
}: {
  card: ShelfFolderCard;
  employee?: StoredSession;
  sessionStore?: Pick<Store, 'sessions'>;
  isSelected: boolean;
  onSelect: (id: string) => void;
  onOpen: (card: ShelfFolderCard) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTableRowElement>, card: ShelfFolderCard) => void;
  onEditHost: (host: CloudHost) => void;
  onHostPermissions: (host: CloudHost) => void;
}) {
  useI18n();
  return (
    <tr
      tabIndex={0}
      className={isSelected ? 'is-selected' : undefined}
      data-nav-row="true"
      data-nav-id={card.id}
      data-folder-kind={card.variety}
      onFocus={() => onSelect(card.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        onSelect(card.id);
      }}
      onClick={() => onOpen(card)}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpen(card);
      }}
      onKeyDown={(e) => onKeyDown(e, card)}
    >
      <td className="is-name">
        <div className="library-list-cell-name">
          {employee ? (
            <span className="library-nav-avatar">
              <EmployeePortrait
                employeeId={employee.id}
                avatar={employee.avatar}
                color={employee.color}
              />
            </span>
          ) : card.group && sessionStore ? (
            <span className="library-nav-avatar is-group-avatar">
              <GroupAvatar group={card.group} store={sessionStore} />
            </span>
          ) : card.channel ? (
            <span className="library-nav-avatar is-channel-avatar">
              <ChannelAvatar
                kind={card.channel.kind}
                avatar={card.channel.avatar}
                name={card.channel.name}
              />
            </span>
          ) : card.host ? (
            <span className="library-list-cell-icon is-os-icon">
              {renderHostOSIcon(card.host)}
            </span>
          ) : (
            <span className="library-list-cell-icon">
              <Icon name={varietyIcon(card.variety)} />
            </span>
          )}
          <span className="library-list-cell-label">{card.title}</span>
        </div>
      </td>
      <td>{localizedVariety(card.variety)}</td>
      <td>{card.subtitle}</td>
      <td className="is-numeric">{card.count ?? '—'}</td>
      <td className="is-numeric">
        <ShelfCardActions
          card={card}
          inline
          onEditHost={onEditHost}
          onHostPermissions={onHostPermissions}
        />
      </td>
    </tr>
  );
});

export type RemoteHostChip = {
  os?: 'linux' | 'macos' | 'windows';
  distribution?: string;
  name?: string;
  status?: { environment?: { distribution?: string } };
};

export const SubfolderEntryCardItem = memo(function SubfolderEntryCardItem({
  entry,
  index,
  isSelected,
  ownerEmp,
  isMemberSubfolder = false,
  remoteHostForChip,
  lastFolderNavAtRef,
  onSelect,
  onOpenEntry,
  onQuickLookEntry,
  onKeyDown,
  onRenameEntry,
  onTrashEntry,
  showToast,
}: {
  entry: AssetNode;
  index: number;
  isSelected: boolean;
  ownerEmp: StoredSession | null;
  isMemberSubfolder?: boolean;
  remoteHostForChip: RemoteHostChip | null;
  lastFolderNavAtRef: React.MutableRefObject<number>;
  onSelect: (id: string) => void;
  onOpenEntry: (entry: AssetNode) => void;
  onQuickLookEntry: (entry: AssetNode) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>, entry: AssetNode, index: number) => void;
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
  const title =
    isDir && isMemberSubfolder && ownerEmp?.title ? ownerEmp.title : rawTitle;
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

  return (
    <div
      role="button"
      tabIndex={0}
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
}: {
  entry: AssetNode;
  index: number;
  isSelected: boolean;
  ownerEmp: StoredSession | null;
  isMemberSubfolder?: boolean;
  lastFolderNavAtRef: React.MutableRefObject<number>;
  onSelect: (id: string) => void;
  onOpenEntry: (entry: AssetNode) => void;
  onQuickLookEntry: (entry: AssetNode) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTableRowElement>, entry: AssetNode, index: number) => void;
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
  const displayTitle =
    isDir && isMemberSubfolder && ownerEmp?.title ? ownerEmp.title : rawTitle;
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
