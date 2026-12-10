import './library-shelf-stage.css';
import { memo, useMemo, useState } from 'react';
import {
  Bookmark,
  CheckCircle2,
  Circle,
  Cloud,
  ExternalLink,
  Radio,
  Layers,
  Tag,
} from 'lucide-react';
import type { AssetNode } from '../../../shared/asset-schema';
import type { ChannelView } from '../../../shared/channels';
import type { ChatGroupView } from '../../../shared/chat-groups';
import type { CloudHost } from '../../../shared/remote';
import type { Store } from '../../../shared/types';
import { ChannelAvatar } from '../components/ChannelAvatar';
import { EmployeePortrait } from '../components/EmployeePortrait';
import { GroupAvatar } from '../components/GroupAvatar';
import { Icon } from '../components/Icon';
import { LibraryListTable, type LibraryListTableHandle } from './LibraryListTable';
import { LibraryShelfGrid, type LibraryShelfGridHandle } from './LibraryShelfGrid';
import { formatRelativeTime, lt, useI18n } from './libraryText';
import type { FolderSort, FolderSortDir, LibraryViewMode, PageHeaderInfo, ShowToastFn } from './libraryTypes';
import {
  employeeMatchesFolderName,
  englishCount,
  renderHostOSIcon,
  resolveHostOSKind,
  type RemoteHostSummary,
  type ShelfFolderCard,
} from './libraryViewModel';

type StoredSession = Store['sessions'][number];

export type SavedClipItem = {
  id: string;
  conversation: string;
  title: string;
  snippet: string;
  author?: string;
  time?: number;
  url?: string;
  channelId?: string;
  channelName?: string;
  channelAvatar?: ChannelView['avatar'];
  channelKind?: ChannelView['kind'];
  platform?: string;
  tags?: string[];
  read?: boolean;
};

type SavedClipReadFilter = 'all' | 'unread' | 'read';

const SAVED_CLIPS_READ_KEY = 'aexus.library.savedClipsRead.v1';

function loadSavedClipsReadSet(): Set<string> {
  try {
    const raw = localStorage.getItem(SAVED_CLIPS_READ_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function saveSavedClipsReadSet(ids: Set<string>): void {
  try {
    localStorage.setItem(SAVED_CLIPS_READ_KEY, JSON.stringify(Array.from(ids).slice(-500)));
  } catch {
    /* ignore storage errors */
  }
}

export type LibraryShelfStageProps = {
  isRootCategory: boolean;
  currentFolderId: string;
  pageHeaderInfo: PageHeaderInfo;
  viewMode: LibraryViewMode;
  displayedRootCards: ShelfFolderCard[];
  folderEntries: AssetNode[];
  folderLoading: boolean;
  folderLoadingMore: boolean;
  folderNextOffset: number | null;
  folderSort: FolderSort;
  folderSortDir: FolderSortDir;
  showHidden: boolean;
  folderError: string;
  selectedId: string | null;
  canWriteCurrentFolder: boolean;
  activeEmployeeInFolder: StoredSession | null;
  activeGroupInFolder?: ChatGroupView | null;
  activeChannelInFolder?: ChannelView | null;
  activeHostInFolder: CloudHost | null;
  activeRemoteHost?: RemoteHostSummary | null;
  cloudHosts: CloudHost[];
  employeesById: Map<string, StoredSession>;
  channelsById?: Map<string, ChannelView>;
  shelfScrollRef: React.RefObject<HTMLDivElement | null>;
  listScrollRef: React.RefObject<HTMLDivElement | null>;
  shelfGridRef: React.RefObject<LibraryShelfGridHandle | null>;
  listTableRef: React.RefObject<LibraryListTableHandle | null>;
  lastFolderNavAtRef: React.MutableRefObject<number>;
  onSelectId: (id: string | null) => void;
  onSortChange: (sort: FolderSort) => void;
  onHeaderSort: (sort: FolderSort) => void;
  onShowHiddenChange: (hidden: boolean) => void;
  onLoadMore: () => void;
  onOpenShelfCard: (card: ShelfFolderCard) => void;
  onOpenHostModal: (host?: CloudHost | null) => void;
  onEditHost: (host: CloudHost) => void;
  onHostPermissions: (host: CloudHost) => void;
  onOpenEntry: (entry: AssetNode) => void;
  onQuickLookEntry: (entry: AssetNode) => void;
  onRenameEntry: (entry: AssetNode) => void;
  onTrashEntry: (entry: AssetNode) => void;
  onTriggerUpload: () => void;
  showToast: ShowToastFn;
  savedClips?: SavedClipItem[];
  savedClipsLoading?: boolean;
  onOpenSavedClip?: (clip: SavedClipItem) => void;
  onAskBotSavedClip?: (clip: SavedClipItem) => void;
};

export const LibraryShelfStage = memo(function LibraryShelfStage({
  isRootCategory,
  currentFolderId,
  pageHeaderInfo,
  viewMode,
  displayedRootCards,
  folderEntries,
  folderLoading,
  folderLoadingMore,
  folderNextOffset,
  folderSort,
  folderSortDir,
  showHidden,
  folderError,
  selectedId,
  canWriteCurrentFolder,
  activeEmployeeInFolder,
  activeGroupInFolder,
  activeChannelInFolder,
  activeHostInFolder,
  activeRemoteHost,
  cloudHosts,
  employeesById,
  channelsById,
  shelfScrollRef,
  listScrollRef,
  shelfGridRef,
  listTableRef,
  lastFolderNavAtRef,
  onSelectId,
  onSortChange,
  onHeaderSort,
  onShowHiddenChange,
  onLoadMore,
  onOpenShelfCard,
  onOpenHostModal,
  onEditHost,
  onHostPermissions,
  onOpenEntry,
  onQuickLookEntry,
  onRenameEntry,
  onTrashEntry,
  onTriggerUpload,
  showToast,
  savedClips,
  savedClipsLoading = false,
  onOpenSavedClip,
  onAskBotSavedClip,
}: LibraryShelfStageProps) {
  useI18n();
  const [readClipIds, setReadClipIds] = useState<Set<string>>(() => loadSavedClipsReadSet());
  const [clipReadFilter, setClipReadFilter] = useState<SavedClipReadFilter>('all');
  const [clipPlatformFilter, setClipPlatformFilter] = useState<string>('all');
  const [clipTagFilter, setClipTagFilter] = useState<string>('all');

  const toggleClipRead = (clipId: string) => {
    setReadClipIds((prev) => {
      const next = new Set(prev);
      if (next.has(clipId)) next.delete(clipId);
      else next.add(clipId);
      saveSavedClipsReadSet(next);
      return next;
    });
  };

  const sessionStore = useMemo(
    () => ({ sessions: Array.from(employeesById.values()) }),
    [employeesById],
  );
  const groupMemberRoster = useMemo(() => {
    if (!activeGroupInFolder?.members?.length) return [];
    return activeGroupInFolder.members
      .map((member) => {
        const emp = employeesById.get(member.id);
        if (!emp) return null;
        const folderEntry = folderEntries.find(
          (entry) =>
            entry.directory &&
            !entry.id.startsWith('published:') &&
            (entry.owner?.employee === emp.id || employeeMatchesFolderName(emp, entry.name)),
        );
        return { emp, folderEntry };
      })
      .filter((item): item is { emp: StoredSession; folderEntry: AssetNode | undefined } => Boolean(item));
  }, [activeGroupInFolder, employeesById, folderEntries]);

  const resolvedSavedClips = useMemo(() => {
    const raw = savedClips ?? [];
    return raw.map((clip) => {
      const ch = clip.channelId ? channelsById?.get(clip.channelId) : undefined;
      const empId = clip.conversation.startsWith('employee:')
        ? clip.conversation.slice('employee:'.length)
        : undefined;
      const emp = empId ? employeesById.get(empId) : undefined;
      const channelName =
        ch?.name ||
        clip.channelName ||
        emp?.title ||
        (clip.conversation === 'inbox' ? lt('Inbox', '收件箱') : lt('Channel', '频道'));
      const channelKind = ch?.kind ?? clip.channelKind;
      const channelAvatar = ch?.avatar ?? clip.channelAvatar;
      const platform = (clip.platform || channelKind || (emp ? 'bot' : '')).toLowerCase();
      const isRead = Boolean(clip.read || readClipIds.has(clip.id));
      const tags = Array.isArray(clip.tags) ? clip.tags.filter(Boolean) : [];
      return {
        clip,
        channel: ch,
        employee: emp,
        channelName,
        channelKind,
        channelAvatar,
        platform,
        tags,
        isRead,
      };
    });
  }, [savedClips, channelsById, employeesById, readClipIds]);

  const clipPlatforms = useMemo(() => {
    const set = new Set<string>();
    for (const item of resolvedSavedClips) {
      if (item.platform) set.add(item.platform);
    }
    return Array.from(set).sort();
  }, [resolvedSavedClips]);

  const clipTags = useMemo(() => {
    const set = new Set<string>();
    for (const item of resolvedSavedClips) {
      for (const tag of item.tags) set.add(tag);
    }
    return Array.from(set).sort();
  }, [resolvedSavedClips]);

  const filteredSavedClips = useMemo(() => {
    return resolvedSavedClips.filter((item) => {
      if (clipReadFilter === 'unread' && item.isRead) return false;
      if (clipReadFilter === 'read' && !item.isRead) return false;
      if (clipPlatformFilter !== 'all' && item.platform !== clipPlatformFilter) return false;
      if (clipTagFilter !== 'all' && !item.tags.includes(clipTagFilter)) return false;
      return true;
    });
  }, [resolvedSavedClips, clipReadFilter, clipPlatformFilter, clipTagFilter]);

  if (currentFolderId === 'saved-clips') {
    const clips = savedClips ?? [];
    const hasActiveClipFilter =
      clipReadFilter !== 'all' || clipPlatformFilter !== 'all' || clipTagFilter !== 'all';

    return (
      <div ref={shelfScrollRef} className="library-shelf-scroll" data-saved-clips-view="true">
        <header className="library-page-header">
          <div className="library-page-header-row">
            <div className="library-page-header-main">
              <h1 className="library-page-header-title">
                {pageHeaderInfo.title || lt('Saved Clips', '已收藏情报')}
              </h1>
              <p className="library-page-header-subtitle">
                {pageHeaderInfo.subtitle ||
                  lt(
                    'Bookmarked channel intel and conversation excerpts ready for AI follow-up.',
                    '来自频道与会话的收藏情报，可一键派给 AI 员工分析。',
                  )}
              </p>
            </div>
          </div>
        </header>

        {clips.length > 0 && (
          <div className="library-saved-clips-filters" data-saved-clips-filters="true">
            <div className="library-saved-clips-filter-group" role="group" aria-label={lt('Read state', '阅读状态')}>
              {(['all', 'unread', 'read'] as const).map((state) => (
                <button
                  key={state}
                  type="button"
                  data-clip-read-filter={state}
                  className={`library-saved-clips-chip${clipReadFilter === state ? ' is-active' : ''}`}
                  onClick={() => setClipReadFilter(state)}
                >
                  {state === 'all'
                    ? lt('All', '全部')
                    : state === 'unread'
                      ? lt('Unread', '未读')
                      : lt('Read', '已读')}
                </button>
              ))}
            </div>

            {clipPlatforms.length > 0 && (
              <>
                <span className="library-saved-clips-filter-divider" aria-hidden="true" />
                <select
                  className="library-saved-clips-select"
                  aria-label={lt('Filter by platform', '按平台筛选')}
                  data-clip-platform-filter="true"
                  value={clipPlatformFilter}
                  onChange={(e) => setClipPlatformFilter(e.target.value)}
                >
                  <option value="all">{lt('All platforms', '全部来源平台')}</option>
                  {clipPlatforms.map((platform) => (
                    <option key={platform} value={platform}>
                      {platform.toUpperCase()}
                    </option>
                  ))}
                </select>
              </>
            )}

            {clipTags.length > 0 && (
              <>
                <span className="library-saved-clips-filter-divider" aria-hidden="true" />
                <select
                  className="library-saved-clips-select"
                  aria-label={lt('Filter by tag', '按标签筛选')}
                  data-clip-tag-filter="true"
                  value={clipTagFilter}
                  onChange={(e) => setClipTagFilter(e.target.value)}
                >
                  <option value="all">{lt('All tags', '全部标签')}</option>
                  {clipTags.map((tag) => (
                    <option key={tag} value={tag}>
                      #{tag}
                    </option>
                  ))}
                </select>
              </>
            )}

            {hasActiveClipFilter && (
              <button
                type="button"
                className="library-saved-clips-chip"
                onClick={() => {
                  setClipReadFilter('all');
                  setClipPlatformFilter('all');
                  setClipTagFilter('all');
                }}
              >
                {lt('Reset', '重置')}
              </button>
            )}

            <span className="library-saved-clips-count">
              {lt(
                `${filteredSavedClips.length} / ${clips.length}`,
                `${filteredSavedClips.length} / ${clips.length} 条`,
              )}
            </span>
          </div>
        )}

        {savedClipsLoading && clips.length === 0 ? (
          <div
            className="library-skeleton-list"
            role="status"
            aria-label={lt('Loading saved clips…', '正在加载已收藏情报…')}
          >
            {Array.from({ length: 5 }).map((_, idx) => (
              <div key={idx} className="library-skeleton-row" aria-hidden="true">
                <span className="library-skeleton-thumb-sm" />
                <span className="library-skeleton-line is-name" />
                <span className="library-skeleton-line is-meta" />
              </div>
            ))}
          </div>
        ) : clips.length === 0 ? (
          <div className="hub-empty-state library-empty-folder library-empty-state">
            <span className="library-empty-icon" aria-hidden="true">
              <Bookmark size={24} />
            </span>
            <strong>{lt('No saved clips yet', '暂无已收藏情报')}</strong>
            <span>
              {lt(
                'Bookmark valuable channel posts or conversation messages to curate them here for quick AI follow-up.',
                '在频道或会话中收藏重要情报后，它们会自动沉淀于此，方便随时问 Bot。',
              )}
            </span>
          </div>
        ) : filteredSavedClips.length === 0 ? (
          <div className="hub-empty-state library-empty-folder library-empty-state">
            <span className="library-empty-icon" aria-hidden="true">
              <Tag size={22} />
            </span>
            <strong>{lt('No clips match current filters', '当前筛选条件下暂无匹配情报')}</strong>
            <div className="library-empty-actions">
              <button
                type="button"
                className="library-topbar-action"
                onClick={() => {
                  setClipReadFilter('all');
                  setClipPlatformFilter('all');
                  setClipTagFilter('all');
                }}
              >
                <span>{lt('Clear filters', '清除筛选')}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="library-saved-clips-list">
            {filteredSavedClips.map(
              ({ clip, employee, channelName, channelKind, channelAvatar, platform, tags, isRead }) => (
                <article
                  key={clip.id}
                  className={`library-saved-clip-card${isRead ? ' is-read' : ''}`}
                  data-saved-clip-id={clip.id}
                  data-clip-read={isRead ? 'true' : 'false'}
                >
                  <div className="library-saved-clip-meta-row">
                    <span className="library-saved-clip-badge" title={channelName}>
                      {employee ? (
                        <span className="library-saved-clip-avatar">
                          <EmployeePortrait
                            employeeId={employee.id}
                            avatar={employee.avatar}
                            color={employee.color}
                          />
                        </span>
                      ) : channelKind || channelAvatar ? (
                        <span className="library-saved-clip-avatar">
                          <ChannelAvatar
                            kind={channelKind ?? 'custom'}
                            avatar={channelAvatar}
                            name={channelName}
                          />
                        </span>
                      ) : (
                        <Radio size={11} aria-hidden="true" />
                      )}
                      <span className="library-saved-clip-badge-label">{channelName}</span>
                    </span>
                    <span className="library-saved-clip-meta-right">
                      {platform && <span className="library-saved-clip-platform">{platform}</span>}
                      {clip.author && <span>{clip.author}</span>}
                      {typeof clip.time === 'number' && Number.isFinite(clip.time) && (
                        <span>{formatRelativeTime(clip.time)}</span>
                      )}
                    </span>
                  </div>

                  <div className="library-saved-clip-body">
                    <h3 className="library-saved-clip-title">
                      {clip.title || lt('Untitled clip', '未命名情报')}
                    </h3>
                    {clip.snippet && <p className="library-saved-clip-snippet">{clip.snippet}</p>}
                  </div>

                  {tags.length > 0 && (
                    <div className="library-saved-clip-tags">
                      {tags.slice(0, 6).map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          className="library-saved-clip-tag"
                          onClick={() => setClipTagFilter(clipTagFilter === tag ? 'all' : tag)}
                        >
                          #{tag}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="library-saved-clip-actions">
                    {onAskBotSavedClip && (
                      <button
                        type="button"
                        className="library-topbar-action"
                        data-clip-ask-bot={clip.id}
                        onClick={() => onAskBotSavedClip(clip)}
                      >
                        <Layers size={13} aria-hidden="true" />
                        <span>{lt('Ask Bot', '问 Bot')}</span>
                      </button>
                    )}
                    {(onOpenSavedClip || clip.url) && (
                      <button
                        type="button"
                        className="library-topbar-action"
                        data-clip-open-original={clip.id}
                        onClick={() => {
                          if (onOpenSavedClip) {
                            onOpenSavedClip(clip);
                          } else if (clip.url) {
                            window.open(clip.url, '_blank', 'noopener,noreferrer');
                          }
                        }}
                      >
                        <ExternalLink size={13} aria-hidden="true" />
                        <span>{lt('View Original', '查看原帖')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="library-topbar-action library-saved-clip-read-btn"
                      data-clip-toggle-read={clip.id}
                      aria-pressed={isRead}
                      title={isRead ? lt('Mark as unread', '标为未读') : lt('Mark as read', '标为已读')}
                      onClick={() => toggleClipRead(clip.id)}
                    >
                      {isRead ? <CheckCircle2 size={13} aria-hidden="true" /> : <Circle size={13} aria-hidden="true" />}
                      <span>{isRead ? lt('Read', '已读') : lt('Unread', '未读')}</span>
                    </button>
                  </div>
                </article>
              ),
            )}
          </div>
        )}
      </div>
    );
  }

  if (isRootCategory) {
    return (
      <div ref={shelfScrollRef} className="library-shelf-scroll">
        <header className="library-page-header">
          <div className="library-page-header-row">
            <div className="library-page-header-main">
              <h1 className="library-page-header-title">{pageHeaderInfo.title}</h1>
              <p className="library-page-header-subtitle">
                {activeGroupInFolder
                  ? `${lt(englishCount(activeGroupInFolder.members.length, 'member'), `${activeGroupInFolder.members.length} 位成员`)} · ${pageHeaderInfo.subtitle}`
                  : pageHeaderInfo.subtitle}
              </p>
              {groupMemberRoster.length > 0 && currentFolderId === `group:${activeGroupInFolder?.id}` && (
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
              )}
            </div>
          </div>
        </header>

        {displayedRootCards.length === 0 ? (
          <div className="library-empty-folder library-empty-state">
            <span className="library-empty-icon" aria-hidden="true">
              <Icon name="server-environment" />
            </span>
            <strong>{lt('No Cloud Hosts configured', '暂未添加云主机')}</strong>
            <span>
              {lt(
                'Add a remote SSH server to browse its directories and manage agent permissions.',
                '添加远端 SSH 服务器后即可浏览其目录并管理员工访问授权。',
              )}
            </span>
            <div className="library-empty-actions">
              <button
                type="button"
                className="library-topbar-action is-primary"
                onClick={() => onOpenHostModal(null)}
              >
                <Icon name="add" />
                <span>{lt('Add Cloud Host', '添加云主机')}</span>
              </button>
            </div>
          </div>
        ) : viewMode === 'grid' ? (
          <LibraryShelfGrid
            ref={shelfGridRef}
            mode="root"
            currentFolderId={currentFolderId}
            displayedRootCards={displayedRootCards}
            employeesById={employeesById}
            selectedId={selectedId}
            onSelectId={onSelectId}
            onOpenShelfCard={onOpenShelfCard}
            onEditHost={onEditHost}
            onHostPermissions={onHostPermissions}
          />
        ) : (
          <LibraryListTable
            ref={listTableRef}
            mode="root"
            displayedRootCards={displayedRootCards}
            employeesById={employeesById}
            selectedId={selectedId}
            onSelectId={onSelectId}
            onOpenShelfCard={onOpenShelfCard}
            onEditHost={onEditHost}
            onHostPermissions={onHostPermissions}
          />
        )}
      </div>
    );
  }

  return (
    <div ref={shelfScrollRef} className="library-shelf-scroll">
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
              <span className="library-header-os-icon" data-host-os={resolveHostOSKind(activeHostInFolder)}>
                {renderHostOSIcon(activeHostInFolder)}
              </span>
            ) : currentFolderId === 'host:local' || currentFolderId.startsWith('host:local|') ? (
              <span className="library-header-os-icon" data-host-os="macos">
                {renderHostOSIcon({ os: 'macos', name: lt('This Mac', '本机 Mac') })}
              </span>
            ) : null}
            <div className="library-page-header-text">
              <h1 className="library-page-header-title is-subfolder">{pageHeaderInfo.title}</h1>
              <p className="library-page-header-subtitle">
                {activeGroupInFolder
                  ? `${lt(englishCount(activeGroupInFolder.members.length, 'member'), `${activeGroupInFolder.members.length} 位成员`)} · ${pageHeaderInfo.subtitle}`
                  : pageHeaderInfo.subtitle}
              </p>
              {groupMemberRoster.length > 0 && currentFolderId === `group:${activeGroupInFolder?.id}` && (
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

      {activeRemoteHost && (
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
      )}

      {folderError ? (
        <div className="library-folder-error">
          <strong>{lt('Unable to open folder', '无法读取此目录')}</strong>
          <p>{folderError}</p>
          {activeHostInFolder && (
            <button
              type="button"
              className="library-topbar-action"
              onClick={() => onEditHost(activeHostInFolder)}
            >
              <Icon name="settings-gear" />
              <span>{lt('Configure SSH Host', '检查云主机配置')}</span>
            </button>
          )}
        </div>
      ) : folderLoading && folderEntries.length === 0 ? (
        viewMode === 'grid' ? (
          <div
            className="library-skeleton-grid"
            role="status"
            aria-label={lt('Loading folder…', '正在加载目录内容…')}
          >
            {Array.from({ length: 8 }).map((_, idx) => (
              <div key={idx} className="library-skeleton-card" aria-hidden="true">
                <div className="library-skeleton-thumb" />
                <div className="library-skeleton-line is-title" />
                <div className="library-skeleton-line is-sub" />
              </div>
            ))}
          </div>
        ) : (
          <div
            className="library-skeleton-list"
            role="status"
            aria-label={lt('Loading folder…', '正在加载目录内容…')}
          >
            {Array.from({ length: 7 }).map((_, idx) => (
              <div key={idx} className="library-skeleton-row" aria-hidden="true">
                <span className="library-skeleton-thumb-sm" />
                <span className="library-skeleton-line is-name" />
                <span className="library-skeleton-line is-meta" />
                <span className="library-skeleton-line is-meta" />
              </div>
            ))}
          </div>
        )
      ) : folderEntries.length === 0 ? (
        <div className="library-empty-folder library-empty-state">
          <span className="library-empty-icon" aria-hidden="true">
            <Icon name="folder-opened" />
          </span>
          <strong>{lt('This folder is empty.', '此文件夹暂无内容。')}</strong>
          <span>
            {canWriteCurrentFolder
              ? lt(
                  'Drop files anywhere in this view or upload them directly from your computer.',
                  '可直接将文件拖拽至此区域，或点击下方按钮上传文件。',
                )
              : lt(
                  'Files added to this space will appear here automatically.',
                  '添加到此空间的文件将会自动显示在这里。',
                )}
          </span>
          {canWriteCurrentFolder && (
            <div className="library-empty-actions">
              <button
                type="button"
                className="library-topbar-action is-primary"
                onClick={onTriggerUpload}
              >
                <Icon name="cloud-upload" />
                <span>{lt('Upload Files', '上传文件')}</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <>
          {viewMode === 'grid' ? (
            <LibraryShelfGrid
              ref={shelfGridRef}
              mode="subfolder"
              folderEntries={folderEntries}
              folderLoading={folderLoading}
              selectedId={selectedId}
              activeEmployeeInFolder={activeEmployeeInFolder}
              activeGroupInFolder={activeGroupInFolder}
              activeHostInFolder={activeHostInFolder}
              cloudHosts={cloudHosts}
              employeesById={employeesById}
              shelfScrollRef={shelfScrollRef}
              lastFolderNavAtRef={lastFolderNavAtRef}
              onSelectId={onSelectId}
              onOpenEntry={onOpenEntry}
              onQuickLookEntry={onQuickLookEntry}
              onRenameEntry={onRenameEntry}
              onTrashEntry={onTrashEntry}
              showToast={showToast}
            />
          ) : (
            <LibraryListTable
              ref={listTableRef}
              mode="subfolder"
              folderEntries={folderEntries}
              folderLoading={folderLoading}
              folderSort={folderSort}
              folderSortDir={folderSortDir}
              selectedId={selectedId}
              activeEmployeeInFolder={activeEmployeeInFolder}
              activeGroupInFolder={activeGroupInFolder}
              employeesById={employeesById}
              listScrollRef={listScrollRef}
              lastFolderNavAtRef={lastFolderNavAtRef}
              onHeaderSort={onHeaderSort}
              onSelectId={onSelectId}
              onOpenEntry={onOpenEntry}
              onQuickLookEntry={onQuickLookEntry}
              onRenameEntry={onRenameEntry}
              onTrashEntry={onTrashEntry}
              showToast={showToast}
            />
          )}
          {folderNextOffset !== null && (
            <div className="library-folder-load-more">
              <button
                type="button"
                className="library-topbar-action"
                data-folder-load-more="true"
                disabled={folderLoadingMore || folderLoading}
                onClick={onLoadMore}
              >
                <Icon name={folderLoadingMore ? 'loading' : 'chevron-down'} />
                <span>
                  {folderLoadingMore ? lt('Loading…', '加载中…') : lt('Load more', '加载更多')}
                </span>
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
});
