import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import type { ChatMessage } from '../../../../shared/chat-groups'
import type { MessageQuote } from '../../../../shared/message-quotes'
import { useChatTargetJump } from '../../chat/Chat'
import type { MessageViewportHandle } from '../../chat/MessageViewport'
import { highlightQuote } from '../../chat/quoteTextRange'
import { isSurfaceNodeActive } from '../../chat/useMessageSurfaceVisible'
import type { ChannelFeedView } from '../channel-post-model'
import { useMessengerActions, useMessengerUI } from '../useMessenger'
import { BOT_CHANNEL_VIRTUALIZE_THRESHOLD } from './BotChannelFeedStage'

export function useBotChannelScroll({
  conversation,
  view,
  viewRef,
  loading,
  older,
  savedOnly,
  savedIds,
  query,
  visibleMessages,
  newestFirstMessages,
  selectedMembers,
  loadedHistoryRef,
  beforeRef,
  following,
  positioned,
  jumping,
  viewSurfaceVisible,
  sectionRef,
  headerRef,
  feedRef,
  viewportRef,
  postsViewportRef,
  bottomJumpCancelRef,
  cancelBottomJump,
  readingMemory,
  loadOlder,
  acknowledgeLatest,
  chooseMembers,
  changeView,
  setDetailMessageId,
  setSavedOnly,
  setInput,
  setQuery,
  setAway,
}: {
  conversation: string
  view: ChannelFeedView
  viewRef: RefObject<ChannelFeedView>
  loading: boolean
  older: boolean
  savedOnly: boolean
  savedIds: Set<string>
  query: string
  visibleMessages: ChatMessage[]
  newestFirstMessages: ChatMessage[]
  selectedMembers: string[]
  loadedHistoryRef: RefObject<ChatMessage[]>
  beforeRef: RefObject<number | null>
  following: RefObject<boolean>
  positioned: RefObject<boolean>
  jumping: RefObject<boolean>
  viewSurfaceVisible: boolean
  sectionRef: RefObject<HTMLElement | null>
  headerRef: RefObject<HTMLDivElement | null>
  feedRef: RefObject<HTMLDivElement | null>
  viewportRef: RefObject<MessageViewportHandle | null>
  postsViewportRef: RefObject<MessageViewportHandle | null>
  bottomJumpCancelRef: RefObject<(() => void) | null>
  cancelBottomJump: () => void
  readingMemory: { cancelRestore: () => void; remember: () => void }
  loadOlder: () => Promise<void>
  acknowledgeLatest: (passive?: boolean) => Promise<void>
  chooseMembers: (ids: string[], previous?: string[]) => void
  changeView: (next: ChannelFeedView) => void
  setDetailMessageId: (id: string | null) => void
  setSavedOnly: (val: boolean) => void
  setInput: (val: string) => void
  setQuery: (val: string) => void
  setAway: (away: boolean) => void
}) {
  const messengerActions = useMessengerActions()!
  const messengerUI = useMessengerUI()!

  const jumpHighlightCleanupRef = useRef<(() => void) | null>(null)
  const olderLoadingRef = useRef(false)
  olderLoadingRef.current = older || loading

  const clearJumpHighlight = useCallback(() => {
    jumpHighlightCleanupRef.current?.()
    jumpHighlightCleanupRef.current = null
  }, [])

  const syncAway = useCallback(() => {
    const el = feedRef.current
    if (!el) {
      setAway(false)
      return
    }
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    const gap = maxScroll - el.scrollTop
    if (viewRef.current === 'conversation' && positioned.current && !jumping.current) {
      following.current = gap < 5
    }
    setAway(gap > 80)
  }, [feedRef, viewRef, positioned, jumping, following, setAway])

  const latest = useCallback(() => {
    following.current = true
    setAway(false)
    const el = feedRef.current
    if (!el) return
    if (viewportRef.current?.managed) {
      viewportRef.current.scrollToEnd()
      requestAnimationFrame(() => {
        if (following.current && feedRef.current && viewRef.current === 'conversation') {
          viewportRef.current?.scrollToEnd()
          feedRef.current.scrollTop = feedRef.current.scrollHeight
        }
      })
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: 'instant' })
    }
  }, [feedRef, viewportRef, following, viewRef, setAway])

  const applyJumpHighlight = useCallback((node: HTMLElement, body: string, quote?: MessageQuote) => {
    jumpHighlightCleanupRef.current?.()
    node.dataset.messageJump = 'true'
    node.dataset.replyHighlight = 'true'
    const stopQuote = quote && node.querySelector('[data-quote-text]') ? highlightQuote(node, body, quote) : () => {}
    const timer = setTimeout(() => {
      if (node.isConnected) {
        delete node.dataset.messageJump
        delete node.dataset.replyHighlight
      }
      stopQuote()
      if (jumpHighlightCleanupRef.current === cleanup) jumpHighlightCleanupRef.current = null
    }, 2400)
    const cleanup = () => {
      clearTimeout(timer)
      stopQuote()
      if (node.isConnected) {
        delete node.dataset.messageJump
        delete node.dataset.replyHighlight
      }
    }
    jumpHighlightCleanupRef.current = cleanup
  }, [])

  const scrollFeedNodeToCenter = useCallback(
    (node: HTMLElement) => {
      const area = feedRef.current
      if (!area || !node.isConnected) return
      const areaRect = area.getBoundingClientRect()
      const nodeRect = node.getBoundingClientRect()
      const scale = area.offsetHeight ? areaRect.height / area.offsetHeight : 1
      const headerOverlap = headerRef.current
        ? Math.max(0, headerRef.current.getBoundingClientRect().bottom - areaRect.top)
        : 0
      const visibleHeight = Math.max(80, areaRect.height - headerOverlap)
      const targetTop = areaRect.top + headerOverlap + Math.max(16, (visibleHeight - nodeRect.height) / 2)
      const delta = (nodeRect.top - targetTop) / scale
      const maxScroll = Math.max(0, area.scrollHeight - area.clientHeight)
      area.scrollTop = Math.min(maxScroll, Math.max(0, area.scrollTop + delta))
    },
    [feedRef, headerRef],
  )

  const locateInCurrentView = useCallback(
    async (messageId: string, quote?: MessageQuote) => {
      setDetailMessageId(null)
      readingMemory.cancelRestore()
      const waitFrames = (count = 2) =>
        new Promise<void>((resolve) => {
          const step = (left: number) => {
            if (left <= 0) resolve()
            else requestAnimationFrame(() => step(left - 1))
          }
          step(count)
        })

      let pagesLoaded = 0
      while (!loadedHistoryRef.current.some((m) => m.id === messageId) && beforeRef.current && pagesLoaded < 6) {
        const prevCount = loadedHistoryRef.current.length
        pagesLoaded++
        await loadOlder()
        await waitFrames(1)
        if (loadedHistoryRef.current.length <= prevCount) break
      }

      const targetMsg = loadedHistoryRef.current.find((m) => m.id === messageId)
      let filterCleared = false
      if (savedOnly && !savedIds.has(messageId)) {
        setSavedOnly(false)
        filterCleared = true
      }
      if (query && !visibleMessages.some((m) => m.id === messageId)) {
        setInput('')
        setQuery('')
        filterCleared = true
      }
      if (
        selectedMembers.length > 0 &&
        targetMsg &&
        !(targetMsg.author.kind === 'agent' && selectedMembers.includes(targetMsg.author.employeeId))
      ) {
        chooseMembers([])
        filterCleared = true
      }

      following.current = false
      jumping.current = true
      try {
        await waitFrames(filterCleared ? 3 : 2)
        const activeView = viewRef.current
        let node: HTMLElement | null = null
        if (activeView === 'board') {
          node = feedRef.current?.querySelector<HTMLElement>(`[data-news-id="${CSS.escape(messageId)}"]`) ?? null
          if (node) {
            scrollFeedNodeToCenter(node)
            await waitFrames(2)
            if (node.isConnected) scrollFeedNodeToCenter(node)
          }
        } else if (activeView === 'posts') {
          const virtualized = Boolean(
            postsViewportRef.current?.managed && newestFirstMessages.length > BOT_CHANNEL_VIRTUALIZE_THRESHOLD,
          )
          node = virtualized
            ? await postsViewportRef.current!.scrollToMessage(messageId, { block: 'center' })
            : (feedRef.current?.querySelector<HTMLElement>(`[data-chat-item="${CSS.escape(messageId)}"]`) ?? null)
          if (node) scrollFeedNodeToCenter(node)
        } else {
          const virtualized = Boolean(
            viewportRef.current?.managed && visibleMessages.length > BOT_CHANNEL_VIRTUALIZE_THRESHOLD,
          )
          node = virtualized
            ? await viewportRef.current!.scrollToMessage(messageId, { block: 'center' })
            : (feedRef.current?.querySelector<HTMLElement>(`[data-chat-item="${CSS.escape(messageId)}"]`) ?? null)
          if (node) scrollFeedNodeToCenter(node)
          positioned.current = true
        }

        if (node && node.isConnected) {
          applyJumpHighlight(node, targetMsg?.text ?? '', quote)
          if (feedRef.current) {
            const gap =
              Math.max(0, feedRef.current.scrollHeight - feedRef.current.clientHeight) - feedRef.current.scrollTop
            setAway(gap > 80)
          }
          readingMemory.remember()
        }
      } finally {
        jumping.current = false
      }
    },
    [
      readingMemory,
      loadedHistoryRef,
      beforeRef,
      loadOlder,
      savedOnly,
      savedIds,
      query,
      visibleMessages,
      newestFirstMessages.length,
      selectedMembers,
      chooseMembers,
      following,
      jumping,
      positioned,
      viewRef,
      feedRef,
      postsViewportRef,
      viewportRef,
      scrollFeedNodeToCenter,
      applyJumpHighlight,
      setDetailMessageId,
      setSavedOnly,
      setInput,
      setQuery,
      setAway,
    ],
  )

  const locateInStream = useCallback(
    async (messageId: string, quote?: MessageQuote) => {
      setDetailMessageId(null)
      setInput('')
      setQuery('')
      setSavedOnly(false)
      if (selectedMembers.length) chooseMembers([])
      if (viewRef.current !== 'conversation') changeView('conversation')
      await locateInCurrentView(messageId, quote)
    },
    [selectedMembers.length, chooseMembers, viewRef, changeView, locateInCurrentView, setDetailMessageId, setInput, setQuery, setSavedOnly],
  )

  useChatTargetJump(conversation, feedRef)
  useLayoutEffect(() => {
    if (!viewSurfaceVisible || loading) return
    const target = messengerUI.jump
    if (target?.conversation !== conversation) return
    if (!isSurfaceNodeActive(sectionRef.current)) return
    let cancelled = false
    void locateInCurrentView(target.id, target.quote).then(() => {
      if (!cancelled) messengerActions.setJump((prev) => (prev === target ? null : prev))
    })
    return () => {
      cancelled = true
    }
  }, [messengerUI.jump, conversation, viewSurfaceVisible, loading, locateInCurrentView, messengerActions, sectionRef])

  const jumpToBottom = useCallback(() => {
    if (view === 'conversation') {
      latest()
      void acknowledgeLatest(true).catch(() => {})
      return
    }
    const el = feedRef.current
    if (!el) return
    cancelBottomJump()
    const needsSettle =
      view === 'posts' &&
      ((postsViewportRef.current?.managed && newestFirstMessages.length > BOT_CHANNEL_VIRTUALIZE_THRESHOLD) ||
        olderLoadingRef.current)
    if (needsSettle) {
      let raf = 0
      let stopped = false
      let stable = 0
      let lastHeight = -1
      const started = performance.now()
      const stop = () => {
        if (stopped) return
        stopped = true
        if (raf) cancelAnimationFrame(raf)
        if (bottomJumpCancelRef.current === stop) bottomJumpCancelRef.current = null
      }
      bottomJumpCancelRef.current = stop
      const step = () => {
        raf = 0
        if (stopped || !feedRef.current || viewRef.current !== 'posts') {
          stop()
          return
        }
        const area = feedRef.current
        if (postsViewportRef.current?.managed) postsViewportRef.current.scrollToEnd()
        area.scrollTop = area.scrollHeight
        const maxScroll = Math.max(0, area.scrollHeight - area.clientHeight)
        const gap = maxScroll - area.scrollTop
        if (gap <= 2 && !olderLoadingRef.current && area.scrollHeight === lastHeight) {
          stable++
        } else {
          stable = 0
          lastHeight = area.scrollHeight
        }
        if (stable >= 5 || performance.now() - started > 1800) {
          stop()
          syncAway()
          return
        }
        raf = requestAnimationFrame(step)
      }
      setAway(false)
      step()
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
      setAway(false)
    }
  }, [view, latest, acknowledgeLatest, newestFirstMessages.length, cancelBottomJump, syncAway, feedRef, postsViewportRef, bottomJumpCancelRef, viewRef, setAway])

  return {
    clearJumpHighlight,
    syncAway,
    latest,
    locateInStream,
    jumpToBottom,
  }
}
