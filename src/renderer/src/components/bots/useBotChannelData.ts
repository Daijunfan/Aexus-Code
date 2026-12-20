import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { ChatGroupView, ChatHistory, ChatMessage } from '../../../../shared/chat-groups'
import { messageKey } from '../../../../shared/messenger'
import type { Session, StoredSession } from '../../../../shared/types'
import { api } from '../../api'
import { translate as uiText } from '../../i18n'
import { createRefreshQueue } from '../../snapshot'
import { useMessengerActions, useMessengerMeta } from '../useMessenger'
import type { PublisherItem } from './BotChannelHeader'

const MAX_BOT_CHANNEL_CACHE = 24

type CachedBotChannel = { messages: ChatMessage[]; nextBefore: number | null; unreadAfter: number | null }
const recentBotChannels = new Map<string, CachedBotChannel>()

function readBotChannelCache(id: string): CachedBotChannel | undefined {
  const hit = recentBotChannels.get(id)
  if (!hit) return undefined
  recentBotChannels.delete(id)
  recentBotChannels.set(id, hit)
  return hit
}

function writeBotChannelCache(id: string, entry: CachedBotChannel) {
  recentBotChannels.delete(id)
  recentBotChannels.set(id, entry)
  while (recentBotChannels.size > MAX_BOT_CHANNEL_CACHE) {
    const oldest = recentBotChannels.keys().next().value
    if (oldest === undefined) break
    recentBotChannels.delete(oldest)
  }
}

export function useBotChannelData({
  group,
  conversation,
  feedKey,
  sessions,
  employeesById,
  selectedMembers,
  setSelectedMembers,
  savedOnly,
  query,
  followingRef,
  feedRef,
  view,
  onClearDetailMessage,
}: {
  group: ChatGroupView
  conversation: string
  feedKey: string
  sessions: Session[]
  employeesById: ReadonlyMap<string, StoredSession>
  selectedMembers: string[]
  setSelectedMembers: (ids: string[]) => void
  savedOnly: boolean
  query: string
  followingRef: RefObject<boolean>
  feedRef: RefObject<HTMLDivElement | null>
  view: string
  onClearDetailMessage: (id: string) => void
}) {
  const messengerActions = useMessengerActions()!
  const messengerMeta = useMessengerMeta()!

  const cachedInit = readBotChannelCache(group.id)
  const [history, setHistory] = useState<ChatMessage[]>(() => cachedInit?.messages ?? [])
  const [loading, setLoading] = useState(() => !cachedInit)
  const [before, setBefore] = useState<number | null>(() => cachedInit?.nextBefore ?? null)
  const [older, setOlder] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [unreadAfter, setUnreadAfter] = useState<number | null>(() => cachedInit?.unreadAfter ?? null)
  const [refreshing, setRefreshing] = useState(false)

  const loadedHistoryRef = useRef<ChatMessage[]>(history)
  loadedHistoryRef.current = history
  const beforeRef = useRef<number | null>(before)
  beforeRef.current = before
  const unreadAfterRef = useRef<number | null>(unreadAfter)
  unreadAfterRef.current = unreadAfter
  const loadedInitialRef = useRef(!!cachedInit)

  const mergeMessages = useCallback(
    (incoming: ChatMessage[], nextBefore: number | null, nextUnread: number | null) => {
      setHistory((prev) => {
        const byId = new Map(prev.map((m) => [m.id, m]))
        for (const msg of incoming) {
          const old = byId.get(msg.id)
          if (!old || (old.editRevision ?? 0) <= (msg.editRevision ?? 0)) byId.set(msg.id, msg)
        }
        const merged = [...byId.values()].sort((a, b) => a.sequence - b.sequence || a.createdAt - b.createdAt)
        writeBotChannelCache(group.id, { messages: merged, nextBefore, unreadAfter: nextUnread })
        return merged
      })
    },
    [group.id],
  )

  const fetchHistory = useCallback(async () => {
    try {
      const [page, metaGroup] = await Promise.all([
        api.call<ChatHistory>('chat.history', { id: group.id, limit: 100 }),
        api.call<ChatGroupView>('chat.get', { id: group.id }).catch(() => null),
      ])
      const derivedUnread = metaGroup?.unread ? metaGroup.readSequence : group.unread ? group.readSequence : null
      const nextUnread = loadedInitialRef.current ? unreadAfterRef.current : derivedUnread
      const nextBefore = loadedInitialRef.current ? beforeRef.current : page.nextBefore
      mergeMessages(page.messages, nextBefore, nextUnread)
      if (!loadedInitialRef.current) {
        beforeRef.current = page.nextBefore
        unreadAfterRef.current = nextUnread
        setBefore(page.nextBefore)
        setUnreadAfter(nextUnread)
        loadedInitialRef.current = true
      }
      setLoadError('')
    } catch (cause) {
      setLoadError((cause as Error).message)
    } finally {
      setLoading(false)
    }
  }, [group.id, group.unread, group.readSequence, mergeMessages])

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = createRefreshQueue(async () => {
      if (!alive) return
      await fetchHistory()
    })
    void refresh()
    const off = api.onEvent((event) => {
      if (event.channel === 'client:connected') {
        void refresh()
        return
      }
      if (event.channel !== 'chat:changed' || event.payload.id !== group.id) return
      if (!timer) {
        timer = setTimeout(() => {
          timer = undefined
          void refresh()
        }, 40)
      }
    })
    return () => {
      alive = false
      off()
      clearTimeout(timer)
    }
  }, [group.id, fetchHistory])

  const loadOlder = useCallback(async () => {
    if (!before || older) return
    setOlder(true)
    followingRef.current = false
    try {
      const page = await api.call<ChatHistory>('chat.history', { id: group.id, before, limit: 100 })
      mergeMessages(page.messages, page.nextBefore, unreadAfterRef.current)
      beforeRef.current = page.nextBefore
      setBefore(page.nextBefore)
      setLoadError('')
    } catch (cause) {
      setLoadError((cause as Error).message)
    } finally {
      setOlder(false)
    }
  }, [before, older, group.id, mergeMessages, followingRef])

  const refreshFeed = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await fetchHistory()
      if (view !== 'conversation') feedRef.current?.scrollTo({ top: 0, behavior: 'instant' })
    } finally {
      setRefreshing(false)
    }
  }, [fetchHistory, refreshing, view, feedRef])

  const activeSessionsByCard = useMemo(
    () => new Map(sessions.map((s) => [s.cardId ?? s.id, s])),
    [sessions],
  )

  const activeMessages = useMemo(
    () =>
      history.filter(
        (m) => !m.deletedAt && !messengerMeta.state.messages[messageKey(conversation, m.id)]?.hidden,
      ),
    [history, messengerMeta.state.messages, conversation],
  )

  const savedIds = useMemo(() => {
    const set = new Set<string>()
    for (const msg of activeMessages) {
      if (messengerMeta.state.messages[messageKey(conversation, msg.id)]?.saved) set.add(msg.id)
    }
    return set
  }, [activeMessages, messengerMeta.state.messages, conversation])

  const publishers = useMemo<PublisherItem[]>(() => {
    const counts = new Map<string, number>()
    for (const msg of activeMessages) {
      if (msg.author.kind === 'agent') {
        counts.set(msg.author.employeeId, (counts.get(msg.author.employeeId) ?? 0) + 1)
      }
    }
    return group.members.map((member) => {
      const card = employeesById.get(member.id)
      const live = activeSessionsByCard.get(member.id)
      const working = Boolean((live?.busy || live?.acknowledging) && !live?.approvals?.length)
      return {
        id: member.id,
        title: card?.title ?? member.title,
        card,
        working,
        postCount: counts.get(member.id) ?? 0,
      }
    })
  }, [group.members, employeesById, activeSessionsByCard, activeMessages])

  const workingPublishers = useMemo(() => publishers.filter((p) => p.working), [publishers])

  useEffect(() => {
    if (selectedMembers.some((id) => !publishers.some((p) => p.id === id))) {
      const valid = selectedMembers.filter((id) => publishers.some((p) => p.id === id))
      setSelectedMembers(valid)
      messengerActions.rememberChannelView(feedKey, { sourceIds: valid })
    }
  }, [publishers, selectedMembers, setSelectedMembers, feedKey, messengerActions])

  const visibleMessages = useMemo(() => {
    const selectedSet = selectedMembers.length ? new Set(selectedMembers) : null
    const needle = query.toLowerCase()
    return activeMessages.filter((msg) => {
      if (selectedSet) {
        if (msg.author.kind !== 'agent' || !selectedSet.has(msg.author.employeeId)) return false
      }
      if (savedOnly && !savedIds.has(msg.id)) return false
      if (needle) {
        const hay = `${msg.authorName} ${msg.text} ${(msg.attachments ?? []).map((a) => a.name).join(' ')}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
  }, [activeMessages, selectedMembers, savedOnly, savedIds, query])

  const newestFirstMessages = useMemo(
    () => [...visibleMessages].sort((a, b) => b.createdAt - a.createdAt || b.sequence - a.sequence),
    [visibleMessages],
  )

  const acknowledgeLatest = useCallback(
    async (passive = false) => {
      const last = loadedHistoryRef.current.at(-1)
      if (last) {
        const result = await api.call<{ acknowledged: boolean }>('chat.acknowledge', {
          id: group.id,
          messageId: last.id,
        })
        if (!result.acknowledged) {
          if (passive) return
          throw Error(uiText('Activate this window before marking messages as read.'))
        }
      }
      await messengerActions.conversations([conversation], { unread: false })
      unreadAfterRef.current = null
      setUnreadAfter(null)
    },
    [group.id, conversation, messengerActions],
  )

  const [withdrawTarget, setWithdrawTarget] = useState<ChatMessage | null>(null)
  const [withdrawBusy, setWithdrawBusy] = useState(false)
  const withdrawalsRef = useRef(new Set<string>())

  const withdrawMessage = useCallback((message: ChatMessage) => {
    setWithdrawTarget(message)
  }, [])

  const executeWithdraw = useCallback(
    async (message: ChatMessage) => {
      if (withdrawalsRef.current.has(message.id)) return
      withdrawalsRef.current.add(message.id)
      setLoadError('')
      try {
        await api.call('chat.message-trash', {
          id: group.id,
          messages: [{ id: message.id, expectedRevision: message.editRevision ?? 0 }],
        })
        const page = await api.call<ChatHistory>('chat.history', { id: group.id, around: message.id, limit: 1 })
        mergeMessages(page.messages, beforeRef.current, unreadAfterRef.current)
      } catch (cause) {
        try {
          const page = await api.call<ChatHistory>('chat.history', { id: group.id, around: message.id, limit: 1 })
          mergeMessages(page.messages, beforeRef.current, unreadAfterRef.current)
          if (!page.messages.find((item) => item.id === message.id)?.deletedAt) throw cause
        } catch {
          setLoadError((cause as Error).message)
          return
        }
      } finally {
        withdrawalsRef.current.delete(message.id)
      }
      onClearDetailMessage(message.id)
    },
    [group.id, mergeMessages, onClearDetailMessage],
  )

  const confirmWithdraw = useCallback(async () => {
    if (!withdrawTarget || withdrawBusy) return
    setWithdrawBusy(true)
    try {
      await executeWithdraw(withdrawTarget)
      setWithdrawTarget(null)
    } finally {
      setWithdrawBusy(false)
    }
  }, [withdrawTarget, withdrawBusy, executeWithdraw])

  return {
    history,
    loading,
    before,
    beforeRef,
    older,
    loadError,
    setLoadError,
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
  }
}
