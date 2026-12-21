import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChannelView } from '../../../shared/channels';
import { isBotChannel, type ChatGroupView } from '../../../shared/chat-groups';
import type { HubSearchItem, HubSearchScope } from '../../../shared/hub-agent';
import { presentationForView } from '../../../shared/preferences';
import type { Session, Store } from '../../../shared/types';
import type { ViewState } from '../../../shared/view';
import { api } from '../api';
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../chat/telegramRipple';
import { useSelectionMotion } from '../chat/useSelectionMotion';
import { interfaceLanguage, interfaceLocale, translate as uiText, useI18n } from '../i18n';
import { useHubContextActions } from '../navigation/hubActivityStore';
import { useHostRuntime } from '../runtime/hostContext';
import { useEmployeesMap, usePreferencesSlice } from '../state/appStore';
import { useSessionSummaries } from '../state/sessionStore';
import { clientModSymbol, isClientMac } from '../utils/clientPlatform';
import { Icon } from './Icon';
import { PaletteResultRow } from './command-palette/PaletteResultRow';
import {
  filterAndGroupCommandItems, getShortDateFormatter, indexCommandItem, loadMruIds,
  MAX_MRU_STORED, saveMruIds, SCOPE_OPTIONS, SECTION_LABELS,
  type Action, type CommandItem, type SearchScope,
} from './command-palette/paletteScoring';
import {
  buildCommandAndThemeItems, buildContextActionItems, buildHubSearchCommandItems,
  buildPeopleAndChannelItems, extractHttpUrl, mapPaletteScopeToHubScope, queryHubSearchWithFallback,
} from './command-palette/paletteSources';
import { usePaletteKeyboardAndPreview } from './command-palette/usePaletteKeyboardAndPreview';

export function warmCommandPaletteIndexes(): void {
  try {
    getShortDateFormatter(interfaceLocale());
  } catch {
    /* ignore locale init errors */
  }
}

export type GlobalCommandPaletteProps = {
  open: boolean; closing?: boolean; onClose: () => void;
  store?: Store; sessions?: Session[];
  groups: ChatGroupView[]; channels: ChannelView[];
  view: ViewState; focusMode: boolean;
  canBack?: boolean; canForward?: boolean;
  onBack?: () => void; onForward?: () => void;
  onToggleFocusMode: () => void; onOpenShortcuts: () => void; onRefreshHosts: () => void;
  act: Action;
};

export function GlobalCommandPalette(props: GlobalCommandPaletteProps) {
  if (!props.open) return null;
  return <GlobalCommandPaletteContent {...props} />;
}

function GlobalCommandPaletteContent({
  closing = false, onClose, store: _deprecatedStore, sessions: propSessions,
  groups, channels, view, focusMode, canBack = false, canForward = false,
  onBack, onForward, onToggleFocusMode, onOpenShortcuts, onRefreshHosts, act,
}: GlobalCommandPaletteProps) {
  useI18n();
  const preferences = usePreferencesSlice();
  const sliceEmployeesMap = useEmployeesMap();
  const liveSessions = useSessionSummaries();
  const sessions = propSessions ?? liveSessions;
  const hubContextActions = useHubContextActions();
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
  const wasClosingRef = useRef(closing);
  const scopeRafRef = useRef<number | null>(null);
  const searchSeqRef = useRef(0);
  const composingRef = useRef(false);
  const lastCompositionEndRef = useRef(-Infinity);
  const justCommittedImeRef = useRef(false);
  const [isComposing, setIsComposing] = useState(false);
  const listId = useId();
  const modKey = clientModSymbol();
  const modCap = isClientMac() ? '⌘' : 'Ctrl';
  const host = useHostRuntime();
  const activeMode = presentationForView(view);
  const currentTheme =
    host.themeSource === 'host' && host.hostTheme
      ? (host.hostTheme === 'dark' ? 'black' : 'white')
      : (preferences?.viewAppearance?.[activeMode]?.theme ?? preferences?.theme ?? 'white');

  const detectedUrl = useMemo(() => extractHttpUrl(query), [query]);
  const botChannelIds = useMemo(() => new Set(groups.filter((g) => isBotChannel(g)).map((g) => g.id)), [groups]);
  const botChannelSig = useMemo(() => Array.from(botChannelIds).sort().join('\0'), [botChannelIds]);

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

  // On-demand unified `hub.search` (paused during IME composition, immediate on commit).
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
    const hubScope: HubSearchScope = rawTrimmed.startsWith('@')
      ? 'messages'
      : rawTrimmed.startsWith('#')
        ? 'channels'
        : mapPaletteScopeToHubScope(scope);

    const fireSearch = () => {
      if (composingRef.current || closing) {
        setRemoteSearching(false);
        return;
      }
      void queryHubSearchWithFallback(trimmed, hubScope, 36, botChannelIds).then((res) => {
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
  }, [query, scope, isComposing, closing, detectedUrl, botChannelIds, botChannelSig]);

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
    return [
      indexCommandItem({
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
          if (/^https?:\/\//i.test(detectedUrl.url)) void api.openExternal(detectedUrl.url).catch(() => {});
        },
      }),
    ];
  }, [detectedUrl, isZh, onClose]);

  const peopleAndChannelItems = useMemo<CommandItem[]>(
    () =>
      buildPeopleAndChannelItems({
        employees: sliceEmployeesMap.values(),
        sessions: sessionsRef.current,
        groups,
        channels,
        isZh,
        onClose,
        act,
      }),
    [sliceEmployeesMap, sessionStatusSignature, groups, channels, onClose, act, isZh],
  );

  const contextActionItems = useMemo<CommandItem[]>(
    () => buildContextActionItems(hubContextActions, onClose),
    [hubContextActions, onClose],
  );

  const hubSearchCommandItems = useMemo<CommandItem[]>(
    () => buildHubSearchCommandItems(hubHits, botChannelIds, onClose, isZh),
    [hubHits, botChannelIds, onClose, isZh],
  );

  const commandAndThemeItems = useMemo<CommandItem[]>(
    () =>
        buildCommandAndThemeItems({
          view, focusMode, canBack, canForward, onBack, onForward, currentTheme,
          isHostManagedTheme: host.themeSource === 'host',
          modKey, act, onClose, onToggleFocusMode, onOpenShortcuts, onRefreshHosts, isZh,
        }),
      [
        view.shared, focusMode, canBack, canForward, onBack, onForward, activeMode,
        currentTheme, host.themeSource, modKey, act, onClose, onToggleFocusMode, onOpenShortcuts, onRefreshHosts, isZh,
      ],
  );

  const items = useMemo<CommandItem[]>(
    () => [...clipperItems, ...contextActionItems, ...peopleAndChannelItems, ...hubSearchCommandItems, ...commandAndThemeItems],
    [clipperItems, contextActionItems, peopleAndChannelItems, hubSearchCommandItems, commandAndThemeItems],
  );

  const { filtered, sections, scopeCounts } = useMemo(
    () => filterAndGroupCommandItems(items, query, scope, mruIds),
    [items, query, scope, mruIds],
  );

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

  const { executeItem, dismissPalette } = usePaletteKeyboardAndPreview({
    closing, onClose, filtered, activeIndex, setActiveIndex, scope, setScope,
    inputRef, scopesRef, keyboardNavRef, composingRef, lastCompositionEndRef,
    wasClosingRef, scopeRafRef, recordMru,
  });

  const isSearching = Boolean(query.trim());
  const handleHoverIndex = useCallback((idx: number) => {
    if (!keyboardNavRef.current) setActiveIndex(idx);
  }, []);
  const searchPrompt = isZh
    ? '搜索文件、消息、频道、主机或命令…'
    : 'Search files, chats, channels, hosts, or commands…';

  return (
    <div
      className="spotlight-backdrop"
      data-phase={closing ? 'exit' : undefined}
      onMouseDown={(event) => {
        if (!closing && event.target === event.currentTarget) dismissPalette();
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
            aria-label={searchPrompt}
            placeholder={searchPrompt}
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
                <small>{uiText('Try searching a filename, chat message, channel, host, or command.')}</small>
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
                  <PaletteResultRow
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
  );
}
