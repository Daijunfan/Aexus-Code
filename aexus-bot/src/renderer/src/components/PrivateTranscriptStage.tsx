import { Fragment, memo, useMemo, type MutableRefObject } from 'react'
import { PrivateMessageRow } from './MessageIdentity'
import { UnreadDivider } from '../chat/UnreadDivider'
import { MessageViewport, type MessageViewportHandle } from '../chat/MessageViewport'
import { translate as uiText, useI18n, interfaceLanguage } from '../i18n'
import { conversationKey, messageKey } from '../../../shared/messenger'
import { MessageAvatar } from './MessageView'
import { MessageDate } from '../chat/MessageActions'
import { messageTime } from '../../../shared/messages'
import { replyAuthor } from '../chat/ReplyPreview'
import type { Item, Session, Store, StoredSession } from '../../../shared/types'
import type { MessageQuote } from '../../../shared/message-quotes'
import { EngineMark } from './EngineMark'
import { useReplyRead } from '../chat/useReplyRead'
import { Turn } from '../chat/Chat'

const wording = (english: string, chinese: string) => (interfaceLanguage() === 'en' ? english : chinese)

export type PrivateTranscriptProps = {
  transcriptRef: MutableRefObject<HTMLDivElement | null>
  viewportRef: MutableRefObject<MessageViewportHandle | null>
  workReceiptEnabled: boolean
  messageMode: boolean
  readingKey?: string
  readingRestoring: boolean
  privateMessagesReady: boolean
  opening: boolean
  jumpingToReading: boolean
  privatePositionedRef: MutableRefObject<boolean>
  transcriptScrollRef: MutableRefObject<{ employee?: string; follow: boolean; targetTop?: number }>
  onRememberReading: () => void
  onLoadOlder: () => void
  onReachLatest: () => void
  hasNextBefore: boolean
  onInterruptEntry: () => void
  onAwayFromLatest: (away: boolean) => void
  displayItems: Item[]
  active: Session
  employee: StoredSession
  liveActive?: Session
  /** @deprecated Consumes appStore selectors directly */
  store?: Store
  dateMarkers: Map<string, number>
  unreadEntry: { key?: string; id?: string }
  hiddenMessages: Record<string, { hidden?: boolean } | undefined>
  bubbleGroups: Map<string, any>
  onRetry: (item: Extract<Item, { role: 'user' }>) => Promise<void>
  chooseReply: (item: Item, quote?: MessageQuote) => void
  authorNames: Record<string, string>
  privateIncoming?: { messageId: string; sequence: number }
}

export const PrivateTranscript = memo(function PrivateTranscript({
  transcriptRef,
  workReceiptEnabled,
  viewportRef,
  messageMode,
  readingKey,
  readingRestoring,
  privateMessagesReady,
  opening,
  jumpingToReading,
  privatePositionedRef,
  transcriptScrollRef,
  onRememberReading,
  onLoadOlder,
  onReachLatest,
  hasNextBefore,
  onInterruptEntry,
  onAwayFromLatest,
  displayItems,
  active,
  employee,
  liveActive,
  store,
  dateMarkers,
  unreadEntry,
  hiddenMessages,
  bubbleGroups,
  chooseReply,
  onRetry,
  authorNames,
  privateIncoming,
}: PrivateTranscriptProps) {
  useI18n()
  const queuePositions = useMemo(() => {
    if (!messageMode || !active.pendingMessages?.length) return
    // Direct entries and session queue items have different IDs but share FIFO order.
    const positions = active.pendingMessages.flatMap((m, i) => m.sourceView === 'messages' ? [i + 1] : [])
    const queued = displayItems.filter(item => item.role === 'user' && item.delivery?.state === 'queued')
    if (queued.length !== positions.length) return
    return new Map(queued.map((item, i) => [item.id, positions[i]]))
  }, [messageMode, active.pendingMessages, displayItems])
  // The workbench may remount its transcript while the conversation itself stays mounted.
  useReplyRead(transcriptRef, employee.id, employee.lastReply,
    workReceiptEnabled && active.items.some(item => item.id === employee.lastReply?.itemId))
  return (
    <div
      key={messageMode ? readingKey : undefined}
      className="transcript"
      data-reading-key={readingKey}
      aria-busy={messageMode ? readingRestoring || !privateMessagesReady || opening : undefined}
      ref={transcriptRef}
      tabIndex={messageMode ? 0 : undefined}
      aria-label={messageMode ? uiText('Private messages') : undefined}
      onScroll={(event) => {
        const el = event.currentTarget
        const gap = el.scrollHeight - el.clientHeight - el.scrollTop
        if (
          !readingRestoring &&
          !jumpingToReading &&
          Math.abs(el.scrollTop - (transcriptScrollRef.current.targetTop ?? -Infinity)) > 1 &&
          (!messageMode || privatePositionedRef.current || gap >= 4)
        ) {
          transcriptScrollRef.current.follow = gap < 4
          if (gap < 4) transcriptScrollRef.current.targetTop = el.scrollTop
        }
        onAwayFromLatest(gap > 80)
        if (messageMode) {
          onRememberReading()
          if (gap < 4 && privatePositionedRef.current) {
            onReachLatest()
          } else if (el.scrollTop < 80 && privatePositionedRef.current && !transcriptScrollRef.current.follow && hasNextBefore) {
            onLoadOlder()
          }
        }
      }}
      onPointerDown={() => {
        if (messageMode) transcriptScrollRef.current.follow = false
        onInterruptEntry()
      }}
      onTouchStart={() => {
        if (messageMode) transcriptScrollRef.current.follow = false
        onInterruptEntry()
      }}
      onKeyDown={(event) => {
        if (
          ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key) &&
          !(event.target as Element).closest('input,textarea,[contenteditable=true]')
        ) {
          if (messageMode) {
            if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) transcriptScrollRef.current.follow = false
            else if (event.key === 'End') transcriptScrollRef.current.follow = true
          }
          onInterruptEntry()
        }
      }}
      onWheel={(event) => {
        onInterruptEntry()
        if (event.deltaY < 0 && event.currentTarget.scrollTop > 0) transcriptScrollRef.current.follow = false
      }}
    >
      {!displayItems.length && !active.busy && (!messageMode || privateMessagesReady) && (
        <div className="conversation-empty">
          {messageMode ? <MessageAvatar employee={employee} large /> : <EngineMark engine={active.engine} size={48} />}
          <div className="panel-eyebrow">{uiText('YOUR NEXT IDEA STARTS HERE')}</div>
          <h1>{messageMode ? uiText('Message {0}', [active.title]) : uiText('What are we building?')}</h1>
          <p>
            {liveActive
              ? messageMode
                ? uiText('{0} is ready. What would you like to work on?', [active.title])
                : wording(`${active.title} is ready — tell them what to do next.`, `${active.title} 已就绪，说说接下来要做什么。`)
              : opening
                ? wording('Connecting to the workspace…', '正在连接工作环境…')
                : employee.workspaceError
                  ? wording('Check the workspace to begin.', '检查工作目录后，就可以开始对话。')
                  : uiText(messageMode ? 'Send a message to reconnect.' : 'Offline')}
          </p>
        </div>
      )}
      <MessageViewport
        key={employee.id}
        items={displayItems}
        scrollRef={transcriptRef}
        apiRef={viewportRef}
        enabled
        renderAllBelow={24}
        following={() => transcriptScrollRef.current.follow}
        onProgrammaticScroll={(top) => {
          transcriptScrollRef.current.targetTop = top
          onRememberReading()
        }}
        renderItem={(item, index) => (
          <Fragment key={item.id}>
            {messageMode && dateMarkers.has(item.id) && <MessageDate value={dateMarkers.get(item.id)!} />}
            {messageMode &&
              unreadEntry.key === employee.id &&
              unreadEntry.id === item.id &&
              !hiddenMessages[messageKey(conversationKey('employee', employee.id), item.id)]?.hidden && (
                <UnreadDivider reply />
              )}
            <PrivateMessageRow
              item={item}
              employee={messageMode ? employee : undefined}
              store={store}
              bubbleGroup={messageMode ? bubbleGroups.get(item.id) : undefined}
            >
              <Turn
                item={item}
                queuePosition={queuePositions?.get(item.id)}
                streaming={active.busy && item.role === 'assistant' && index === displayItems.length - 1}
                bubbleGroup={messageMode ? bubbleGroups.get(item.id) : undefined}
                onReply={messageMode ? chooseReply : undefined}
                onRetry={messageMode ? onRetry : undefined}
                conversationEmployee={employee.id}
                requestAuthor={
                  item.role === 'user' && item.author?.kind === 'agent'
                    ? authorNames[item.author.employeeId] ?? uiText('Former teammate')
                    : undefined
                }
                replyAuthor={
                  item.role === 'user' && item.reply
                    ? replyAuthor(item.reply, employee.title ?? uiText('Teammate'), authorNames)
                    : undefined
                }
                messageEmployee={messageMode ? employee.id : undefined}
                messageAuthor={employee.title}
                timestamp={messageMode ? messageTime(item, employee.lastReply) : undefined}
                replyId={
                  messageMode && privateIncoming?.messageId === item.id
                    ? privateIncoming.messageId
                    : item.id === employee.lastReply?.itemId
                      ? employee.lastReply.id
                      : undefined
                }
              />
            </PrivateMessageRow>
          </Fragment>
        )}
      />
      {!messageMode && active.error && <div className="error">{active.error}</div>}
    </div>
  )
})

export const PrivateTranscriptStage = PrivateTranscript
