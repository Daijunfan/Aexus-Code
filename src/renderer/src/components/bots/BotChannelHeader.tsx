import { memo, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { ChatGroupView } from '../../../../shared/chat-groups'
import type { CloudHost } from '../../../../shared/remote'
import type { Store, StoredSession } from '../../../../shared/types'
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../../chat/telegramRipple'
import { translate as uiText } from '../../i18n'
import { useAvatarCatalog, useEmployeesMap, usePreferencesSlice } from '../../state/appStore'
import { isImeComposing } from '../../utils/clientPlatform'
import type { ChannelFeedView } from '../channel-post-model'
import { BoardColumnsControl, ChannelViewSwitch } from '../ChannelPostFeed'
import { EmployeePortrait } from '../EmployeePortrait'
import { GroupAvatar } from '../GroupAvatar'
import { Icon } from '../Icon'
import { EmployeeHostBadge } from '../StorageHostBadge'

export type PublisherItem = {
  id: string
  title: string
  card?: StoredSession
  working: boolean
  postCount: number
}

export const BotChannelPublisherTabs = memo(function BotChannelPublisherTabs({
  publishers,
  values,
  onChange,
  onAll,
  onAvatarClick,
}: {
  publishers: PublisherItem[]
  values: string[]
  onChange: (ids: string[]) => void
  onAll: () => void
  onAvatarClick: (employeeId: string, working: boolean) => void
}) {
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const searchWrap = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const searchButton = useRef<HTMLButtonElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)

  const closeSearch = () => {
    setSearching(false)
    setQuery('')
  }

  useEffect(() => {
    if (!searching) return
    searchInput.current?.focus()
    const outside = (event: MouseEvent) => {
      if (!searchWrap.current?.contains(event.target as Node)) closeSearch()
    }
    document.addEventListener('click', outside)
    return () => document.removeEventListener('click', outside)
  }, [searching])

  const needle = query.trim().toLowerCase()
  const shown = useMemo(
    () => (needle ? publishers.filter((p) => p.title.toLowerCase().includes(needle)) : publishers),
    [publishers, needle],
  )

  useEffect(() => {
    const el = stripRef.current
    if (!el) return
    let raf = 0
    const syncOverflow = () => {
      raf = 0
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
      const left = el.scrollLeft > 2 ? 'true' : 'false'
      const right = maxScroll - el.scrollLeft > 2 ? 'true' : 'false'
      if (el.dataset.overflowLeft !== left) el.dataset.overflowLeft = left
      if (el.dataset.overflowRight !== right) el.dataset.overflowRight = right
    }
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(syncOverflow)
    }
    syncOverflow()
    el.addEventListener('scroll', schedule, { passive: true })
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    ro?.observe(el)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      el.removeEventListener('scroll', schedule)
      ro?.disconnect()
    }
  }, [shown.length, searching])

  const selectedSet = useMemo(() => new Set(values), [values])

  return (
    <div
      className="channel-source-tabs"
      role="group"
      aria-label={uiText('Channel publishers')}
      onPointerDownCapture={(event) => handleTelegramRipplePointerDown(event, '.channel-source-chip, .channel-all-sources')}
      onClickCapture={(event) => handleTelegramRippleClick(event, '.channel-source-chip, .channel-all-sources')}
    >
      <button
        className="channel-all-sources"
        type="button"
        aria-label={uiText('All publishers')}
        title={uiText('All publishers')}
        aria-pressed={!values.length}
        onClick={onAll}
      >
        <span>{uiText('All')}</span>
      </button>
      <div ref={stripRef} className="channel-source-strip">
        {shown.map((pub) => {
          const isSelected = selectedSet.has(pub.id)
          return (
            <div
              key={pub.id}
              className="channel-source-chip bot-channel-publisher-chip"
              data-selected={isSelected}
              data-working={pub.working ? 'true' : undefined}
              data-publisher-id={pub.id}
            >
              <button
                type="button"
                className="channel-source-avatar"
                aria-label={pub.working ? uiText('Peek live progress for {0}', [pub.title]) : uiText('Open {0}', [pub.title])}
                title={pub.working ? uiText('Working — click to inspect') : pub.title}
                onClick={() => onAvatarClick(pub.id, pub.working)}
              >
                <span className="bot-channel-chip-portrait">
                  <EmployeePortrait
                    employeeId={pub.id}
                    avatar={pub.card?.avatar ?? (pub.card?.engine === 'codex' ? 'robot' : 'cat')}
                    color={pub.card?.color}
                  />
                </span>
              </button>
              <button
                type="button"
                className="channel-source-select"
                aria-pressed={isSelected}
                title={pub.title}
                onClick={() => onChange(isSelected ? values.filter((id) => id !== pub.id) : [...values, pub.id])}
              >
                <span>{pub.title}</span>
                {pub.working && (
                  <span className="bot-channel-chip-working" aria-label={uiText('Working')}>
                    <i />
                    <i />
                    <i />
                  </span>
                )}
              </button>
            </div>
          )
        })}
        {!shown.length && <span className="channel-source-no-results">{uiText('No matching publishers')}</span>}
      </div>
      <div
        className="channel-source-filter"
        ref={searchWrap}
        data-searching={searching}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !isImeComposing(event)) {
            event.preventDefault()
            event.stopPropagation()
            closeSearch()
            searchButton.current?.focus()
          }
        }}
      >
        <button
          ref={searchButton}
          type="button"
          aria-label={uiText('Search publishers')}
          title={uiText('Search publishers')}
          aria-expanded={searching}
          onClick={() => (searching ? closeSearch() : setSearching(true))}
        >
          <Icon name="search" />
        </button>
        {searching && (
          <input
            ref={searchInput}
            type="search"
            aria-label={uiText('Search publishers')}
            placeholder={uiText('Search publishers…')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
      </div>
    </div>
  )
})

export const BotChannelHeader = memo(function BotChannelHeader({
  headerRef,
  optionsButtonRef,
  searchInputRef,
  progressTrackRef,
  progressFillRef,
  group,
  store: _deprecatedStore,
  hosts,
  remoteHostName,
  activeSinglePublisher,
  publishers,
  workingPublishers,
  shownPosts,
  view,
  boardColumns,
  searching,
  savedOnly,
  optionsOpen,
  refreshing,
  input,
  errorText,
  selectedMembers,
  onBack,
  onAvatarOpen,
  onPeekWorking,
  onChangeView,
  onChangeBoardColumns,
  onToggleSearch,
  onCloseSearch,
  onToggleSavedOnly,
  onToggleOptions,
  onChooseMembers,
  onToggleAllMembers,
  onPublisherAvatarClick,
  onInputChange,
  onRetryLoad,
}: {
  headerRef: RefObject<HTMLDivElement | null>
  optionsButtonRef: RefObject<HTMLButtonElement | null>
  searchInputRef: RefObject<HTMLInputElement | null>
  progressTrackRef: RefObject<HTMLDivElement | null>
  progressFillRef: RefObject<HTMLSpanElement | null>
  group: ChatGroupView
  /** @deprecated Consumes appStore selectors directly */
  store?: Store
  hosts: CloudHost[]
  remoteHostName?: string
  activeSinglePublisher?: PublisherItem
  publishers: PublisherItem[]
  workingPublishers: PublisherItem[]
  shownPosts: number
  view: ChannelFeedView
  boardColumns: number | null
  searching: boolean
  savedOnly: boolean
  optionsOpen: boolean
  refreshing: boolean
  input: string
  errorText: string
  selectedMembers: string[]
  onBack: () => void
  onAvatarOpen: () => void
  onPeekWorking: (employeeId: string) => void
  onChangeView: (next: ChannelFeedView) => void
  onChangeBoardColumns: (next: number | null) => void
  onToggleSearch: () => void
  onCloseSearch: () => void
  onToggleSavedOnly: () => void
  onToggleOptions: (anchor: { x: number; y: number } | null) => void
  onChooseMembers: (ids: string[]) => void
  onToggleAllMembers: () => void
  onPublisherAvatarClick: (employeeId: string, working: boolean) => void
  onInputChange: (val: string) => void
  onRetryLoad: () => void
}) {
  useEmployeesMap()
  useAvatarCatalog()
  usePreferencesSlice()

  return (
    <div
      ref={headerRef}
      className="channel-reader-header"
      onPointerDownCapture={(event) =>
        handleTelegramRipplePointerDown(event, '.channel-view-switch > button, .message-thread-actions button')
      }
      onClickCapture={(event) =>
        handleTelegramRippleClick(event, '.channel-view-switch > button, .message-thread-actions button')
      }
    >
      <header className="message-thread-header">
        <div className="channel-header-left">
          <button className="message-back" aria-label={uiText('Back to conversations')} onClick={onBack}>
            <Icon name="arrow-left" />
          </button>
          <div className="message-person channel-person">
            <button
              type="button"
              className="channel-header-avatar bot-channel-header-avatar"
              aria-label={uiText('Channel information')}
              onClick={onAvatarOpen}
            >
              {activeSinglePublisher ? (
                <span className="bot-channel-header-portrait">
                  <EmployeePortrait
                    employeeId={activeSinglePublisher.id}
                    avatar={activeSinglePublisher.card?.avatar ?? (activeSinglePublisher.card?.engine === 'codex' ? 'robot' : 'cat')}
                    color={activeSinglePublisher.card?.color}
                  />
                </span>
              ) : (
                <GroupAvatar group={group} />
              )}
            </button>
            <div className="channel-identity-copy">
              <div className="channel-identity-line">
                <strong>{activeSinglePublisher ? activeSinglePublisher.title : group.name}</strong>
                {activeSinglePublisher?.card && (
                  <EmployeeHostBadge employee={activeSinglePublisher.card} hosts={hosts} size="xs" />
                )}
                {group.storage?.kind === 'remote' && (
                  <span
                    className="channel-header-host-pill"
                    title={group.storage.directory || remoteHostName || uiText('Cloud host')}
                  >
                    <Icon name="server" />
                    <span>{remoteHostName || uiText('Cloud host')}</span>
                  </span>
                )}
              </div>
              <small className="channel-header-subtitle">
                <span>
                  {activeSinglePublisher
                    ? group.name
                    : uiText(publishers.length === 1 ? '{0} publisher' : '{0} publishers', [publishers.length])}
                </span>
                {shownPosts > 0 && (
                  <>
                    <b>·</b>
                    <span>{uiText(shownPosts === 1 ? '{0} post' : '{0} posts', [shownPosts])}</span>
                  </>
                )}
                {workingPublishers.length > 0 && (
                  <>
                    <b>·</b>
                    <button
                      type="button"
                      className="bot-channel-header-working"
                      onClick={() => onPeekWorking(workingPublishers[0].id)}
                      title={uiText('Inspect live progress')}
                    >
                      <span className="bot-channel-chip-working" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                      <span>
                        {workingPublishers.length === 1
                          ? uiText('{0} working', [1])
                          : uiText('{0} working', [workingPublishers.length])}
                      </span>
                    </button>
                  </>
                )}
              </small>
            </div>
          </div>
        </div>

        <ChannelViewSwitch value={view} onChange={onChangeView} />

        <div className="channel-header-right">
          {view === 'board' && <BoardColumnsControl value={boardColumns} onChange={onChangeBoardColumns} />}
          <div className="message-thread-actions">
            <button
              aria-label={uiText('Search channel')}
              aria-pressed={searching}
              title={uiText('Search channel')}
              onClick={onToggleSearch}
            >
              <Icon name="search" />
            </button>
            <button
              aria-label={uiText('Saved articles')}
              aria-pressed={savedOnly}
              title={uiText('Saved articles')}
              onClick={onToggleSavedOnly}
            >
              <Icon name="bookmark" />
            </button>
            <button
              ref={optionsButtonRef}
              aria-label={uiText('Channel options')}
              title={uiText('Channel options')}
              aria-haspopup="menu"
              aria-expanded={optionsOpen}
              onClick={(event) => {
                const box = event.currentTarget.getBoundingClientRect()
                onToggleOptions(optionsOpen ? null : { x: box.right - 256, y: box.bottom + 8 })
              }}
            >
              <Icon name={refreshing ? 'loading' : 'settings-gear'} />
            </button>
          </div>
        </div>
      </header>

      {publishers.length > 0 && (
        <BotChannelPublisherTabs
          publishers={publishers}
          values={selectedMembers}
          onChange={onChooseMembers}
          onAll={onToggleAllMembers}
          onAvatarClick={onPublisherAvatarClick}
        />
      )}

      {searching && (
        <label className="channel-feed-search">
          <Icon name="search" />
          <input
            ref={searchInputRef}
            value={input}
            aria-label={uiText('Search channel posts')}
            placeholder={uiText('Search posts…')}
            onChange={(event) => onInputChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !isImeComposing(event)) onCloseSearch()
            }}
          />
          <button aria-label={uiText('Close search')} onClick={onCloseSearch}>
            <Icon name="close" />
          </button>
        </label>
      )}

      {errorText && (
        <p className="channel-inline-error" role="alert">
          <span>{uiText(errorText)}</span>
          <button onClick={onRetryLoad}>{uiText('Retry')}</button>
        </p>
      )}

      <div ref={progressTrackRef} className="reading-progress-track" aria-hidden="true">
        <span ref={progressFillRef} className="reading-progress-fill" />
      </div>
    </div>
  )
})
