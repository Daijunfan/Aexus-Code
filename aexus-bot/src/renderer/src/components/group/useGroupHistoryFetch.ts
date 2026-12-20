import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { ChatGroupView, ChatHistory, ChatMessage } from '../../../../shared/chat-groups'
import type { GroupTopic } from '../../../../shared/group-collaboration'
import { api } from '../../api'
import type { ReadingPosition } from '../../chat/useReadingPosition'
import { createRefreshQueue } from '../../snapshot'
import {
  bridgeBackwardToSequence,
  computeInitialGroupUnreadAfter,
  parseBotStreamEvent,
  writeGroupCache,
  writeTopicCache,
  type LiveBotStreamState,
} from './groupHistoryCache'

export type GroupUnreadMeta = {
  hasMeta: boolean
  scopeUnread: boolean
  scopeReadSequence: number
  scopeIncomingSequence: number
}

export type ReplaceGroupHistoryWindow = (
  messages: ChatMessage[],
  order: number,
  cacheScope: string,
  nextBefore: number | null,
  nextUnreadAfter: number | null,
  hasLatestTail: boolean,
) => void

export type MergeGroupHistory = (
  messages: ChatMessage[],
  order: number,
  cacheScope?: string,
  cacheBefore?: number | null,
  cacheUnreadAfter?: number | null,
  cacheHasLatestTail?: boolean,
) => void

export type GroupHistoryStreamContext = {
  groupId: string
  topicId: string
  scopeKey: string
  botMode: boolean
  savedReadingRef: MutableRefObject<ReadingPosition | null | undefined>
  groupUnreadMetaRef: MutableRefObject<GroupUnreadMeta>
  lastAckedSeqRef: MutableRefObject<number>
  loadedInitial: MutableRefObject<boolean>
  hasLatestTailRef: MutableRefObject<boolean>
  detachedTailRef: MutableRefObject<ChatHistory | null>
  beforeRef: MutableRefObject<number | null>
  unreadAfterRef: MutableRefObject<number | null>
  loadedHistory: MutableRefObject<ChatMessage[]>
  readOrder: MutableRefObject<number>
  messageReadOrder: MutableRefObject<Map<string, number>>
  scopeEpochRef: MutableRefObject<number>
  follow: MutableRefObject<boolean>
  latestBotOutgoingIdRef: MutableRefObject<string | null>
  replaceHistoryWindow: ReplaceGroupHistoryWindow
  mergeHistory: MergeGroupHistory
  setHistory: Dispatch<SetStateAction<ChatMessage[]>>
  setBefore: Dispatch<SetStateAction<number | null>>
  setUnreadAfter: Dispatch<SetStateAction<number | null>>
  setLoading: Dispatch<SetStateAction<boolean>>
  setLoadError: Dispatch<SetStateAction<string>>
  setOlder: Dispatch<SetStateAction<boolean>>
  setAwayFromLatest: Dispatch<SetStateAction<boolean>>
  setUnseenBelow: Dispatch<SetStateAction<number>>
  setOptimisticMessages: Dispatch<SetStateAction<ChatMessage[]>>
  setLiveBotStream: Dispatch<SetStateAction<LiveBotStreamState | null>>
  setSettledBotOutgoingId: Dispatch<SetStateAction<string | null>>
  setTopics: Dispatch<SetStateAction<(GroupTopic & { unread?: boolean })[]>>
}

export function useGroupHistoryFetch(ctx: GroupHistoryStreamContext) {
  const {
    groupId, topicId, scopeKey, botMode, savedReadingRef, groupUnreadMetaRef, lastAckedSeqRef,
    loadedInitial, hasLatestTailRef, detachedTailRef, beforeRef, unreadAfterRef, loadedHistory,
    readOrder, messageReadOrder, scopeEpochRef, follow, latestBotOutgoingIdRef,
    replaceHistoryWindow, mergeHistory, setBefore, setUnreadAfter, setLoading, setLoadError,
    setAwayFromLatest, setUnseenBelow, setLiveBotStream, setSettledBotOutgoingId, setTopics,
  } = ctx

  useEffect(() => {
    const myScope = scopeKey
    const myGroupId = groupId
    const myTopic = topicId
    const myTopicQuery = myTopic === 'all' ? {} : { topicId: myTopic }
    const myEpoch = ++scopeEpochRef.current
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let messageTimer: ReturnType<typeof setTimeout> | undefined
    const changed = new Set<string>()
    const isCurrent = () => alive && scopeEpochRef.current === myEpoch

    const refreshChanged = createRefreshQueue(async () => {
      if (!isCurrent()) return
      const ids = [...changed]
      changed.clear()
      await Promise.all(
        ids.map(async (id) => {
          const order = ++readOrder.current
          try {
            const page = await api.call<ChatHistory>('chat.history', { id: myGroupId, ...myTopicQuery, around: id, limit: 1 })
            if (isCurrent()) {
              mergeHistory(page.messages, order, myScope, beforeRef.current, unreadAfterRef.current, hasLatestTailRef.current)
            }
          } catch (cause) {
            if (isCurrent() && (messageReadOrder.current.get(id) ?? 0) <= order) {
              setLoadError((cause as Error).message)
            }
          }
        }),
      )
    })

    const refresh = createRefreshQueue(async () => {
      if (!isCurrent()) return
      try {
        const isInitial = !loadedInitial.current
        const needMeta = isInitial && !groupUnreadMetaRef.current.hasMeta
        const curSaved = savedReadingRef.current
        const wantAnchorId = isInitial && !curSaved?.following ? curSaved?.messageId : undefined
        const order = ++readOrder.current
        const [tailPage, reading] = await Promise.all([
          api.call<ChatHistory>('chat.history', { id: myGroupId, ...myTopicQuery, limit: 100 }),
          needMeta ? api.call<ChatGroupView>('chat.get', { id: myGroupId, ...myTopicQuery }) : Promise.resolve(null),
        ])
        if (!isCurrent()) return
        const computeInitialUnreadAfter = (msgs: ChatMessage[]) =>
          computeInitialGroupUnreadAfter(msgs, myTopic, lastAckedSeqRef.current, reading, groupUnreadMetaRef.current)

        if (isInitial) {
          let combinedMessages = tailPage.messages
          let resolvedBefore = tailPage.nextBefore
          let reachedLatestTail = true

          if (wantAnchorId && !tailPage.messages.some((m) => m.id === wantAnchorId) && tailPage.nextBefore !== null) {
            const aroundPage = await api
              .call<ChatHistory>('chat.history', { id: myGroupId, ...myTopicQuery, around: wantAnchorId, limit: 100 })
              .catch((cause) => {
                if ((cause as Error)?.message === 'Unknown group message') return null
                throw cause
              })
            if (!isCurrent()) return
            if (aroundPage && aroundPage.messages.length > 0) {
              const aroundMaxSeq = aroundPage.messages[aroundPage.messages.length - 1].sequence
              const tailMinSeq = tailPage.messages[0]?.sequence ?? Infinity
              if (tailMinSeq <= aroundMaxSeq + 1) {
                combinedMessages = [...aroundPage.messages, ...tailPage.messages]
                resolvedBefore = aroundPage.nextBefore
                reachedLatestTail = true
              } else {
                const bridged = await bridgeBackwardToSequence(myGroupId, myTopicQuery, tailPage.nextBefore, aroundMaxSeq + 1, isCurrent)
                if (!bridged || !isCurrent()) return
                if (bridged.contiguous) {
                  combinedMessages = [...aroundPage.messages, ...bridged.messages, ...tailPage.messages]
                  resolvedBefore = aroundPage.nextBefore
                  reachedLatestTail = true
                } else {
                  combinedMessages = aroundPage.messages
                  resolvedBefore = aroundPage.nextBefore
                  reachedLatestTail = false
                  detachedTailRef.current = tailPage
                  const tailMaxSeq = tailPage.messages.at(-1)?.sequence ?? aroundMaxSeq
                  setAwayFromLatest(true)
                  setUnseenBelow(Math.max(0, tailMaxSeq - aroundMaxSeq))
                }
              }
            }
          }

          const nextUnreadAfter = computeInitialUnreadAfter(combinedMessages)
          const commitOrder = ++readOrder.current
          if (loadedHistory.current.length > 0 && !reachedLatestTail) {
            replaceHistoryWindow(combinedMessages, commitOrder, myScope, resolvedBefore, nextUnreadAfter, false)
          } else {
            beforeRef.current = resolvedBefore
            unreadAfterRef.current = nextUnreadAfter
            hasLatestTailRef.current = reachedLatestTail
            mergeHistory(combinedMessages, commitOrder, myScope, resolvedBefore, nextUnreadAfter, reachedLatestTail)
            setBefore(resolvedBefore)
            setUnreadAfter(nextUnreadAfter)
          }
          loadedInitial.current = true
          setLoadError('')
          return
        }

        if (!hasLatestTailRef.current) {
          detachedTailRef.current = tailPage
          const windowMaxSeq = loadedHistory.current.at(-1)?.sequence ?? 0
          const tailMaxSeq = tailPage.messages.at(-1)?.sequence ?? windowMaxSeq
          if (follow.current) {
            const commitOrder = ++readOrder.current
            detachedTailRef.current = null
            replaceHistoryWindow(tailPage.messages, commitOrder, myScope, tailPage.nextBefore, unreadAfterRef.current, true)
          } else {
            setAwayFromLatest(true)
            setUnseenBelow(Math.max(0, tailMaxSeq - windowMaxSeq))
          }
          setLoadError('')
          return
        }

        const prevMaxSeq = loadedHistory.current.at(-1)?.sequence
        const tailMinSeq = tailPage.messages[0]?.sequence
        if (prevMaxSeq !== undefined && tailMinSeq !== undefined && tailMinSeq > prevMaxSeq + 1 && tailPage.nextBefore !== null) {
          const bridged = await bridgeBackwardToSequence(myGroupId, myTopicQuery, tailPage.nextBefore, prevMaxSeq + 1, isCurrent)
          if (!bridged || !isCurrent()) return
          const commitOrder = ++readOrder.current
          if (bridged.contiguous) {
            mergeHistory([...bridged.messages, ...tailPage.messages], commitOrder, myScope, beforeRef.current, unreadAfterRef.current, true)
          } else if (follow.current) {
            replaceHistoryWindow([...bridged.messages, ...tailPage.messages], commitOrder, myScope, bridged.nextBefore, unreadAfterRef.current, true)
          } else {
            hasLatestTailRef.current = false
            detachedTailRef.current = tailPage
            const tailMaxSeq = tailPage.messages.at(-1)?.sequence ?? prevMaxSeq
            writeGroupCache(myScope, {
              messages: loadedHistory.current,
              nextBefore: beforeRef.current,
              unreadAfter: unreadAfterRef.current,
              hasLatestTail: false,
            })
            setAwayFromLatest(true)
            setUnseenBelow(Math.max(0, tailMaxSeq - prevMaxSeq))
          }
          setLoadError('')
          return
        }

        const nextBefore = beforeRef.current ?? tailPage.nextBefore
        beforeRef.current = nextBefore
        mergeHistory(tailPage.messages, order, myScope, nextBefore, unreadAfterRef.current, true)
        setBefore((prev) => (prev === nextBefore ? prev : nextBefore))
        setLoadError('')
      } catch (cause) {
        if (isCurrent()) setLoadError((cause as Error).message)
      } finally {
        if (isCurrent()) setLoading(false)
      }
    })

    void refresh()
    const scheduleRefresh = () => {
      if (!timer) {
        timer = setTimeout(() => {
          timer = undefined
          void refresh()
        }, 35)
      }
    }
    const off = api.onEvent((event) => {
      if (event.channel === 'client:connected') {
        void refresh()
        return
      }
      if (event.channel !== 'chat:changed' || event.payload.id !== myGroupId) return
      const evTopic = (event.payload as { topicId?: string }).topicId
      if (evTopic && myTopic !== 'all' && evTopic !== myTopic) return
      const id = event.payload.kind === 'published' ? undefined : (event.payload.editedMessageId ?? event.payload.messageId)
      if (id) {
        if (!loadedHistory.current.some((message) => message.id === id)) {
          if (hasLatestTailRef.current || !loadedInitial.current) scheduleRefresh()
          return
        }
        changed.add(id)
        if (!messageTimer) {
          messageTimer = setTimeout(() => {
            messageTimer = undefined
            void refreshChanged()
          }, 35)
        }
        return
      }
      scheduleRefresh()
    })
    return () => {
      alive = false
      scopeEpochRef.current++
      off()
      clearTimeout(timer)
      clearTimeout(messageTimer)
    }
  }, [groupId, topicId, scopeKey, mergeHistory, replaceHistoryWindow])

  useEffect(() => {
    if (!botMode) return
    const myGroupId = groupId
    return api.onEvent((event) => {
      if (event.channel !== 'bot:stream') return
      const payload = event.payload as Parameters<typeof parseBotStreamEvent>[0]
      if (!payload || payload.botId !== myGroupId) return
      parseBotStreamEvent(payload, setLiveBotStream, () => {
        if (latestBotOutgoingIdRef.current) setSettledBotOutgoingId(latestBotOutgoingIdRef.current)
      })
    })
  }, [botMode, groupId])

  useEffect(() => {
    if (botMode) return
    let active = true
    const myGroupId = groupId
    const refresh = createRefreshQueue(async () => {
      const value = await api.call<GroupTopic[]>('chat.topic-list', { id: myGroupId, includeArchived: true })
      if (active) {
        writeTopicCache(myGroupId, value)
        setTopics(value)
      }
    })
    void refresh().catch((cause) => {
      if (active) setLoadError(cause.message)
    })
    const off = api.onEvent((event) => {
      if (event.channel === 'chat:changed' && event.payload.id === myGroupId) {
        void refresh().catch((cause) => {
          if (active) setLoadError(cause.message)
        })
      }
    })
    return () => {
      active = false
      off()
    }
  }, [groupId, botMode])
}
