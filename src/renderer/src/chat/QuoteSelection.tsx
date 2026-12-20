import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { quoteText, type MessageQuote } from '../../../shared/message-quotes'
import { interfaceLanguage, useI18n } from '../i18n'
import { emitAmbientFeedback } from './ambientFeedback'
import { askBotWithContext } from './askBotWithContext'
import {
  computeToolbarPlacement,
  fallbackChannelQuote,
  hasBlockingOverlayForQuote,
  invalidateZoomCache,
  observeOverlayPortals,
  readContainerInsets,
  readZoomMetrics,
  type SelectionState,
} from './quoteSelectionPlacement'
import { QuoteSelectionToolbar } from './QuoteSelectionToolbar'
import { selectedQuote } from './quoteTextRange'
import { isPresentationMismatch, isSurfaceNodeActive } from './useMessageSurfaceVisible'
import { resolveScopedPortalContainer, resolveScopedRoot, useHostRootElement, usePortalContainer } from '../runtime/hostContext'

export type QuoteSelectionMessage = {
  id: string
  source: string | string[]
  authorName?: string
  channelId?: string
  url?: string
  title?: string
}

export type QuoteSelectionProps = {
  container: RefObject<HTMLDivElement | null>
  messages: QuoteSelectionMessage[]
  onQuote?: (id: string, quote: MessageQuote) => void
  onAskBot?: (id: string, quote: MessageQuote) => void | Promise<unknown>
  conversation?: string
  sourceTitle?: string
  defaultAuthorName?: string
  identity?: string
  enabled?: boolean
}

export function QuoteSelection({
  container,
  messages,
  onQuote,
  onAskBot,
  conversation,
  sourceTitle,
  defaultAuthorName,
  identity,
  enabled = true,
}: QuoteSelectionProps) {
  useI18n()
  const portalTarget = usePortalContainer()
  const hostRoot = useHostRootElement()
  const isZh = interfaceLanguage() === 'zh-CN'
  const messageMap = useMemo(() => {
    const map = new Map<string, QuoteSelectionMessage>()
    for (const m of messages) map.set(m.id, m)
    return map
  }, [messages])
  const messageMapRef = useRef(messageMap)
  const quoteCb = useRef(onQuote)
  const askBotCb = useRef(onAskBot)
  messageMapRef.current = messageMap
  quoteCb.current = onQuote
  askBotCb.current = onAskBot

  const cache = useRef<{ source: string; text: string } | null>(null)
  const insetCacheRef = useRef<{ el: HTMLElement | null; top: number; bottom: number; valid: boolean }>({
    el: null,
    top: 0,
    bottom: 0,
    valid: false,
  })
  const [value, setValue] = useState<SelectionState | null>(null)
  const [busyAction, setBusyAction] = useState<'ask' | null>(null)
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(() => container.current)
  const activeRef = useRef(false)
  const selectionEpochRef = useRef(0)
  const prevSnapRef = useRef<{ id: string; text: string; offset: number } | null>(null)
  const prevIdentityRef = useRef(identity)
  const prevRootRef = useRef<HTMLDivElement | null>(null)
  activeRef.current = !!value

  useEffect(
    () => () => {
      selectionEpochRef.current += 1
    },
    [],
  )

  useEffect(() => {
    if (rootEl !== container.current) {
      setRootEl(container.current)
    }
  })

  useEffect(() => {
    const root = rootEl ?? container.current
    const identityChanged = prevIdentityRef.current !== identity
    const rootReplaced = prevRootRef.current !== null && prevRootRef.current !== root
    prevIdentityRef.current = identity
    prevRootRef.current = root

    if (!enabled || identityChanged || rootReplaced) {
      selectionEpochRef.current += 1
      prevSnapRef.current = null
      activeRef.current = false
      setValue(null)
      setBusyAction(null)
      cache.current = null
    }
    if (!enabled) return
    let frame = 0
    let selecting = false
    const clear = () => {
      if (activeRef.current || prevSnapRef.current !== null) {
        selectionEpochRef.current += 1
        prevSnapRef.current = null
      }
      activeRef.current = false
      setValue(null)
      setBusyAction(null)
    }
    const read = () => {
      frame = 0
      if (selecting) {
        clear()
        return
      }
      const el = container.current
      if (!el || !isSurfaceNodeActive(el) || hasBlockingOverlayForQuote(el)) {
        clear()
        return
      }
      if (document.activeElement?.closest('.message-quote-selection')) return
      const selection = getSelection()
      if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
        clear()
        return
      }
      const range = selection.getRangeAt(0)
      const start =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement
      const end =
        range.endContainer.nodeType === Node.ELEMENT_NODE
          ? (range.endContainer as Element)
          : range.endContainer.parentElement
      const row = start?.closest<HTMLElement>('[data-chat-item]')
      if (!row || !el.contains(row) || row !== end?.closest('[data-chat-item]') || row.dataset.selecting === 'true') {
        clear()
        return
      }
      const chatItemId = row.dataset.chatItem
      const message = chatItemId ? messageMapRef.current.get(chatItemId) : undefined
      if (!message) {
        clear()
        return
      }
      const serialized = JSON.stringify(message.source)
      if (cache.current?.source !== serialized) {
        cache.current = { source: serialized, text: quoteText(message.source) }
      }
      const hasQuoteSurface = Boolean(row.querySelector('[data-quote-text]'))
      const quote = hasQuoteSurface
        ? (selectedQuote(row, message.source, range, cache.current.text) ??
          fallbackChannelQuote(row, range, cache.current.text))
        : fallbackChannelQuote(row, range, cache.current.text)
      if (!quote) {
        clear()
        return
      }
      const rect = range.getBoundingClientRect()
      const bounds = el.getBoundingClientRect()
      if ((rect.width === 0 && rect.height === 0) || bounds.height === 0 || bounds.width === 0 || el.closest('[hidden]')) {
        clear()
        return
      }

      const scopeRoot = hostRoot ?? resolveScopedRoot(el)
      if (scopeRoot.dataset.hostVisible === 'false') {
        clear()
        return
      }
      const { cssZoom, visualW, visualH } = readZoomMetrics(el)
      const isEmbedded = scopeRoot.dataset.hostMode === 'embedded'
      const activePortal = portalTarget ?? resolveScopedPortalContainer(el)
      const portalRect = isEmbedded && activePortal !== document.body ? activePortal.getBoundingClientRect() : null
      const offsetX = portalRect ? portalRect.left : 0
      const offsetY = portalRect ? portalRect.top : 0

      const localRectLeft = rect.left - offsetX
      const localRectTop = rect.top - offsetY
      const localRectBottom = rect.bottom - offsetY
      const localBoundsTop = bounds.top - offsetY
      const localBoundsBottom = bounds.bottom - offsetY

      const insets = readContainerInsets(el, insetCacheRef.current)
      const topInsetVisual = insets.top * cssZoom
      const bottomInsetVisual = insets.bottom * cssZoom

      const rawSafeTop = Math.max(8, localBoundsTop + topInsetVisual)
      const rawSafeBottom = Math.min(visualH - 8, localBoundsBottom - bottomInsetVisual)
      const visualSafeTop = rawSafeBottom > rawSafeTop + 24 ? rawSafeTop : Math.max(8, localBoundsTop)
      const visualSafeBottom = rawSafeBottom > rawSafeTop + 24 ? rawSafeBottom : Math.min(visualH - 8, localBoundsBottom)

      if (localRectBottom <= visualSafeTop || localRectTop >= visualSafeBottom) {
        clear()
        return
      }

      const maxAllowedVisualW = Math.max(80, visualW - 16)
      const estVisualW = Math.min(maxAllowedVisualW, (isZh ? 304 : 352) * cssZoom)
      const estVisualH = 40 * cssZoom
      const visualCenterX = localRectLeft + rect.width / 2

      const placed = computeToolbarPlacement({
        visualCenterX,
        visualRectTop: localRectTop,
        visualRectBottom: localRectBottom,
        visualSafeTop,
        visualSafeBottom,
        visualToolbarW: estVisualW,
        visualToolbarH: estVisualH,
        cssZoom,
        visualW,
        visualH,
      })

      const prevSnap = prevSnapRef.current
      if (
        !prevSnap ||
        prevSnap.id !== message.id ||
        prevSnap.text !== quote.text ||
        prevSnap.offset !== quote.offset
      ) {
        selectionEpochRef.current += 1
        prevSnapRef.current = { id: message.id, text: quote.text, offset: quote.offset }
        setBusyAction(null)
      }

      activeRef.current = true
      setValue({
        id: message.id,
        quote,
        visualCenterX,
        x: placed.left,
        y: placed.top,
        above: placed.above,
        visualRectTop: localRectTop,
        visualRectBottom: localRectBottom,
        visualSafeTop,
        visualSafeBottom,
      })
    }
    const runRead = () => {
      frame = 0
      read()
    }
    const update = () => {
      const sel = getSelection()
      if (!sel || sel.isCollapsed || sel.rangeCount !== 1) {
        if (frame) {
          cancelAnimationFrame(frame)
          frame = 0
        }
        if (activeRef.current) clear()
        return
      }
      const el = container.current
      if (!el || !isSurfaceNodeActive(el) || hasBlockingOverlayForQuote(el)) {
        if (frame) {
          cancelAnimationFrame(frame)
          frame = 0
        }
        if (activeRef.current) clear()
        return
      }
      if (frame) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(runRead)
    }
    const onScroll = () => {
      const sel = getSelection()
      if (!sel || sel.isCollapsed || sel.rangeCount !== 1) {
        if (frame) {
          cancelAnimationFrame(frame)
          frame = 0
        }
        if (activeRef.current) clear()
        return
      }
      if (frame) return
      const el = container.current
      if (!el || !isSurfaceNodeActive(el) || hasBlockingOverlayForQuote(el)) {
        if (activeRef.current) clear()
        return
      }
      frame = requestAnimationFrame(runRead)
    }
    const start = (event: PointerEvent) => {
      if (
        event.button === 0 &&
        event.target instanceof Element &&
        event.target.closest('.markdown, .channel-news-body, [data-quote-text]') &&
        !event.target.closest('button, a, [data-quote-ignore]')
      ) {
        selecting = true
        if (activeRef.current) clear()
      }
    }
    const end = () => {
      if (selecting) {
        selecting = false
        update()
      }
    }
    const onWindowBlur = () => {
      if (selecting) {
        selecting = false
        update()
      }
    }
    const key = (event: KeyboardEvent) => {
      const el = container.current
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        !isSurfaceNodeActive(el) ||
        hasBlockingOverlayForQuote(el)
      ) {
        return
      }
      if (
        event.key === 'Escape' &&
        (document.activeElement?.closest('.message-quote-selection') ||
          (!getSelection()?.isCollapsed && el?.contains(getSelection()?.anchorNode ?? null)))
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        selectionEpochRef.current += 1
        prevSnapRef.current = null
        getSelection()?.removeAllRanges()
        clear()
        el?.focus({ preventScroll: true })
      }
    }
    const context = () => {
      cancelAnimationFrame(frame)
      frame = 0
      if (activeRef.current) clear()
    }
    const onOverlayOpen = () => {
      cancelAnimationFrame(frame)
      frame = 0
      selecting = false
      if (activeRef.current) clear()
    }
    document.addEventListener('selectionchange', update, { passive: true })
    root?.addEventListener('scroll', onScroll, { passive: true })
    root?.addEventListener('contextmenu', context, true)
    root?.addEventListener('pointerdown', start, { passive: true })
    document.addEventListener('pointerup', end, { passive: true })
    document.addEventListener('pointercancel', end, { passive: true })
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener('resize', update, { passive: true })
    window.addEventListener('shell:overlay-open', onOverlayOpen)
    window.addEventListener('keydown', key, true)
    if (!getSelection()?.isCollapsed) update()

    const scopeRoot = hostRoot ?? resolveScopedRoot(root)
    const visibilityObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            const el = container.current
            const currentScope = hostRoot ?? resolveScopedRoot(el)
            if (
              !el ||
              !el.isConnected ||
              currentScope.dataset.hostVisible === 'false' ||
              el.closest('[hidden]') ||
              el.closest('[inert], [data-view-frozen="true"], [data-host-visible="false"]') ||
              isPresentationMismatch(el)
            ) {
              cancelAnimationFrame(frame)
              frame = 0
              selecting = false
              clear()
            } else if (activeRef.current) {
              update()
            }
          })
        : null
    if (visibilityObserver) {
      visibilityObserver.observe(scopeRoot, {
        attributes: true,
        attributeFilter: ['data-presentation', 'data-host-visible', 'style'],
      })
      let cursor: HTMLElement | null = root
      while (cursor && cursor !== scopeRoot && cursor !== document.body && cursor !== document.documentElement) {
        visibilityObserver.observe(cursor, {
          attributes: true,
          attributeFilter: ['hidden', 'inert', 'data-view-frozen', 'style'],
        })
        cursor = cursor.parentElement
      }
    }
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' && root
        ? new ResizeObserver(() => {
            insetCacheRef.current.valid = false
            invalidateZoomCache()
            if (activeRef.current) update()
          })
        : null
    if (resizeObserver && root) {
      resizeObserver.observe(root)
      if (scopeRoot !== root && scopeRoot !== document.documentElement) {
        resizeObserver.observe(scopeRoot)
      }
    }

    return () => {
      cancelAnimationFrame(frame)
      visibilityObserver?.disconnect()
      resizeObserver?.disconnect()
      document.removeEventListener('selectionchange', update)
      root?.removeEventListener('scroll', onScroll)
      root?.removeEventListener('contextmenu', context, true)
      root?.removeEventListener('pointerdown', start)
      document.removeEventListener('pointerup', end)
      document.removeEventListener('pointercancel', end)
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener('resize', update)
      window.removeEventListener('shell:overlay-open', onOverlayOpen)
      window.removeEventListener('keydown', key, true)
    }
  }, [container, rootEl, identity, enabled, isZh, hostRoot, portalTarget, hasValueRef(value)])

  const hasValue = Boolean(value)
  useEffect(() => {
    if (!hasValue) return
    const checkBlocking = () => {
      if (hasBlockingOverlayForQuote(container.current)) {
        selectionEpochRef.current += 1
        prevSnapRef.current = null
        activeRef.current = false
        setValue(null)
        setBusyAction(null)
      }
    }
    checkBlocking()
    window.addEventListener('shell:overlay-open', checkBlocking)
    const stopOverlayObserver = observeOverlayPortals(checkBlocking, container.current ?? hostRoot)
    return () => {
      window.removeEventListener('shell:overlay-open', checkBlocking)
      stopOverlayObserver()
    }
  }, [hasValue, container, hostRoot])

  if (!value || hasBlockingOverlayForQuote(container.current)) return null

  const dismissSelection = () => {
    selectionEpochRef.current += 1
    prevSnapRef.current = null
    const sel = getSelection()
    if (sel && !sel.isCollapsed && container.current?.contains(sel.anchorNode)) {
      sel.removeAllRanges()
    }
    activeRef.current = false
    setValue(null)
    setBusyAction(null)
  }

  const resolveContext = (id: string) => {
    const matched = messageMapRef.current.get(id)
    const resolvedSourceTitle = sourceTitle?.trim() || (isZh ? '对话摘录' : 'Conversation')
    const resolvedAuthor =
      matched?.authorName?.trim() ||
      defaultAuthorName?.trim() ||
      sourceTitle?.trim() ||
      (isZh ? '对话成员' : 'Participant')
    const resolvedChannelId =
      matched?.channelId ||
      (conversation?.startsWith('channel:') ? conversation.slice('channel:'.length) : undefined)
    return { matched, resolvedSourceTitle, resolvedAuthor, resolvedChannelId }
  }

  const handleQuote = () => {
    const snap = value
    dismissSelection()
    quoteCb.current?.(snap.id, snap.quote)
  }

  const handleAskBot = async () => {
    if (busyAction) return
    const snap = value
    const myEpoch = selectionEpochRef.current
    setBusyAction('ask')
    try {
      if (askBotCb.current) {
        await askBotCb.current(snap.id, snap.quote)
      } else {
        const { matched, resolvedSourceTitle, resolvedChannelId } = resolveContext(snap.id)
        const sourceConv = conversation || (resolvedChannelId ? `channel:${resolvedChannelId}` : undefined)
        await askBotWithContext({
          title: matched?.title || resolvedSourceTitle,
          text: snap.quote.text,
          url: matched?.url,
          ...(sourceConv
            ? {
                sourceRef: {
                  kind: 'chat',
                  conversation: sourceConv,
                  messageId: snap.id,
                  ...(resolvedChannelId ? { channelId: resolvedChannelId } : {}),
                  quote: snap.quote.text,
                  quoteOffset: snap.quote.offset,
                  title: matched?.title || resolvedSourceTitle,
                },
              }
            : {}),
        })
      }
      if (myEpoch === selectionEpochRef.current) dismissSelection()
    } catch (error) {
      if (myEpoch === selectionEpochRef.current) setBusyAction(null)
      emitAmbientFeedback({
        source: 'error',
        tone: 'error',
        icon: 'warning',
        label: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const hasQuote = Boolean(onQuote)
  return createPortal(
    <QuoteSelectionToolbar
      state={value}
      hasQuote={hasQuote}
      showAskBot={!hasQuote}
      busyAction={busyAction}
      onQuote={handleQuote}
      onAskBot={() => void handleAskBot()}
    />,
    portalTarget,
  )
}

function hasValueRef(_v: unknown): number {
  return 0
}
