import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { ChannelDownloadResult, ChannelPost, ChannelSaveResult } from '../../../shared/channels'
import type { FileLocation } from '../../../shared/transfers'
import { normalizeQuoteText, quoteText, type MessageQuote } from '../../../shared/message-quotes'
import { selectedQuote } from '../chat/quoteTextRange'
import { MESSAGE_REACTIONS, messageKey } from '../../../shared/messenger'
import { api } from '../api'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { resolveScopedRoot, useHostRuntime } from '../runtime/hostContext'
import { openChannelFolderInLibrary } from '../library/openChannelInLibrary'
import { downloadBrowserFile } from '../web/files'
import { useMessageOwner } from '../chat/MessageViewport'
import { useMessageCopy } from '../chat/useMessageCopy'
import { MessageMenu, messageContextAnchor, selectedMessageText } from './MessageMenu'
import { useMessengerActions, useMessengerMeta } from './useMessenger'
import { postPhotos } from './channel-post-model'
import { formatChannelAuthor } from './ChannelAvatar'
import { Icon } from './Icon'
import { useMessageExpression, type ReactionAcknowledgement } from '../chat/messageExpressionMotion'
import { emitAmbientFeedback } from '../chat/ambientFeedback'
import { askBotWithContext } from '../chat/askBotWithContext'

export type OpenChannelActionsMenu = (trigger: HTMLElement) => void

function resolveSafeExternalHref(rawHref: string | undefined): string | null {
  if (!rawHref) return null
  const trimmed = rawHref.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') return null
    return trimmed
  } catch {
    return null
  }
}

/** Cards and full articles share the same context actions and canonical content. */
export const ChannelPostActions = memo(function ChannelPostActions({
  post,
  onChanged,
  onAuthor,
  onReply,
  onReveal,
  onRegisterOpenMenu,
}: {
  post: ChannelPost
  onChanged: (post: ChannelPost | null) => void
  onAuthor: (sourceId: string) => void
  onReply?: () => void
  onReveal?: () => void
  onRegisterOpenMenu?: (openFn: OpenChannelActionsMenu | null) => void
}) {
  useI18n()
  const host = useHostRuntime()
  const isZh = interfaceLanguage() === 'zh-CN'
  const root = useRef<HTMLDivElement>(null)
  const alive = useRef(true)
  const actions = useMessengerActions()
  const meta = useMessengerMeta()
  const clipboard = useMessageCopy('')
  const [menu, setMenu] = useState<ReturnType<typeof messageContextAnchor> | null>(null)
  const [menuTrigger, setMenuTrigger] = useState<HTMLElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [selectedCopy, setSelectedCopy] = useState<string | undefined>()
  const [selectedQuoteSnap, setSelectedQuoteSnap] = useState<MessageQuote | null>(null)
  const [acknowledgement, setAcknowledgement] = useState<ReactionAcknowledgement | null>(null)

  const conversation = 'channel:' + post.channelId
  const reaction = meta?.state.messages[messageKey(conversation, post.id)]?.reaction
  const owner = menu ? root.current?.closest<HTMLElement>('article') : null
  const hasText = !!(post.title?.trim() || post.body.trim() || post.bodyTruncated)
  const hasAttachments = !!(post.files?.length || postPhotos(post).length)

  useMessageExpression(root, reaction, acknowledgement)
  useMessageOwner(!!menu)

  const captureSelectionSnapshot = useCallback(
    (articleEl: HTMLElement) => {
      const copyText = selectedMessageText(articleEl)
      setSelectedCopy(copyText)
      const sel = getSelection()
      setSelectedQuoteSnap(
        copyText && sel && !sel.isCollapsed && sel.rangeCount === 1
          ? selectedQuote(articleEl, post.body, sel.getRangeAt(0))
          : null,
      )
    },
    [post.body],
  )

  const openFromButton = useCallback<OpenChannelActionsMenu>(
    (trigger) => {
      const articleEl = root.current?.closest<HTMLElement>('article')
      if (articleEl) captureSelectionSnapshot(articleEl)
      const rect = trigger.getBoundingClientRect()
      setError('')
      setMenuTrigger(trigger)
      setMenu({
        x: Math.round(rect.right - 4),
        y: Math.round(rect.bottom + 4),
        originX: Math.round(rect.right),
        originY: Math.round(rect.top),
      })
    },
    [captureSelectionSnapshot],
  )

  useEffect(() => {
    onRegisterOpenMenu?.(openFromButton)
    return () => onRegisterOpenMenu?.(null)
  }, [onRegisterOpenMenu, openFromButton])

  useEffect(() => {
    alive.current = true
    const articleEl = root.current?.closest('article')
    if (!articleEl) return
    const open = (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      captureSelectionSnapshot(articleEl)
      setError('')
      setMenuTrigger(null)
      setMenu(messageContextAnchor(event))
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
        event.preventDefault()
        event.stopPropagation()
        const targetEl = event.target instanceof HTMLElement ? event.target : articleEl
        openFromButton(targetEl)
      }
    }
    articleEl.addEventListener('contextmenu', open)
    articleEl.addEventListener('keydown', onKey)
    return () => {
      alive.current = false
      articleEl.removeEventListener('contextmenu', open)
      articleEl.removeEventListener('keydown', onKey)
    }
  }, [captureSelectionSnapshot, openFromButton])

  const closeMenu = () => {
    setMenu(null)
    setMenuTrigger(null)
  }

  const run = async (work: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await work()
      if (alive.current) {
        setMenu((current) => (current === menu ? null : current))
        setMenuTrigger(null)
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause)
      if (alive.current) setError(msg)
      emitAmbientFeedback({
        source: 'error',
        dedupeKey: 'channel-action-error',
        tone: 'error',
        icon: 'warning',
        label: msg,
      })
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const complete = () =>
    post.bodyTruncated ? api.call<ChannelPost>('channel.post', { id: post.id }) : Promise.resolve(post)

  const copy = () =>
    run(async () => {
      const value = selectedCopy === undefined ? await complete() : undefined
      const text = value ? [value.title, value.body].filter(Boolean).join('\n\n') : ''
      const content =
        selectedCopy ??
        (text.trim()
          ? text
          : [...(value!.files ?? []).map((file) => file.name), ...postPhotos(value!).map((photo) => photo.name)].join(
              '\n',
            ))
      if (!content || !(await clipboard.copy(content))) throw Error('Could not copy')
      emitAmbientFeedback({ icon: 'check', tone: 'success', label: uiText('Copied to clipboard') })
    })

  const ensureMessagesView = () => {
    if (typeof document === 'undefined') return
    const scopedRoot = resolveScopedRoot(root.current ?? host.rootElement)
    if (scopedRoot.dataset.presentation && scopedRoot.dataset.presentation !== 'messages') {
      void api.call('view.open', { kind: 'messages' }).catch(() => {})
    }
  }

  const forward = () =>
    run(async () => {
      const value = await complete()
      actions?.setForward({
        messages: [{ conversation: 'channel:' + post.channelId, id: post.id }],
        text: [value.title, value.body, value.url].filter(Boolean).join('\n\n'),
        images: postPhotos(value).length,
      })
      ensureMessagesView()
    })

  const quoteToChat = () =>
    run(async () => {
      const value = await complete()
      actions?.setReplyTarget({
        conversation: 'channel:' + post.channelId,
        id: post.id,
        text: [value.title, value.body, value.url].filter(Boolean).join('\n\n'),
        images: postPhotos(value).length,
      })
      ensureMessagesView()
    })

  const resolveSnippetAndOffset = (value: ChannelPost) => {
    const excerpt = selectedCopy?.trim()
    const fullText = [value.title, value.body].filter(Boolean).join('\n\n').trim()
    const snippet = excerpt || fullText
    const normExcerpt = excerpt ? normalizeQuoteText(excerpt) : ''
    const snapOffset =
      excerpt && selectedQuoteSnap && selectedQuoteSnap.text === normExcerpt ? selectedQuoteSnap.offset : -1
    const foundIdx = snapOffset >= 0 ? snapOffset : normExcerpt ? quoteText(value.body || '').indexOf(normExcerpt) : -1
    const author = formatChannelAuthor(value.plugin, value.authorName || value.sourceName)
    return { excerpt, normExcerpt, snippet, foundIdx, author }
  }

  const askBot = () =>
    run(async () => {
      const value = await complete()
      const { excerpt, normExcerpt, snippet, foundIdx, author } = resolveSnippetAndOffset(value)
      const bodyText =
        snippet ||
        [...(value.files ?? []).map((file) => file.name), ...postPhotos(value).map((photo) => photo.name)].join('\n')
      if (!bodyText) throw Error('Empty article')
      await askBotWithContext({
        title: value.title?.trim() || author,
        text: bodyText,
        url: value.url || undefined,
        sourceRef: {
          kind: 'chat',
          conversation: 'channel:' + value.channelId,
          channelId: value.channelId,
          sourceId: value.sourceId,
          messageId: value.id,
          quote: excerpt ? normExcerpt : undefined,
          quoteOffset: foundIdx >= 0 ? foundIdx : undefined,
          title: value.title?.trim() || author,
        },
        // Core natively grants scoped ephemeral read access via messenger.reference + direct.send without bookmark pollution.
        channelPost: {
          id: value.id,
          channelId: value.channelId,
          saved: Boolean(value.saved || actions?.prepareReply),
          bodyTruncated: false,
          title: value.title,
          body: value.body,
          url: value.url,
        },
        prepareReply: actions?.prepareReply
          ? (to, reply, textOnly) =>
              actions.prepareReply(
                to,
                {
                  conversation: reply.conversation,
                  id: reply.id,
                  ...(normExcerpt ? { quote: { text: normExcerpt, offset: Math.max(0, foundIdx) } } : {}),
                },
                textOnly,
              )
          : undefined,
      })
    })

  const save = () =>
    run(async () => {
      const nextSaved = !post.saved
      const value = await api.call<ChannelSaveResult>('channel.save', { id: post.id, saved: nextSaved })
      onChanged('expired' in value ? null : value)
      emitAmbientFeedback({
        icon: 'bookmark',
        tone: nextSaved ? 'success' : 'info',
        label: uiText(nextSaved ? 'Saved article' : 'Remove from saved'),
      })
    })

  const saveToChannelFolder = () =>
    run(async () => {
      await api.call<ChannelDownloadResult>('channel.download', { id: post.id })
      emitAmbientFeedback({
        icon: 'check',
        tone: 'success',
        label: uiText('Saved to channel folder'),
        action: { label: uiText('Open in Library'), onClick: () => void openChannelFolderInLibrary(post.channelId) },
      })
    })

  const download = () =>
    run(async () => {
      const value = await api.call<{ download: FileLocation }>('channel.export', { id: post.id })
      if (api.mode === 'web') downloadBrowserFile(value.download)
      else await api.call('transfer.download-save', { from: value.download })
    })

  const react = (emoji: string, from?: DOMRect) =>
    run(async () => {
      const next = reaction === emoji ? '' : emoji
      if (!(await actions?.message(conversation, post.id, { reaction: next }))) {
        throw Error('Update not confirmed. Check the current state before retrying.')
      }
      if (next && from && alive.current) setAcknowledgement({ emoji: next, from })
    })

  return (
    <>
      <div ref={root} hidden />
      {reaction && (
        <div className="message-annotations channel-personal-reaction">
          <button
            disabled={busy}
            className="message-reaction"
            data-emoji={reaction}
            aria-label={uiText('Remove reaction {0}', [reaction])}
            title={uiText('Personal reaction in Aexus')}
            onClick={() => void react(reaction)}
          >
            {reaction}
            <span>{uiText('Your reaction')}</span>
          </button>
        </div>
      )}
      {error && !menu && (
        <p className="channel-inline-error" role="alert">
          {uiText(error)}
        </p>
      )}
      {menu && (
        <MessageMenu
          anchor={menu}
          owner={owner}
          trigger={menuTrigger}
          busy={busy}
          label={uiText('Article actions')}
          onClose={closeMenu}
        >
          {actions && (
            <div
              className="message-reaction-picker"
              role="group"
              aria-label={uiText('Your reaction')}
              title={uiText('Personal reaction in Aexus')}
            >
              {MESSAGE_REACTIONS.map((emoji) => (
                <button
                  key={emoji}
                  disabled={busy}
                  role="menuitemradio"
                  aria-checked={reaction === emoji}
                  aria-label={uiText('React {0}', [emoji])}
                  onClick={(event) => void react(emoji, event.currentTarget.getBoundingClientRect())}
                >
                  <span aria-hidden="true">{emoji}</span>
                </button>
              ))}
            </div>
          )}
          {error && (
            <p className="message-menu-error" role="alert">
              {uiText(error)}
            </p>
          )}
          {onReply && (
            <button
              role="menuitem"
              disabled={busy}
              onClick={() => {
                closeMenu()
                onReply()
              }}
            >
              <Icon name="reply" />
              {uiText('Reply')}
            </button>
          )}
          {(selectedCopy || hasText || hasAttachments) && (
            <button role="menuitem" data-channel-action="ask-bot" disabled={busy} onClick={() => void askBot()}>
              <Icon name="comment-discussion" />
              {isZh ? (selectedCopy ? '将所选交给 Bot 研判' : '交给 Bot 研判') : selectedCopy ? 'Ask Bot about selection' : 'Ask Bot'}
            </button>
          )}
          {(selectedCopy || hasText || hasAttachments) && (
            <button role="menuitem" disabled={busy} onClick={() => void copy()}>
              <Icon name="copy" />
              {uiText(selectedCopy ? 'Copy selected text' : hasText ? 'Copy text' : 'Copy attachment names')}
            </button>
          )}
          <button role="menuitem" disabled={!actions || busy} onClick={() => void forward()}>
            <Icon name="arrow-right" />
            {uiText('Forward message')}
          </button>
          <button role="menuitem" disabled={!actions || busy} onClick={() => void quoteToChat()}>
            <Icon name="reply" />
            {uiText('Quote to chat')}
          </button>
          <button role="menuitem" disabled={busy} onClick={() => void save()}>
            <Icon name="bookmark" />
            {uiText(post.saved ? 'Remove from saved' : 'Save article')}
          </button>
          <button role="menuitem" disabled={busy} onClick={() => void saveToChannelFolder()}>
            <Icon name="cloud-download" />
            {uiText('Save to channel folder')}
          </button>
          <button
            role="menuitem"
            disabled={busy}
            onClick={() => {
              closeMenu()
              void openChannelFolderInLibrary(post.channelId)
            }}
          >
            <Icon name="folder-library" />
            {uiText('Open channel folder in Library')}
          </button>
          <button role="menuitem" disabled={busy} onClick={() => void download()}>
            <Icon name="desktop-download" />
            {uiText('Download article and images')}
          </button>
          {post.url && (
            <button
              role="menuitem"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const safeUrl = resolveSafeExternalHref(post.url)
                  if (safeUrl) await api.openExternal(safeUrl)
                })
              }
            >
              <Icon name="link-external" />
              {uiText('Original')}
            </button>
          )}
          {onReveal && (
            <button
              role="menuitem"
              disabled={busy}
              onClick={() => {
                closeMenu()
                onReveal()
              }}
            >
              <Icon name="go-to-file" />
              {uiText('Go to channel')}
            </button>
          )}
          <button
            role="menuitem"
            disabled={busy}
            onClick={() => {
              closeMenu()
              onAuthor(post.sourceId)
            }}
          >
            <Icon name="person" />
            {uiText('Author information')}
          </button>
          <hr />
          <button
            role="menuitem"
            data-danger="true"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await api.call('channel.delete', { id: post.id })
                onChanged(null)
              })
            }
          >
            <Icon name="trash" />
            {uiText('Delete article')}
          </button>
        </MessageMenu>
      )}
    </>
  )
})
