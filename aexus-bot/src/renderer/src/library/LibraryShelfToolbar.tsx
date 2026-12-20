import { memo } from 'react';
import { Cloud } from 'lucide-react';
import type { AssetNode } from '../../../shared/asset-schema';
import type { ChannelView } from '../../../shared/channels';
import type { ChatGroupView } from '../../../shared/chat-groups';
import type { CloudHost } from '../../../shared/remote';
import type { Store } from '../../../shared/types';
import { ChannelAvatar } from '../components/ChannelAvatar';
import { EmployeePortrait } from '../components/EmployeePortrait';
import { GroupAvatar } from '../components/GroupAvatar';
import { Icon } from '../components/Icon';
import { lt, useI18n } from './libraryText';
import type { FolderSort, PageHeaderInfo } from './libraryTypes';
import {
  englishCount,
  renderHostOSIcon,
  resolveHostOSKind,
  type RemoteHostSummary,
} from './libraryViewModel';

type StoredSession = Store['sessions'][number];

export type GroupMemberRosterEntry = {
  emp: StoredSession;
  folderEntry: AssetNode | undefined;
};

function GroupMemberStrip({
  groupMemberRoster,
  onOpenEntry,
}: {
  groupMemberRoster: readonly GroupMemberRosterEntry[];
  onOpenEntry: (entry: AssetNode) => void;
}) {
  return (
    <div className="library-header-member-strip" aria-label={lt('Group members', '群组成员')}>
      {groupMemberRoster.slice(0, 8).map(({ emp, folderEntry }) =>
        folderEntry ? (
          <button
            key={emp.id}
            type="button"
            className="library-header-member-pill is-interactive"
            title={lt(`Open ${emp.title}'s folder`, `打开「${emp.title}」角色目录`)}
            onClick={() => onOpenEntry(folderEntry)}
          >
            <EmployeePortrait
              employeeId={emp.id}
              avatar={emp.avatar}
              color={emp.color}
            />
            <span>{emp.title}</span>
          </button>
        ) : (
          <span key={emp.id} className="library-header-member-pill">
            <EmployeePortrait
              employeeId={emp.id}
              avatar={emp.avatar}
              color={emp.color}
            />
            <span>{emp.title}</span>
          </span>
        ),
      )}
    </div>
  );
}

export const LibraryShelfPageHeader = memo(function LibraryShelfPageHeader({
  isRootCategory,
  currentFolderId,
  pageHeaderInfo,
  folderSort,
  showHidden,
  activeEmployeeInFolder,
  activeGroupInFolder,
  activeChannelInFolder,
  activeHostInFolder,
  sessionStore,
  groupMemberRoster,
  onSortChange,
  onShowHiddenChange,
  onOpenEntry,
}: {
  isRootCategory: boolean;
  currentFolderId: string;
  pageHeaderInfo: PageHeaderInfo;
  folderSort: FolderSort;
  showHidden: boolean;
  activeEmployeeInFolder: StoredSession | null;
  activeGroupInFolder?: ChatGroupView | null;
  activeChannelInFolder?: ChannelView | null;
  activeHostInFolder: CloudHost | null;
  sessionStore: Pick<Store, 'sessions'>;
  groupMemberRoster: readonly GroupMemberRosterEntry[];
  onSortChange: (sort: FolderSort) => void;
  onShowHiddenChange: (hidden: boolean) => void;
  onOpenEntry: (entry: AssetNode) => void;
}) {
  useI18n();
  const subtitle = activeGroupInFolder
    ? `${lt(englishCount(activeGroupInFolder.members.length, 'member'), `${activeGroupInFolder.members.length} 位成员`)} · ${pageHeaderInfo.subtitle}`
    : pageHeaderInfo.subtitle;
  const showGroupStrip =
    groupMemberRoster.length > 0 && currentFolderId === `group:${activeGroupInFolder?.id}`;

  if (isRootCategory) {
    return (
      <header className="library-page-header">
        <div className="library-page-header-row">
          <div className="library-page-header-main">
            <h1 className="library-page-header-title">{pageHeaderInfo.title}</h1>
            <p className="library-page-header-subtitle">{subtitle}</p>
            {showGroupStrip && (
              <GroupMemberStrip
                groupMemberRoster={groupMemberRoster}
                onOpenEntry={onOpenEntry}
              />
            )}
          </div>
        </div>
      </header>
    );
  }

  return (
    <header className="library-page-header">
      <div className="library-page-header-row">
        <div className="library-page-header-identity">
          {activeEmployeeInFolder ? (
            <span className="library-header-avatar">
              <EmployeePortrait
                employeeId={activeEmployeeInFolder.id}
                avatar={activeEmployeeInFolder.avatar}
                color={activeEmployeeInFolder.color}
                large
              />
            </span>
          ) : activeGroupInFolder ? (
            <span className="library-header-avatar is-group-avatar">
              <GroupAvatar group={activeGroupInFolder} store={sessionStore} large />
            </span>
          ) : activeChannelInFolder ? (
            <span className="library-header-avatar is-channel-avatar">
              <ChannelAvatar
                kind={activeChannelInFolder.kind}
                avatar={activeChannelInFolder.avatar}
                name={activeChannelInFolder.name}
              />
            </span>
          ) : activeHostInFolder ? (
            <span
              className="library-header-os-icon"
              data-host-os={resolveHostOSKind(activeHostInFolder)}
            >
              {renderHostOSIcon(activeHostInFolder)}
            </span>
          ) : currentFolderId === 'host:local' || currentFolderId.startsWith('host:local|') ? (
            <span className="library-header-os-icon" data-host-os="macos">
              {renderHostOSIcon({ os: 'macos', name: lt('This Mac', '本机 Mac') })}
            </span>
          ) : null}
          <div className="library-page-header-text">
            <h1 className="library-page-header-title is-subfolder">{pageHeaderInfo.title}</h1>
            <p className="library-page-header-subtitle">{subtitle}</p>
            {showGroupStrip && (
              <GroupMemberStrip
                groupMemberRoster={groupMemberRoster}
                onOpenEntry={onOpenEntry}
              />
            )}
          </div>
        </div>
        <div className="library-folder-controls">
          <label className="library-sort-pill">
            <span>{lt('Sort', '排序')}</span>
            <select
              data-folder-sort="true"
              value={folderSort}
              onChange={(e) => onSortChange(e.target.value as FolderSort)}
            >
              <option value="name">{lt('Name', '名称')}</option>
              <option value="modified">{lt('Modified', '修改时间')}</option>
              <option value="size">{lt('Size', '大小')}</option>
            </select>
          </label>
          <label className={`library-hidden-toggle${showHidden ? ' is-checked' : ''}`}>
            <input
              type="checkbox"
              checked={showHidden}
              onChange={(e) => onShowHiddenChange(e.target.checked)}
            />
            <span>{lt('Hidden files', '显示隐藏文件')}</span>
          </label>
        </div>
      </div>
    </header>
  );
});

export const LibraryRemoteCloudBanner = memo(function LibraryRemoteCloudBanner({
  activeRemoteHost,
  onEditHost,
}: {
  activeRemoteHost: RemoteHostSummary;
  onEditHost: (host: CloudHost) => void;
}) {
  useI18n();
  return (
    <div
      className="library-remote-cloud-banner"
      role="status"
      data-remote-cloud-banner="true"
      data-remote-host-id={activeRemoteHost.id}
    >
      <span className="library-remote-cloud-banner-icon" aria-hidden="true">
        {activeRemoteHost.os ? renderHostOSIcon(activeRemoteHost) : <Cloud size={15} />}
      </span>
      <div className="library-remote-cloud-banner-copy">
        <strong>
          <Cloud size={13} aria-hidden="true" />
          <span>
            {lt(
              `Remote Cloud Host · ${activeRemoteHost.name}${activeRemoteHost.address ? ` (${activeRemoteHost.address})` : ''}`,
              `云端实时操作 · ${activeRemoteHost.name}${activeRemoteHost.address ? ` (${activeRemoteHost.address})` : ''}`,
            )}
          </span>
        </strong>
        <span>
          {lt(
            `Creating, uploading, renaming, or deleting files here modifies cloud host "${activeRemoteHost.name}" directly.`,
            `当前目录位于云端主机「${activeRemoteHost.name}」；在此处的新建、上传、重命名与删除会直接修改远程服务器文件。`,
          )}
        </span>
      </div>
      {activeRemoteHost.cloudHost && (
        <button
          type="button"
          className="library-remote-cloud-banner-btn"
          onClick={() => onEditHost(activeRemoteHost.cloudHost!)}
        >
          <Icon name="settings-gear" />
          <span>{lt('Host Config', '主机配置')}</span>
        </button>
      )}
    </div>
  );
});
