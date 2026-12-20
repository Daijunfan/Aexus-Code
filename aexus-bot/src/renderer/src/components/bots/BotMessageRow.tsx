import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Bookmark, Bot, Check, Copy, MoreHorizontal } from 'lucide-react'
import type { ChatGroupView, ChatMessage } from '../../../../shared/chat-groups'
import { messageKey } from '../../../../shared/messenger'
import type { Store } from '../../../../shared/types'
import { api } from '../../api'
import { emitAmbientFeedback } from '../../chat/ambientFeedback'
import { askBotWithContext } from '../../chat/askBotWithContext'
import { MessageFile } from '../../chat/MessageAttachments'
import { MessageRichBody } from '../../chat/MessageRichBody'
import { MessageVisualCards } from '../../chat/MessageVisualCard'
import { useMessageCopy } from '../../chat/useMessageCopy'
import { interfaceLanguage, translate as uiText } from '../../i18n'
import { formatMessageDateTime } from '../../message-time'
import { useAvatarCatalog, useEmployeesMap, usePreferencesSlice } from '../../state/appStore'
import { Icon } from '../Icon'
import { MessageAuthorAvatar, resolveChannelPublisherFallback } from '../MessageIdentity'
import { MessageMenu } from '../MessageMenu'
import { useMessengerActions, useMessengerMeta } from '../useMessenger'
import {
  allMessageImagePaths,
  extractHeadingAndExcerpt,
  messageFileAttachments,
  messageImageDimensions,
  messageImagePaths,
} from './botMessageUtils'

export {
  allMessageImagePaths,
  extractHeadingAndExcerpt,
  messageFileAttachments,
  messageImageDimensions,
  messageImagePaths,
}
export { BotChannelBoardGrid, BotChannelPostCard } from './BotChannelBoardGrid'

export const BotChannelMessageCard = memo(function BotChannelMessageCard({
  message,
  group,
  store: _deprecatedStore,
  conversation,
  postMode = false,
  isNewest = false,
  onFilterAuthor,
  onPrivate,
  onWithdraw,
}: {
  message: ChatMessage
  group: ChatGroupView
  /** @deprecated Consumes appStore selectors directly */
  store?: Store
  conversation: string
  postMode?: boolean
  isNewest?: boolean
  onFilterAuthor: (employeeId: string) => void
  onPrivate: (employeeId: string) => void
  onWithdraw: (message: ChatMessage) => void
}) {
  const isZh = interfaceLanguage() === 'zh-CN'
  useAvatarCatalog()
  usePreferencesSlice()
  const employeesMap = useEmployeesMap()
  const activeEmployees = useMemo(() => Array.from(employeesMap.values()), [employeesMap])
  const [expanded, setExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const copyTimerRef = useRef<number | null>(null)
  const alive = useRef(true)
  const actions = useMessengerActions()
  const meta = useMessengerMeta()
  const clipboard = useMessageCopy(message.text)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    }
  }, [])
  const prefs = meta?.state.messages[messageKey(conversation, message.id)]
  const saved = Boolean(prefs?.saved)
  const pinned = Boolean(message.pinnedAt || prefs?.pinned)
  const protectedContent = Boolean(group.details?.protectedContent)
  const imagePaths = useMemo(() => messageImagePaths(message), [message])
  const allImages = useMemo(() => allMessageImagePaths(message), [message])
  const dimensions = useMemo(() => messageImageDimensions(message), [message])
  const files = useMemo(() => messageFileAttachments(message), [message])
  const { heading } = useMemo(() => extractHeadingAndExcerpt(message.text), [message.text])
  const fallback = useMemo(
    () =>
      message.author.kind === 'agent'
        ? resolveChannelPublisherFallback(group, { sessions: activeEmployees }, message.authorName)
        : undefined,
    [group, activeEmployees, message.author.kind, message.authorName],
  )
  const authorId = message.author.kind === 'agent' ? message.author.employeeId : undefined
  const authorName = message.author.kind === 'operator' ? uiText('You') : message.authorName
  const canOpenAgent = Boolean(authorId && employeesMap.has(authorId))
  const canFilterAuthor = Boolean(authorId && group.members.some((m) => m.id === authorId))
  const isLongPost = postMode && message.text.length > 420
  const collapsed = isLongPost && !expanded

  const toggleSave = async () => {
    if (!actions || saving) return
    setSaving(true)
    try {
      const nextSaved = !saved
      await actions.message(conversation, message.id, { saved: nextSaved })
      if (alive.current) {
        emitAmbientFeedback({
          icon: 'bookmark',
          tone: nextSaved ? 'success' : 'info',
          label: uiText(nextSaved ? 'Saved' : 'Remove from saved'),
        })
      }
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  const handleCopy = async () => {
    if (protectedContent || !message.text.trim()) return
    if (await clipboard.copy(message.text)) {
      if (alive.current) {
        setCopied(true)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => {
          if (alive.current) setCopied(false)
        }, 1600)
        emitAmbientFeedback({ icon: 'check', tone: 'success', label: uiText('Copied to clipboard') })
      }
    }
  }

  const handleAskBot = () => {
    void askBotWithContext({
      title: heading || authorName,
      text: message.text,
      sessions: activeEmployees,
      sourceRef: {
        kind: 'chat',
        conversation,
        messageId: message.id,
        title: heading || group.name,
      },
      prepareReply: actions?.prepareReply
        ? (to, reply, textOnly) =>
            actions.prepareReply(to, { conversation: reply.conversation, id: reply.id }, textOnly)
        : undefined,
    })
  }

  const togglePin = async () => {
    if (!actions) return
    setMenu(null)
    const nextPinned = !pinned
    try {
      await api.call('chat.pin', { id: group.id, messageId: message.id, pinned: nextPinned })
      await actions.message(conversation, message.id, { pinned: nextPinned })
      if (alive.current) {
        emitAmbientFeedback({
          icon: 'pinned',
          tone: nextPinned ? 'accent' : 'info',
          label: uiText(nextPinned ? 'Pinned' : 'Unpinned'),
        })
      }
    } catch {}
  }

  const hideMessage = () => {
    if (!actions) return
    setMenu(null)
    void actions.message(conversation, message.id, { hidden: true }).then(() => {
      emitAmbientFeedback({
        icon: 'eye-closed',
        tone: 'info',
        label: uiText('Message hidden'),
        action: { label: uiText('Undo'), onClick: () => void actions.message(conversation, message.id, { hidden: false }) },
      })
    })
  }

  return (
    <article
      className="channel-news-card bot-channel-news-card"
      data-group-message={message.id}
      data-author-id={authorId}
    >
      <header>
        <button
          type="button"
          className="channel-author"
          disabled={!canFilterAuthor && !canOpenAgent}
          onClick={() => {
            if (canFilterAuthor && authorId) onFilterAuthor(authorId)
            else if (canOpenAgent && authorId) onPrivate(authorId)
          }}
        >
          <span className="channel-author-avatar bot-channel-card-avatar">
            <MessageAuthorAvatar
              author={message.author}
              authorName={authorName}
              authorAvatar={message.authorAvatar}
              authorColor={message.authorColor}
              fallbackEmployee={fallback}
            />
          </span>
          <span>
            <strong>{authorName}</strong>
            <small>
              <span>{group.name}</span>
              <b>·</b>
              <time dateTime={new Date(message.createdAt).toISOString()} title={formatMessageDateTime(message.createdAt, true)}>
                {formatMessageDateTime(message.createdAt)}
              </time>
              {message.editedAt && (
                <>
                  <b>·</b>
                  <span>{uiText('Edited')}</span>
                </>
              )}
            </small>
          </span>
        </button>
      </header>
      <div className={`channel-news-body bot-channel-news-body${collapsed ? ' collapsed' : ''}`} data-quote-text="true">
        <MessageRichBody
          group={group.id}
          text={message.text}
          paths={imagePaths}
          layout={message.layout}
          dimensions={dimensions}
          messageId={message.id}
        />
      </div>
      {isLongPost && (
        <button type="button" className="channel-read-more" onClick={() => setExpanded((v) => !v)}>
          <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
          <span>{expanded ? uiText('Show less') : uiText('Read more')}</span>
        </button>
      )}
      {!!message.visualCards?.length && (
        <MessageVisualCards cards={message.visualCards} group={group.id} messageId={message.id} />
      )}
      {files.length > 0 && (
        <div className="bot-channel-card-files">
          {files.map((file) => (
            <MessageFile key={file.path} messageId={message.id} conversation={conversation} file={file} />
          ))}
        </div>
      )}
      <div
        className="channel-card-actions x-tweet-actions bot-channel-card-actions"
        role="toolbar"
        aria-label={isZh ? '文章操作' : 'Post actions'}
      >
        <button
          type="button"
          className="x-tweet-action-btn"
          data-channel-action="ask-bot"
          aria-label={isZh ? '问 Bot' : 'Ask Bot'}
          title={isZh ? '问 Bot' : 'Ask Bot'}
          onClick={(event) => {
            event.stopPropagation()
            handleAskBot()
          }}
        >
          <Bot size={15} />
          <span>{isZh ? '问 Bot' : 'Ask Bot'}</span>
        </button>
        <button
          type="button"
          className={'x-tweet-action-btn' + (saved ? ' is-saved' : '')}
          data-channel-action="save"
          data-active={saved ? 'true' : undefined}
          aria-pressed={saved}
          disabled={saving}
          aria-label={isZh ? '收藏' : 'Save'}
          title={saved ? uiText('Remove from saved') : uiText('Save message')}
          onClick={(event) => {
            event.stopPropagation()
            void toggleSave()
          }}
        >
          <Bookmark size={15} fill={saved ? 'currentColor' : 'none'} />
          <span>{saved ? (isZh ? '已收藏' : 'Saved') : isZh ? '收藏' : 'Save'}</span>
        </button>
        {!protectedContent && message.text.trim() && (
          <button
            type="button"
            className={'x-tweet-action-btn' + (copied ? ' is-copied' : '')}
            aria-label={isZh ? '复制内容' : 'Copy text'}
            title={uiText(copied ? 'Copied to clipboard' : 'Copy text')}
            onClick={(event) => {
              event.stopPropagation()
              void handleCopy()
            }}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? (isZh ? '已复制' : 'Copied') : isZh ? '复制' : 'Copy'}</span>
          </button>
        )}
        <button
          ref={moreBtnRef}
          type="button"
          className="x-tweet-action-btn"
          aria-haspopup="menu"
          aria-expanded={!!menu}
          aria-label={uiText('Message options')}
          title={uiText('Message options')}
          onClick={(event) => {
            event.stopPropagation()
            const rect = event.currentTarget.getBoundingClientRect()
            setMenu((prev) => (prev ? null : { x: rect.right, y: rect.bottom + 6 }))
          }}
        >
          <MoreHorizontal size={15} />
        </button>
      </div>
      {menu && (
        <MessageMenu anchor={menu} trigger={moreBtnRef.current} label={uiText('Message options')} onClose={() => setMenu(null)}>
          {canOpenAgent && authorId && (
            <button role="menuitem" onClick={() => { setMenu(null); onPrivate(authorId) }}>
              <Icon name="account" />
              {uiText('Open private chat')}
            </button>
          )}
          {!protectedContent && (
            <button
              role="menuitem"
              onClick={() => {
                setMenu(null)
                actions?.setForward({ messages: [{ conversation, id: message.id }], text: message.text, images: allImages.length })
              }}
            >
              <Icon name="arrow-right" />
              {uiText('Forward message')}
            </button>
          )}
          {!protectedContent && (
            <button
              role="menuitem"
              onClick={() => {
                setMenu(null)
                actions?.setReplyTarget({ conversation, id: message.id, text: message.text, images: allImages.length })
              }}
            >
              <Icon name="reply" />
              {uiText('Reply in another conversation')}
            </button>
          )}
          <button role="menuitem" onClick={() => void togglePin()}>
            <Icon name="pinned" />
            {pinned ? uiText('Unpin message') : uiText('Pin message')}
          </button>
          <button role="menuitem" data-danger="true" onClick={() => { setMenu(null); onWithdraw(message) }}>
            <Icon name="discard" />
            {uiText('Withdraw message')}
          </button>
          <hr />
          <button role="menuitem" data-danger="true" onClick={hideMessage}>
            <Icon name="eye-closed" />
            {uiText('Hide for me')}
          </button>
        </MessageMenu>
      )}
      {isNewest && <span className="reply-seen-marker" data-group-read={message.id} aria-hidden="true" />}
    </article>
  )
})
export { BotChannelMessageCard as BotMessageRow }
