import { useCallback, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react'
import type { ChatGroupView, ChatHistory, ChatMessage } from '../../../../shared/chat-groups'
import type { GroupTopic } from '../../../../shared/group-collaboration'
import type { MessageViewportHandle } from '../../chat/MessageViewport'
import type { ReadingPosition } from '../../chat/useReadingPosition'
import type { MessengerActions } from '../useMessenger'
import {
  readGroupCache,
  readStoredTopic,
  readTopicCache,
  writeGroupCache,
  writeTopicCache,
  type CachedGroupScope,
  type LiveBotStreamState,
} from './groupHistoryCache'
import { useGroupHistoryActions } from './useGroupHistoryActions'
import { useGroupHistoryFetch, type GroupHistoryStreamContext } from './useGroupHistoryFetch'

export { readGroupCache, readStoredTopic, readTopicCache, writeGroupCache, writeTopicCache, type CachedGroupScope, type LiveBotStreamState }

export function useGroupHistoryStream({
  group,
  topicId,
  scopeKey,
  conversation,
  botMode,
  savedReading,
  transcript,
  viewport,
  actions,
  onScopeResetUi,
}: {
  group: ChatGroupView
  topicId: string
  scopeKey: string
  conversation: string
  botMode: boolean
  savedReading: ReadingPosition | null | undefined
  transcript: MutableRefObject<HTMLDivElement | null>
  viewport: MutableRefObject<MessageViewportHandle | null>
  actions: MessengerActions
  onScopeResetUi: (kind: 'group' | 'scope') => void
}) {
  const savedReadingRef = useRef(savedReading)
  savedReadingRef.current = savedReading
  const anchorId = !savedReading?.following ? savedReading?.messageId : undefined
  const initialCached = readGroupCache(scopeKey)
  const initialHasAnchor = !!initialCached && (!anchorId || initialCached.messages.some((m) => m.id === anchorId))
  const initialHasLatestTail = !!initialCached && initialCached.hasLatestTail
  const initialComplete = initialHasAnchor && initialHasLatestTail

  const [committedScopeKey, setCommittedScopeKey] = useState(scopeKey)
  const [topics, setTopics] = useState<(GroupTopic & { unread?: boolean })[]>(() => readTopicCache(group.id) ?? [])
  const lastAckedSeqRef = useRef(-1)
  const scopeReadSequence = Math.max(
    group.readSequence,
    topicId === 'all' ? 0 : (group.topicRead?.[topicId] ?? 0),
    committedScopeKey === scopeKey ? lastAckedSeqRef.current : -1,
  )
  const scopeIncomingSequence =
    topicId === 'all'
      ? group.lastIncomingSequence
      : (group.topicIncoming?.[topicId] ?? (topicId === 'general' ? group.lastIncomingSequence : 0))
  const scopeUnread =
    topicId === 'all'
      ? group.unread && group.lastIncomingSequence > scopeReadSequence
      : scopeIncomingSequence > scopeReadSequence
  const groupUnreadMetaRef = useRef({
    hasMeta: false,
    scopeUnread,
    scopeReadSequence,
    scopeIncomingSequence,
  })
  groupUnreadMetaRef.current = {
    hasMeta: typeof group.unread === 'boolean' && typeof group.readSequence === 'number',
    scopeUnread,
    scopeReadSequence,
    scopeIncomingSequence,
  }

  const [unreadAfterState, setUnreadAfter] = useState<number | null>(() => initialCached?.unreadAfter ?? null)
  const positioned = useRef(!!savedReading)
  const prependAnchor = useRef<{ id: string; top: number } | null>(null)
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  const [unseenBelow, setUnseenBelow] = useState(0)
  const unseenAnchor = useRef<string | undefined>(initialCached?.messages.at(-1)?.id)
  const [historyState, setHistory] = useState<ChatMessage[]>(() => initialCached?.messages ?? [])
  const [beforeState, setBefore] = useState<number | null>(() => initialCached?.nextBefore ?? null)
  const [loadingState, setLoading] = useState(() => !initialComplete)
  const [loadError, setLoadError] = useState('')
  const [older, setOlder] = useState(false)
  const [optimisticMessagesState, setOptimisticMessages] = useState<ChatMessage[]>([])
  const [liveBotStream, setLiveBotStream] = useState<LiveBotStreamState | null>(null)
  const [settledBotOutgoingId, setSettledBotOutgoingId] = useState<string | null>(null)
  const [botGraceTick, setBotGraceTick] = useState(0)
  const latestBotOutgoingIdRef = useRef<string | null>(null)

  const scopeSwitching = committedScopeKey !== scopeKey
  const switchingCache = scopeSwitching ? readGroupCache(scopeKey) : undefined
  const history = scopeSwitching ? (switchingCache?.messages ?? []) : historyState
  const before = scopeSwitching ? (switchingCache?.nextBefore ?? null) : beforeState
  const unreadAfter = scopeSwitching ? (switchingCache?.unreadAfter ?? null) : unreadAfterState
  const loading = scopeSwitching
    ? !(switchingCache && switchingCache.hasLatestTail && (!anchorId || switchingCache.messages.some((m) => m.id === anchorId)))
    : loadingState
  const optimisticMessages = scopeSwitching ? [] : optimisticMessagesState

  const hasLatestTailRef = useRef(initialHasLatestTail)
  const detachedTailRef = useRef<ChatHistory | null>(null)
  const beforeRef = useRef(before)
  beforeRef.current = before
  const unreadAfterRef = useRef(unreadAfter)
  unreadAfterRef.current = unreadAfter
  const loadedHistory = useRef(history)
  loadedHistory.current = history
  const readOrder = useRef(0)
  const messageReadOrder = useRef(new Map<string, number>())
  const scopeEpochRef = useRef(0)
  const prevScopeRef = useRef(scopeKey)
  const prevGroupIdRef = useRef(group.id)
  const follow = useRef(savedReading?.following ?? true)
  const scrollTarget = useRef<number | null>(null)
  const sendingRef = useRef(false)
  const loadedInitial = useRef(initialComplete)
  const onScopeResetUiRef = useRef(onScopeResetUi)
  onScopeResetUiRef.current = onScopeResetUi

  useLayoutEffect(() => {
    if (prevGroupIdRef.current === group.id) return
    prevGroupIdRef.current = group.id
    setTopics(readTopicCache(group.id) ?? [])
    onScopeResetUiRef.current('group')
  }, [group.id])

  useLayoutEffect(() => {
    if (prevScopeRef.current === scopeKey) {
      if (committedScopeKey !== scopeKey) setCommittedScopeKey(scopeKey)
      return
    }
    prevScopeRef.current = scopeKey
    lastAckedSeqRef.current = -1
    detachedTailRef.current = null
    const curReading = savedReadingRef.current
    const curAnchor = !curReading?.following ? curReading?.messageId : undefined
    const cached = readGroupCache(scopeKey)
    const hasAnchor = !!cached && (!curAnchor || cached.messages.some((m) => m.id === curAnchor))
    const hasTail = !!cached && cached.hasLatestTail
    const complete = hasAnchor && hasTail
    hasLatestTailRef.current = hasTail
    loadedInitial.current = complete
    readOrder.current++
    messageReadOrder.current.clear()
    positioned.current = !!curReading
    follow.current = curReading?.following ?? true
    scrollTarget.current = null
    prependAnchor.current = null
    unseenAnchor.current = cached?.messages.at(-1)?.id
    sendingRef.current = false
    const nextMsgs = cached?.messages ?? []
    const nextBefore = cached?.nextBefore ?? null
    const nextUnreadAfter = cached?.unreadAfter ?? null
    loadedHistory.current = nextMsgs
    beforeRef.current = nextBefore
    unreadAfterRef.current = nextUnreadAfter
    setCommittedScopeKey(scopeKey)
    setHistory(nextMsgs)
    setBefore(nextBefore)
    setLoading(!complete)
    setUnreadAfter(nextUnreadAfter)
    setOptimisticMessages([])
    setLiveBotStream(null)
    setSettledBotOutgoingId(null)
    setAwayFromLatest(false)
    setUnseenBelow(0)
    setLoadError('')
    setOlder(false)
    onScopeResetUiRef.current('scope')
  }, [scopeKey, committedScopeKey])

  const replaceHistoryWindow = useCallback(
    (
      messages: ChatMessage[],
      order: number,
      cacheScope: string,
      nextBefore: number | null,
      nextUnreadAfter: number | null,
      hasLatestTail: boolean,
    ) => {
      messageReadOrder.current.clear()
      const map = new Map<string, ChatMessage>()
      for (const message of messages) {
        messageReadOrder.current.set(message.id, order)
        map.set(message.id, message)
      }
      const sorted = [...map.values()].sort((a, b) => a.sequence - b.sequence)
      hasLatestTailRef.current = hasLatestTail
      loadedHistory.current = sorted
      beforeRef.current = nextBefore
      unreadAfterRef.current = nextUnreadAfter
      writeGroupCache(cacheScope, { messages: sorted, nextBefore, unreadAfter: nextUnreadAfter, hasLatestTail })
      setHistory(sorted)
      setBefore(nextBefore)
      setUnreadAfter(nextUnreadAfter)
    },
    [],
  )

  const mergeHistory = useCallback(
    (
      messages: ChatMessage[],
      order: number,
      cacheScope?: string,
      cacheBefore?: number | null,
      cacheUnreadAfter?: number | null,
      cacheHasLatestTail?: boolean,
    ) => {
      setHistory((previous) => {
        const map = new Map(previous.map((message) => [message.id, message]))
        for (const message of messages) {
          if (
            (messageReadOrder.current.get(message.id) ?? 0) > order ||
            (message.editRevision ?? 0) < (map.get(message.id)?.editRevision ?? 0)
          ) {
            continue
          }
          messageReadOrder.current.set(message.id, order)
          map.set(message.id, message)
        }
        const next = [...map.values()].sort((a, b) => a.sequence - b.sequence)
        loadedHistory.current = next
        const tailFlag = cacheHasLatestTail ?? hasLatestTailRef.current
        hasLatestTailRef.current = tailFlag
        if (cacheScope) {
          writeGroupCache(cacheScope, {
            messages: next,
            nextBefore: cacheBefore ?? null,
            unreadAfter: cacheUnreadAfter ?? null,
            hasLatestTail: tailFlag,
          })
        }
        return next
      })
    },
    [],
  )

  const ctx: GroupHistoryStreamContext = {
    groupId: group.id, topicId, scopeKey, botMode, savedReadingRef, groupUnreadMetaRef,
    lastAckedSeqRef, loadedInitial, hasLatestTailRef, detachedTailRef, beforeRef, unreadAfterRef,
    loadedHistory, readOrder, messageReadOrder, scopeEpochRef, follow, latestBotOutgoingIdRef,
    replaceHistoryWindow, mergeHistory, setHistory, setBefore, setUnreadAfter, setLoading,
    setLoadError, setOlder, setAwayFromLatest, setUnseenBelow, setOptimisticMessages,
    setLiveBotStream, setSettledBotOutgoingId, setTopics,
  }

  useGroupHistoryFetch(ctx)
  const {
    loadOlder, markLatestRead, handleOptimisticSend, handleOptimisticResult, handleSavedEdit, jumpToLatestMessages,
  } = useGroupHistoryActions(ctx, {
    conversation, actions, transcript, viewport, history, before, older, unreadAfter,
    scopeUnread, scopeIncomingSequence, scopeReadSequence, awayFromLatest, unseenAnchor,
    prependAnchor, scrollTarget,
  })

  return {
    topics, scopeReadSequence, scopeUnread, history, setHistory, before, setBefore, unreadAfter,
    loading, loadError, setLoadError, older, awayFromLatest, setAwayFromLatest, unseenBelow,
    optimisticMessages, liveBotStream, setLiveBotStream, settledBotOutgoingId, setSettledBotOutgoingId,
    botGraceTick, setBotGraceTick, latestBotOutgoingIdRef, hasLatestTailRef, beforeRef, unreadAfterRef,
    loadedHistory, readOrder, positioned, follow, scrollTarget, sendingRef, replaceHistoryWindow,
    mergeHistory, loadOlder, markLatestRead, handleOptimisticSend, handleOptimisticResult,
    handleSavedEdit, jumpToLatestMessages,
  }
}
