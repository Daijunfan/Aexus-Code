import type { ReactNode } from 'react';
import { assetTitle } from '../../../shared/asset-presentation';
import type { AssetNode, AssetTree } from '../../../shared/asset-schema';
import type { ChannelView } from '../../../shared/channels';
import { isBotChannel, type ChatGroupView } from '../../../shared/chat-groups';
import { directoryName } from '../../../shared/directory-names';
import { escapeRegExp } from '../../../shared/text';
import type { LibraryDomainId, LibrarySearchDomain } from '../../../shared/library-api';
import type { LibraryItemOrder } from '../../../shared/preferences';
import type { CloudHost } from '../../../shared/remote';
import type { Store } from '../../../shared/types';
import { interfaceLanguage } from '../i18n';
import { lt, truncateUtf16Safe } from './libraryText';
import { TeamOSIcon } from '../office/TeamOSIcon';

export type Action = (
  cmd: string,
  args?: Record<string, unknown>,
  propagateError?: boolean,
) => Promise<any>;

export type FolderVariety =
  | 'employee'
  | 'shared'
  | 'group'
  | 'channel'
  | 'direct'
  | 'host'
  | 'folder';

export type RemoteHostSummary = {
  id: string;
  name: string;
  os?: 'linux' | 'macos' | 'windows';
  distribution?: string;
  address?: string;
  connected?: boolean;
  cloudHost?: CloudHost;
};

export type ShelfFolderCard = {
  id: string;
  title: string;
  subtitle: string;
  meta?: string;
  count?: number;
  variety: FolderVariety;
  section: 'workspaces' | 'groups' | 'channels' | 'hosts';
  isLocalHost?: boolean;
  localHostOs?: 'macos' | 'windows' | 'linux';
  remoteHost?: RemoteHostSummary;
  employeeId?: string;
  group?: ChatGroupView;
  channel?: ChannelView;
  host?: CloudHost;
  node?: AssetNode;
};

export type InspectTarget = {
  title: string;
  assetRoot: string;
  folderName?: string;
  initialFolder: string;
  initialFile: string;
  initialFileName: string;
  readOnly?: boolean;
  remote?: boolean;
};

export type DocumentViewTarget = {
  version?: string;
  assetId: string;
  assetRoot: string;
  path: string;
  name: string;
  title: string;
  folderName?: string;
  bytes?: number;
  kind?: string;
  remote?: boolean;
};

export type Crumb = { id: string; label: string };

/** Files that open in the lightweight read-only Document/Media Viewer (PDF, audio, video, office/ebook). */
export const DOCUMENT_VIEWER_RE =
  /\.(pdf|epub|mobi|azw3|docx?|xlsx?|pptx?|mp3|wav|m4a|ogg|aac|flac|mp4|mov|webm|m4v|mkv)$/i;

export const DOMAIN_COLORS: Record<LibraryDomainId, string> = {
  employees: '#4c7ef3',
  privateChats: '#8b5cf6',
  groupsAndChannels: '#0ea5e9',
  shared: '#d0569a',
  hosts: '#6b7a90',
};

export const CATALOG_CHANNELS = [
  'store:changed',
  'hosts:changed',
  'host:health',
  'access:changed',
  'conversation:files-changed',
  'chat:changed',
  'channel:changed',
];

export function resolveHostOSKind(host: {
  os?: 'linux' | 'macos' | 'windows';
  distribution?: string;
  name?: string;
  status?: { environment?: { distribution?: string } };
}): 'windows' | 'macos' | 'kali' | 'ubuntu' | 'debian' | 'enterprise-linux' | 'linux' {
  const os = host.os || 'linux';
  const source = `${host.distribution || host.status?.environment?.distribution || ''} ${host.name || ''}`;
  if (os === 'windows') return 'windows';
  if (os === 'macos') return 'macos';
  if (/\bkali\b/i.test(source)) return 'kali';
  if (/\bubuntu\b/i.test(source)) return 'ubuntu';
  if (/\bdebian\b/i.test(source)) return 'debian';
  if (/\b(centos|rocky|alma|rhel|redhat|fedora)\b/i.test(source)) return 'enterprise-linux';
  return 'linux';
}

export function renderHostOSIcon(host: {
  os?: 'linux' | 'macos' | 'windows';
  distribution?: string;
  name?: string;
  status?: { environment?: { distribution?: string } };
}) {
  return (
    <TeamOSIcon
      os={host.os || 'linux'}
      distribution={host.distribution || host.status?.environment?.distribution}
      hint={host.name}
    />
  );
}

export function varietyIcon(variety: FolderVariety): string {
  switch (variety) {
    case 'employee':
      return 'folder';
    case 'shared':
      return 'folder-library';
    case 'group':
      return 'organization';
    case 'channel':
      return 'broadcast';
    case 'direct':
      return 'comment-discussion';
    case 'host':
      return 'server-environment';
    default:
      return 'folder';
  }
}

export function localizedEntryTitle(node: AssetNode): string {
  if (node.id.startsWith('published:channel:')) {
    return lt('Published Media Cache', '已发布媒体缓存');
  }
  if (node.id.startsWith('published:group:')) {
    return lt('Published Attachments', '已发布群附件');
  }
  return assetTitle(node);
}

export function fileIconName(node: AssetNode): string {
  if (node.directory) return 'folder';
  const k = node.kind || '';
  if (/\.pdf$/i.test(node.name)) return 'file-pdf';
  if (/\.(md|markdown)$/i.test(node.name)) return 'markdown';
  if (/\.(epub|mobi|azw3)$/i.test(node.name)) return 'book';
  if (/\.txt$/i.test(node.name)) return 'note';
  if (k === 'image') return 'file-media';
  if (k === 'code') return 'file-code';
  if (k === 'archive') return 'file-zip';
  if (k === 'document') return 'file-text';
  return 'file';
}

export function localizedFileKind(node: AssetNode): string {
  if (node.directory) return lt('Folder', '文件夹');
  if (/\.pdf$/i.test(node.name)) return 'PDF';
  if (/\.(md|markdown)$/i.test(node.name)) return 'Markdown';
  switch (node.kind) {
    case 'document':
      return lt('Document', '文档');
    case 'image':
      return lt('Image', '图片');
    case 'code':
      return lt('Code', '代码');
    case 'archive':
      return lt('Archive', '压缩包');
    case 'audio':
      return lt('Audio', '音频');
    case 'video':
      return lt('Video', '视频');
    default:
      return lt('File', '文件');
  }
}

export function localizedSearchDomain(domain: LibrarySearchDomain): string {
  switch (domain) {
    case 'files':
      return lt('File', '文件');
    case 'content':
      return lt('Full Text', '全文');
    case 'conversations':
      return lt('Chat', '会话');
    case 'hosts':
      return lt('Host', '云主机');
    default:
      return domain;
  }
}

/** English count with correct singular/plural grammar (`1 item`, `2 items`). */
export function englishCount(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Preserve the original file extension when renaming `report.pdf` -> `summary`
 * or `report.pdf` -> `v2.0` (`v2.0.pdf`), while respecting explicit real extensions.
 */
export function withOriginalExtension(input: string, originalName: string): string {
  const dot = originalName.lastIndexOf('.');
  if (dot <= 0 || dot === originalName.length - 1) return input;
  const extension = originalName.slice(dot);
  const value = input.trim();
  if (!value) return value;
  if (value.toLowerCase().endsWith(extension.toLowerCase())) return value;
  const tail = value.slice(value.lastIndexOf('.') + 1);
  const hasRealExtension = value.includes('.') && /^[A-Za-z][A-Za-z0-9]{0,9}$/.test(tail);
  return hasRealExtension ? value : `${value}${extension}`;
}

export function localizedVariety(variety: FolderVariety): string {
  switch (variety) {
    case 'employee':
      return lt('Workspace', '工作区');
    case 'shared':
      return lt('Shared', '共享空间');
    case 'group':
      return lt('Group', '群组');
    case 'channel':
      return lt('Channel', '频道');
    case 'direct':
      return lt('Private', '私聊');
    case 'host':
      return lt('SSH Host', 'SSH 主机');
    default:
      return lt('Folder', '文件夹');
  }
}

/** Built-in virtual folders are localized at render time so breadcrumbs react to language changes. */
export function localizedCrumbLabel(id: string, fallback: string): string {
  switch (id) {
    case 'root':
      return lt('All Spaces', '全部空间');
    case 'hosts':
      return lt('Hosts & Devices', '主机与设备');
    case 'host:local':
      return lt('This Mac', '本机 Mac');
    case 'saved-clips':
      return lt('Saved Clips', '已收藏情报');
    default:
      return fallback;
  }
}

export function localizedSearchTitle(title: string): string {
  if (interfaceLanguage() !== 'zh-CN') return title;
  switch (title) {
    case 'Private message':
      return '私聊消息';
    case 'Untitled':
      return '未命名';
    case 'Document':
      return '文档';
    default:
      return title;
  }
}

export function localizedSearchSubtitle(raw: string | undefined | null): string {
  const value = raw ?? '';
  if (!value || interfaceLanguage() !== 'zh-CN') return value;
  return value
    .replace(/^Employee Workspaces · /, '员工工作空间 · ')
    .replace(/^Shared Workspace · Shared · /, '团队共享空间 · 共享 · ')
    .replace(/^Shared Workspace · /, '团队共享空间 · ')
    .replace(/^Private Chat Storage · /, '私聊存储 · ')
    .replace(/ \(Private\)(?= · |$)/g, '（私聊）')
    .replace(/^Groups & Channels · /, '群组与频道 · ')
    .replace(/ \/ Media(?= · |$)/g, ' / 媒体')
    .replace(/^Private Chat Attachment · /, '私聊附件 · ')
    .replace(/^Private Chat · /, '私聊 · ')
    .replace(/^Cloud Host · /, '云主机 · ')
    .replace(/ · Line (\d+) · /g, ' · 第 $1 行 · ');
}

export { escapeRegExp };

/** Wrap query substrings in <mark> without ever interpreting user input as HTML/regex syntax. */
export function highlightMatches(text: string | undefined | null, query: string): ReactNode {
  const source = text ?? '';
  const q = query.trim();
  if (!q || !source) return source;
  const tokens = q.split(/\s+/).filter(Boolean).map(escapeRegExp);
  if (!tokens.length) return source;
  const splitter = new RegExp(`(${tokens.join('|')})`, 'gi');
  const matcher = new RegExp(`^(?:${tokens.join('|')})$`, 'i');
  return source
    .split(splitter)
    .map((part, index) => (part && matcher.test(part) ? <mark key={index}>{part}</mark> : part));
}

export function findNodeInTree(root: AssetNode | undefined | null, targetId: string): AssetNode | null {
  if (!root) return null;
  if (root.id === targetId) return root;
  for (const child of root.children ?? []) {
    const hit = findNodeInTree(child, targetId);
    if (hit) return hit;
  }
  return null;
}

export function sessionSignature(sessions: Store['sessions']): string {
  return sessions
    .filter((session) => !session.deleting)
    .map((session) => `${session.id}:${session.title}:${session.avatar ?? ''}:${session.color ?? ''}`)
    .join('\n');
}

export function sortCardsByOrder<T extends { id: string }>(cards: T[], orderedIds?: string[]): T[] {
  if (!orderedIds?.length || cards.length < 2) return cards;
  const rank = new Map(orderedIds.map((id, index) => [id, index]));
  return cards
    .map((card, index) => ({ card, index, order: rank.get(card.id) }))
    .sort((a, b) => {
      if (a.order !== undefined && b.order !== undefined) return a.order - b.order;
      if (a.order !== undefined) return -1;
      if (b.order !== undefined) return 1;
      return a.index - b.index;
    })
    .map((item) => item.card);
}

function basenameOfPath(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

export function employeeMatchesFolderName(
  emp: Store['sessions'][number],
  folderSegment: string,
): boolean {
  const target = folderSegment.trim().toLowerCase();
  if (!target || target === '.' || target === 'published') return false;
  const candidates = [
    emp.folderName,
    basenameOfPath(emp.cwd),
    directoryName(emp.title, 'employee'),
    emp.title,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const norm = candidate.trim().toLowerCase();
    if (!norm) continue;
    if (norm === target) return true;
    const suffix = emp.id.slice(-8).replace(/[^a-z0-9]/gi, '').toLowerCase();
    const normPrefix = truncateUtf16Safe(norm, 60);
    if (suffix && (target === `${normPrefix}-${suffix}` || target.startsWith(`${normPrefix}-${suffix}-`))) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve which employee owns a subfolder inside an Employee workspace, Group chat,
 * Channel workspace, or Shared workspace — including pinyin/slug member directories.
 */
export function resolveSubfolderEmployee(
  entry: AssetNode,
  employeesById: Map<string, Store['sessions'][number]>,
  activeEmployeeInFolder: Store['sessions'][number] | null,
  activeGroupInFolder?: ChatGroupView | null,
): { employee: Store['sessions'][number] | null; isMemberSubfolder: boolean } {
  if (!entry.directory || entry.id.startsWith('published:') || entry.kind === 'published') {
    return { employee: null, isMemberSubfolder: false };
  }
  if (entry.owner?.employee) {
    const explicit = employeesById.get(entry.owner.employee) ?? null;
    if (explicit) {
      return {
        employee: explicit,
        isMemberSubfolder: !activeEmployeeInFolder || activeEmployeeInFolder.id !== explicit.id,
      };
    }
  }
  if (activeEmployeeInFolder) {
    return { employee: activeEmployeeInFolder, isMemberSubfolder: false };
  }
  if (activeGroupInFolder?.members?.length) {
    for (const member of activeGroupInFolder.members) {
      const emp = employeesById.get(member.id);
      if (emp && employeeMatchesFolderName(emp, entry.name)) {
        return { employee: emp, isMemberSubfolder: true };
      }
    }
  }
  for (const emp of employeesById.values()) {
    if (employeeMatchesFolderName(emp, entry.name)) {
      return { employee: emp, isMemberSubfolder: true };
    }
  }
  return { employee: null, isMemberSubfolder: false };
}

export function buildUnifiedShelfCards({
  assetsTree,
  channels,
  chatGroups,
  cloudHosts,
  effectiveItemOrder,
  employeesById,
  resolveRemoteHostForNode,
  resolveRootCardCount,
}: {
  assetsTree: AssetTree | null;
  channels: ChannelView[];
  chatGroups: ChatGroupView[];
  cloudHosts: CloudHost[];
  effectiveItemOrder: LibraryItemOrder | undefined;
  employeesById: Map<string, Store['sessions'][number]>;
  resolveRemoteHostForNode: (node?: AssetNode | null, explicitHost?: CloudHost | null) => RemoteHostSummary | undefined;
  resolveRootCardCount: (id: string, nodeCount?: number) => number | undefined;
}): ShelfFolderCard[] {
  const cards: ShelfFolderCard[] = [];
  const rawWorkspaces: ShelfFolderCard[] = [];
  const agentsBranch = assetsTree?.children?.find((n) => n.id === 'agents');
  for (const child of agentsBranch?.children ?? []) {
    if (child.id === 'shared') {
      rawWorkspaces.push({
        id: 'shared',
        title: lt('Shared Workspace', '团队共享空间'),
        subtitle: lt('Cross-agent shared files', '全体员工共享文件目录'),
        count: resolveRootCardCount('shared', child.fileCount),
        variety: 'shared',
        section: 'workspaces',
        node: child,
      });
    } else if (child.id.startsWith('employee:')) {
      const empId = child.id.slice('employee:'.length);
      const emp = employeesById.get(empId);
      const remoteHost = resolveRemoteHostForNode(child);
      rawWorkspaces.push({
        id: child.id,
        title: emp?.title || assetTitle(child),
        subtitle: remoteHost
          ? lt(`Cloud · ${remoteHost.name}`, `云端 · ${remoteHost.name}`)
          : lt('Local Mac', '本机工作区'),
        count: resolveRootCardCount(child.id, child.fileCount),
        variety: 'employee',
        section: 'workspaces',
        remoteHost,
        employeeId: empId,
        node: child,
      });
    }
  }
  cards.push(...sortCardsByOrder(rawWorkspaces, effectiveItemOrder?.workspaces));

  const rawGroups: ShelfFolderCard[] = [];
  const rawChannels: ShelfFolderCard[] = [];
  const groupsById = new Map(chatGroups.map((item) => [item.id, item]));
  const channelsMap = new Map(channels.map((item) => [item.id, item]));
  const messagesBranch = assetsTree?.children?.find((n) => n.id === 'messages');
  for (const grp of messagesBranch?.children?.find((n) => n.id === 'groups')?.children ?? []) {
    const groupId = grp.id.startsWith('group:') ? grp.id.slice('group:'.length) : grp.id;
    const group = groupsById.get(groupId);
    if (group?.bot) continue;
    const isChannel = isBotChannel(group);
    const remoteHost = resolveRemoteHostForNode(grp);
    const card: ShelfFolderCard = {
      id: grp.id,
      title: group?.name || assetTitle(grp),
      subtitle: remoteHost
        ? isChannel
          ? lt(`Cloud Channel · ${remoteHost.name}`, `云端频道 · ${remoteHost.name}`)
          : lt(`Cloud Group · ${remoteHost.name}`, `云端群组 · ${remoteHost.name}`)
        : isChannel
          ? lt('Channel shared files', '频道共享文件')
          : lt('Group shared files', '群组共享文件'),
      count: resolveRootCardCount(grp.id, grp.fileCount),
      variety: isChannel ? 'channel' : 'group',
      section: isChannel ? 'channels' : 'groups',
      remoteHost,
      group,
      node: grp,
    };
    if (isChannel) rawChannels.push(card);
    else rawGroups.push(card);
  }
  for (const ch of messagesBranch?.children?.find((n) => n.id === 'channels')?.children ?? []) {
    const channelId = ch.id.startsWith('channel:') ? ch.id.slice('channel:'.length) : ch.id;
    const channel = channelsMap.get(channelId);
    const remoteHost = resolveRemoteHostForNode(ch);
    rawChannels.push({
      id: ch.id,
      title: channel?.name || assetTitle(ch),
      subtitle: remoteHost
        ? lt(`Cloud Channel · ${remoteHost.name}`, `云端频道 · ${remoteHost.name}`)
        : lt('Channel media & posts', '频道文件与归档'),
      count: resolveRootCardCount(ch.id, ch.fileCount),
      variety: 'channel',
      section: 'channels',
      remoteHost,
      channel,
      node: ch,
    });
  }
  const directFolder = messagesBranch?.children?.find((n) => n.id === 'direct');
  if (directFolder && (directFolder.children?.length ?? 0) > 0) {
    rawGroups.push({
      id: 'direct',
      title: lt('Private Chat Attachments', '私聊附件库'),
      subtitle: lt(
        `${englishCount(directFolder.children!.length, 'conversation')}`,
        `${directFolder.children!.length} 个私聊会话附件`,
      ),
      count: resolveRootCardCount('direct', directFolder.fileCount),
      variety: 'direct',
      section: 'groups',
      node: directFolder,
    });
  }
  cards.push(...sortCardsByOrder(rawGroups, effectiveItemOrder?.messages));
  cards.push(...sortCardsByOrder(rawChannels, effectiveItemOrder?.messages));

  const localHostNode = assetsTree?.children
    ?.find((n) => n.id === 'hosts')
    ?.children?.find((n) => n.id === 'host:local');
  const localHostOs =
    localHostNode?.host?.os ??
    (typeof navigator !== 'undefined' && /win/i.test(navigator.platform)
      ? 'windows'
      : typeof navigator !== 'undefined' && /linux/i.test(navigator.platform)
        ? 'linux'
        : 'macos');
  cards.push({
    id: 'host:local',
    title:
      localHostOs === 'macos'
        ? lt('This Mac', '本机 Mac')
        : localHostOs === 'windows'
          ? lt('This PC', '本机 Windows')
          : lt('This Machine', '本机'),
    subtitle:
      localHostOs === 'macos'
        ? lt('Local Mac · Home directory', '本机 · macOS 主目录')
        : lt(`Local machine · ${localHostOs}`, `本机 · ${localHostOs}`),
    meta: '~',
    variety: 'host',
    section: 'hosts',
    isLocalHost: true,
    localHostOs,
    node: localHostNode,
  });

  for (const host of cloudHosts) {
    cards.push({
      id: `host:${host.id}`,
      title: host.name,
      subtitle: `${host.host} · ${host.os}`,
      meta: host.defaultDirectory || '~',
      variety: 'host',
      section: 'hosts',
      remoteHost: resolveRemoteHostForNode(undefined, host),
      host,
    });
  }
  return cards;
}
