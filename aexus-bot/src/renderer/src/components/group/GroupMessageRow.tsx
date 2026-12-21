import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isBotChannel, type ChatGroupView, type ChatMessage } from '../../../../shared/chat-groups'
import { plainMessagePreview, type MessengerProfile } from '../../../../shared/messenger'
import type { Store } from '../../../../shared/types'
import { MessageActions, MessageDate } from '../../chat/MessageActions'
import { MessageFile } from '../../chat/MessageAttachments'
import { MessageBubbleTail } from '../../chat/MessageBubbleTail'
import { MessageImages } from '../../chat/MessageImage'
import { emojiCount, messageLayout, type BubbleGroup } from '../../chat/messagePresentation'
import { MessageReceipt, type DeliveryMemberInfo } from '../../chat/MessageReceipt'
import { MessageRichBody } from '../../chat/MessageRichBody'
import { MessageVisualCards } from '../../chat/MessageVisualCard'
import { ReplyPreview, replyAuthor } from '../../chat/ReplyPreview'
import { UnreadDivider } from '../../chat/UnreadDivider'
import { interfaceLanguage, translate as uiText, useI18n } from '../../i18n'
import { formatMessageClock, formatMessageDateTime } from '../../message-time'
import { resolveScopedRoot, useHostRuntime } from '../../runtime/hostContext'
import { useEmployeesMap } from '../../state/appStore'
import { ChatSkillBadges } from '../bots/ChatSkillBadges'
import { ChatQuestionCard } from '../ChatQuestions'
import { ConversationNoticeBadge } from '../ConversationNotice'
import { GroupChecklistCard, GroupPollCard } from '../GroupCards'
import { Icon } from '../Icon'
import { MessageAuthorAvatar, resolveChannelPublisherFallback } from '../MessageIdentity'
import type { DisplayMessage } from './useGroupHistoryActions'
import { MessageCheckbox } from '../MessageSelectionBar'

export type GroupMessageRowProps = {
  message: DisplayMessage
  group: ChatGroupView
  propStore?: Store
  conversation: string
  botMode: boolean
  bot: ChatGroupView['bot']
  botAuthorName?: string
  renderBotAuthorAvatar?: (opts?: {
    authorAgentId?: string
    authorName?: string
    state?: 'idle' | 'working' | 'responding'
  }) => ReactNode
  renderBotRowNotice?: (message: ChatMessage) => ReactNode
  botReplied?: boolean
  isBotReplyFlag: boolean
  bubbleGroup?: BubbleGroup
  hidden: boolean
  selecting: boolean
  selected: boolean
  isNewest: boolean
  showDate: boolean
  isFirstUnread: boolean
  hasEarlierUnread: boolean
  older: boolean
  replyTargetMessage?: ChatMessage
  names: Record<string, string>
  profile?: MessengerProfile
  canEdit: boolean
  canReply: boolean
  onLoadOlder: () => void
  onUnhide: (id: string) => void
  onToggleSelection: (id: string) => void
  onNavigateReply: (reply: NonNullable<ChatMessage['reply']>, messageId: string) => void
  onJumpReply: (message: ChatMessage) => void
  onOpenThread: (id: string) => void
  onWithdraw: (message: ChatMessage) => void
  onChooseReply: (message: ChatMessage) => void
  onStartEdit: (message: ChatMessage) => void
  onPrivate: (id: string) => void
  onPeekEmployee?: (id: string) => void
  deliveryMembers: DeliveryMemberInfo[]
  memberName: (id: string) => string
  onRetryDeliveries: (messageId: string, employeeIds: string[]) => Promise<void>
  onReassignDelivery: (messageId: string, fromEmployeeId: string, toEmployeeId: string) => Promise<void>
  onSteerDeliveries?: (
    messageId: string,
    employeeIds?: string[],
  ) => Promise<{ steeredEmployeeIds: string[]; skipped?: { employeeId: string; reason: string }[] }>
  onHandoff?: (message: ChatMessage) => void
}

export const GroupMessageRow = memo(function GroupMessageRow({
  message,
  group,
  propStore,
  conversation,
  botMode,
  bot,
  botAuthorName,
  renderBotAuthorAvatar,
  renderBotRowNotice,
  botReplied,
  isBotReplyFlag,
  bubbleGroup,
  hidden,
  selecting,
  selected,
  isNewest,
  showDate,
  isFirstUnread,
  hasEarlierUnread,
  older,
  replyTargetMessage,
  names,
  profile,
  canEdit,
  canReply,
  onLoadOlder,
  onUnhide,
  onToggleSelection,
  onNavigateReply,
  onJumpReply,
  onOpenThread,
  onWithdraw,
  onChooseReply,
  onStartEdit,
  onPrivate,
  onPeekEmployee,
  deliveryMembers,
  memberName,
  onRetryDeliveries,
  onReassignDelivery,
  onSteerDeliveries,
  onHandoff,
}: GroupMessageRowProps) {
  useI18n()
  const hostRuntime = useHostRuntime()
  const rowRef = useRef<HTMLDivElement>(null)
  const hasSkills = Boolean(message.skills?.length)
  const [, setThemeTick] = useState(0)
  useEffect(() => {
    if (!hasSkills || typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const target = hostRuntime.rootElement ?? resolveScopedRoot(rowRef.current)
    const observer = new MutationObserver(() => setThemeTick((v) => v + 1))
    observer.observe(target, { attributes: true, attributeFilter: ['data-theme', 'data-shell-theme'] })
    return () => observer.disconnect()
  }, [hasSkills, hostRuntime.rootElement])
  const employeesMap = useEmployeesMap()
  const isActiveEmployee = (id: string) => {
    if (propStore) return propStore.sessions.some((card) => card.id === id && !card.deleting)
    const card = employeesMap.get(id)
    return Boolean(card && !card.deleting)
  }

  const imagePaths = useMemo(() => {
    const cardImages = new Set(
      (message.visualCards ?? []).flatMap((c) => (c.images ?? []).map((img) => img.path).filter(Boolean)),
    )
    return (message.attachments ?? [])
      .filter((file) => file.kind === 'image' && !cardImages.has(file.path))
      .map((file) => file.path)
  }, [message.attachments, message.visualCards])

  const imageDimensions = useMemo(() => {
    const entries = (message.attachments ?? [])
      .filter((file) => file.kind === 'image' && typeof file.width === 'number' && typeof file.height === 'number')
      .map((file) => [file.path, { width: file.width!, height: file.height! }] as const)
    return entries.length ? Object.fromEntries(entries) : undefined
  }, [message.attachments])

  const allImagePaths = useMemo(
    () => (message.attachments ?? []).filter((file) => file.kind === 'image').map((file) => file.path),
    [message.attachments],
  )
  const fileAttachments = useMemo(
    () => (message.attachments ?? []).filter((file) => file.kind === 'file'),
    [message.attachments],
  )
  const canOpenAgent =
    message.author.kind === 'agent' && isActiveEmployee((message.author as { employeeId: string }).employeeId)

  if (hidden) {
    return (
      <div className="message-hidden" data-chat-item={message.id}>
        <Icon name="eye-closed" />
        {uiText('Message hidden for you')}
        <button onClick={() => onUnhide(message.id)}>{uiText('Show message')}</button>
      </div>
    )
  }

  const channelModeRow = isBotChannel(group)
  const channelFallback =
    channelModeRow && message.author.kind === 'agent'
      ? resolveChannelPublisherFallback(group, propStore, message.authorName)
      : undefined

  return (
    <Fragment>
      {showDate && <MessageDate value={message.createdAt} />}
      {isFirstUnread && <UnreadDivider earlier={hasEarlierUnread ? onLoadOlder : undefined} loading={older} />}
      {message.deletedAt ? (
        <div
          className="group-message-withdrawn"
          data-chat-item={message.id}
          data-group-message={message.id}
          title={formatMessageDateTime(message.deletedAt, true)}
        >
          <span>{uiText(message.deletedBy ? 'Message withdrawn' : 'Message expired')}</span>
          {isNewest && <span className="reply-seen-marker" data-group-read={message.id} />}
        </div>
      ) : (
        <div ref={rowRef} className={`group-message-row ${isBotReplyFlag ? 'is-incoming' : 'is-outgoing'}`} data-bubble-group={bubbleGroup}>
          {botMode && isBotReplyFlag && renderBotAuthorAvatar ? (
            renderBotAuthorAvatar({
              authorAgentId: message.bot?.authorAgentId,
              authorName: message.authorName,
              state: message.bot?.generating ? 'responding' : 'idle',
            })
          ) : (
            <MessageAuthorAvatar
              author={message.author}
              authorName={message.authorName}
              authorAvatar={message.authorAvatar}
              authorColor={message.authorColor}
              fallbackEmployee={channelFallback}
              store={propStore}
              profile={profile}
            />
          )}
          <article
            data-message-layout={messageLayout(message.text)}
            data-sticker={
              (!message.text &&
                message.attachments?.length === 1 &&
                message.attachments[0].kind === 'image' &&
                message.attachments[0].name.startsWith('sticker-')) ||
              undefined
            }
            data-emoji-count={
              !message.reply && !message.replyTo && !message.attachments?.length && !message.mentions.length
                ? emojiCount(message.text)
                : undefined
            }
            data-bubble-group={bubbleGroup}
            data-selecting={selecting || undefined}
            data-selected={selected || undefined}
            onClickCapture={(event) => {
              if (
                selecting &&
                event.currentTarget.contains(event.target as Node) &&
                !(event.target as Element).closest('.message-select-toggle')
              ) {
                event.preventDefault()
                event.stopPropagation()
                onToggleSelection(message.id)
              }
            }}
            data-chat-item={message.id}
            className={`group-message ${isBotReplyFlag ? 'from-employee' : 'from-user'}`}
            data-group-message={message.id}
          >
            <MessageBubbleTail />
            <MessageCheckbox conversation={conversation} id={message.id} />
            <div className="group-message-heading">
              <strong>
                {botMode && isBotReplyFlag
                  ? (botAuthorName || (bot!.kind === 'private' ? group.name : message.authorName))
                  : message.author.kind === 'operator'
                    ? uiText('You')
                    : message.authorName}
              </strong>
              {!['message', 'summary'].includes(message.kind) && !message.pollId && !message.checklistId && (
                <span className={`group-kind kind-${message.kind}`}>{uiText(message.kind)}</span>
              )}
            </div>
            {message.reply ? (
              <ReplyPreview
                reply={message.reply}
                author={replyAuthor(message.reply, '', names)}
                onNavigate={() => onNavigateReply(message.reply!, message.id)}
              />
            ) : (
              message.replyTo &&
              (() => {
                const quotedSnippet =
                  message.replyQuote?.text ?? (replyTargetMessage?.text ? plainMessagePreview(replyTargetMessage.text) : '')
                const targetAuthor = replyTargetMessage
                  ? replyTargetMessage.author.kind === 'operator'
                    ? uiText('You')
                    : botMode && bot?.kind === 'private'
                      ? group.name
                      : replyTargetMessage.authorName
                  : undefined
                return (
                  <button className="group-reply-link" onClick={() => onJumpReply(message)}>
                    <strong>
                      {uiText('Replying to')} {targetAuthor ?? uiText('an earlier message')}
                    </strong>
                    {quotedSnippet && <small>{quotedSnippet}</small>}
                  </button>
                )
              })()
            )}
            <ConversationNoticeBadge notice={message.notice} />
            {hasSkills && (
              <ChatSkillBadges
                skills={message.skills!}
                isZh={interfaceLanguage() === 'zh-CN'}
                theme={(() => {
                  if (hostRuntime.themeSource === 'host' && hostRuntime.hostTheme) {
                    return hostRuntime.hostTheme
                  }
                  if (typeof document === 'undefined' && !hostRuntime.rootElement) return 'light'
                  const scopedRoot = hostRuntime.rootElement ?? resolveScopedRoot(rowRef.current)
                  const shell = scopedRoot.getAttribute('data-shell-theme')
                  if (shell === 'dark') return 'dark'
                  if (shell === 'light') return 'light'
                  const attrTheme =
                    scopedRoot.querySelector('.chats-view')?.getAttribute('data-theme') ??
                    scopedRoot.getAttribute('data-theme') ??
                    ''
                  return ['default', 'black', 'space', 'midnight', 'sage', 'dark'].includes(attrTheme)
                    ? 'dark'
                    : 'light'
                })()}
              />
            )}
            {message.pollId ? (
              <GroupPollCard groupId={group.id} id={message.pollId} />
            ) : message.checklistId ? (
              <GroupChecklistCard group={group} id={message.checklistId} />
            ) : message.questionId ? (
              <ChatQuestionCard id={message.questionId} fallback={message.text} />
            ) : (
              <MessageRichBody
                group={group.id}
                text={message.text}
                paths={message.pendingAttachments?.images ?? imagePaths}
                files={message.deletedAt ? undefined : fileAttachments}
                layout={message.layout}
                dimensions={imageDimensions}
                messageId={message.id}
              />
            )}
            {message.pendingAttachments?.files?.map(path => (
              <MessageFile key={path} conversation={conversation} file={{ path }} />
            ))}
            {!message.deletedAt && !!message.visualCards?.length && (
              <MessageVisualCards cards={message.visualCards} group={group.id} messageId={message.id} />
            )}
            {!message.deletedAt && (message.pollId || message.checklistId || message.questionId) && (
              <MessageImages group={group.id} paths={allImagePaths} messageId={message.id} caption={message.text} />
            )}
            {!message.deletedAt && (message.pollId || message.checklistId || message.questionId) &&
              fileAttachments.map((file) => (
                <MessageFile messageId={message.id} key={file.path} conversation={conversation} file={file} />
              ))}
            {botMode && message.bot?.delivery === 'uncertain' && (
              <p className="bot-delivery-uncertain" role="status">
                {uiText('Delivery unconfirmed. Check history before resending.')}
              </p>
            )}
            {botMode && renderBotRowNotice?.(message)}
            <div className="message-time message-time-with-receipt">
              {message.editedAt && (
                <time
                  className="message-edited"
                  dateTime={new Date(message.editedAt).toISOString()}
                  title={formatMessageDateTime(message.editedAt, true)}
                >
                  {uiText('Edited')}
                </time>
              )}
              <time
                dateTime={new Date(message.createdAt).toISOString()}
                title={formatMessageDateTime(message.createdAt, true)}
              >
                {formatMessageClock(message.createdAt)}
              </time>
              <MessageReceipt
                sentAt={message.createdAt}
                bot={botMode && !isBotReplyFlag ? message.bot : undefined}
                replied={botReplied}
                deliveries={message.deliveries}
                members={deliveryMembers}
                messageTopicId={message.topicId ?? 'general'}
                onRetry={(employeeIds) => onRetryDeliveries(message.id, employeeIds)}
                onReassign={!botMode ? (fromId, toId) => onReassignDelivery(message.id, fromId, toId) : undefined}
                onSteer={!botMode && onSteerDeliveries ? (employeeIds) => onSteerDeliveries(message.id, employeeIds) : undefined}
                canSteerMessage={!message.attachments?.length && Boolean(message.text.trim())}
                onPeekRecipient={!botMode ? onPeekEmployee : undefined}
                memberName={memberName}
                onOpenRecipient={onPrivate}
                canOpenRecipient={isActiveEmployee}
              />
            </div>
            {!botMode && !message.deletedAt && !!message.replyCount && (
              <button className="group-thread-link" aria-label={uiText('Open thread')} onClick={() => onOpenThread(message.id)}>
                <Icon name="comment-discussion" />
                {uiText((message.replyCount ?? 0) === 1 ? '{0} reply' : '{0} replies', [message.replyCount ?? 0])}
                <Icon name="chevron-right" />
              </button>
            )}
            {!message.deletedAt && (
              <MessageActions
                sharedGroup={!botMode ? group.id : undefined}
                reactions={message.reactions}
                sharedPinned={!!message.pinnedAt}
                protectedContent={group.details?.protectedContent}
                onThread={!botMode ? () => onOpenThread(message.id) : undefined}
                onRemove={!botMode ? () => onWithdraw(message) : undefined}
                onHandoff={!botMode && onHandoff ? () => onHandoff(message) : undefined}
                conversation={conversation}
                id={message.id}
                images={message.attachments?.length ?? 0}
                text={message.text}
                onReply={canReply ? () => onChooseReply(message) : undefined}
                onEdit={
                  canEdit &&
                  !botMode &&
                  !message.pollId &&
                  !message.checklistId &&
                  !message.questionId &&
                  message.author.kind === 'operator'
                    ? () => onStartEdit(message)
                    : undefined
                }
                onPrivate={canOpenAgent ? () => onPrivate((message.author as { employeeId: string }).employeeId) : undefined}
              />
            )}
            {isNewest && <span className="reply-seen-marker" data-group-read={message.id} />}
          </article>
        </div>
      )}
    </Fragment>
  )
})
