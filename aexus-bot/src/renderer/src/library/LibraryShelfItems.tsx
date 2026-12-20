import { memo, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Cloud } from 'lucide-react';
import type { CloudHost } from '../../../shared/remote';
import type { Store } from '../../../shared/types';
import { BotGroupAvatar } from '../components/bots/BotGroupAvatar';
import { ChannelAvatar } from '../components/ChannelAvatar';
import { EmployeePortrait } from '../components/EmployeePortrait';
import { GroupAvatar } from '../components/GroupAvatar';
import { Icon } from '../components/Icon';
import {
  LibrarySculptedFolder,
  ShelfCardActions,
  type VirtualMeasureProps,
} from './LibraryShelfActions';
import { lt, useI18n } from './libraryText';
import {
  localizedVariety,
  renderHostOSIcon,
  varietyIcon,
  type ShelfFolderCard,
} from './libraryViewModel';

export {
  EntryActions,
  INLINE_ACTIONS_STYLE,
  LibrarySculptedFolder,
  ShelfCardActions,
  type EntryActionsProps,
  type RemoteHostChip,
  type ShelfCardActionsProps,
  type VirtualMeasureProps,
} from './LibraryShelfActions';
export { SubfolderEntryCardItem, SubfolderEntryRowItem } from './LibrarySubfolderItems';

type StoredSession = Store['sessions'][number];

const ROOT_CARD_BTN_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  zIndex: 0,
  padding: 0,
  margin: 0,
  border: 0,
  borderRadius: 'inherit',
  background: 'transparent',
  cursor: 'pointer',
};

export const RootFolderCardItem = memo(function RootFolderCardItem({
  card, virtualRowIndex, measureRef, employee, sessionStore,
  isSelected, onSelect, onOpen, onKeyDown, onEditHost, onHostPermissions,
}: VirtualMeasureProps & {
  card: ShelfFolderCard;
  employee?: StoredSession;
  sessionStore?: Pick<Store, 'sessions'>;
  isSelected: boolean;
  onSelect: (id: string) => void;
  onOpen: (card: ShelfFolderCard) => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>, card: ShelfFolderCard) => void;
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
      ref={measureRef}
      data-index={virtualRowIndex}
      tabIndex={-1}
      style={{ position: 'relative' }}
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
      onClick={(e) => {
        if ((e.target as Element | null)?.closest('button, a')) return;
        onOpen(card);
      }}
      onDoubleClick={(e) => {
        if ((e.target as Element | null)?.closest('.library-card-actions')) return;
        e.preventDefault();
        e.stopPropagation();
        onOpen(card);
      }}
      onKeyDown={(e) => onKeyDown(e, card)}
    >
      <button
        type="button"
        className="library-card-primary-btn"
        aria-label={card.title}
        style={ROOT_CARD_BTN_STYLE}
        onFocus={() => onSelect(card.id)}
        onClick={() => onOpen(card)}
        onDoubleClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpen(card);
        }}
        onKeyDown={(e) => onKeyDown(e as unknown as ReactKeyboardEvent<HTMLDivElement>, card)}
      />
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
  card, virtualRowIndex, measureRef, employee, sessionStore,
  isSelected, onSelect, onOpen, onKeyDown, onEditHost, onHostPermissions,
}: VirtualMeasureProps & {
  card: ShelfFolderCard;
  employee?: StoredSession;
  sessionStore?: Pick<Store, 'sessions'>;
  isSelected: boolean;
  onSelect: (id: string) => void;
  onOpen: (card: ShelfFolderCard) => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLTableRowElement>, card: ShelfFolderCard) => void;
  onEditHost: (host: CloudHost) => void;
  onHostPermissions: (host: CloudHost) => void;
}) {
  useI18n();
  return (
    <tr
      ref={measureRef}
      data-index={virtualRowIndex}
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
