import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'
import type { ChatGroupView, ChatHistory, ChatMessage } from '../../../../shared/chat-groups'
import { ENGINE_DEFINITIONS } from '../../../../shared/engines'
import { messageKey } from '../../../../shared/messenger'
import { employeeReady, type Session, type StoredSession } from '../../../../shared/types'
import { api } from '../../api'
import { emitAmbientFeedback } from '../../chat/ambientFeedback'
import { MessageGalleryContext, messageGalleryItems } from '../../chat/MessageImage'
import { messageGroups } from '../../chat/messagePresentation'
import type { DeliveryMemberInfo } from '../../chat/MessageReceipt'
import type { MessageViewportHandle } from '../../chat/MessageViewport'
import { highlightQuote } from '../../chat/quoteTextRange'
import { isSurfaceNodeActive } from '../../chat/useMessageSurfaceVisible'
import type { useReadingPosition } from '../../chat/useReadingPosition'
import { translate as uiText } from '../../i18n'
import { retainEqual } from '../../snapshot'
import type { MessengerActions, MessengerMeta, MessengerUI } from '../useMessenger'
import type { BotConversationAdapter, GroupMessageFilter } from './GroupConversationHeader'
import type { LiveBotStreamState } from './groupHistoryCache'

export function useGroupJumpAndActions({
  group,
  topicId,
  topicQuery,
  scopeKey,
  conversation,
  botMode,
  bot,
  botAdapter,
  sessions,
  names,
  findActiveEmployee,
  history,
  optimisticMessages,
  before,
  setBefore,
  unreadAfter,
  scopeReadSequence,
  loading,
  setLoadError,
  liveBotStream,
  setLiveBotStream,
  settledBotOutgoingId,
  botGraceTick,
  setBotGraceTick,
  latestBotOutgoingIdRef,
  beforeRef,
  unreadAfterRef,
  loadedHistory,
  readOrder,
  positioned,
  follow,
  scrollTarget,
  setAwayFromLatest,
  mergeHistory,
  transcript,
  viewport,
  surfaceVisible,
  surfaceActivationEpoch,
  reading,
  messageFilter,
  setMessageFilter,
  memberFilter,
  setMemberFilter,
  setReturnToMessage,
  setMessageToEdit,
  withdrawTarget,
  setWithdrawTarget,
  actions,
  meta,
  ui,
}: {
  group: ChatGroupView
  topicId: string
  topicQuery: { topicId?: string }
  scopeKey: string
  conversation: string
  botMode: boolean
  bot: ChatGroupView['bot']
  botAdapter?: BotConversationAdapter
  sessions: Session[]
  names: Record<string, string>
  findActiveEmployee: (id: string) => StoredSession | undefined
  history: ChatMessage[]
  optimisticMessages: ChatMessage[]
  before: number | null
  setBefore: (next: number | null) => void
  unreadAfter: number | null
  scopeReadSequence: number
  loading: boolean
  setLoadError: (msg: string) => void
  liveBotStream: LiveBotStreamState | null
  setLiveBotStream: (next: LiveBotStreamState | null) => void
  settledBotOutgoingId: string | null
  botGraceTick: number
  setBotGraceTick: (updater: (v: number) => number) => void
  latestBotOutgoingIdRef: MutableRefObject<string | null>
  beforeRef: MutableRefObject<number | null>
  unreadAfterRef: MutableRefObject<number | null>
  loadedHistory: MutableRefObject<ChatMessage[]>
  readOrder: MutableRefObject<number>
  positioned: MutableRefObject<boolean>
  follow: MutableRefObject<boolean>
  scrollTarget: MutableRefObject<number | null>
  setAwayFromLatest: (v: boolean) => void
  mergeHistory: (
    messages: ChatMessage[],
    order: number,
    cacheScope?: string,
    cacheBefore?: number | null,
    cacheUnreadAfter?: number | null,
    cacheHasLatestTail?: boolean,
  ) => void
  transcript: MutableRefObject<HTMLDivElement | null>
  viewport: MutableRefObject<MessageViewportHandle | null>
  surfaceVisible: boolean
  surfaceActivationEpoch: number
  reading: ReturnType<typeof useReadingPosition>
  messageFilter: GroupMessageFilter
  setMessageFilter: (next: GroupMessageFilter) => void
  memberFilter: string | null
  setMemberFilter: (next: string | null) => void
  setReturnToMessage: (next: string | undefined) => void
  setMessageToEdit: (updater: ChatMessage | null | ((cur: ChatMessage | null) => ChatMessage | null)) => void
  withdrawTarget: ChatMessage | null
  setWithdrawTarget: (next: ChatMessage | null) => void
  actions: MessengerActions
  meta: MessengerMeta
  ui: MessengerUI
}) {
  const setJump = actions.setJump
  const activeJumpHighlightRef = useRef<{ target: NonNullable<typeof ui.jump>; cancel: () => void } | null>(null)
  const [jumpRetryTick, setJumpRetryTick] = useState(0)
  const [withdrawBusy, setWithdrawBusy] = useState(false)

  useLayoutEffect(
    () => () => {
      activeJumpHighlightRef.current?.cancel()
      activeJumpHighlightRef.current = null
      setJump((current) => (current?.conversation === conversation ? null : current))
    },
    [conversation, setJump],
  )

  const clearLandedJumpHighlight = useCallback(() => {
    if (activeJumpHighlightRef.current) {
      const landedTarget = activeJumpHighlightRef.current.target
      activeJumpHighlightRef.current.cancel()
      activeJumpHighlightRef.current = null
      setJump((current) => (current === landedTarget ? null : current))
    }
  }, [setJump])

  const filterActive = !botMode && (messageFilter !== 'all' || !!memberFilter)
  const combinedHistory = useMemo(() => {
    if (!optimisticMessages.length) return history
    const confirmedClientIds = new Set(history.map((m) => m.clientMessageId).filter(Boolean))
    const pending = optimisticMessages.filter((m) => !m.clientMessageId || !confirmedClientIds.has(m.clientMessageId))
    return pending.length ? [...history, ...pending] : history
  }, [history, optimisticMessages])

  const displayedHistory = useMemo(() => {
    if (!filterActive) return combinedHistory
    return combinedHistory.filter((message) => {
      if (memberFilter) {
        if (memberFilter === 'operator') {
          if (message.author.kind !== 'operator') return false
        } else if (message.author.kind !== 'agent' || message.author.employeeId !== memberFilter) return false
      }
      if (messageFilter === 'all') return true
      if (messageFilter === 'decisions') {
        return (
          message.kind === 'decision' ||
          message.kind === 'result' ||
          message.kind === 'summary' ||
          !!message.pollId ||
          !!message.checklistId ||
          (message.visualCards?.length ?? 0) > 0 ||
          (message.author.kind === 'agent' && message.text.trim().length > 0) ||
          /决策|结论|总结|方案|完成|通过|decision|summary|conclusion|approved/i.test(message.text)
        )
      }
      if (messageFilter === 'blockers') {
        return (
          message.kind === 'blocker' ||
          message.kind === 'question' ||
          !!message.questionId ||
          !!message.deliveries?.some((d) => d.status === 'failed' || d.status === 'interrupted') ||
          /[?？]|阻塞|失败|报错|风险|需要确认|blocker|error|failed|stuck/i.test(message.text)
        )
      }
      if (messageFilter === 'media') {
        return (
          (message.attachments?.length ?? 0) > 0 ||
          (message.visualCards?.length ?? 0) > 0 ||
          !!message.pollId ||
          !!message.checklistId ||
          !!message.questionId
        )
      }
      return true
    })
  }, [combinedHistory, filterActive, messageFilter, memberFilter])

  const conversationJump = ui.jump?.conversation === conversation ? ui.jump : undefined
  const jumpInHistory = !!conversationJump && history.some((message) => message.id === conversationJump.id)
  const jumpLoaded = !!conversationJump && displayedHistory.some((message) => message.id === conversationJump.id)
  const interruptGroupJump = useCallback(() => {
    positioned.current = true
    viewport.current?.cancelNavigation()
    activeJumpHighlightRef.current?.cancel()
    activeJumpHighlightRef.current = null
    setJump((current) => (current?.conversation === conversation ? null : current))
  }, [setJump, conversation, positioned, viewport])

  useLayoutEffect(() => {
    const target = conversationJump
    if (!target) {
      activeJumpHighlightRef.current?.cancel()
      activeJumpHighlightRef.current = null
      return
    }
    if (!surfaceVisible) return
    if (!isSurfaceNodeActive(transcript.current)) {
      let frame = 0
      let cancelled = false
      let attempts = 0
      const retry = () => {
        if (cancelled) return
        if (isSurfaceNodeActive(transcript.current)) {
          setJumpRetryTick((tick) => tick + 1)
          return
        }
        if (++attempts < 20) frame = requestAnimationFrame(retry)
      }
      frame = requestAnimationFrame(retry)
      return () => {
        cancelled = true
        if (frame) cancelAnimationFrame(frame)
      }
    }
    if (activeJumpHighlightRef.current?.target === target) return
    if (activeJumpHighlightRef.current) {
      activeJumpHighlightRef.current.cancel()
      activeJumpHighlightRef.current = null
    }
    if (jumpInHistory && !jumpLoaded && (messageFilter !== 'all' || memberFilter !== null)) {
      setMessageFilter('all')
      setMemberFilter(null)
      return
    }
    if (!jumpInHistory) {
      if (loading) return
      if (!before) {
        setJump((current) => (current === target ? null : current))
        return
      }
    }
    const controller = new AbortController()
    follow.current = false
    void (async () => {
      if (!jumpInHistory) {
        const order = ++readOrder.current
        const page = await api.call<ChatHistory>('chat.history', { id: group.id, ...topicQuery, before, limit: 100 })
        if (controller.signal.aborted) return
        mergeHistory(page.messages, order, scopeKey, page.nextBefore, unreadAfterRef.current)
        beforeRef.current = page.nextBefore
        setBefore(page.nextBefore)
        if (!page.nextBefore && !page.messages.some((message) => message.id === target.id)) {
          setJump((current) => (current === target ? null : current))
        }
        return
      }
      if (!jumpLoaded) return
      const el = await viewport.current?.scrollToMessage(target.id, { block: 'center', signal: controller.signal })
      if (controller.signal.aborted) return
      if (!el) {
        setJump((current) => (current === target ? null : current))
        return
      }
      setReturnToMessage(target.returnTo)
      el.dataset.messageJump = 'true'
      el.dataset.replyHighlight = 'true'
      const source = loadedHistory.current.find((message) => message.id === target.id)
      const clearQuote = target.quote && source ? highlightQuote(el, source.text, target.quote) : () => {}
      scrollTarget.current = transcript.current?.scrollTop ?? null
      const cleanupDom = () => {
        clearQuote()
        delete el.dataset.messageJump
        delete el.dataset.replyHighlight
      }
      const timer = setTimeout(() => {
        cleanupDom()
        if (activeJumpHighlightRef.current?.target === target) activeJumpHighlightRef.current = null
        setJump((current) => (current === target ? null : current))
      }, 2400)
      activeJumpHighlightRef.current = {
        target,
        cancel: () => {
          clearTimeout(timer)
          cleanupDom()
        },
      }
    })().catch((cause) => {
      if (!controller.signal.aborted) {
        setLoadError((cause as Error).message)
        setJump((current) => (current === target ? null : current))
      }
    })
    return () => controller.abort()
  }, [
    conversationJump,
    jumpInHistory,
    jumpLoaded,
    loading,
    messageFilter,
    memberFilter,
    group.id,
    topicId,
    before,
    conversation,
    surfaceVisible,
    surfaceActivationEpoch,
    jumpRetryTick,
    setJump,
  ])

  const memberName = useCallback(
    (id: string) => group.members.find((member) => member.id === id)?.title ?? names[id] ?? uiText('Former member'),
    [group.members, names],
  )

  const withdrawals = useRef(new Set<string>())
  const withdraw = useCallback(
    async (message: ChatMessage) => {
      if (withdrawals.current.has(message.id)) return
      withdrawals.current.add(message.id)
      setLoadError('')
      try {
        await api.call('chat.message-trash', {
          id: group.id,
          messages: [{ id: message.id, expectedRevision: message.editRevision ?? 0 }],
        })
      } catch (cause) {
        try {
          const order = ++readOrder.current
          const page = await api.call<ChatHistory>('chat.history', {
            id: group.id,
            ...topicQuery,
            around: message.id,
            limit: 1,
          })
          mergeHistory(page.messages, order, scopeKey, beforeRef.current, unreadAfterRef.current)
          if (!page.messages.find((item) => item.id === message.id)?.deletedAt) throw cause
        } catch {
          setLoadError((cause as Error).message)
          return
        }
      } finally {
        withdrawals.current.delete(message.id)
      }
      setMessageToEdit((current) => (current?.id === message.id ? null : current))
    },
    [group.id, topicId, scopeKey, mergeHistory],
  )
  const confirmWithdraw = useCallback(async () => {
    if (!withdrawTarget || withdrawBusy) return
    setWithdrawBusy(true)
    try {
      await withdraw(withdrawTarget)
      setWithdrawTarget(null)
    } finally {
      setWithdrawBusy(false)
    }
  }, [withdrawTarget, withdrawBusy, withdraw])

  const isBotReply = useCallback(
    (message: ChatMessage) =>
      !!botMode &&
      !message.bot?.delivery &&
      (!!message.bot?.remoteId || (message.author.kind === 'agent' && message.author.employeeId === group.id)),
    [botMode, group.id],
  )
  useEffect(() => {
    if (!liveBotStream?.messageId) return
    if (history.some((m) => isBotReply(m) && (m.id === liveBotStream.messageId || m.bot?.remoteId === liveBotStream.messageId))) {
      setLiveBotStream(null)
    }
  }, [history, liveBotStream?.messageId, isBotReply])

  const firstUnread =
    unreadAfter === null
      ? undefined
      : history.find(
          (message) =>
            message.sequence > Math.max(unreadAfter, scopeReadSequence) &&
            message.author.kind === 'agent' &&
            !meta.state.messages[messageKey(conversation, message.id)]?.hidden,
        )?.id

  useLayoutEffect(() => {
    if (!surfaceVisible || loading || positioned.current || !history.length) return
    if (!firstUnread || conversationJump) {
      positioned.current = true
      reading.remember()
      return
    }
    const controller = new AbortController()
    follow.current = false
    void viewport.current?.scrollToMessage(firstUnread, { block: 'start', signal: controller.signal }).then((row) => {
      const el = transcript.current
      if (controller.signal.aborted || !row || !el) return
      const marker = (row.closest('.group-message-row') ?? row).previousElementSibling
      if (marker?.matches('[data-unread-boundary]')) {
        const box = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        const scale = box.height / el.offsetHeight || 1
        el.scrollTop += (marker.getBoundingClientRect().top - box.top) / scale - (parseFloat(style.paddingTop) || 0) - 14
      }
      scrollTarget.current = el.scrollTop
      positioned.current = true
      setAwayFromLatest(el.scrollHeight - el.clientHeight - el.scrollTop > 80)
      reading.remember()
    })
    return () => controller.abort()
  }, [surfaceVisible, loading, firstUnread, !!history.length, conversationJump])

  useLayoutEffect(() => {
    const el = transcript.current
    if (!el || !surfaceVisible) return
    if (follow.current && !conversationJump) viewport.current?.scrollToEnd()
    setAwayFromLatest(el.scrollHeight - el.clientHeight - el.scrollTop > 80)
  }, [combinedHistory, liveBotStream?.text, loading, surfaceVisible, conversationJump])

  const bubbleGroups = useMemo(
    () =>
      messageGroups(
        combinedHistory.map((message) => ({
          id: message.id,
          author:
            (message.author.kind === 'agent'
              ? botMode && bot?.kind === 'group'
                ? message.bot?.authorAgentId || message.authorName || message.author.employeeId
                : message.author.employeeId
              : 'operator') +
            ':' +
            message.kind,
          time: message.createdAt,
          breakBefore: message.id === firstUnread,
          break: !!message.deletedAt || !!meta.state.messages[messageKey(conversation, message.id)]?.hidden || !!message.replyTo,
        })),
      ),
    [combinedHistory, meta.state.messages, conversation, firstUnread, botMode, bot?.kind],
  )

  const galleryImages = useMemo(
    () =>
      history
        .filter((message) => !message.deletedAt && !meta.state.messages[messageKey(conversation, message.id)]?.hidden)
        .flatMap((message) =>
          messageGalleryItems(
            { group: group.id, messageId: message.id, editRevision: message.editRevision },
            (message.attachments ?? []).filter((file) => file.kind === 'image').map((file) => file.path),
            message.text,
            Object.fromEntries(
              (message.attachments ?? []).filter((file) => file.kind === 'image').map((file) => [file.path, file.name]),
            ),
            message.layout,
          ),
        ),
    [history, group.id, meta.state.messages, conversation],
  )
  const galleryValue = useMemo(() => ({ images: galleryImages, history: { conversation } }), [galleryImages, conversation])
  const searchItems = useMemo(
    () => history.map((message) => ({ id: message.id, text: message.text, images: message.attachments?.map((file) => file.path) })),
    [history],
  )

  const hasGeneratingBotReply = Boolean(botMode && combinedHistory.some((message) => isBotReply(message) && message.bot?.generating))
  const botActiveFromBinding = Boolean(
    botMode && bot?.liveState && bot.liveState !== 'idle' && bot?.issue?.code !== 'GROK_BOT_TURN_FAILURE_CODE_USAGE_LIMIT',
  )
  const latestBotOutgoing = useMemo(() => {
    if (!botMode) return undefined
    return [...combinedHistory]
      .reverse()
      .find((message) => !isBotReply(message) && (message.author.kind === 'operator' || message.author.kind === 'agent'))
  }, [botMode, combinedHistory, isBotReply])
  latestBotOutgoingIdRef.current = latestBotOutgoing?.id ?? null
  const botGraceWindowMs = bot?.provider === 'grok' && bot?.transport !== 'chrome_extension' ? 12_000 : 60_000
  const pendingLocalBotOutgoing = useMemo(() => {
    void botGraceTick
    if (!botMode || bot?.issue?.code === 'GROK_BOT_TURN_FAILURE_CODE_USAGE_LIMIT') return null
    const outgoing = latestBotOutgoing
    if (!outgoing || outgoing.bot?.failure || outgoing.bot?.stoppedAt || settledBotOutgoingId === outgoing.id) return null
    const delivery = outgoing.bot?.delivery
    if (delivery !== 'sending' && delivery !== 'accepted') return null
    const answered = combinedHistory.some(
      (message) =>
        isBotReply(message) &&
        (outgoing.bot?.turnId && message.bot?.turnId ? message.bot.turnId === outgoing.bot.turnId : message.sequence > outgoing.sequence),
    )
    if (answered) return null
    if (delivery === 'sending') return { outgoing, expiresAt: null as number | null }
    if (outgoing.clientMessageId?.startsWith('remote:')) return null
    const expiresAt = outgoing.createdAt + botGraceWindowMs
    if (Date.now() >= expiresAt) return null
    return { outgoing, expiresAt }
  }, [botMode, bot?.issue?.code, latestBotOutgoing, settledBotOutgoingId, combinedHistory, isBotReply, botGraceWindowMs, botGraceTick])

  useEffect(() => {
    const expiresAt = pendingLocalBotOutgoing?.expiresAt
    if (!expiresAt) return
    const remaining = Math.max(50, expiresAt - Date.now() + 20)
    const timer = setTimeout(() => setBotGraceTick((v) => v + 1), remaining)
    return () => clearTimeout(timer)
  }, [pendingLocalBotOutgoing?.outgoing.id, pendingLocalBotOutgoing?.expiresAt])

  const botWaiting = Boolean(
    liveBotStream?.thinking || liveBotStream?.text || hasGeneratingBotReply || botActiveFromBinding || pendingLocalBotOutgoing,
  )

  const handleRetryDeliveries = useCallback(
    async (messageId: string, employeeIds: string[]) => {
      const result = await api.call<{ message: ChatMessage; retriedEmployeeIds: string[]; skippedEmployeeIds: string[] }>(
        'chat.retry',
        { id: group.id, messageId, employeeIds },
      )
      mergeHistory([result.message], ++readOrder.current, scopeKey, beforeRef.current, unreadAfterRef.current)
      if (!result.retriedEmployeeIds.length && result.skippedEmployeeIds.length) {
        throw Error(uiText('Some deliveries may have already started. Open their private conversations before sending again.'))
      }
    },
    [group.id, scopeKey, mergeHistory],
  )
  const handleReassignDelivery = useCallback(
    async (messageId: string, fromEmployeeId: string, toEmployeeId: string) => {
      const result = await api.call<{ message: ChatMessage; fromEmployeeId: string; toEmployeeId: string }>('chat.reassign', {
        id: group.id,
        messageId,
        fromEmployeeId,
        toEmployeeId,
      })
      mergeHistory([result.message], ++readOrder.current, scopeKey, beforeRef.current, unreadAfterRef.current)
    },
    [group.id, scopeKey, mergeHistory],
  )
  const handleSteerDeliveries = useCallback(
    async (messageId: string, employeeIds?: string[]) => {
      const result = await api.call<{
        message: ChatMessage
        steeredEmployeeIds: string[]
        skippedEmployeeIds: string[]
        skipped: { employeeId: string; reason: string }[]
      }>('chat.steer', { id: group.id, messageId, ...(employeeIds?.length ? { employeeIds } : {}) })
      mergeHistory([result.message], ++readOrder.current, scopeKey, beforeRef.current, unreadAfterRef.current)
      return result
    },
    [group.id, scopeKey, mergeHistory],
  )
  const handleInterruptAll = useCallback(
    async (thinkingMembers: Array<{ employee: StoredSession; session: Session }>) => {
      const targets = thinkingMembers.map((entry) => entry.session)
      if (!targets.length) return
      await Promise.allSettled(
        targets.map((session) =>
          api.call('session.interrupt', { id: session.id, expectedMessageId: session.currentTask?.messageId }),
        ),
      )
      emitAmbientFeedback({
        icon: 'primitive-square',
        tone: 'info',
        label: uiText('Interrupted {0} active turn(s)', [targets.length]),
      })
    },
    [],
  )

  const resolveGroupMessageAuthor = useCallback(
    (message: ChatMessage) =>
      message.author.kind === 'operator'
        ? uiText('You')
        : botMode
          ? (botAdapter?.resolveAuthorName?.(bot!, {
              authorAgentId: message.bot?.authorAgentId,
              authorName: message.authorName,
            }) ?? (bot!.kind === 'private' ? group.name : message.authorName))
          : memberName(message.author.employeeId),
    [botMode, bot, botAdapter, group.name, memberName],
  )
  const quoteMessages = useMemo(
    () => history.map((message) => ({ id: message.id, source: message.text, authorName: resolveGroupMessageAuthor(message) })),
    [history, resolveGroupMessageAuthor],
  )

  const deliveryMembersRef = useRef<DeliveryMemberInfo[]>([])
  const deliveryMembers = useMemo<DeliveryMemberInfo[]>(() => {
    const next = group.members.map((member) => {
      const card = findActiveEmployee(member.id)
      const live = sessions.find((item) => (item.cardId ?? item.id) === member.id)
      const ctx = live?.currentTask?.chat
      const canSteer = Boolean(
        live?.busy &&
          !live.acknowledging &&
          !live.currentTask?.runId &&
          ENGINE_DEFINITIONS[live.engine]?.capabilities.steer &&
          ctx &&
          'groupId' in ctx &&
          ctx.groupId === group.id &&
          !live.currentTask?.delegation?.groupNotice &&
          !live.currentTask?.delegation?.channelNotice,
      )
      const steerTopicId = canSteer && ctx && 'groupId' in ctx ? (ctx.topicId ?? 'general') : undefined
      return {
        id: member.id,
        title: card?.title ?? member.title,
        color: card?.color,
        ready: card ? employeeReady(card) : false,
        busy: !!(live?.busy || live?.acknowledging),
        canSteer,
        steerTopicId,
      }
    })
    const retained = retainEqual(deliveryMembersRef.current, next)
    deliveryMembersRef.current = retained
    return retained
  }, [group.id, group.members, findActiveEmployee, sessions])

  return {
    activeJumpHighlightRef,
    clearLandedJumpHighlight,
    filterActive,
    combinedHistory,
    displayedHistory,
    conversationJump,
    interruptGroupJump,
    memberName,
    withdrawBusy,
    confirmWithdraw,
    isBotReply,
    firstUnread,
    bubbleGroups,
    galleryValue,
    searchItems,
    hasGeneratingBotReply,
    botWaiting,
    handleRetryDeliveries,
    handleReassignDelivery,
    handleSteerDeliveries,
    handleInterruptAll,
    quoteMessages,
    deliveryMembers,
    MessageGalleryContext,
  }
}
