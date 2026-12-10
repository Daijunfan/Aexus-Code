import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChannelView } from '../../../shared/channels';
import { isBotChannel, type ChatGroupView } from '../../../shared/chat-groups';
import type { HubSearchItem, HubSearchResult, HubSearchScope } from '../../../shared/hub-agent';
import type { LibrarySearchItem, LibrarySearchResponse } from '../../../shared/library-api';
import { plainMessagePreview, type MessengerMessage, type MessengerResults } from '../../../shared/messenger';
import {
  isDarkThemeId,
  PRESENTATION_VIEWS,
  presentationForView,
  THEME_LABELS,
  type Preferences,
} from '../../../shared/preferences';
import { employeeReady, type Session, type Store, type StoredSession } from '../../../shared/types';
import type { ViewState } from '../../../shared/view';
import { formatHostLabel, resolveEmployeeHost } from '../../../shared/employee-host';
import { api } from '../api';
import { emitAmbientFeedback, type AmbientFeedbackInput } from '../chat/ambientFeedback';
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../chat/telegramRipple';
import { useSelectionMotion } from '../chat/useSelectionMotion';
import { sliceUtf16Safe } from '../chat/utf16Safe';
import { interfaceLanguage, interfaceLocale, translate as uiText, useI18n } from '../i18n';
import { useHubContextActions } from '../navigation/hubActivityStore';
import { openHubEntity } from '../navigation/hubRouter';
import { CanvasMotion } from '../office/motion';
import { useSessionSummaries } from '../state/sessionStore';
import { clientModSymbol, isClientMac, isImeComposing } from '../utils/clientPlatform';
import { botProviderLabel } from './BotAvatar';
import { ChannelAvatar } from './ChannelNewsCard';
import { Icon } from './Icon';
import { MessageListAvatar, useMessageAvatarMotion } from './MessageListAvatar';

type Action = (cmd: string, args?: Record<string, unknown>) => Promise<any>;

type CommandSection =
  | 'clipper'
  | 'context'
  | 'recent'
  | 'people'
  | 'files'
  | 'messages'
  | 'hosts'
  | 'channels'
  | 'navigation'
  | 'actions'
  | 'themes';

type SearchScope = 'all' | 'files' | 'messages' | 'channels' | 'hosts' | 'commands';

type CommandItem = {
  id: string;
  section: Exclude<CommandSection, 'recent'>;
  title: string;
  subtitle?: string;
  snippet?: string;
  keywords: string;
  shortcut?: string;
  badge?: string;
  badgeTone?: 'accent' | 'busy' | 'approval';
  icon?: string;
  emoji?: string;
  swatch?: string;
  employee?: StoredSession;
  employeeState?: 'idle' | 'working' | 'attention';
  channel?: ChannelView;
  /** Pre-scored relevance from Core `hub.search` (or fallback omni-search). */
  backendScore?: number;
  /** Exclude ephemeral deep-search hits from persisted MRU if desired. */
  ephemeral?: boolean;
  feedback?: AmbientFeedbackInput;
  titleLower?: string;
  hayLower?: string;
  normHay?: string;
  run: () => void;
};

function indexCommandItem(item: CommandItem): CommandItem {
  const titleLower = item.title.toLowerCase();
  const hayLower = `${titleLower} ${item.keywords.toLowerCase()}`;
  item.titleLower = titleLower;
  item.hayLower = hayLower;
  item.normHay = hayLower.replace(/[-_./:]+/g, ' ');
  return item;
}

/**
 * Lightweight no-op kept for shell warmup compatibility — eager 4-way IPC pre-fetches
 * have been removed in favor of on-demand `<15ms` `hub.search`.
 */
export function warmCommandPaletteIndexes(): void {
  try {
    getShortDateFormatter(interfaceLocale());
  } catch {
    /* ignore locale init errors */
  }
}

const MRU_STORAGE_KEY = 'aexus.commandPalette.mru.v1';
const MAX_MRU_STORED = 8;
const MAX_MRU_VISIBLE = 4;

function localizeHubSubtitle(raw: string | undefined, isZh: boolean): string | undefined {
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

function extractHttpUrl(raw: string): { url: string; host: string; label: string } | null {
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

function mapPaletteScopeToHubScope(scope: SearchScope): HubSearchScope {
  if (scope === 'messages') return 'messages';
  if (scope === 'channels') return 'channels';
  if (scope === 'files' || scope === 'hosts') return 'library';
  return 'all';
}

function mapFallbackLibraryItem(hit: LibrarySearchItem): HubSearchItem {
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
      ...(assetNodeId ? { folderId: assetNodeId } : {}),
      ...(hit.assetPath ? { filePath: hit.assetPath, assetPath: hit.assetPath } : {}),
      title: hit.title,
    },
  };
}

function mapFallbackMessage(msg: MessengerMessage): HubSearchItem {
  const isChannel = msg.conversation.startsWith('channel:');
  const preview = plainMessagePreview(msg.text || '') || msg.news?.title || msg.files?.[0]?.name || 'Message';
  const title = preview.length > 90 ? `${sliceUtf16Safe(preview, 0, 90)}…` : sliceUtf16Safe(preview, 0, 90);
  const channelId = isChannel ? msg.conversation.slice('channel:'.length) : undefined;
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

async function queryHubSearchWithFallback(
  query: string,
  scope: HubSearchScope,
  limit = 36,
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

  // Graceful fallback until `hub.search` IPC command is wired in main process.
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
      const mapped = mapFallbackMessage(msg);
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

function loadMruIds(): string[] {
  for (const storage of [
    typeof localStorage !== 'undefined' ? localStorage : null,
    typeof sessionStorage !== 'undefined' ? sessionStorage : null,
  ]) {
    if (!storage) continue;
    try {
      const raw = storage.getItem(MRU_STORAGE_KEY);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, MAX_MRU_STORED);
      }
    } catch {
      /* ignore storage access errors */
    }
  }
  return [];
}

function saveMruIds(ids: string[]): void {
  const payload = JSON.stringify(ids.slice(0, MAX_MRU_STORED));
  try {
    localStorage.setItem(MRU_STORAGE_KEY, payload);
  } catch {
    try {
      sessionStorage.setItem(MRU_STORAGE_KEY, payload);
    } catch {
      /* ignore storage quota errors */
    }
  }
}

const QUICK_THEMES: Array<{ id: Preferences['theme']; swatch: string }> = [
  { id: 'white', swatch: '#ffffff' },
  { id: 'violet', swatch: '#7c5cdb' },
  { id: 'blue', swatch: '#3b82f6' },
  { id: 'mint', swatch: '#22a06b' },
  { id: 'rose', swatch: '#e11d6d' },
  { id: 'black', swatch: '#14161a' },
  { id: 'midnight', swatch: '#18243d' },
  { id: 'sage', swatch: '#23312b' },
];

function fuzzyScoreItem(
  q: string,
  normQ: string,
  tokens: string[],
  item: CommandItem,
): number {
  if (!q) return 1;
  const t = item.titleLower ?? item.title.toLowerCase();
  const hay = item.hayLower ?? `${t} ${item.keywords.toLowerCase()}`;
  if (t === q) return 1000;
  if (t.startsWith(q)) return 600 - Math.min(200, t.length);
  const idx = t.indexOf(q);
  if (idx >= 0) return 400 - Math.min(180, idx * 2);
  const hayIdx = hay.indexOf(q);
  if (hayIdx >= 0) return 220 - Math.min(180, hayIdx);
  const normHay = item.normHay ?? hay.replace(/[-_./:]+/g, ' ');
  if (normQ && normHay.includes(normQ)) return 210;
  let total = 0;
  for (const token of tokens) {
    let ti = 0;
    let score = 0;
    for (let i = 0; i < normHay.length && ti < token.length; i++) {
      if (normHay[i] === token[ti]) {
        score += i === 0 || normHay[i - 1] === ' ' ? 12 : 4;
        ti++;
      }
    }
    if (ti < token.length) return -1;
    total += score;
  }
  return total;
}

const SECTION_LABELS: Record<CommandSection, string> = {
  clipper: 'URL',
  context: 'Current View',
  recent: 'Recent',
  people: 'People & Groups',
  files: 'Files & Content',
  messages: 'Chat History',
  hosts: 'Cloud Hosts',
  channels: 'News Channels',
  navigation: 'Navigation',
  actions: 'Quick Actions',
  themes: 'Appearance Themes',
};

const IDLE_SECTION_ORDER: Array<Exclude<CommandSection, 'recent'>> = [
  'clipper',
  'context',
  'people',
  'channels',
  'navigation',
  'actions',
  'themes',
];

const SCOPE_OPTIONS: Array<{ id: SearchScope; label: string; zhLabel: string }> = [
  { id: 'all', label: 'All', zhLabel: '全部' },
  { id: 'files', label: 'Files', zhLabel: '文件' },
  { id: 'messages', label: 'Chats', zhLabel: '消息' },
  { id: 'channels', label: 'Channels', zhLabel: '频道' },
  { id: 'hosts', label: 'Hosts', zhLabel: '主机' },
  { id: 'commands', label: 'Commands', zhLabel: '命令' },
];

function sectionMatchesScope(section: Exclude<CommandSection, 'recent'>, scope: SearchScope): boolean {
  if (section === 'clipper') return true;
  if (scope === 'all') return true;
  if (section === 'context') return scope === 'commands';
  if (scope === 'files') return section === 'files';
  if (scope === 'messages') return section === 'messages' || section === 'people';
  if (scope === 'channels') return section === 'channels';
  if (scope === 'hosts') return section === 'hosts';
  if (scope === 'commands') return section === 'navigation' || section === 'actions' || section === 'themes';
  return true;
}

function fileIconName(title: string): string {
  if (/\.pdf$/i.test(title)) return 'file-pdf';
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(title)) return 'file-media';
  if (/\.(ts|tsx|js|jsx|py|rs|go|java|cpp|c|sh|json|yaml|yml)$/i.test(title)) return 'code';
  if (/\.(mp3|wav|m4a|ogg)$/i.test(title)) return 'music';
  if (/\.(mp4|mov|webm|mkv)$/i.test(title)) return 'play-circle';
  return 'file-text';
}

const shortDateFormatters = new Map<string, Intl.DateTimeFormat>();

function getShortDateFormatter(locale: string): Intl.DateTimeFormat {
  let fmt = shortDateFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
    shortDateFormatters.set(locale, fmt);
  }
  return fmt;
}

function formatShortTime(ts?: number | string | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return getShortDateFormatter(interfaceLocale()).format(d);
}

function HighlightMatch({ text, query }: { text: string; query: string }) {
  const q = query.trim().toLowerCase();
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const directIdx = lower.indexOf(q);
  if (directIdx >= 0 && text.length === lower.length) {
    return (
      <>
        {sliceUtf16Safe(text, 0, directIdx)}
        <mark className="spotlight-match">{sliceUtf16Safe(text, directIdx, directIdx + q.length)}</mark>
        {sliceUtf16Safe(text, directIdx + q.length)}
      </>
    );
  }
  const textChars = Array.from(text);
  const qChars = Array.from(q);
  const matched = new Set<number>();
  let qi = 0;
  for (let i = 0; i < textChars.length && qi < qChars.length; i++) {
    if (textChars[i].toLowerCase() === qChars[qi]) {
      matched.add(i);
      qi++;
    }
  }
  if (qi < qChars.length) return <>{text}</>;
  const parts: Array<{ str: string; hit: boolean }> = [];
  for (let i = 0; i < textChars.length; i++) {
    const hit = matched.has(i);
    const last = parts[parts.length - 1];
    if (last && last.hit === hit) last.str += textChars[i];
    else parts.push({ str: textChars[i], hit });
  }
  return (
    <>
      {parts.map((part, idx) =>
        part.hit ? (
          <mark key={idx} className="spotlight-match">
            {part.str}
          </mark>
        ) : (
          <span key={idx}>{part.str}</span>
        ),
      )}
    </>
  );
}

type GlobalCommandPaletteProps = {
  open: boolean;
  closing?: boolean;
  onClose: () => void;
  store: Store;
  sessions?: Session[];
  groups: ChatGroupView[];
  channels: ChannelView[];
  view: ViewState;
  focusMode: boolean;
  canBack?: boolean;
  canForward?: boolean;
  onBack?: () => void;
  onForward?: () => void;
  onToggleFocusMode: () => void;
  onOpenShortcuts: () => void;
  onRefreshHosts: () => void;
  act: Action;
};

const SpotlightRow = memo(function SpotlightRow({
  id,
  section,
  item,
  flatIndex,
  isActive,
  query,
  onHoverIndex,
  onExecute,
}: {
  id: string;
  section: CommandSection;
  item: CommandItem;
  flatIndex: number;
  isActive: boolean;
  query: string;
  onHoverIndex: (index: number) => void;
  onExecute: (item: CommandItem) => void;
}) {
  return (
    <button
      key={`${section}:${item.id}`}
      id={id}
      type="button"
      role="option"
      aria-selected={isActive}
      data-active={isActive ? 'true' : undefined}
      data-spotlight-item={item.id}
      className="spotlight-row"
      onMouseEnter={() => onHoverIndex(flatIndex)}
      onClick={() => onExecute(item)}
    >
      <span className="spotlight-row-leading" aria-hidden="true">
        {item.employee ? (
          <span className="spotlight-avatar">
            <MessageListAvatar
              avatar={item.employee.avatar ?? (item.employee.engine === 'codex' ? 'robot' : 'cat')}
              color={item.employee.color}
              state={item.employeeState ?? 'idle'}
            />
          </span>
        ) : item.channel ? (
          <span className="spotlight-avatar">
            <ChannelAvatar
              kind={item.channel.kind}
              avatar={item.channel.avatar}
              name={item.channel.name}
            />
          </span>
        ) : item.swatch ? (
          <span className="spotlight-swatch" style={{ background: item.swatch }} />
        ) : item.emoji ? (
          <span className="spotlight-icon-badge spotlight-emoji-badge">{item.emoji}</span>
        ) : (
          <span className="spotlight-icon-badge">
            <Icon name={item.icon ?? 'terminal'} />
          </span>
        )}
      </span>
      <span className="spotlight-row-copy">
        <strong>
          <HighlightMatch text={item.title} query={query} />
        </strong>
        {item.subtitle && <small>{item.subtitle}</small>}
        {item.snippet && (
          <span className="spotlight-snippet">
            <HighlightMatch text={item.snippet} query={query} />
          </span>
        )}
      </span>
      {item.badge && (
        <span className="spotlight-badge" data-tone={item.badgeTone ?? 'accent'}>
          {item.badge}
        </span>
      )}
      {item.shortcut ? (
        <kbd className="spotlight-kbd">{item.shortcut}</kbd>
      ) : isActive ? (
        <kbd className="spotlight-enter-hint" aria-hidden="true">
          ↵
        </kbd>
      ) : null}
    </button>
  );
});

export function GlobalCommandPalette(props: GlobalCommandPaletteProps) {
  if (!props.open) return null;
  return <GlobalCommandPaletteContent {...props} />;
}

function GlobalCommandPaletteContent({
  closing = false,
  onClose,
  store,
  sessions: propSessions,
  groups,
  channels,
  view,
  focusMode,
  canBack = false,
  canForward = false,
  onBack,
  onForward,
  onToggleFocusMode,
  onOpenShortcuts,
  onRefreshHosts,
  act,
}: GlobalCommandPaletteProps) {
  useI18n();
  const liveSessions = useSessionSummaries();
  const sessions = propSessions ?? liveSessions;
  const hubContextActions = useHubContextActions();
  const animate = useMessageAvatarMotion();
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<SearchScope>('all');
  const [activeIndex, setActiveIndex] = useState(0);
  const [hubHits, setHubHits] = useState<HubSearchItem[]>([]);
  const [remoteSearching, setRemoteSearching] = useState(false);
  const [overflowBottom, setOverflowBottom] = useState(false);
  const [mruIds, setMruIds] = useState<string[]>(() => loadMruIds());
  const isZh = interfaceLanguage() === 'zh-CN';
  const inputRef = useRef<HTMLInputElement>(null);
  const scopesRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const keyboardNavRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const executedRef = useRef(false);
  const handoffShortcutsRef = useRef(false);
  const originalThemeRef = useRef<string | null>(null);
  const originalShellThemeRef = useRef<string | null>(null);
  const committedThemeRef = useRef(false);
  const wasClosingRef = useRef(closing);
  const scopeRafRef = useRef<number | null>(null);
  const searchSeqRef = useRef(0);
  const composingRef = useRef(false);
  const lastCompositionEndRef = useRef(-Infinity);
  const justCommittedImeRef = useRef(false);
  const [isComposing, setIsComposing] = useState(false);
  const listId = useId();
  const isMac = isClientMac();
  const modKey = clientModSymbol();
  const modCap = isMac ? '⌘' : 'Ctrl';
  const activeMode = presentationForView(view);
  const currentTheme =
    store.preferences?.viewAppearance?.[activeMode]?.theme ?? store.preferences?.theme ?? 'white';

  const detectedUrl = useMemo(() => extractHttpUrl(query), [query]);

  const recordMru = useCallback((id: string) => {
    setMruIds((prev) => {
      const next = [id, ...prev.filter((entry) => entry !== id)].slice(0, MAX_MRU_STORED);
      saveMruIds(next);
      return next;
    });
  }, []);

  const clearMru = useCallback(() => {
    setMruIds([]);
    saveMruIds([]);
    setActiveIndex(0);
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const executeItem = useCallback(
    (item: CommandItem) => {
      executedRef.current = true;
      if (item.id.startsWith('theme:')) committedThemeRef.current = true;
      if (item.id === 'act:shortcuts') {
        handoffShortcutsRef.current = true;
        if (previousFocusRef.current?.isConnected) {
          previousFocusRef.current.focus({ preventScroll: true });
        }
      }
      if (!item.ephemeral) {
        recordMru(item.id);
      }
      item.run();
      if (item.feedback) {
        emitAmbientFeedback(item.feedback);
      }
    },
    [recordMru],
  );

  // Focus input on mount without firing any eager IPC pre-fetches.
  useEffect(() => {
    executedRef.current = false;
    handoffShortcutsRef.current = false;
    committedThemeRef.current = false;
    originalThemeRef.current = document.documentElement.dataset.theme ?? null;
    originalShellThemeRef.current = document.documentElement.dataset.shellTheme ?? null;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());

    return () => {
      cancelAnimationFrame(frame);
      if (scopeRafRef.current !== null) {
        cancelAnimationFrame(scopeRafRef.current);
        scopeRafRef.current = null;
      }
      if (!committedThemeRef.current && originalThemeRef.current !== null) {
        document.documentElement.dataset.theme = originalThemeRef.current;
        if (originalShellThemeRef.current !== null) {
          document.documentElement.dataset.shellTheme = originalShellThemeRef.current;
        }
      }
      if (!executedRef.current && !handoffShortcutsRef.current && previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus({ preventScroll: true });
      }
    };
  }, []);

  // Handle 135ms exit-animation lifecycle cleanly.
  useEffect(() => {
    const prevClosing = wasClosingRef.current;
    wasClosingRef.current = closing;
    if (closing) {
      if (
        !committedThemeRef.current &&
        originalThemeRef.current !== null &&
        document.documentElement.dataset.theme !== originalThemeRef.current
      ) {
        document.documentElement.dataset.theme = originalThemeRef.current;
        if (originalShellThemeRef.current !== null) {
          document.documentElement.dataset.shellTheme = originalShellThemeRef.current;
        }
      }
      return;
    }
    if (prevClosing) {
      executedRef.current = false;
      handoffShortcutsRef.current = false;
      committedThemeRef.current = false;
      originalThemeRef.current = document.documentElement.dataset.theme ?? null;
      originalShellThemeRef.current = document.documentElement.dataset.shellTheme ?? null;
      const frame = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      return () => cancelAnimationFrame(frame);
    }
  }, [closing]);

  // On-demand unified `hub.search` (with graceful client fallback if IPC isn't wired yet).
  // Paused while IME composition is uncommitted, and dispatched immediately on composition commit.
  useEffect(() => {
    let timer: number | undefined;
    const invalidate = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      searchSeqRef.current += 1;
    };
    if (closing || isComposing || composingRef.current) {
      setRemoteSearching(false);
      return invalidate;
    }
    const rawTrimmed = query.trim();
    const isCommandPrefix = rawTrimmed.startsWith('>');
    const trimmed =
      rawTrimmed.startsWith('>') || rawTrimmed.startsWith('@') || rawTrimmed.startsWith('#')
        ? rawTrimmed.slice(1).trim()
        : rawTrimmed;
    const seq = ++searchSeqRef.current;
    if (!trimmed || isCommandPrefix || detectedUrl) {
      justCommittedImeRef.current = false;
      setHubHits([]);
      setRemoteSearching(false);
      return invalidate;
    }
    setRemoteSearching(true);
    const runImmediately = justCommittedImeRef.current;
    justCommittedImeRef.current = false;
    const hubScope: HubSearchScope =
      rawTrimmed.startsWith('@')
        ? 'messages'
        : rawTrimmed.startsWith('#')
          ? 'channels'
          : mapPaletteScopeToHubScope(scope);

    const fireSearch = () => {
      if (composingRef.current || closing) {
        setRemoteSearching(false);
        return;
      }
      void queryHubSearchWithFallback(trimmed, hubScope, 36).then((res) => {
        if (seq !== searchSeqRef.current) return;
        setHubHits(res.items);
        setRemoteSearching(false);
      });
    };
    if (runImmediately) {
      fireSearch();
      return invalidate;
    }
    timer = window.setTimeout(fireSearch, 45);
    return invalidate;
  }, [query, scope, isComposing, closing, detectedUrl]);

  const sessionStatusSignature = useMemo(
    () =>
      sessions
        .map((s) => `${s.cardId ?? s.id}:${s.approvals?.length ? 2 : s.busy || s.acknowledging ? 1 : 0}`)
        .join('|'),
    [sessions],
  );
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const clipperItems = useMemo<CommandItem[]>(() => {
    if (!detectedUrl) return [];
    const openExternalAction: CommandItem = {
      id: `clip:open:${detectedUrl.url}`,
      section: 'clipper',
      title: isZh ? '在浏览器中打开链接' : 'Open URL in Browser',
      subtitle: detectedUrl.url,
      keywords: `${detectedUrl.url} open browser external`,
      icon: 'link-external',
      backendScore: 1200,
      ephemeral: true,
      run: () => {
        onClose();
        void api.call('external.open', { url: detectedUrl.url }).catch(() => {});
      },
    };

    return [openExternalAction].map(indexCommandItem);
  }, [detectedUrl, isZh, onClose]);

  const peopleAndChannelItems = useMemo<CommandItem[]>(() => {
    const liveMap = new Map(sessionsRef.current.map((s) => [s.cardId ?? s.id, s]));
    const list: CommandItem[] = [];

    // 1. Employees
    for (const card of store.sessions) {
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

    // 2. Groups (agent groups & Cloud Bots -> Bots, bot channels -> Channels)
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
            void act('view.open', { kind: 'news', chatId: group.id });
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

    // 3. Channels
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
  }, [store.sessions, sessionStatusSignature, groups, channels, onClose, act, isZh]);

  const contextActionItems = useMemo<CommandItem[]>(
    () =>
      hubContextActions.map((action) =>
        indexCommandItem({
          id: `ctx:${action.id}`,
          section: 'context',
          title: action.title,
          subtitle: action.subtitle,
          keywords: `${action.title} ${action.subtitle ?? ''} ${action.keywords ?? ''} context action`,
          icon: action.icon ?? 'terminal',
          shortcut: action.shortcut,
          ephemeral: true,
          run: () => {
            onClose();
            void action.run();
          },
        }),
      ),
    [hubContextActions, onClose],
  );

  const hubSearchCommandItems = useMemo<CommandItem[]>(() => {
    const list: CommandItem[] = [];
    for (const hit of hubHits) {
      const ref = hit.entityRef;
      let section: Exclude<CommandSection, 'recent'> = 'files';
      let icon = 'file-text';
      let badge: string | undefined;

      if (hit.scope === 'channels' || (ref.kind === 'chat' && (ref.channelId || ref.conversation.startsWith('channel:')))) {
        section = 'channels';
        icon = 'broadcast';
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
  }, [hubHits, onClose, isZh]);

  const commandAndThemeItems = useMemo<CommandItem[]>(() => {
    const list: CommandItem[] = [];
    // Navigation
    if (canBack && onBack) {
      list.push({
        id: 'nav:back',
        section: 'navigation',
        title: uiText('Navigate back'),
        subtitle: uiText('Return to previous view'),
        keywords: 'back previous history navigation return',
        icon: 'arrow-left',
        shortcut: `${modKey}[`,
        run: () => {
          onClose();
          onBack();
        },
      });
    }
    if (canForward && onForward) {
      list.push({
        id: 'nav:forward',
        section: 'navigation',
        title: uiText('Navigate forward'),
        subtitle: uiText('Return to next view'),
        keywords: 'forward next history navigation',
        icon: 'arrow-right',
        shortcut: `${modKey}]`,
        run: () => {
          onClose();
          onForward();
        },
      });
    }
    list.push(
      {
        id: 'nav:library',
        section: 'navigation',
        title: uiText('Library'),
        subtitle: uiText('Files, Saved Clips & Cloud Hosts'),
        keywords: 'library files saved clips hosts workspaces storage',
        icon: 'library',
        shortcut: `${modKey}1`,
        feedback: {
          icon: 'library',
          tone: 'info',
          label: uiText('Switched to {0}', [uiText('Library')]),
          durationMs: 1500,
        },
        run: () => {
          onClose();
          void act('view.select', { id: 'library' });
        },
      },
      {
        id: 'nav:library-hosts',
        section: 'navigation',
        title: uiText('Cloud Hosts'),
        subtitle: uiText('Browse connected SSH servers & permissions'),
        keywords: 'cloud hosts ssh remote servers library',
        icon: 'server-environment',
        feedback: {
          icon: 'server-environment',
          tone: 'info',
          label: uiText('Opened {0}', [uiText('Cloud Hosts')]),
          durationMs: 1600,
        },
        run: () => {
          onClose();
          void openHubEntity({ kind: 'library', section: 'hosts', title: uiText('Cloud Hosts') }, { mode: 'jump' });
        },
      },
      {
        id: 'nav:messages',
        section: 'navigation',
        title: uiText('Bots'),
        subtitle: uiText('Employees & Groups'),
        keywords: 'bots bot message chat inbox dm groups',
        icon: 'robot',
        shortcut: `${modKey}2`,
        feedback: {
          icon: 'robot',
          tone: 'info',
          label: uiText('Switched to {0}', [uiText('Bots')]),
          durationMs: 1500,
        },
        run: () => {
          onClose();
          void act('view.select', { id: 'messages' });
        },
      },
      {
        id: 'nav:news',
        section: 'navigation',
        title: uiText('Channels'),
        subtitle: isZh ? 'AI 员工频道与外部订阅' : 'Bot Channels & Subscribed Feeds',
        keywords: 'news channels feeds rss telegram youtube x reddit zhihu 资讯 频道',
        icon: 'radio-tower',
        shortcut: `${modKey}3`,
        feedback: {
          icon: 'radio-tower',
          tone: 'info',
          label: uiText('Switched to {0}', [uiText('Channels')]),
          durationMs: 1500,
        },
        run: () => {
          onClose();
          void act('view.select', { id: 'news' });
        },
      },
    );

    // Quick Actions
    list.push(
      {
        id: 'act:focus',
        section: 'actions',
        title: uiText(focusMode ? 'Exit focus mode' : 'Enter focus mode'),
        subtitle: uiText('Hide sidebars for distraction-free reading and writing'),
        keywords: 'focus zen mode distraction free sidebar collapse expand',
        icon: focusMode ? 'screen-normal' : 'screen-full',
        shortcut: `${modKey}⇧\\`,
        run: () => {
          onClose();
          onToggleFocusMode();
        },
      },
      {
        id: 'act:new-employee',
        section: 'actions',
        title: uiText('Create employee'),
        subtitle: uiText('Add a new AI teammate to your workspace'),
        keywords: 'new create employee agent teammate hire',
        icon: 'person-add',
        run: () => {
          onClose();
          void act('view.open', { kind: 'employee' });
        },
      },
      {
        id: 'act:settings-compute-hosts',
        section: 'actions',
        title: isZh ? '设置 · 算力与云主机' : 'Settings · Compute & Cloud Hosts',
        subtitle: isZh
          ? '管理 SSH 云主机、远程算力与连接权限'
          : 'Manage SSH cloud hosts, remote compute & access',
        keywords: 'settings compute cloud hosts ssh remote server gpu machine 算力 云主机 设置',
        icon: 'server-environment',
        badge: isZh ? '设置' : 'Settings',
        feedback: {
          icon: 'server-environment',
          tone: 'info',
          label: isZh ? '已打开算力与云主机设置' : 'Opened Compute & Cloud Hosts',
          durationMs: 1600,
        },
        run: () => {
          onClose();
          void act('view.open', { kind: 'settings', settings: 'hosts' });
        },
      },
      {
        id: 'act:settings',
        section: 'actions',
        title: uiText('Settings'),
        subtitle: uiText('Appearance, language, models & wallpapers'),
        keywords: 'settings preferences config theme language wallpaper 设置',
        icon: 'gear',
        shortcut: `${modKey},`,
        run: () => {
          onClose();
          void act('view.open', { kind: 'settings' });
        },
      },
      {
        id: 'act:shared-files',
        section: 'actions',
        title: uiText('Files and assets'),
        subtitle: uiText('Toggle the shared files drawer'),
        keywords: 'shared files assets drawer folder',
        icon: 'folder-opened',
        feedback: {
          icon: 'folder-opened',
          tone: 'info',
          label: uiText(view.shared ? 'Shared files closed' : 'Shared files opened'),
          durationMs: 1600,
        },
        run: () => {
          onClose();
          void act('view.shared', { enabled: !view.shared });
        },
      },
      {
        id: 'act:refresh-hosts',
        section: 'actions',
        title: uiText('Refresh host status'),
        subtitle: uiText('Check SSH connectivity for connected cloud hosts'),
        keywords: 'cloud hosts ssh refresh status check',
        icon: 'refresh',
        run: () => {
          onClose();
          onRefreshHosts();
          emitAmbientFeedback({
            icon: 'refresh',
            tone: 'accent',
            label: uiText('Checking hosts…'),
          });
        },
      },
      {
        id: 'act:shortcuts',
        section: 'actions',
        title: uiText('Keyboard shortcuts'),
        subtitle: uiText('View all navigation and messaging shortcuts'),
        keywords: 'keyboard shortcuts keys help cheatsheet hotkeys',
        icon: 'zap',
        shortcut: `${modKey}/`,
        run: () => {
          onClose();
          onOpenShortcuts();
        },
      },
    );

    // Instant Theme Switcher
    for (const preset of QUICK_THEMES) {
      const label = uiText(THEME_LABELS[preset.id]);
      const isCurrent = currentTheme === preset.id;
      list.push({
        id: `theme:${preset.id}`,
        section: 'themes',
        title: uiText('Theme · {0}', [label]),
        subtitle: isCurrent ? uiText('Current theme') : uiText('Switch active view appearance'),
        keywords: `theme color appearance dark light ${preset.id} ${label}`,
        swatch: preset.swatch,
        badge: isCurrent ? '✓' : undefined,
        badgeTone: isCurrent ? 'accent' : undefined,
        run: () => {
          onClose();
          void act('settings.set', {
            theme: preset.id,
            shellTheme: isDarkThemeId(preset.id) ? 'dark' : 'light',
            viewAppearance: Object.fromEntries(PRESENTATION_VIEWS.map((v) => [v, { theme: preset.id }])),
          });
          emitAmbientFeedback({
            icon: 'color-mode',
            tone: 'accent',
            label: uiText('Theme · {0}', [label]),
          });
        },
      });
    }

    return list.map(indexCommandItem);
  }, [
    view.shared,
    focusMode,
    canBack,
    canForward,
    onBack,
    onForward,
    activeMode,
    currentTheme,
    modKey,
    act,
    onClose,
    onToggleFocusMode,
    onOpenShortcuts,
    onRefreshHosts,
    isZh,
  ]);

  const items = useMemo<CommandItem[]>(
    () => [
      ...clipperItems,
      ...contextActionItems,
      ...peopleAndChannelItems,
      ...hubSearchCommandItems,
      ...commandAndThemeItems,
    ],
    [clipperItems, contextActionItems, peopleAndChannelItems, hubSearchCommandItems, commandAndThemeItems],
  );

  const { filtered, sections, scopeCounts } = useMemo(() => {
    const rawQ = query.trim();
    const prefixChar = rawQ.length > 0 && (rawQ[0] === '>' || rawQ[0] === '@' || rawQ[0] === '#') ? rawQ[0] : '';
    const q = prefixChar ? rawQ.slice(1).trim() : rawQ;
    const effectiveScope: SearchScope =
      prefixChar === '>'
        ? 'commands'
        : prefixChar === '@'
          ? 'messages'
          : prefixChar === '#'
            ? 'channels'
            : scope;
    const counts: Record<SearchScope, number> = {
      all: 0,
      files: 0,
      messages: 0,
      channels: 0,
      hosts: 0,
      commands: 0,
    };

    if (!q && !prefixChar) {
      for (const item of items) {
        if (item.ephemeral && item.section !== 'context') continue;
        counts.all++;
        for (const opt of SCOPE_OPTIONS) {
          if (opt.id !== 'all' && sectionMatchesScope(item.section, opt.id)) {
            counts[opt.id]++;
          }
        }
      }

      const itemById = new Map(items.map((item) => [item.id, item]));
      const recentItems =
        scope === 'all'
          ? mruIds
              .map((id) => itemById.get(id))
              .filter((item): item is CommandItem => Boolean(item && !item.ephemeral))
              .slice(0, MAX_MRU_VISIBLE)
          : [];
      const recentSet = new Set(recentItems.map((item) => item.id));

      const flat: CommandItem[] = [];
      const grouped: Array<{ section: CommandSection; entries: Array<{ item: CommandItem; flatIndex: number }> }> = [];

      if (scope === 'all' || scope === 'commands') {
        const ctxMatches = items.filter((item) => item.section === 'context').slice(0, 4);
        if (ctxMatches.length) {
          grouped.push({
            section: 'context',
            entries: ctxMatches.map((item) => {
              const flatIndex = flat.length;
              flat.push(item);
              return { item, flatIndex };
            }),
          });
        }
      }

      if (recentItems.length) {
        grouped.push({
          section: 'recent',
          entries: recentItems.map((item) => {
            const flatIndex = flat.length;
            flat.push(item);
            return { item, flatIndex };
          }),
        });
      }

      for (const sec of IDLE_SECTION_ORDER) {
        if (sec === 'context' || sec === 'clipper') continue;
        if (!sectionMatchesScope(sec, scope)) continue;
        const cap =
          scope !== 'all'
            ? 12
            : sec === 'themes'
              ? 4
              : sec === 'people'
                ? 5
                : sec === 'navigation' || sec === 'actions'
                  ? 5
                  : 3;
        const matches = items
          .filter((item) => item.section === sec && !item.ephemeral && !recentSet.has(item.id))
          .slice(0, cap);
        if (!matches.length) continue;
        grouped.push({
          section: sec,
          entries: matches.map((item) => {
            const flatIndex = flat.length;
            flat.push(item);
            return { item, flatIndex };
          }),
        });
      }
      return { filtered: flat, sections: grouped, scopeCounts: counts };
    }

    const qLower = q.toLowerCase();
    const normQ = qLower.replace(/[-_./:]+/g, ' ').trim();
    const qTokens = (normQ || qLower).split(/\s+/).filter(Boolean);
    const mruRank = new Map(mruIds.map((id, idx) => [id, MAX_MRU_STORED - idx]));
    const allMatched: Array<{ item: CommandItem; score: number }> = [];

    for (const item of items) {
      const localScore = q ? fuzzyScoreItem(qLower, normQ, qTokens, item) : 100;
      const effectiveBase =
        item.backendScore !== undefined ? Math.max(localScore, item.backendScore) : localScore;
      if (effectiveBase <= 0) continue;
      const boost = mruRank.get(item.id) ?? 0;
      const score = effectiveBase + boost;
      allMatched.push({ item, score });

      counts.all++;
      for (const opt of SCOPE_OPTIONS) {
        if (opt.id !== 'all' && sectionMatchesScope(item.section, opt.id)) {
          counts[opt.id]++;
        }
      }
    }

    const scopedMatched = allMatched
      .filter((entry) =>
        prefixChar === '#'
          ? entry.item.section === 'channels'
          : sectionMatchesScope(entry.item.section, effectiveScope),
      )
      .sort((a, b) => b.score - a.score);

    const bySection = new Map<Exclude<CommandSection, 'recent'>, Array<{ item: CommandItem; score: number }>>();
    for (const entry of scopedMatched) {
      const bucket = bySection.get(entry.item.section);
      if (bucket) bucket.push(entry);
      else bySection.set(entry.item.section, [entry]);
    }

    const orderedSections = [...bySection.entries()].sort(
      (a, b) => (b[1][0]?.score ?? 0) - (a[1][0]?.score ?? 0),
    );

    const flat: CommandItem[] = [];
    const grouped: Array<{ section: CommandSection; entries: Array<{ item: CommandItem; flatIndex: number }> }> = [];
    const perSectionCap = scope === 'all' ? 8 : 25;

    for (const [sec, bucket] of orderedSections) {
      const slice = bucket.slice(0, perSectionCap);
      grouped.push({
        section: sec,
        entries: slice.map(({ item }) => {
          const flatIndex = flat.length;
          flat.push(item);
          return { item, flatIndex };
        }),
      });
    }

    return { filtered: flat, sections: grouped, scopeCounts: counts };
  }, [items, query, scope, mruIds]);

  useSelectionMotion(
    scopesRef,
    '.spotlight-scope-pill.is-active',
    `${scope}:${query.trim() ? 'q' : 'idle'}:${SCOPE_OPTIONS.map((o) => scopeCounts[o.id]).join(',')}`,
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query, scope]);

  useEffect(() => {
    if (activeIndex >= filtered.length && filtered.length > 0) {
      setActiveIndex(filtered.length - 1);
    }
  }, [activeIndex, filtered.length]);

  const syncResultsOverflow = useCallback(() => {
    const el = listRef.current;
    if (!el) {
      setOverflowBottom(false);
      return;
    }
    const hasMore = el.scrollHeight - el.scrollTop - el.clientHeight > 6;
    setOverflowBottom((prev) => (prev === hasMore ? prev : hasMore));
  }, []);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
    syncResultsOverflow();
  }, [activeIndex, filtered.length, syncResultsOverflow]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    syncResultsOverflow();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncResultsOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [filtered.length, query, scope, syncResultsOverflow]);

  // Raycast-style live theme preview while highlighting theme:* items (reverted cleanly if dismissed).
  useEffect(() => {
    if (closing || committedThemeRef.current) return;
    const item = filtered[activeIndex];
    if (item?.id.startsWith('theme:')) {
      const nextTheme = item.id.slice(6);
      document.documentElement.dataset.theme = nextTheme;
      document.documentElement.dataset.shellTheme = isDarkThemeId(nextTheme) ? 'dark' : 'light';
    } else if (
      originalThemeRef.current !== null &&
      document.documentElement.dataset.theme !== originalThemeRef.current
    ) {
      document.documentElement.dataset.theme = originalThemeRef.current;
      if (originalShellThemeRef.current !== null) {
        document.documentElement.dataset.shellTheme = originalShellThemeRef.current;
      }
    }
  }, [activeIndex, filtered, closing]);

  useEffect(() => {
    if (closing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || composingRef.current) return;
      const inPostCompositionGuard = performance.now() - lastCompositionEndRef.current < 40;
      if (event.key === 'Escape') {
        if (inPostCompositionGuard) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === 'Tab') {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        event.preventDefault();
        if (inPostCompositionGuard) return;
        const currentIdx = SCOPE_OPTIONS.findIndex((opt) => opt.id === scope);
        const step = event.shiftKey ? -1 : 1;
        const nextIdx = ((currentIdx < 0 ? 0 : currentIdx) + step + SCOPE_OPTIONS.length) % SCOPE_OPTIONS.length;
        const nextScope = SCOPE_OPTIONS[nextIdx].id;
        setScope(nextScope);
        inputRef.current?.focus({ preventScroll: true });
        if (scopeRafRef.current !== null) {
          cancelAnimationFrame(scopeRafRef.current);
        }
        scopeRafRef.current = requestAnimationFrame(() => {
          scopeRafRef.current = null;
          scopesRef.current
            ?.querySelector<HTMLElement>(`[data-spotlight-scope="${nextScope}"]`)
            ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        });
        return;
      }
      if (inPostCompositionGuard && event.key === 'Enter') {
        event.preventDefault();
        return;
      }
      const nextDown =
        event.key === 'ArrowDown' ||
        (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'n');
      const nextUp =
        event.key === 'ArrowUp' ||
        (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'p');

      if (nextDown) {
        event.preventDefault();
        keyboardNavRef.current = true;
        setActiveIndex((i) => (filtered.length ? (i + 1) % filtered.length : 0));
      } else if (nextUp) {
        event.preventDefault();
        keyboardNavRef.current = true;
        setActiveIndex((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
      } else if (event.key === 'Home') {
        event.preventDefault();
        keyboardNavRef.current = true;
        setActiveIndex(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        keyboardNavRef.current = true;
        setActiveIndex(Math.max(0, filtered.length - 1));
      } else if (event.key === 'Enter' && filtered[activeIndex]) {
        event.preventDefault();
        executeItem(filtered[activeIndex]);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [filtered, activeIndex, scope, onClose, executeItem, closing]);

  const isSearching = Boolean(query.trim());
  const handleHoverIndex = useCallback((idx: number) => {
    if (!keyboardNavRef.current) setActiveIndex(idx);
  }, []);

  return (
    <CanvasMotion.Provider value={animate}>
      <div
        className="spotlight-backdrop"
        data-phase={closing ? 'exit' : undefined}
        onMouseDown={(event) => {
          if (!closing && event.target === event.currentTarget) onClose();
        }}
      >
        <section
          className="spotlight-dialog"
          data-phase={closing ? 'exit' : undefined}
          role="dialog"
          aria-modal={closing ? undefined : true}
          aria-label={uiText('Command palette')}
        >
          <div className="spotlight-input-row">
            <Icon name="search" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={filtered[activeIndex] ? `${listId}-${activeIndex}` : undefined}
              aria-label={
                isZh
                  ? '搜索文件、消息、频道、主机或命令…'
                  : 'Search files, chats, channels, hosts, or commands…'
              }
              placeholder={
                isZh
                  ? '搜索文件、消息、频道、主机或命令…'
                  : 'Search files, chats, channels, hosts, or commands…'
              }
              value={query}
              onCompositionStart={() => {
                composingRef.current = true;
                setIsComposing(true);
              }}
              onCompositionEnd={(event) => {
                composingRef.current = false;
                lastCompositionEndRef.current = performance.now();
                justCommittedImeRef.current = true;
                setIsComposing(false);
                setQuery(event.currentTarget.value);
              }}
              onChange={(event) => setQuery(event.target.value)}
            />
            {remoteSearching && (
              <span className="spotlight-searching" role="status" aria-live="polite">
                {uiText('Searching…')}
              </span>
            )}
            {query && (
              <button
                type="button"
                className="spotlight-clear"
                aria-label={uiText('Clear search')}
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
              >
                <Icon name="close" />
              </button>
            )}
            <kbd className="spotlight-kbd">Esc</kbd>
          </div>

          <div ref={scopesRef} className="spotlight-scopes" role="tablist" aria-label={uiText('Search scope')}>
            {SCOPE_OPTIONS.map((opt) => {
              const count = scopeCounts[opt.id];
              const isSelected = scope === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  data-spotlight-scope={opt.id}
                  className={`spotlight-scope-pill${isSelected ? ' is-active' : ''}`}
                  onClick={() => {
                    setScope(opt.id);
                    inputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <span>{isZh ? opt.zhLabel : uiText(opt.label)}</span>
                  {isSearching && count > 0 && <small>{count}</small>}
                </button>
              );
            })}
          </div>

          <div
            ref={listRef}
            id={listId}
            className="spotlight-results"
            data-overflow-bottom={overflowBottom ? 'true' : undefined}
            role="listbox"
            onScroll={syncResultsOverflow}
            onMouseMove={() => {
              keyboardNavRef.current = false;
            }}
            onPointerDownCapture={(e) => handleTelegramRipplePointerDown(e, '.spotlight-row')}
            onClickCapture={(e) => handleTelegramRippleClick(e, '.spotlight-row')}
          >
            {!filtered.length ? (
              <div className="spotlight-empty">
                <Icon name="search" />
                <strong>
                  {remoteSearching
                    ? uiText('Searching across Library, Chats & Channels…')
                    : uiText('No matching results')}
                </strong>
                {!remoteSearching && (
                  <small>
                    {uiText('Try searching a filename, chat message, channel, host, or command.')}
                  </small>
                )}
              </div>
            ) : (
              sections.map((group) => (
                <div key={group.section} className="spotlight-group" data-spotlight-section={group.section}>
                  <div className="spotlight-group-header">
                    <span className="spotlight-group-label">{uiText(SECTION_LABELS[group.section])}</span>
                    {!isSearching && group.section === 'recent' && (
                      <button
                        type="button"
                        className="spotlight-group-clear"
                        aria-label={uiText('Clear recent')}
                        onClick={clearMru}
                      >
                        {uiText('Clear')}
                      </button>
                    )}
                  </div>
                  {group.entries.map(({ item, flatIndex }) => (
                    <SpotlightRow
                      key={`${group.section}:${item.id}`}
                      id={`${listId}-${flatIndex}`}
                      section={group.section}
                      item={item}
                      flatIndex={flatIndex}
                      isActive={flatIndex === activeIndex}
                      query={query}
                      onHoverIndex={handleHoverIndex}
                      onExecute={executeItem}
                    />
                  ))}
                </div>
              ))
            )}
          </div>

          <footer className="spotlight-footer" aria-hidden="true">
            <span>
              <kbd>↑</kbd>
              <kbd>↓</kbd> {isZh ? '选择' : uiText('Navigate')}
            </span>
            <span>
              <kbd>↵</kbd> {isZh ? '打开' : uiText('Open')}
            </span>
            <span data-spotlight-tab-hint="true">
              <kbd>Tab</kbd> {isZh ? '切换分类' : 'Scope'}
            </span>
            <span>
              <kbd>Esc</kbd> {isZh ? '关闭' : uiText('Close')}
            </span>
            <span className="spotlight-footer-right">
              {isSearching ? (
                <span className="spotlight-result-count">
                  {uiText(filtered.length === 1 ? '{0} result' : '{0} results', [filtered.length])}
                </span>
              ) : (
                <>
                  <kbd>{modCap}</kbd>
                  <kbd>/</kbd> {uiText('All shortcuts')}
                </>
              )}
            </span>
          </footer>
        </section>
      </div>
    </CanvasMotion.Provider>
  );
}
