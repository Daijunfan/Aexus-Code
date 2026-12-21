import { useCallback, useEffect, useLayoutEffect, type MutableRefObject } from 'react'
import type { ChatHistory, ChatMessage } from '../../../../shared/chat-groups'
import { api } from '../../api'
import type { MessageViewportHandle } from '../../chat/MessageViewport'
import { motionAllowed } from '../../chat/surfaceMotion'
import { translate as uiText } from '../../i18n'
import type { MessengerActions } from '../useMessenger'
import { writeGroupCache } from './groupHistoryCache'
import type { GroupDraft } from './useGroupComposerSend'
import type { GroupHistoryStreamContext } from './useGroupHistoryFetch'

export type DisplayMessage = ChatMessage & { pendingAttachments?: Pick<GroupDraft, 'images' | 'files'> }

export function useGroupHistoryActions(
  ctx: GroupHistoryStreamContext,
  params: {
    conversation: string; actions: MessengerActions
    transcript: MutableRefObject<HTMLDivElement | null>; viewport: MutableRefObject<MessageViewportHandle | null>
    history: ChatMessage[]; before: number | null; older: boolean; unreadAfter: number | null
    scopeUnread: boolean; scopeIncomingSequence: number; scopeReadSequence: number; awayFromLatest: boolean
    unseenAnchor: MutableRefObject<string | undefined>
    prependAnchor: MutableRefObject<{ id: string; top: number } | null>
    scrollTarget: MutableRefObject<number | null>
  },
) {
  const {
    groupId, topicId, scopeKey, loadedInitial, follow, readOrder, beforeRef, unreadAfterRef,
    hasLatestTailRef, detachedTailRef, loadedHistory, lastAckedSeqRef, replaceHistoryWindow,
    mergeHistory, setHistory, setBefore, setUnreadAfter, setOlder, setLoadError,
    setAwayFromLatest, setUnseenBelow, setOptimisticMessages,
  } = ctx
  const {
    conversation, actions, transcript, viewport, history, before, older, unreadAfter,
    scopeUnread, scopeIncomingSequence, scopeReadSequence, awayFromLatest, unseenAnchor,
    prependAnchor, scrollTarget,
  } = params
  const topicQuery = topicId === 'all' ? {} : { topicId }

  useEffect(() => {
    if (loadedInitial.current && unreadAfter === null && scopeUnread && !follow.current) {
      unreadAfterRef.current = scopeReadSequence
      setUnreadAfter(scopeReadSequence)
    }
  }, [scopeUnread, scopeIncomingSequence, scopeReadSequence, unreadAfter])

  useEffect(() => {
    const lastId = history.at(-1)?.id
    if (!awayFromLatest) {
      unseenAnchor.current = lastId
      setUnseenBelow(0)
      return
    }
    const prevId = unseenAnchor.current
    if (lastId && prevId && lastId !== prevId) {
      const idx = history.findIndex((message) => message.id === prevId)
      if (idx >= 0) {
        const added = history.slice(idx + 1).filter((message) => !message.deletedAt).length
        if (added > 0) setUnseenBelow((count) => count + added)
      }
      unseenAnchor.current = lastId
    } else if (lastId && !prevId) {
      unseenAnchor.current = lastId
    }
  }, [awayFromLatest, history])

  useLayoutEffect(() => {
    const anchor = prependAnchor.current
    const el = transcript.current
    if (!anchor || !el) return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        prependAnchor.current = null
        const row = Array.from(el.querySelectorAll<HTMLElement>('[data-chat-item]')).find(
          (node) => node.dataset.chatItem === anchor.id,
        )
        if (row) {
          const box = el.getBoundingClientRect()
          const scale = box.height / el.offsetHeight || 1
          el.scrollTop += (row.getBoundingClientRect().top - box.top) / scale - anchor.top
          scrollTarget.current = el.scrollTop
        }
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [history, transcript])

  const loadOlder = useCallback(async () => {
    if (!before || older) return
    setOlder(true)
    const el = transcript.current
    const top = el?.scrollTop ?? 0
    const height = el?.scrollHeight ?? 0
    follow.current = false
    try {
      const order = ++readOrder.current
      const page = await api.call<ChatHistory>('chat.history', { id: groupId, ...topicQuery, before, limit: 100 })
      if (el && viewport.current?.managed) {
        const box = el.getBoundingClientRect()
        const scale = box.height / el.offsetHeight || 1
        const row = Array.from(el.querySelectorAll<HTMLElement>('[data-chat-item]')).find(
          (node) => node.getBoundingClientRect().bottom > box.top,
        )
        if (row) prependAnchor.current = { id: row.dataset.chatItem!, top: (row.getBoundingClientRect().top - box.top) / scale }
      }
      mergeHistory(page.messages, order, scopeKey, page.nextBefore, unreadAfterRef.current, hasLatestTailRef.current)
      beforeRef.current = page.nextBefore
      setBefore(page.nextBefore)
      setLoadError('')
      if (!viewport.current?.managed) {
        requestAnimationFrame(() => {
          if (el) el.scrollTop = top + el.scrollHeight - height
        })
      }
    } catch (cause) {
      setLoadError((cause as Error).message)
    } finally {
      setOlder(false)
    }
  }, [before, older, groupId, topicId, scopeKey, mergeHistory, transcript, viewport])

  const markLatestRead = useCallback(
    async (passive = false) => {
      if (!hasLatestTailRef.current) return
      const last = loadedHistory.current.at(-1)
      if (last) {
        const result = await api.call<{ acknowledged: boolean }>('chat.acknowledge', {
          id: groupId,
          ...topicQuery,
          messageId: last.id,
        })
        if (!result.acknowledged) {
          if (passive) return
          throw Error(uiText('Activate this window before marking messages as read.'))
        }
        lastAckedSeqRef.current = Math.max(lastAckedSeqRef.current, last.sequence)
      }
      if (!(await actions.conversations([conversation], { unread: false }))) {
        throw Error(uiText('Could not update the unread reminder. Try again.'))
      }
      unreadAfterRef.current = null
      setUnreadAfter(null)
      writeGroupCache(scopeKey, {
        messages: loadedHistory.current,
        nextBefore: beforeRef.current,
        unreadAfter: null,
        hasLatestTail: hasLatestTailRef.current,
      })
    },
    [groupId, topicId, actions, conversation, scopeKey],
  )

  const handleOptimisticSend = useCallback(
    (draft: GroupDraft) => {
      const lastSeq = loadedHistory.current.at(-1)?.sequence ?? 0
      const optimistic: DisplayMessage = {
        id: `optimistic:${draft.clientMessageId}`,
        sequence: lastSeq + 0.5,
        kind: 'message',
        author: { kind: 'operator' },
        authorName: uiText('You'),
        text: draft.text.trim(),
        pendingAttachments: { images: draft.images, files: draft.files },
        mentions: [],
        deliveries: [],
        fingerprint: draft.clientMessageId,
        createdAt: Date.now(),
        clientMessageId: draft.clientMessageId,
        bot: { delivery: 'sending', remoteId: '', revision: '0' },
      }
      setOptimisticMessages((prev) => [...prev, optimistic])
      requestAnimationFrame(() => {
        if (follow.current) viewport.current?.scrollToEnd()
      })
    },
    [viewport],
  )

  const handleOptimisticResult = useCallback(
    (clientMessageId: string, message?: ChatMessage) => {
      if (message) mergeHistory([message], ++readOrder.current, scopeKey, beforeRef.current, unreadAfterRef.current)
      setOptimisticMessages((prev) => prev.filter((item) => item.clientMessageId !== clientMessageId))
    },
    [mergeHistory, scopeKey],
  )

  const handleSavedEdit = useCallback(
    (updated: ChatMessage) => {
      setHistory((previous) => {
        const next = previous.map((message) =>
          message.id === updated.id && (message.editRevision ?? 0) <= (updated.editRevision ?? 0) ? updated : message,
        )
        loadedHistory.current = next
        writeGroupCache(scopeKey, {
          messages: next,
          nextBefore: beforeRef.current,
          unreadAfter: unreadAfterRef.current,
          hasLatestTail: hasLatestTailRef.current,
        })
        return next
      })
    },
    [scopeKey],
  )

  const jumpToLatestMessages = useCallback(
    async (acknowledgeBottom: () => Promise<unknown>) => {
      follow.current = true
      setAwayFromLatest(false)
      setUnseenBelow(0)
      if (!hasLatestTailRef.current) {
        const cachedTail = detachedTailRef.current
        detachedTailRef.current = null
        const tail = cachedTail ?? (await api.call<ChatHistory>('chat.history', { id: groupId, ...topicQuery, limit: 100 }))
        replaceHistoryWindow(tail.messages, ++readOrder.current, scopeKey, tail.nextBefore, unreadAfterRef.current, true)
        requestAnimationFrame(() => {
          viewport.current?.scrollToEnd()
          void acknowledgeBottom()
        })
        return
      }
      viewport.current?.scrollToEnd(motionAllowed() ? { behavior: 'smooth' } : undefined)
      void acknowledgeBottom()
    },
    [groupId, topicId, scopeKey, replaceHistoryWindow, viewport],
  )

  return { loadOlder, markLatestRead, handleOptimisticSend, handleOptimisticResult, handleSavedEdit, jumpToLatestMessages }
}
