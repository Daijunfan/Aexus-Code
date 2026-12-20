import type { ChannelView } from '../../../../shared/channels';
import type { AmbientFeedbackInput } from '../../chat/ambientFeedback';
import type { Preferences } from '../../../../shared/preferences';
import type { StoredSession } from '../../../../shared/types';
import { interfaceLocale } from '../../i18n';

export type Action = (cmd: string, args?: Record<string, unknown>) => Promise<any>;

export type CommandSection =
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

export type SearchScope = 'all' | 'files' | 'messages' | 'channels' | 'hosts' | 'commands';

export type CommandItem = {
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

export function indexCommandItem(item: CommandItem): CommandItem {
  const titleLower = item.title.toLowerCase();
  const hayLower = `${titleLower} ${item.keywords.toLowerCase()}`;
  item.titleLower = titleLower;
  item.hayLower = hayLower;
  item.normHay = hayLower.replace(/[-_./:]+/g, ' ');
  return item;
}

export const MRU_STORAGE_KEY = 'aexus.commandPalette.mru.v1';
export const MAX_MRU_STORED = 8;
export const MAX_MRU_VISIBLE = 4;

export function loadMruIds(): string[] {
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

export function saveMruIds(ids: string[]): void {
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

export const QUICK_THEMES: Array<{ id: Preferences['theme']; swatch: string }> = [
  { id: 'white', swatch: '#ffffff' },
  { id: 'black', swatch: '#141414' },
];

export function fuzzyScoreItem(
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

export const SECTION_LABELS: Record<CommandSection, string> = {
  clipper: 'URL',
  context: 'Current View',
  recent: 'Recent',
  people: 'People & Groups',
  files: 'Files & Content',
  messages: 'Chat History',
  hosts: 'Cloud Hosts',
  channels: 'Channels',
  navigation: 'Navigation',
  actions: 'Quick Actions',
  themes: 'Appearance Themes',
};

export const IDLE_SECTION_ORDER: Array<Exclude<CommandSection, 'recent'>> = [
  'clipper',
  'context',
  'people',
  'channels',
  'navigation',
  'actions',
  'themes',
];

export const SCOPE_OPTIONS: Array<{ id: SearchScope; label: string; zhLabel: string }> = [
  { id: 'all', label: 'All', zhLabel: '全部' },
  { id: 'files', label: 'Files', zhLabel: '文件' },
  { id: 'messages', label: 'Chats', zhLabel: '消息' },
  { id: 'channels', label: 'Channels', zhLabel: '频道' },
  { id: 'hosts', label: 'Hosts', zhLabel: '主机' },
  { id: 'commands', label: 'Commands', zhLabel: '命令' },
];

export function sectionMatchesScope(section: Exclude<CommandSection, 'recent'>, scope: SearchScope): boolean {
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

export function fileIconName(title: string): string {
  if (/\.pdf$/i.test(title)) return 'file-pdf';
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(title)) return 'file-media';
  if (/\.(ts|tsx|js|jsx|py|rs|go|java|cpp|c|sh|json|yaml|yml)$/i.test(title)) return 'code';
  if (/\.(mp3|wav|m4a|ogg)$/i.test(title)) return 'music';
  if (/\.(mp4|mov|webm|mkv)$/i.test(title)) return 'play-circle';
  return 'file-text';
}

const shortDateFormatters = new Map<string, Intl.DateTimeFormat>();

export function getShortDateFormatter(locale: string): Intl.DateTimeFormat {
  let fmt = shortDateFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
    shortDateFormatters.set(locale, fmt);
  }
  return fmt;
}

export function formatShortTime(ts?: number | string | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return getShortDateFormatter(interfaceLocale()).format(d);
}

export function filterAndGroupCommandItems(
  items: readonly CommandItem[],
  query: string,
  scope: SearchScope,
  mruIds: readonly string[],
): {
  filtered: CommandItem[];
  sections: Array<{ section: CommandSection; entries: Array<{ item: CommandItem; flatIndex: number }> }>;
  scopeCounts: Record<SearchScope, number>;
} {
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
}
