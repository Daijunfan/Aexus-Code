import type { HubSearchItem, HubSearchResult, HubSearchScope } from '../../../../shared/hub-agent';
import type { LibrarySearchItem, LibrarySearchResponse } from '../../../../shared/library-api';
import { plainMessagePreview, type MessengerMessage, type MessengerResults } from '../../../../shared/messenger';
import { api } from '../../api';
import { sliceUtf16Safe } from '../../chat/utf16Safe';
import { translate as uiText } from '../../i18n';
import { formatShortTime, type SearchScope } from './paletteScoring';

export function localizeHubSubtitle(raw: string | undefined, isZh: boolean): string | undefined {
  if (!raw) return undefined;
  const parts = raw.split(' · ').map((part) => {
    const trimmed = part.trim();
    if (!trimmed) return '';
    if (trimmed === 'Shared' || trimmed === 'Shared Workspace') return uiText('Shared Workspace');
    if (trimmed === 'Shared (SSH)') return `${uiText('Shared Workspace')} (SSH)`;
    if (trimmed === 'Channel') return uiText('Channel');
    if (trimmed === 'Channels') return uiText('Channels');
    if (trimmed === 'Bots' || trimmed === 'Agents') return uiText('Bots');
    if (trimmed === 'Cloud Bots') return uiText('Cloud Bots');
    if (trimmed === 'Web AI') return uiText('Web AI');
    const lineMatch = /^Line\s+(\d+)$/i.exec(trimmed);
    if (lineMatch) {
      return isZh ? `第 ${lineMatch[1]} 行` : `Line ${lineMatch[1]}`;
    }
    return trimmed;
  });
  const deduped: string[] = [];
  for (const segment of parts) {
    if (!segment) continue;
    if (deduped[deduped.length - 1] === segment) continue;
    deduped.push(segment);
  }
  return deduped.length ? deduped.join(' · ') : undefined;
}

/** Tracks whether backend `hub.search` IPC command is wired in this runtime. */
let hubSearchIpcAvailable: boolean | null = null;

export function extractHttpUrl(raw: string): { url: string; host: string; label: string } | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.replace(/^www\./i, '');
    const lowerHost = host.toLowerCase();
    const label = lowerHost.includes('arxiv.org')
      ? 'ArXiv'
      : lowerHost === 'x.com' || lowerHost.includes('twitter.com')
        ? 'X / Tweet'
        : lowerHost.includes('mp.weixin.qq.com')
          ? 'WeChat'
          : lowerHost.includes('youtube.com') || lowerHost === 'youtu.be'
            ? 'YouTube'
            : lowerHost.includes('github.com')
              ? 'GitHub'
              : host;
    return { url: parsed.toString(), host, label };
  } catch {
    return null;
  }
}

export function mapPaletteScopeToHubScope(scope: SearchScope): HubSearchScope {
  if (scope === 'messages') return 'messages';
  if (scope === 'channels') return 'channels';
  if (scope === 'files' || scope === 'hosts') return 'library';
  return 'all';
}

export function mapFallbackLibraryItem(hit: LibrarySearchItem): HubSearchItem {
  if (hit.domain === 'hosts' && hit.hostId) {
    return {
      id: hit.id,
      scope: 'library',
      title: hit.title,
      subtitle: hit.subtitle,
      snippet: hit.snippet,
      updatedAt: hit.modifiedAt,
      score: hit.score,
      entityRef: {
        kind: 'library',
        section: 'hosts',
        hostId: hit.hostId,
        title: hit.title,
      },
    };
  }
  const assetNodeId = hit.assetId && hit.assetPath ? `${hit.assetId}|${encodeURIComponent(hit.assetPath)}` : undefined;
  let parentFolderId = hit.assetId;
  if (hit.assetId && hit.assetPath) {
    const slashIdx = hit.assetPath.lastIndexOf('/');
    if (slashIdx > 0) {
      parentFolderId = `${hit.assetId}|${encodeURIComponent(hit.assetPath.slice(0, slashIdx))}`;
    }
  }
  return {
    id: `lib:${hit.id}`,
    scope: 'library',
    title: hit.title,
    subtitle: hit.subtitle,
    snippet: hit.snippet,
    updatedAt: hit.modifiedAt,
    score: hit.score,
    entityRef: {
      kind: 'library',
      section: 'files',
      ...(parentFolderId ? { folderId: parentFolderId } : {}),
      ...(assetNodeId ? { filePath: assetNodeId, assetPath: assetNodeId } : {}),
      title: hit.title,
    },
  };
}

export function mapFallbackMessage(msg: MessengerMessage, botChannelIds?: ReadonlySet<string>): HubSearchItem {
  const isLegacyChannel = msg.conversation.startsWith('channel:');
  const groupId = msg.conversation.startsWith('group:') ? msg.conversation.slice('group:'.length) : undefined;
  const isChannel = isLegacyChannel || Boolean(groupId && botChannelIds?.has(groupId));
  const preview = plainMessagePreview(msg.text || '') || msg.news?.title || msg.files?.[0]?.name || 'Message';
  const title = preview.length > 90 ? `${sliceUtf16Safe(preview, 0, 90)}…` : sliceUtf16Safe(preview, 0, 90);
  const channelId = isLegacyChannel ? msg.conversation.slice('channel:'.length) : undefined;
  return {
    id: `msg:${msg.conversation}:${msg.id}`,
    scope: isChannel ? 'channels' : 'messages',
    title,
    subtitle: [msg.conversationTitle, msg.author, formatShortTime(msg.createdAt)].filter(Boolean).join(' · '),
    updatedAt: msg.createdAt ?? undefined,
    score: 85,
    entityRef: {
      kind: 'chat',
      conversation: msg.conversation,
      messageId: msg.id,
      ...(channelId ? { channelId } : {}),
      title: msg.conversationTitle || title,
    },
  };
}

export async function queryHubSearchWithFallback(
  query: string,
  scope: HubSearchScope,
  limit = 36,
  botChannelIds?: ReadonlySet<string>,
): Promise<HubSearchResult> {
  const startedAt = performance.now();
  if (hubSearchIpcAvailable !== false) {
    try {
      const res = await api.call<HubSearchResult>('hub.search', { query, scope, limit });
      if (res && Array.isArray(res.items)) {
        hubSearchIpcAvailable = true;
        return res;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unknown|not found|unsupported|invalid command|hub\.search/i.test(msg)) {
        hubSearchIpcAvailable = false;
      }
    }
  }

  const wantLib = scope === 'all' || scope === 'library';
  const wantMsg = scope === 'all' || scope === 'messages' || scope === 'channels';
  const [libRes, msgRes] = await Promise.allSettled([
    wantLib
      ? api.call<LibrarySearchResponse>('library.search', { query, limit: Math.min(36, limit) })
      : Promise.resolve(null),
    wantMsg
      ? api.call<MessengerResults>('messenger.search', { query, limit: Math.min(24, limit) })
      : Promise.resolve(null),
  ]);

  const items: HubSearchItem[] = [];
  if (libRes.status === 'fulfilled' && Array.isArray(libRes.value?.items)) {
    for (const hit of libRes.value.items) {
      const mapped = mapFallbackLibraryItem(hit);
      if (scope === 'all' || mapped.scope === scope) items.push(mapped);
    }
  }
  if (msgRes.status === 'fulfilled' && Array.isArray(msgRes.value?.messages)) {
    for (const msg of msgRes.value.messages) {
      const mapped = mapFallbackMessage(msg, botChannelIds);
      if (scope === 'all' || mapped.scope === scope) items.push(mapped);
    }
  }
  items.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return {
    query,
    items: items.slice(0, limit),
    tookMs: Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100),
  };
}
