import { Bookmark, BookmarkX, Bot, ExternalLink, Library, Loader2, MessageSquare, Radio } from 'lucide-react'
import type { ReactNode } from 'react'
import { isHubEntityUri, type HubEntityRef } from '../../../shared/hub-entity'
import { plainMessagePreview, type MessengerMessage } from '../../../shared/messenger'
import { api } from '../api'
import { translate as uiText } from '../i18n'
import { formatMessageClock, formatMessageDateTime, formatShortMonthDay } from '../message-time'
import type { HubEntityPreview, HubNavigationOrigin } from '../navigation/hubRouter'
import { ProvenancePill } from './ProvenancePill'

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

export function renderInlineWithProvenance(
  line: string,
  origin: HubNavigationOrigin | undefined,
): ReactNode[] {
  const linkRe = /\[([^\]]+)\]\(([^)\s]+)\)/g
  const parts: ReactNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  let keyIdx = 0

  while ((match = linkRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index))
    }
    const linkText = match[1].replace(/^↗\s*/, '').trim()
    const href = match[2].trim()
    if (isHubEntityUri(href)) {
      parts.push(
        <ProvenancePill
          key={`pill-${keyIdx++}`}
          uri={href}
          label={linkText || undefined}
          origin={origin}
          compact
        />,
      )
    } else {
      const safeHref = resolveSafeExternalHref(href)
      if (safeHref) {
        parts.push(
          <button
            key={`ext-${keyIdx++}`}
            type="button"
            className="hub-peek-external-link"
            onClick={() => void api.openExternal(safeHref).catch(() => {})}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault()
                void api.openExternal(safeHref).catch(() => {})
              }
            }}
          >
            <span>{linkText || safeHref}</span>
            <ExternalLink size={12} strokeWidth={1.8} />
          </button>,
        )
      } else {
        parts.push(match[0])
      }
    }
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex))
  }
  return parts.length > 0 ? parts : [line]
}

export function renderSplitBody(
  raw: string | undefined,
  origin: HubNavigationOrigin | undefined,
): ReactNode {
  if (!raw || !raw.trim()) return null
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const nodes: ReactNode[] = []
  let idx = 0
  let keySeq = 0

  while (idx < lines.length) {
    const line = lines[idx]
    const trimmed = line.trim()

    if (!trimmed) {
      idx += 1
      continue
    }

    if (trimmed.startsWith('```')) {
      const codeLines: string[] = []
      idx += 1
      while (idx < lines.length && !lines[idx].trim().startsWith('```')) {
        codeLines.push(lines[idx])
        idx += 1
      }
      if (idx < lines.length) idx += 1
      nodes.push(
        <pre key={`code-${keySeq++}`}>
          <code>{codeLines.join('\n')}</code>
        </pre>,
      )
      continue
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const level = headingMatch[1].length
      const content = renderInlineWithProvenance(headingMatch[2], origin)
      nodes.push(
        level <= 2 ? (
          <h3 key={`h-${keySeq++}`}>{content}</h3>
        ) : (
          <h4 key={`h-${keySeq++}`}>{content}</h4>
        ),
      )
      idx += 1
      continue
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (idx < lines.length && lines[idx].trim().startsWith('>')) {
        quoteLines.push(lines[idx].replace(/^\s*>\s?/, ''))
        idx += 1
      }
      nodes.push(
        <blockquote key={`q-${keySeq++}`}>
          {renderInlineWithProvenance(quoteLines.join('\n'), origin)}
        </blockquote>,
      )
      continue
    }

    const paraLines: string[] = [line]
    idx += 1
    while (
      idx < lines.length &&
      lines[idx].trim() &&
      !lines[idx].trim().startsWith('```') &&
      !lines[idx].trim().startsWith('>') &&
      !/^#{1,4}\s+/.test(lines[idx].trim())
    ) {
      paraLines.push(lines[idx])
      idx += 1
    }
    nodes.push(
      <p key={`p-${keySeq++}`}>
        {renderInlineWithProvenance(paraLines.join('\n'), origin)}
      </p>,
    )
  }

  return <div className="hub-peek-content">{nodes}</div>
}

export function renderDomainIcon(ref: HubEntityRef): ReactNode {
  if (ref.kind === 'chat') {
    if (ref.channelId || ref.conversation.startsWith('channel:')) return <Radio size={13} strokeWidth={1.9} />
    return <MessageSquare size={13} strokeWidth={1.9} />
  }
  return <Library size={13} strokeWidth={1.9} />
}

export function entityContextPills(ref: HubEntityRef, isZh: boolean): string[] {
  const pills: string[] = []
  if (ref.kind === 'library') {
    if (ref.section === 'saved-clips') pills.push(isZh ? '已收藏情报' : 'Saved Clips')
    else if (ref.section) pills.push(ref.section)
  } else if (ref.kind === 'chat') {
    if (ref.conversation.startsWith('channel:')) pills.push(isZh ? '情报原帖' : 'Channel Post')
    else if (ref.conversation.startsWith('group:')) pills.push(isZh ? '协作组' : 'Group')
    else pills.push('Bot')
  }
  return pills
}

export function HubQuickPeekBody({
  isZh,
  title,
  bodyText,
  contextPills,
  preview,
  origin,
  quoteHighlight,
  showingSavedClips,
  savedClips,
  savedClipsLoading,
  loading,
  clipBusy,
  onOpenSavedClip,
  onAskBotSavedClip,
  onUnsaveClip,
}: {
  isZh: boolean
  title: string
  bodyText: string
  contextPills: string[]
  preview: HubEntityPreview | null
  origin: HubNavigationOrigin | undefined
  quoteHighlight: string
  showingSavedClips: boolean
  savedClips: MessengerMessage[]
  savedClipsLoading: boolean
  loading: boolean
  clipBusy: Record<string, 'ask' | 'unsave'>
  onOpenSavedClip: (msg: MessengerMessage) => void
  onAskBotSavedClip: (msg: MessengerMessage) => void
  onUnsaveClip: (msg: MessengerMessage) => void
}) {
  return (
    <div className="hub-peek-body">
      <h2 className="hub-peek-title">{title}</h2>

      {(preview?.subtitle ||
        preview?.authorName ||
        preview?.meta ||
        preview?.url ||
        contextPills.length > 0) && (
        <div className="hub-peek-meta-row">
          {contextPills.map((pill, i) => (
            <span key={`ctx-${i}`} className="hub-peek-tag">
              {pill}
            </span>
          ))}
          {preview?.subtitle && <span>{preview.subtitle}</span>}
          {preview?.authorName &&
            preview.authorName !== preview.subtitle &&
            preview.authorName !== title && (
              <span>· {preview.authorName}</span>
            )}
          {showingSavedClips ? (
            <span>· {isZh ? `${savedClips.length} 条收藏消息` : `${savedClips.length} saved messages`}</span>
          ) : (
            preview?.meta && <span>· {preview.meta}</span>
          )}
          {(() => {
            const safePreviewUrl = resolveSafeExternalHref(preview?.url)
            return safePreviewUrl ? (
              <button
                type="button"
                className="hub-peek-external-link"
                onClick={() => void api.openExternal(safePreviewUrl).catch(() => {})}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault()
                    void api.openExternal(safePreviewUrl).catch(() => {})
                  }
                }}
              >
                <span>{isZh ? '查看原文' : 'Source Link'}</span>
                <ExternalLink size={12} strokeWidth={1.8} />
              </button>
            ) : null
          })()}
        </div>
      )}

      {quoteHighlight && (
        <div className="hub-peek-quote-highlight">
          {quoteHighlight}
        </div>
      )}

      {showingSavedClips ? (
        savedClipsLoading && savedClips.length === 0 ? (
          <div className="hub-peek-skeleton" aria-busy="true">
            <div className="hub-peek-skeleton-line" style={{ width: '92%' }} />
            <div className="hub-peek-skeleton-line" style={{ width: '84%' }} />
            <div className="hub-peek-skeleton-line" style={{ width: '68%' }} />
          </div>
        ) : savedClips.length > 0 ? (
          <div className="hub-saved-clips-list" role="list" aria-label={isZh ? '已收藏消息列表' : 'Saved messages'}>
            {savedClips.map((msg) => {
              const clipKey = `${msg.conversation}/${msg.id}`
              const previewText = plainMessagePreview(msg.text || '') || msg.files?.map((f) => f.name).join(', ') || ''
              const cardTitle = msg.conversationTitle || msg.author
              const createdAt = msg.createdAt ?? Date.now()
              const date = new Date(createdAt)
              const timeLabel =
                date.toDateString() === new Date().toDateString()
                  ? formatMessageClock(createdAt)
                  : formatShortMonthDay(date)
              const busy = clipBusy[clipKey]
              return (
                <article key={clipKey} className="hub-saved-clip-card" role="listitem" data-saved-clip-id={msg.id}>
                  <button
                    type="button"
                    className="hub-saved-clip-open"
                    onClick={() => onOpenSavedClip(msg)}
                    title={isZh ? '在 Bots 中定位消息' : 'Open in Bots'}
                  >
                    <div className="hub-saved-clip-meta">
                      <span className="hub-saved-clip-platform">
                        {msg.conversation.startsWith('group:') ? uiText('Group') : uiText('Bots')}
                      </span>
                      <span className="hub-saved-clip-author">{msg.author}</span>
                      <time
                        className="hub-saved-clip-time"
                        dateTime={date.toISOString()}
                        title={formatMessageDateTime(createdAt, true)}
                      >
                        {timeLabel}
                      </time>
                    </div>
                    <h3 className="hub-saved-clip-title">{cardTitle}</h3>
                    {previewText && <p className="hub-saved-clip-excerpt">{previewText}</p>}
                  </button>
                  <div className="hub-saved-clip-actions">
                    <button
                      type="button"
                      className="hub-saved-clip-btn"
                      disabled={!!busy}
                      onClick={() => onAskBotSavedClip(msg)}
                      title={isZh ? '交由 Bot 解读' : 'Ask Bot'}
                    >
                      {busy === 'ask' ? (
                        <Loader2 size={12} strokeWidth={2} className="spin" />
                      ) : (
                        <Bot size={12} strokeWidth={2} />
                      )}
                      <span>{isZh ? '问 Bot' : 'Ask Bot'}</span>
                    </button>
                    <button
                      type="button"
                      className="hub-saved-clip-btn is-danger"
                      disabled={!!busy}
                      onClick={() => onUnsaveClip(msg)}
                      title={isZh ? '取消收藏' : 'Unsave'}
                    >
                      {busy === 'unsave' ? (
                        <Loader2 size={12} strokeWidth={2} className="spin" />
                      ) : (
                        <BookmarkX size={12} strokeWidth={2} />
                      )}
                      <span>{isZh ? '取消收藏' : 'Unsave'}</span>
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        ) : (
          <div className="hub-saved-clips-empty">
            <Bookmark size={22} strokeWidth={1.7} />
            <strong>{isZh ? '暂无已收藏消息' : 'No saved messages yet'}</strong>
            <p>
              {isZh
                ? '在任意私聊、群组或频道消息菜单中点击「收藏」，即可在此快速查阅与跳回原处。'
                : 'Save any message from its menu to find it here and jump back anytime.'}
            </p>
          </div>
        )
      ) : loading && !bodyText ? (
        <div className="hub-peek-skeleton" aria-busy="true">
          <div className="hub-peek-skeleton-line" style={{ width: '92%' }} />
          <div className="hub-peek-skeleton-line" style={{ width: '84%' }} />
          <div className="hub-peek-skeleton-line" style={{ width: '68%' }} />
        </div>
      ) : bodyText ? (
        renderSplitBody(bodyText, origin)
      ) : (
        <p className="hub-peek-meta-row">
          {isZh
            ? '点击下方按钮直接进入目标视图定位具体段落或上下文。'
            : 'Open in target view below to inspect the full interactive context.'}
        </p>
      )}

      {!!preview?.tags?.length && (
        <div className="hub-peek-tags">
          {preview.tags.map((tag, i) => (
            <span key={i} className="hub-peek-tag">
              #{tag}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
