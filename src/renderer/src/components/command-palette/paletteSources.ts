import type { ChannelView } from '../../../../shared/channels';
import { isBotChannel, type ChatGroupView } from '../../../../shared/chat-groups';
import { formatHostLabel, resolveEmployeeHost } from '../../../../shared/employee-host';
import type { HubSearchItem } from '../../../../shared/hub-agent';
import { employeeReady, type Session, type StoredSession } from '../../../../shared/types';
import { translate as uiText } from '../../i18n';
import { openHubEntity } from '../../navigation/hubRouter';
import { botProviderLabel } from '../BotAvatar';
import { localizeHubSubtitle } from './paletteHubSearch';
import {
  fileIconName,
  formatShortTime,
  indexCommandItem,
  type Action,
  type CommandItem,
  type CommandSection,
} from './paletteScoring';

export {
  extractHttpUrl,
  localizeHubSubtitle,
  mapFallbackLibraryItem,
  mapFallbackMessage,
  mapPaletteScopeToHubScope,
  queryHubSearchWithFallback,
} from './paletteHubSearch';

export {
  buildCommandAndThemeItems,
  buildContextActionItems,
} from './paletteCommandItems';

export function buildPeopleAndChannelItems(params: {
  employees: Iterable<StoredSession>;
  sessions: readonly Session[];
  groups: readonly ChatGroupView[];
  channels: readonly ChannelView[];
  isZh: boolean;
  onClose: () => void;
  act: Action;
}): CommandItem[] {
  const { employees, sessions, groups, channels, isZh, onClose, act } = params;
  const liveMap = new Map(sessions.map((s) => [s.cardId ?? s.id, s]));
  const list: CommandItem[] = [];

  for (const card of employees) {
    if (card.deleting) continue;
    const live = liveMap.get(card.id);
    const needsApproval = Boolean(live?.approvals?.length);
    const working = Boolean(live?.busy || live?.acknowledging);
    const ready = employeeReady(card);
    const hostInfo = resolveEmployeeHost(card);
    const hostTag = formatHostLabel(hostInfo, { isZh, includeCloudPrefix: true });
    list.push({
      id: `emp:${card.id}`,
      section: 'people',
      title: card.title,
      subtitle: [
        card.managementRole === 'secretary' ? uiText('Secretary') : card.group || uiText('Employee'),
        card.engine,
        hostTag,
      ]
        .filter(Boolean)
        .join(' · '),
      keywords: `${card.title} ${card.group ?? ''} ${card.engine} ${card.model ?? ''} ${hostTag} ${hostInfo.hostName ?? ''} ${hostInfo.isCloud ? 'cloud 云端' : 'local 本机'} ${card.managementRole ?? ''} employee chat dm`,
      badge: needsApproval
        ? uiText('Needs approval')
        : working
          ? uiText('Working')
          : undefined,
      badgeTone: needsApproval ? 'approval' : working ? 'busy' : undefined,
      employee: card,
      employeeState: needsApproval ? 'attention' : working ? 'working' : 'idle',
      feedback: {
        icon: 'comment-discussion',
        tone: 'info',
        label: uiText('Opened {0}', [card.title]),
        durationMs: 1600,
      },
      run: () => {
        onClose();
        if (ready) {
          void openHubEntity({ kind: 'chat', conversation: `employee:${card.id}`, title: card.title }, { mode: 'jump' });
        } else {
          void act('view.open', { kind: 'initialization', employee: card.id });
        }
      },
    });
  }

  for (const group of groups) {
    if (group.bot) {
      const providerTitle = botProviderLabel(group.bot.provider);
      list.push({
        id: `grp:${group.id}`,
        section: 'people',
        title: group.name,
        subtitle: `${providerTitle} · ${uiText('Cloud Bots')}`,
        keywords: `${group.name} ${providerTitle} cloud bots dot grok bots 云端机器人`,
        icon: 'hubot',
        badge: group.unread ? uiText('Unread') : uiText('Cloud Bots'),
        badgeTone: group.unread ? 'accent' : undefined,
        feedback: {
          icon: 'hubot',
          tone: 'info',
          label: uiText('Opened {0}', [group.name]),
          durationMs: 1600,
        },
        run: () => {
          onClose();
          void act('view.open', { kind: 'messages', chatId: group.id });
        },
      });
      continue;
    }
    if (isBotChannel(group)) {
      list.push({
        id: `bchn:${group.id}`,
        section: 'channels',
        title: group.name,
        subtitle: `${uiText(group.members.length === 1 ? '{0} publisher' : '{0} publishers', [group.members.length])} · ${uiText('Channels')}`,
        keywords: `${group.name} channel publisher bot channels 频道 发布员`,
        icon: 'megaphone',
        badge: group.unread ? uiText('Unread') : uiText('Channels'),
        badgeTone: group.unread ? 'accent' : undefined,
        feedback: {
          icon: 'megaphone',
          tone: 'info',
          label: uiText('Opened {0}', [group.name]),
          durationMs: 1600,
        },
        run: () => {
          onClose();
          void act('view.open', { kind: 'messages', chatId: group.id });
        },
      });
      continue;
    }
    list.push({
      id: `grp:${group.id}`,
      section: 'people',
      title: group.name,
      subtitle: uiText('{0} members', [group.members.length]),
      keywords: `${group.name} group chat team`,
      icon: 'organization',
      badge: group.unread ? uiText('Unread') : undefined,
      badgeTone: group.unread ? 'accent' : undefined,
      feedback: {
        icon: 'organization',
        tone: 'info',
        label: uiText('Opened {0}', [group.name]),
        durationMs: 1600,
      },
      run: () => {
        onClose();
        void openHubEntity({ kind: 'chat', conversation: `group:${group.id}`, title: group.name }, { mode: 'jump' });
      },
    });
  }

  for (const channel of channels) {
    list.push({
      id: `chn:${channel.id}`,
      section: 'channels',
      title: channel.name,
      subtitle: uiText(channel.postCount === 1 ? '{0} post' : '{0} posts', [channel.postCount]),
      keywords: `${channel.name} ${channel.kind} channel feed news`,
      channel,
      badge: channel.unreadCount > 0 ? String(channel.unreadCount) : undefined,
      badgeTone: channel.unreadCount > 0 ? 'accent' : undefined,
      feedback: {
        icon: 'broadcast',
        tone: 'info',
        label: uiText('Opened {0}', [channel.name]),
        durationMs: 1600,
      },
      run: () => {
        onClose();
        void openHubEntity(
          { kind: 'chat', conversation: `channel:${channel.id}`, channelId: channel.id, title: channel.name },
          { mode: 'jump' },
        );
      },
    });
  }

  return list.map(indexCommandItem);
}

export function buildHubSearchCommandItems(
  hubHits: readonly HubSearchItem[],
  botChannelIds: ReadonlySet<string>,
  onClose: () => void,
  isZh: boolean,
): CommandItem[] {
  const list: CommandItem[] = [];
  for (const hit of hubHits) {
    const ref = hit.entityRef;
    let section: Exclude<CommandSection, 'recent'> = 'files';
    let icon = 'file-text';
    let badge: string | undefined;

    const isBotChannelRef =
      ref.kind === 'chat' &&
      ref.conversation.startsWith('group:') &&
      botChannelIds.has(ref.conversation.slice('group:'.length));

    if (
      hit.scope === 'channels' ||
      isBotChannelRef ||
      (ref.kind === 'chat' && (ref.channelId || ref.conversation.startsWith('channel:')))
    ) {
      section = 'channels';
      icon = 'megaphone';
      badge = uiText('Channel');
    } else if (hit.scope === 'messages' || ref.kind === 'chat') {
      section = 'messages';
      icon = ref.kind === 'chat' && ref.conversation.startsWith('group:') ? 'organization' : 'comment-discussion';
      badge =
        ref.kind === 'chat' && ref.conversation.startsWith('group:')
          ? uiText('Group')
          : uiText('Private');
    } else if (ref.kind === 'library' && ref.section === 'hosts') {
      section = 'hosts';
      icon = 'server-environment';
      badge = uiText('SSH');
    } else {
      section = 'files';
      icon = fileIconName(hit.title);
      badge = uiText('File');
    }

    const timeSuffix = hit.updatedAt ? formatShortTime(hit.updatedAt) : '';
    const localizedSub = localizeHubSubtitle(hit.subtitle, isZh);
    const subtitle =
      localizedSub && timeSuffix && !localizedSub.includes(timeSuffix)
        ? `${localizedSub} · ${timeSuffix}`
        : localizedSub || timeSuffix || undefined;

    list.push({
      id: `hub:${hit.id}`,
      section,
      title: hit.title,
      subtitle,
      snippet: hit.snippet,
      keywords: `${hit.title} ${hit.subtitle ?? ''} ${hit.snippet ?? ''} ${hit.scope}`,
      icon,
      badge,
      backendScore: 140 + (hit.score ?? 75) * 1.7,
      ephemeral: true,
      feedback: {
        icon,
        tone: 'info',
        label: uiText('Opened {0}', [hit.title]),
        durationMs: 1600,
      },
      run: () => {
        onClose();
        void openHubEntity(ref, { mode: 'jump' });
      },
    });
  }
  return list.map(indexCommandItem);
}
