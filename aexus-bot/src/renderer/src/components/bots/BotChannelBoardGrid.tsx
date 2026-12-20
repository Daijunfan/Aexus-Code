import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { ChatGroupView, ChatMessage } from '../../../../shared/chat-groups'
import type { Store } from '../../../../shared/types'
import { isPreviewableDocument, useAttachmentThumbnail } from '../../chat/MessageAttachments'
import { translate as uiText } from '../../i18n'
import { formatMessageClock, formatMessageDateTime, formatShortMonthDay } from '../../message-time'
import { useAvatarCatalog, useEmployeesMap, usePreferencesSlice } from '../../state/appStore'
import { Icon } from '../Icon'
import { MessageAuthorAvatar, resolveChannelPublisherFallback } from '../MessageIdentity'
import { BotChannelCoverImage } from './BotCoverImage'
import { allMessageImagePaths, extractHeadingAndExcerpt, messageFileAttachments } from './botMessageUtils'

export const BotChannelPostCard = memo(function BotChannelPostCard({
  message, group, store: _deprecatedStore, conversation, saved, onOpen, onFilterAuthor,
}: {
  message: ChatMessage; group: ChatGroupView; /** @deprecated Consumes appStore selectors directly */ store?: Store
  conversation: string; saved: boolean; onOpen: (message: ChatMessage) => void; onFilterAuthor: (employeeId: string) => void
}) {
  useAvatarCatalog()
  usePreferencesSlice()
  const employeesMap = useEmployeesMap()
  const activeEmployees = useMemo(() => Array.from(employeesMap.values()), [employeesMap])
  const photos = useMemo(() => allMessageImagePaths(message), [message])
  const files = useMemo(() => messageFileAttachments(message), [message])
  const cover = photos[0]
  const previewFile = useMemo(() => files.find((f) => isPreviewableDocument(f.name)), [files])
  const docThumb = useAttachmentThumbnail(conversation, previewFile?.path, !cover && Boolean(previewFile))
  const hasVisualCover = Boolean(cover || docThumb)
  const textOnly = !hasVisualCover
  const docExt = previewFile ? (previewFile.name.split('.').at(-1)?.toUpperCase().slice(0, 5) ?? 'FILE') : ''
  const { heading, excerpt } = useMemo(() => extractHeadingAndExcerpt(message.text), [message.text])
  const fallback = useMemo(
    () =>
      message.author.kind === 'agent'
        ? resolveChannelPublisherFallback(group, { sessions: activeEmployees }, message.authorName)
        : undefined,
    [group, activeEmployees, message.author.kind, message.authorName],
  )
  const authorId = message.author.kind === 'agent' ? message.author.employeeId : undefined
  const authorName = message.author.kind === 'operator' ? uiText('You') : message.authorName
  const date = new Date(message.createdAt)
  const displayHeading = heading || (hasVisualCover ? excerpt || previewFile?.name || '' : '')
  const showTextHeading = textOnly && Boolean(heading && excerpt && heading !== excerpt)

  return (
    <article
      className={`channel-post-card bot-channel-board-card${textOnly ? ' is-text-only' : ''}`}
      role="listitem"
      data-text-only={textOnly ? 'true' : undefined}
      data-news-id={message.id}
      data-chat-item={message.id}
    >
      <div className="channel-post-content">
        <button
          type="button"
          className="channel-post-open"
          onClick={() => onOpen(message)}
          aria-label={uiText('Open post from {0}: {1}', [authorName, displayHeading || excerpt.slice(0, 90) || uiText('Post')])}
        >
          <div className={'channel-post-cover' + (cover ? '' : docThumb ? ' is-doc-thumb' : ' is-text')}>
            {cover ? (
              <BotChannelCoverImage groupId={group.id} path={cover} alt={displayHeading || authorName} />
            ) : docThumb ? (
              <>
                <img className="bot-channel-board-thumb" src={docThumb} alt={previewFile?.name || displayHeading || authorName} loading="lazy" draggable={false} />
                {docExt && <span className="bot-channel-doc-badge">{docExt}</span>}
              </>
            ) : (
              <div className="channel-post-text">
                {showTextHeading && <h3>{heading}</h3>}
                <p>{excerpt || heading || (files.length ? files.map((f) => f.name).join(' · ') : uiText('Attachment'))}</p>
                {files.length > 0 && (
                  <div className="bot-channel-board-files">
                    {files.slice(0, 2).map((f) => (
                      <span key={f.path} className="bot-channel-board-file-chip">
                        <Icon name="file" />
                        <span>{f.name}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
            {photos.length > 1 && (
              <span className="channel-post-album" aria-label={uiText('{0} photos', [photos.length])}>
                <Icon name="files" />
                {photos.length}
              </span>
            )}
            {hasVisualCover && files.length > (docThumb ? 1 : 0) && (
              <span className="bot-channel-cover-file-badge" title={files.map((f) => f.name).join(', ')}>
                <Icon name="file" />
                {files.length}
              </span>
            )}
            {saved && (
              <span className="channel-post-saved" title={uiText('Saved')} aria-label={uiText('Saved')}>
                <Icon name="bookmark" />
              </span>
            )}
          </div>
          {hasVisualCover && displayHeading && (
            <div className="channel-post-details">
              <h3>{displayHeading}</h3>
            </div>
          )}
        </button>
        <button
          type="button"
          className="channel-post-author"
          aria-label={uiText('Filter posts by {0}', [authorName])}
          onClick={() => {
            if (authorId && group.members.some((m) => m.id === authorId)) onFilterAuthor(authorId)
          }}
        >
          <span className="channel-author-avatar bot-channel-board-avatar">
            <MessageAuthorAvatar
              author={message.author}
              authorName={authorName}
              authorAvatar={message.authorAvatar}
              authorColor={message.authorColor}
              fallbackEmployee={fallback}
            />
          </span>
          <span>{authorName}</span>
          <time
            className="bot-channel-board-time"
            dateTime={date.toISOString()}
            title={formatMessageDateTime(message.createdAt, true)}
          >
            {date.toDateString() === new Date().toDateString() ? formatMessageClock(message.createdAt) : formatShortMonthDay(date)}
          </time>
        </button>
        <span className="reply-seen-marker" data-group-read={message.id} aria-hidden="true" />
      </div>
    </article>
  )
})

const BOARD_GRID_VIRTUALIZE_THRESHOLD = 48
const BOARD_CARD_MIN_WIDTH = 208
const BOARD_COLUMN_GAP = 18

export const BotChannelBoardGrid = memo(function BotChannelBoardGrid({
  messages, group, store: _deprecatedStore, conversation, savedIds, columns, scrollRef, onOpen, onFilterAuthor,
}: {
  messages: readonly ChatMessage[]; group: ChatGroupView; /** @deprecated */ store?: Store
  conversation: string; savedIds: Set<string>; columns: number | null; scrollRef?: RefObject<HTMLDivElement | null>
  onOpen: (message: ChatMessage) => void; onFilterAuthor: (employeeId: string) => void
}) {
  const shown = useMemo(
    () => [...messages].sort((a, b) => b.createdAt - a.createdAt || b.sequence - a.sequence),
    [messages],
  )
  const grid = useRef<HTMLDivElement>(null)
  const spanCache = useRef(new WeakMap<HTMLElement, number>())
  const observerRef = useRef<ResizeObserver | null>(null)
  const observedCardsRef = useRef<Set<HTMLElement>>(new Set())
  const [measuredCols, setMeasuredCols] = useState(columns ?? 3)
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(() => scrollRef?.current ?? null)

  useLayoutEffect(() => {
    const next = scrollRef?.current ?? null
    if (next !== scrollEl) setScrollEl(next)
  }, [scrollEl, scrollRef, shown.length])

  useLayoutEffect(() => {
    const el = grid.current
    if (!el) return
    const syncCols = () => {
      if (columns && columns > 0) {
        setMeasuredCols(columns)
        return
      }
      const tpl = typeof getComputedStyle === 'function' ? getComputedStyle(el).gridTemplateColumns.trim() : ''
      const tracks = tpl && tpl !== 'none' ? tpl.split(/\s+/).filter(Boolean) : []
      if (tracks.length > 0 && tracks.every((t) => t.endsWith('px'))) {
        setMeasuredCols((prev) => (prev === tracks.length ? prev : tracks.length))
        return
      }
      const w = el.clientWidth
      if (w > 0) {
        const next = Math.max(1, Math.floor((w + BOARD_COLUMN_GAP) / (BOARD_CARD_MIN_WIDTH + BOARD_COLUMN_GAP)))
        setMeasuredCols((prev) => (prev === next ? prev : next))
      }
    }
    syncCols()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncCols)
    ro.observe(el)
    return () => ro.disconnect()
  }, [columns])

  const effectiveCols = Math.max(1, columns ?? measuredCols)
  const shouldVirtualize = shown.length > BOARD_GRID_VIRTUALIZE_THRESHOLD
  const rowCount = shouldVirtualize ? Math.ceil(shown.length / effectiveCols) : 0

  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollEl ?? scrollRef?.current ?? null,
    getItemKey: (rowIdx) => `${effectiveCols}:${shown[rowIdx * effectiveCols]?.id ?? rowIdx}`,
    estimateSize: () => 280,
    overscan: 4,
    enabled: shouldVirtualize,
  })
  const virtualizerRef = useRef(rowVirtualizer)
  virtualizerRef.current = rowVirtualizer

  useEffect(() => {
    if (shouldVirtualize) virtualizerRef.current.measure()
  }, [effectiveCols, shouldVirtualize])

  const virtualRows = shouldVirtualize ? rowVirtualizer.getVirtualItems() : []
  const totalSize = shouldVirtualize ? rowVirtualizer.getTotalSize() : 0

  const { renderedRows, topSpacerPx, bottomSpacerPx } = useMemo(() => {
    if (!shouldVirtualize) return { renderedRows: [] as number[], topSpacerPx: 0, bottomSpacerPx: 0 }
    if (virtualRows.length === 0) {
      const capRows = Math.min(rowCount, 12)
      return {
        renderedRows: Array.from({ length: capRows }, (_, idx) => idx),
        topSpacerPx: 0,
        bottomSpacerPx: Math.max(0, (rowCount - capRows) * 280),
      }
    }
    const first = virtualRows[0]
    const last = virtualRows[virtualRows.length - 1]
    return {
      renderedRows: virtualRows.map((vr) => vr.index),
      topSpacerPx: Math.max(0, first.start),
      bottomSpacerPx: Math.max(0, totalSize - last.end),
    }
  }, [rowCount, shouldVirtualize, totalSize, virtualRows])

  useLayoutEffect(() => {
    if (shouldVirtualize) return
    const cache = spanCache.current
    const observed = observedCardsRef.current
    const pendingSpans = new Map<HTMLElement, number>()
    let rafId = 0
    const flush = () => {
      rafId = 0
      for (const [card, span] of pendingSpans) {
        if (!card.isConnected) continue
        const row = card.parentElement
        if (!row || cache.get(card) === span) continue
        cache.set(card, span)
        row.style.gridRowEnd = 'span ' + span
      }
      pendingSpans.clear()
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const card = entry.target as HTMLElement
        const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
        const span = Math.ceil(height + 16)
        if (cache.get(card) !== span) pendingSpans.set(card, span)
      }
      if (pendingSpans.size > 0 && rafId === 0) rafId = requestAnimationFrame(flush)
    })
    observerRef.current = observer
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId)
      pendingSpans.clear()
      observer.disconnect()
      observed.clear()
      observerRef.current = null
    }
  }, [shouldVirtualize])

  const prevColumnsRef = useRef<number | null>(columns)
  useLayoutEffect(() => {
    if (shouldVirtualize) return
    const root = grid.current
    const observer = observerRef.current
    if (!root || !observer) return
    const columnsChanged = prevColumnsRef.current !== columns
    prevColumnsRef.current = columns
    const cache = spanCache.current
    const observed = observedCardsRef.current
    for (const prev of observed) {
      if (!prev.isConnected) {
        observer.unobserve(prev)
        observed.delete(prev)
      }
    }
    const measureTargets: HTMLElement[] = []
    for (const card of root.querySelectorAll<HTMLElement>('.channel-post-content')) {
      if (!observed.has(card)) {
        observed.add(card)
        observer.observe(card)
        if (!cache.has(card)) measureTargets.push(card)
      } else if (columnsChanged) {
        measureTargets.push(card)
      }
    }
    if (!measureTargets.length) return
    const updates: { row: HTMLElement; card: HTMLElement; span: number }[] = []
    for (const card of measureTargets) {
      const row = card.parentElement
      if (!row) continue
      updates.push({ row, card, span: Math.ceil(card.offsetHeight + 16) })
    }
    for (const { row, card, span } of updates) {
      cache.set(card, span)
      row.style.gridRowEnd = 'span ' + span
    }
  }, [shown, columns, shouldVirtualize])

  const renderCard = (message: ChatMessage) => (
    <BotChannelPostCard key={message.id} message={message} group={group} conversation={conversation} saved={savedIds.has(message.id)} onOpen={onOpen} onFilterAuthor={onFilterAuthor} />
  )

  return (
    <div className="channel-post-browser">
      <div
        ref={grid}
        className="channel-post-grid"
        data-virtualized={shouldVirtualize ? 'true' : undefined}
        data-custom-columns={columns ? String(columns) : undefined}
        style={{ ...(columns ? { '--board-columns': String(columns) } : {}), ...(shouldVirtualize ? { gridAutoRows: 'auto' } : {}) } as CSSProperties}
        role="list"
        aria-label={uiText('Board')}
      >
        {shouldVirtualize ? (
          <>
            {topSpacerPx > 0 && <div style={{ gridColumn: '1 / -1', height: topSpacerPx, pointerEvents: 'none' }} aria-hidden="true" />}
            {renderedRows.map((rowIdx) => {
              const rowCards = shown.slice(rowIdx * effectiveCols, (rowIdx + 1) * effectiveCols)
              return (
                <div
                  key={`${effectiveCols}:${rowCards[0]?.id ?? rowIdx}`}
                  ref={rowVirtualizer.measureElement}
                  data-index={rowIdx}
                  data-board-virtual-row={rowIdx}
                  role="presentation"
                  style={{ gridColumn: '1 / -1', display: 'grid', gridTemplateColumns: `repeat(${effectiveCols}, minmax(0, 1fr))`, columnGap: 'inherit', alignItems: 'start' }}
                >
                  {rowCards.map(renderCard)}
                </div>
              )
            })}
            {bottomSpacerPx > 0 && <div style={{ gridColumn: '1 / -1', height: bottomSpacerPx, pointerEvents: 'none' }} aria-hidden="true" />}
          </>
        ) : (
          shown.map(renderCard)
        )}
      </div>
    </div>
  )
})
