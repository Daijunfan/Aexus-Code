import { useMessengerActions, useMessengerMeta } from './useMessenger'
import { useEffect, useRef } from 'react'
import type { NoticeReceipt } from '../../../shared/conversation-controls'
import { api } from '../api'
import {
  dismissAmbientFeedbackForConversation,
  emitAmbientFeedback,
} from '../chat/ambientFeedback'
import { Icon } from './Icon'
import { translate as t, useI18n } from '../i18n'
import '../styles/conversation-notice.css'

export function ConversationNoticeBadge({ notice }: { notice?: NoticeReceipt }) {
  useI18n()
  return notice ? (
    <span
      className="conversation-notice-badge"
      data-static-notice={notice.noticeId}
      title={t('Automatic publication of saved text. No Agent task was executed.')}
    >
      <Icon name={notice.silent ? 'bell-slash' : 'bell'} />
      {t('Scheduled notice')}
      {notice.silent ? ' · ' + t('Quiet') : ''}
    </span>
  ) : null
}

/**
 * Attention-only conversation notification bridge.
 * Routes scheduled/incoming conversation notices into the single unified
 * AmbientFeedbackIsland queue so multiple toast hosts never fight on screen.
 */
export function ConversationNoticeToast({ currentConversation }: { currentConversation?: string }) {
  useI18n()
  const actions = useMessengerActions()
  const meta = useMessengerMeta()
  const latest = useRef({ actions, meta, currentConversation })
  latest.current = { actions, meta, currentConversation }

  useEffect(
    () =>
      api.onEvent((event) => {
        if (event.channel !== 'conversation:notification') return
        const value = event.payload as {
          conversation: string
          name: string
          messageId: string
          text?: string
          directedToUser?: boolean
        }
        const preferences =
          latest.current.meta?.state.conversations[value.conversation]?.notifications ?? 'all'
        if (
          value.conversation === latest.current.currentConversation ||
          preferences === 'off' ||
          (preferences === 'direct' && !value.directedToUser)
        ) {
          return
        }
        emitAmbientFeedback({
          source: 'conversation',
          icon: 'bell',
          tone: 'accent',
          label: value.name,
          detail: value.text || t('A scheduled notice was posted.'),
          durationMs: 6500,
          queue: true,
          targetConversation: value.conversation,
          action: {
            label: t('View message'),
            onClick: () => {
              const openArgs = value.conversation.startsWith('group:')
                ? { kind: 'messages', chatId: value.conversation.slice(6) }
                : value.conversation.startsWith('channel:')
                  ? { kind: 'messages', channelId: value.conversation.slice(8) }
                  : value.conversation.startsWith('employee:')
                    ? { kind: 'messages', employee: value.conversation.slice(9) }
                    : { kind: 'messages' }
              return api
                .call('view.open', openArgs)
                .then(() => {
                  latest.current.actions?.setJump({
                    conversation: value.conversation,
                    id: value.messageId,
                  })
                })
                .catch((cause) => {
                  emitAmbientFeedback({
                    source: 'error',
                    tone: 'error',
                    icon: 'warning',
                    label: t((cause as Error)?.message || 'Failed to open conversation'),
                    durationMs: 5000,
                  })
                })
            },
          },
        })
      }),
    [],
  )

  useEffect(() => {
    if (currentConversation) {
      dismissAmbientFeedbackForConversation(currentConversation)
    }
    const conversations = meta?.state.conversations
    if (!conversations) return
    for (const [key, prefs] of Object.entries(conversations)) {
      if (prefs?.notifications === 'off') {
        dismissAmbientFeedbackForConversation(key)
      }
    }
  }, [currentConversation, meta?.state.revision])

  return null
}
