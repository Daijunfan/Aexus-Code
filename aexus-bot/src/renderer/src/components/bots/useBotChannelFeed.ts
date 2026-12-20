import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { ChatGroupView } from '../../../../shared/chat-groups'
import type { MessageQuote } from '../../../../shared/message-quotes'
import { conversationKey } from '../../../../shared/messenger'
import type { Session } from '../../../../shared/types'
import { useIsMessageSurfaceVisible } from '../../chat/Chat'
import { messageGalleryItems } from '../../chat/MessageImage'
import type { MessageViewportHandle } from '../../chat/MessageViewport'
import { playMessageMotion } from '../../chat/surfaceMotion'
import { useMessageSurfaceState } from '../../chat/useMessageSurfaceVisible'
import { readingPosition, useReadingPosition } from '../../chat/useReadingPosition'
import { useReadAtBottom, useVisibleReceipt } from '../../chat/useReplyRead'
import { translate as uiText } from '../../i18n'
import { recordHubHistoryLocation, registerHubContextActions } from '../../navigation/hubActivityStore'
import {
  resolveScopedPortalContainer,
  resolveScopedRoot,
  useHostRuntime,
} from '../../runtime/hostContext'
import { useAvatarCatalog, useEmployeesMap, usePreferencesSlice } from '../../state/appStore'
import { useSessionSummaries } from '../../state/sessionStore'
import { isImeComposing } from '../../utils/clientPlatform'
import type { ChannelFeedView } from '../channel-post-model'
import { hasVisibleModalDialog } from '../../chat/useMessageSurfaceVisible'
import { useMessengerActions, useMessengerMeta, useMessengerUI } from '../useMessenger'
import { usePostsZoom } from '../usePostsZoom'
import { allMessageImagePaths } from './BotMessageRow'
import { useBotChannelData } from './useBotChannelData'
import { useBotChannelScroll } from './useBotChannelScroll'

export function useBotChannelFeed({
  group,
  isZh,
  propSessions,
  sectionRef,
  headerRef,
  searchInputRef,
  feedRef,
  viewportRef,
  postsViewportRef,
  onPrivate,
}: {
  group: ChatGroupView
  isZh: boolean
  propSessions?: Session[]
  sectionRef: RefObject<HTMLElement | null>
  headerRef: RefObject<HTMLDivElement | null>
  searchInputRef: RefObject<HTMLInputElement | null>
  feedRef: RefObject<HTMLDivElement | null>
  viewportRef: RefObject<MessageViewportHandle | null>
  postsViewportRef: RefObject<MessageViewportHandle | null>
  onPrivate: (employeeId: string) => void
}) {
  usePreferencesSlice()
  useAvatarCatalog()
  const employeesById = useEmployeesMap()
  const liveSessions = useSessionSummaries()
  const sessions = propSessions ?? liveSessions

  const conversation = conversationKey('group', group.id)
  const feedKey = 'bot-channel:' + group.id

  const messengerActions = useMessengerActions()!
  const messengerUI = useMessengerUI()!
  const messengerMeta = useMessengerMeta()!

  const savedView = messengerUI.channelViews[feedKey]
  const [view, setView] = useState<ChannelFeedView>(savedView?.view ?? 'conversation')
  const [selectedMembers, setSelectedMembers] = useState<string[]>(savedView?.sourceIds ?? [])
  const [previousMembers, setPreviousMembers] = useState<string[]>(savedView?.previousSourceIds ?? [])
  const viewRef = useRef<ChannelFeedView>(savedView?.view ?? 'conversation')
  const currentZoomScale = savedView?.viewScales?.[view] ?? savedView?.postsScale ?? 1
  const boardColumns = savedView?.boardColumns ?? null

  const changeBoardColumns = useCallback(
    (next: number | null) => {
      messengerActions.rememberChannelView(feedKey, { boardColumns: next })
    },
    [feedKey, messengerActions],
  )

  const [searching, setSearching] = useState(false)
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  const [savedOnly, setSavedOnly] = useState(false)
  const [away, setAway] = useState(false)
  const [detailMessageId, setDetailMessageId] = useState<string | null>(null)
  const [options, setOptions] = useState<{ x: number; y: number } | null>(null)
  const [editing, setEditing] = useState(false)
  const [migrating, setMigrating] = useState(false)
  const [groupInfoOpen, setGroupInfoOpen] = useState<'overview' | 'members' | 'topics' | null>(null)
  const [peekEmployeeId, setPeekEmployeeId] = useState<string | null>(null)

  const lastHeaderHeight = useRef<number | null>(null)
  const following = useRef(true)
  const positioned = useRef(false)
  const jumping = useRef(false)

  const host = useHostRuntime()
  const hostRef = useRef(host)
  hostRef.current = host
  const surfaceVisible = useIsMessageSurfaceVisible(feedRef)
  const { visible: viewSurfaceVisible, activationEpoch: viewActivationEpoch } = useMessageSurfaceState(sectionRef)
  const viewSurfaceVisibleRef = useRef(viewSurfaceVisible)
  viewSurfaceVisibleRef.current = viewSurfaceVisible

  const closeSearch = useCallback(() => {
    setSearching(false)
    setInput('')
    setQuery('')
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => setQuery(input.trim()), 160)
    return () => clearTimeout(timer)
  }, [input])

  useEffect(() => {
    if (searching && viewSurfaceVisibleRef.current) searchInputRef.current?.focus()
  }, [searching, searchInputRef])

  const clearIfDetailMatches = useCallback((id: string) => {
    setDetailMessageId((current) => (current === id ? null : current))
  }, [])

  const {
    loading,
    before,
    beforeRef,
    older,
    loadError,
    unreadAfter,
    refreshing,
    loadedHistoryRef,
    fetchHistory,
    loadOlder,
    refreshFeed,
    activeMessages,
    savedIds,
    publishers,
    workingPublishers,
    visibleMessages,
    newestFirstMessages,
    acknowledgeLatest,
    withdrawTarget,
    setWithdrawTarget,
    withdrawBusy,
    withdrawMessage,
    confirmWithdraw,
  } = useBotChannelData({
    group,
    conversation,
    feedKey,
    sessions,
    employeesById,
    selectedMembers,
    setSelectedMembers,
    savedOnly,
    query,
    followingRef: following,
    feedRef,
    view,
    onClearDetailMessage: clearIfDetailMatches,
  })

  const filtered = Boolean(query || savedOnly)
  const hasFeedContent = visibleMessages.length > 0
  const newestMessage = activeMessages.at(-1)
  const firstUnreadId =
    unreadAfter === null
      ? undefined
      : visibleMessages.find((m) => m.sequence > Math.max(unreadAfter, group.readSequence) && m.author.kind === 'agent')?.id

  const fitHeader = useCallback(
    (measuredHeight?: number) => {
      const node = headerRef.current
      if (!node) return
      const height = measuredHeight !== undefined && measuredHeight > 0 ? Math.round(measuredHeight) : node.offsetHeight
      if (lastHeaderHeight.current === height) return
      lastHeaderHeight.current = height
      node.parentElement?.style.setProperty('--channel-header-height', height + 'px')
    },
    [headerRef],
  )

  useLayoutEffect(() => {
    lastHeaderHeight.current = null
    fitHeader()
  }, [fitHeader, group.id, publishers.length, searching, loadError])

  useEffect(() => {
    const node = headerRef.current
    if (!node) return
    const observer = new ResizeObserver((entries) => {
      const blockSize = entries[0]?.borderBoxSize?.[0]?.blockSize
      fitHeader(typeof blockSize === 'number' ? blockSize : undefined)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [fitHeader, headerRef])

  const readingKey = conversation + '/' + view + '/' + JSON.stringify([...selectedMembers].sort())
  const savedReading = useMemo(() => readingPosition(readingKey), [readingKey, viewActivationEpoch])
  const readingItems = view === 'conversation' ? visibleMessages : newestFirstMessages

  const readingMemory = useReadingPosition({
    identity: !filtered ? readingKey : undefined,
    initial: savedReading,
    ready: viewSurfaceVisible && !loading,
    items: readingItems,
    root: feedRef,
    viewport: view === 'conversation' ? viewportRef : view === 'posts' ? postsViewportRef : undefined,
    skip: messengerUI.jump?.conversation === conversation,
    activationEpoch: viewActivationEpoch,
    anchor: view === 'conversation' ? 'bottom' : 'top',
    itemSelector: view === 'board' ? '[data-news-id]' : '[data-chat-item]',
    itemAttr: view === 'board' ? 'newsId' : 'chatItem',
    monotonic: view !== 'board',
    onRestore: (value) => {
      if (view === 'conversation') {
        positioned.current = true
        following.current = value
        setAway(!value)
      }
    },
  })

  const bottomJumpCancelRef = useRef<(() => void) | null>(null)
  const cancelBottomJump = useCallback(() => {
    bottomJumpCancelRef.current?.()
    bottomJumpCancelRef.current = null
  }, [])
  useEffect(() => cancelBottomJump, [cancelBottomJump])

  const takeReadingControl = useCallback(() => {
    cancelBottomJump()
    readingMemory.cancelRestore()
    if (view === 'conversation') positioned.current = true
  }, [cancelBottomJump, readingMemory, view])

  const zoom = usePostsZoom(feedRef, hasFeedContent, feedKey + ':' + view, currentZoomScale, {
    maxBaseWidth: view === 'conversation' ? 740 : view === 'posts' ? 760 : undefined,
    onSave: (scale) => messengerActions.rememberChannelView(feedKey, { viewScales: { [view]: scale } }),
    onStart: () => {
      if (feedRef.current?.querySelector('[data-chat-item], [data-news-id]')) {
        takeReadingControl()
        following.current = false
      }
    },
    onEnd: () => {
      const area = feedRef.current
      if (!area) return
      const gap = Math.max(0, area.scrollHeight - area.clientHeight) - area.scrollTop
      if (view === 'conversation' && positioned.current) {
        following.current = gap < 5
      }
      setAway(gap > 80)
      readingMemory.remember()
    },
  })

  const chooseMembers = useCallback(
    (ids: string[], previous = previousMembers) => {
      readingMemory.rememberNow()
      setSelectedMembers(ids)
      setPreviousMembers(previous)
      setDetailMessageId(null)
      following.current = viewRef.current === 'conversation'
      positioned.current = false
      messengerActions.rememberChannelView(feedKey, {
        view: viewRef.current,
        sourceIds: ids,
        previousSourceIds: previous,
      })
    },
    [feedKey, messengerActions, previousMembers, readingMemory],
  )

  const toggleAllMembers = useCallback(() => {
    if (selectedMembers.length) {
      chooseMembers([], selectedMembers)
    } else {
      chooseMembers(previousMembers.filter((id) => publishers.some((p) => p.id === id)))
    }
  }, [selectedMembers, previousMembers, publishers, chooseMembers])

  const filterToSingleAuthor = useCallback(
    (employeeId: string) => {
      if (selectedMembers.length === 1 && selectedMembers[0] === employeeId) {
        chooseMembers([], [employeeId])
      } else {
        chooseMembers([employeeId], selectedMembers)
      }
    },
    [selectedMembers, chooseMembers],
  )

  const changeView = useCallback(
    (next: ChannelFeedView) => {
      if (next === viewRef.current) return
      cancelBottomJump()
      readingMemory.rememberNow()
      viewRef.current = next
      following.current = next === 'conversation'
      positioned.current = false
      setView(next)
      setAway(false)
      messengerActions.rememberChannelView(feedKey, {
        view: next,
        sourceIds: selectedMembers,
        previousSourceIds: previousMembers,
      })
    },
    [cancelBottomJump, feedKey, messengerActions, previousMembers, readingMemory, selectedMembers],
  )

  const { clearJumpHighlight, syncAway, latest, locateInStream, jumpToBottom } = useBotChannelScroll({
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
  })

  const bottomReadError = useReadAtBottom(
    feedRef,
    group.id + ':' + view + ':' + selectedMembers.join(','),
    view === 'conversation' &&
      !loading &&
      !filtered &&
      !searching &&
      !detailMessageId &&
      !editing &&
      !groupInfoOpen &&
      !options &&
      !messengerUI.library &&
      !messengerUI.forward &&
      !jumping.current &&
      Boolean(group.unread || messengerMeta.state.conversations[conversation]?.unread),
    acknowledgeLatest,
  )

  useVisibleReceipt(
    feedRef,
    newestMessage && group.unread
      ? {
          key: group.id + ':' + newestMessage.id,
          selector: `[data-group-read="${newestMessage.id}"]`,
          command: 'chat.acknowledge',
          args: { id: group.id, messageId: newestMessage.id },
        }
      : undefined,
    viewSurfaceVisible &&
      messengerMeta.ready &&
      !readingMemory.restoring &&
      !editing &&
      !groupInfoOpen &&
      !detailMessageId &&
      !messengerUI.library,
    group.id,
  )

  useLayoutEffect(() => {
    if (
      !viewSurfaceVisible ||
      view !== 'conversation' ||
      loading ||
      readingMemory.restoring ||
      jumping.current ||
      messengerUI.jump?.conversation === conversation
    )
      return
    if (!positioned.current) {
      latest()
      positioned.current = true
    } else if (following.current) {
      latest()
    }
  }, [viewSurfaceVisible, view, loading, visibleMessages.length, readingMemory.restoring, latest, messengerUI.jump, conversation])

  useEffect(() => {
    const el = feedRef.current
    if (!el) return
    const check = () => {
      if (
        view === 'conversation' &&
        positioned.current &&
        following.current &&
        !jumping.current &&
        !readingMemory.restoring
      ) {
        latest()
      } else {
        syncAway()
      }
    }
    const observer = new ResizeObserver(check)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [feedRef, view, hasFeedContent, latest, syncAway, readingMemory.restoring])

  useEffect(() => {
    if (!viewSurfaceVisible) return
    if (!hasFeedContent) {
      setAway(false)
      return
    }
    const raf = requestAnimationFrame(() => syncAway())
    return () => cancelAnimationFrame(raf)
  }, [viewSurfaceVisible, view, hasFeedContent, visibleMessages.length, loading, syncAway])

  useLayoutEffect(() => {
    if (!viewSurfaceVisible) {
      clearJumpHighlight()
      setDetailMessageId(null)
      setOptions(null)
      setEditing(false)
      setGroupInfoOpen(null)
      setPeekEmployeeId(null)
    }
  }, [viewSurfaceVisible, clearJumpHighlight])

  useLayoutEffect(() => {
    const el = feedRef.current
    if (!el || view === 'conversation' || filtered || jumping.current || messengerUI.jump?.conversation === conversation)
      return
    if (!readingPosition(readingKey)) el.scrollTop = 0
  }, [feedRef, view, readingKey, filtered, conversation, messengerUI.jump])

  const prevScopeRef = useRef<{ view: ChannelFeedView; members: string } | null>(null)
  useLayoutEffect(() => {
    const membersKey = selectedMembers.join(',')
    const prev = prevScopeRef.current
    prevScopeRef.current = { view, members: membersKey }
    if (!prev || (prev.view === view && prev.members === membersKey)) return
    const node = feedRef.current
    if (!node) return
    const anim = playMessageMotion(node, [{ opacity: 0.78 }, { opacity: 1 }], 95)
    return () => anim?.cancel()
  }, [feedRef, view, selectedMembers])

  useEffect(() => {
    if (!viewSurfaceVisible) return
    recordHubHistoryLocation({ kind: 'chat', conversation, title: group.name })
  }, [viewSurfaceVisible, conversation, group.name])

  useEffect(() => {
    if (!viewSurfaceVisible) return
    const sourceKey = 'bot-channel:' + group.id
    return registerHubContextActions(sourceKey, [
      {
        id: sourceKey + ':saved',
        title: savedOnly
          ? isZh
            ? `显示「${group.name}」全部发布`
            : `Show all posts in ${group.name}`
          : isZh
            ? `筛选「${group.name}」已收藏内容`
            : `Show saved posts in ${group.name}`,
        icon: 'bookmark',
        badge: 'Channels',
        keywords: 'saved bookmark channel 收藏 频道',
        run: () => setSavedOnly((v) => !v),
      },
      {
        id: sourceKey + ':view',
        title:
          view === 'board'
            ? isZh
              ? `切换「${group.name}」为频道流视图`
              : `Switch ${group.name} to Channel view`
            : isZh
              ? `切换「${group.name}」为看板视图`
              : `Switch ${group.name} to Board view`,
        icon: 'layout',
        badge: 'Channels',
        keywords: 'board channel posts view 看板 视图',
        run: () => changeView(view === 'board' ? 'conversation' : 'board'),
      },
      {
        id: sourceKey + ':settings',
        title: isZh ? `管理「${group.name}」发布员与设置` : `Manage ${group.name} publishers & settings`,
        icon: 'settings-gear',
        badge: 'Channels',
        keywords: 'manage publishers channel settings 管理 发布员 设置',
        run: () => setEditing(true),
      },
    ])
  }, [viewSurfaceVisible, group.id, group.name, savedOnly, view, isZh, changeView])

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const el = sectionRef.current
      const currentHost = hostRef.current
      if (
        currentHost.visible === false ||
        !viewSurfaceVisibleRef.current ||
        !el ||
        !el.isConnected ||
        el.closest('[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"]')
      )
        return
      const scopeRoot = currentHost.rootElement ?? resolveScopedRoot(el)
      if (scopeRoot?.dataset.hostVisible === 'false') return
      if (currentHost.mode === 'embedded' || scopeRoot?.dataset.hostMode === 'embedded') {
        const portalRoot = currentHost.portalContainer ?? resolveScopedPortalContainer(el)
        const isTop = (n: Node | null) =>
          !n || n === document || n === document.body || n === document.documentElement
        const inScope = (n: Node | null) =>
          Boolean(
            n &&
              !isTop(n) &&
              (scopeRoot?.contains(n) ||
                (portalRoot && portalRoot !== document.body && portalRoot.contains(n))),
          )
        const targetNode = event.target instanceof Node ? event.target : null
        if (!(!isTop(targetNode) ? inScope(targetNode) : inScope(document.activeElement))) {
          return
        }
      }
      if (isImeComposing(event)) return
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'f' &&
        !hasVisibleModalDialog(undefined, el)
      ) {
        event.preventDefault()
        setSearching(true)
        searchInputRef.current?.focus()
      }
    }
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [sectionRef, searchInputRef])

  const galleryImages = useMemo(
    () =>
      activeMessages.flatMap((message) =>
        messageGalleryItems(
          { group: group.id, messageId: message.id },
          allMessageImagePaths(message),
          message.text,
          Object.fromEntries(
            (message.attachments ?? []).filter((file) => file.kind === 'image').map((file) => [file.path, file.name]),
          ),
          message.layout,
        ),
      ),
    [activeMessages, group.id],
  )
  const galleryValue = useMemo(
    () => ({ images: galleryImages, history: { conversation } }),
    [galleryImages, conversation],
  )

  const quoteMessages = useMemo(
    () =>
      visibleMessages.map((m) => ({
        id: m.id,
        source: m.text,
        authorName: m.author.kind === 'operator' ? uiText('You') : m.authorName,
      })),
    [visibleMessages],
  )

  const handleQuote = useCallback(
    (id: string, quote: MessageQuote) => {
      const msg = activeMessages.find((m) => m.id === id)
      if (!msg) return
      messengerActions.setReplyTarget({
        conversation,
        id,
        quote,
        text: quote.text || msg.text,
        images: msg.attachments?.length ?? 0,
      })
    },
    [activeMessages, conversation, messengerActions],
  )

  const handlePublisherAvatarClick = useCallback(
    (employeeId: string, working: boolean) => {
      if (working) {
        setPeekEmployeeId((cur) => (cur === employeeId ? null : employeeId))
      } else if (employeesById.has(employeeId)) {
        onPrivate(employeeId)
      }
    },
    [employeesById, onPrivate],
  )

  const activeSinglePublisher =
    selectedMembers.length === 1 ? publishers.find((p) => p.id === selectedMembers[0]) : undefined
  const detailMessage = detailMessageId ? activeMessages.find((m) => m.id === detailMessageId) ?? null : null
  const shownPosts = visibleMessages.length
  const jumpUnread = useMemo(() => {
    if (!group.unread) return 0
    const floor = Math.max(unreadAfter ?? 0, group.readSequence)
    return activeMessages.filter((m) => m.sequence > floor && m.author.kind === 'agent').length
  }, [group.unread, group.readSequence, unreadAfter, activeMessages])
  const showJump =
    hasFeedContent &&
    (view === 'conversation'
      ? away || (!filtered && (jumpUnread > 0 || group.unread) && !following.current)
      : away)

  return {
    sessions,
    conversation,
    feedKey,
    messengerActions,
    messengerUI,
    view,
    boardColumns,
    changeBoardColumns,
    searching,
    setSearching,
    closeSearch,
    input,
    setInput,
    query,
    setQuery,
    savedOnly,
    setSavedOnly,
    setAway,
    detailMessageId,
    setDetailMessageId,
    detailMessage,
    options,
    setOptions,
    editing,
    setEditing,
    migrating,
    setMigrating,
    groupInfoOpen,
    setGroupInfoOpen,
    peekEmployeeId,
    setPeekEmployeeId,
    following,
    positioned,
    jumping,
    surfaceVisible,
    viewSurfaceVisible,
    loading,
    before,
    older,
    loadError,
    bottomReadError,
    refreshing,
    fetchHistory,
    loadOlder,
    refreshFeed,
    savedIds,
    publishers,
    workingPublishers,
    visibleMessages,
    newestFirstMessages,
    newestMessage,
    firstUnreadId,
    filtered,
    readingKey,
    readingMemory,
    takeReadingControl,
    zoom,
    selectedMembers,
    chooseMembers,
    toggleAllMembers,
    filterToSingleAuthor,
    changeView,
    locateInStream,
    galleryValue,
    quoteMessages,
    handleQuote,
    handlePublisherAvatarClick,
    activeSinglePublisher,
    shownPosts,
    jumpUnread,
    showJump,
    jumpToBottom,
    withdrawTarget,
    setWithdrawTarget,
    withdrawBusy,
    withdrawMessage,
    confirmWithdraw,
  }
}
