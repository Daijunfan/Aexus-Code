import type { ChannelPost } from '../../../shared/channels'
import type { HubAgentPresetId, HubContextSource, HubPostSynthesis, HubWriteBackTarget } from '../../../shared/hub-agent'
import { employeeReady, type Store, type StoredSession } from '../../../shared/types'
import { formatHubEntityUri, type HubEntityRef } from '../../../shared/hub-entity'
import { api } from '../api'
import { interfaceLanguage } from '../i18n'
import { closeHubQuickPeek, recordHubHistoryLocation } from '../navigation/hubActivityStore'
import { dispatchHubAgent, pickRememberedHubBot, rememberHubBotId } from '../components/HubBotDispatcher'
import { stripDuplicateLeadingHeading, titleDuplicatesBodyStart } from '../components/channel-post-model'
import { emitAmbientFeedback } from './ambientFeedback'
import { sliceUtf16Safe } from './utf16Safe'

export function pickPreferredHubBot(
  sessions: readonly StoredSession[] | undefined,
  preferredId?: string,
): StoredSession | undefined {
  return pickRememberedHubBot(sessions, preferredId)
}

export type AskBotWithContextInput = {
  title?: string
  text: string
  url?: string
  sourceRef?: HubEntityRef
  channelPost?: Pick<ChannelPost, 'id' | 'channelId' | 'saved' | 'bodyTruncated' | 'title' | 'body' | 'url'>
  onChannelPostSaved?: (post: ChannelPost) => void
  preferredEmployeeId?: string
  sessions?: readonly StoredSession[]
  writeBack?: HubWriteBackTarget
  preset?: HubAgentPresetId
  prompt?: string
  onSynthesis?: (synthesis: HubPostSynthesis) => void
  origin?: {
    label: string
    onReturn?: () => void
  }
  prepareReply?: (
    targetConversation: string,
    reply: { conversation: string; id: string; text: string; images?: number },
    textOnly?: boolean,
  ) => void | Promise<unknown>
}

/**
 * 1-click "Ask Bot with Context" bridge across Channels, Quotes, Library, and Quick Peek.
 * Routes through `HubBotDispatcher` for in-place inline synthesis by default (keeping the user
 * in their current reading stream), or navigates to direct chat when `writeBack: 'direct-chat'` is specified.
 */
export async function askBotWithContext(input: AskBotWithContextInput): Promise<boolean> {
  const isZh = interfaceLanguage() === 'zh-CN'
  let sessions = input.sessions
  if (!sessions || sessions.length === 0) {
    const store = await api.call<Store>('session.list').catch(() => null)
    sessions = store?.sessions ?? []
  }
  const targetBot = pickPreferredHubBot(sessions, input.preferredEmployeeId)
  if (!targetBot || !employeeReady(targetBot)) {
    emitAmbientFeedback({
      source: 'error',
      tone: 'error',
      icon: 'warning',
      label: isZh ? '暂无就绪的 Bot，请先创建或启动一个 Bot' : 'No ready Bot available yet',
    })
    return false
  }

  rememberHubBotId(targetBot.id)

  let fullText = input.text.trim()
  let postId = input.channelPost?.id
  let channelId = input.channelPost?.channelId

  if (input.channelPost) {
    let resolvedPost: ChannelPost | null = null
    if (input.channelPost.bodyTruncated) {
      resolvedPost = await api.call<ChannelPost>('channel.post', { id: input.channelPost.id }).catch(() => null)
    }
    if (resolvedPost) {
      const strippedResolved = stripDuplicateLeadingHeading(resolvedPost.body, resolvedPost.title)
      const resolvedTitleDup =
        strippedResolved === resolvedPost.body && titleDuplicatesBodyStart(resolvedPost.title, resolvedPost.body)
      fullText =
        [resolvedTitleDup ? '' : resolvedPost.title, strippedResolved, resolvedPost.url]
          .filter(Boolean)
          .join('\n\n')
          .trim() || fullText
      postId = resolvedPost.id
      channelId = resolvedPost.channelId
    }
  }

  const effectiveWriteBack: HubWriteBackTarget = input.writeBack ?? (postId && channelId ? 'inline-card' : 'direct-chat')

  // Default in-place synthesis via HubBotDispatcher (no disruptive view switch!)
  if (effectiveWriteBack !== 'direct-chat') {
    const source: HubContextSource =
      postId && channelId
        ? {
            kind: 'channel-post',
            channelId,
            postId,
            title: input.title,
            text: fullText,
            excerpt: sliceUtf16Safe(fullText, 0, 420),
            entityRef: input.sourceRef,
          }
        : {
            kind: 'text-selection',
            text: fullText,
            title: input.title,
            excerpt: sliceUtf16Safe(fullText, 0, 420),
            entityRef: input.sourceRef,
          }

    const res = await dispatchHubAgent(
      {
        source,
        writeBack: effectiveWriteBack,
        employeeId: targetBot.id,
        preset: input.preset ?? 'summarize-facts',
        prompt: input.prompt,
        title: input.title,
      },
      {
        sessions,
        onUpdate: input.onSynthesis,
      },
    )

    if (res.ok) {
      emitAmbientFeedback({
        icon: 'robot',
        tone: 'accent',
        label: isZh ? `已由「${targetBot.title}」原位展开研判` : `Synthesizing in-place with ${targetBot.title}`,
      })
      return true
    }
    return false
  }

  // Explicit `direct-chat` writeBack path
  if (input.channelPost && !input.prepareReply && !input.channelPost.saved) {
    const saveRes = await api
      .call<ChannelPost | { id: string; saved: false; expired: true }>('channel.save', {
        id: input.channelPost.id,
        saved: true,
      })
      .catch(() => null)
    if (saveRes && !('expired' in saveRes)) {
      input.onChannelPostSaved?.(saveRes)
    }
  }

  const MAX_CONTEXT_UNITS = 12_000
  const dedupedBody = input.title ? stripDuplicateLeadingHeading(fullText, input.title) : fullText
  const refUri = input.sourceRef ? sliceUtf16Safe(formatHubEntityUri(input.sourceRef), 0, 2_048) : ''
  const safeUrl = input.url && !dedupedBody.includes(input.url) ? sliceUtf16Safe(input.url.trim(), 0, 2_048) : ''
  const safeTitle =
    input.title && !titleDuplicatesBodyStart(input.title, dedupedBody)
      ? sliceUtf16Safe(input.title.trim(), 0, 500)
      : ''
  const reservedUnits =
    (safeTitle ? safeTitle.length + 2 : 0) +
    (safeUrl ? safeUrl.length + 2 : 0) +
    (refUri ? refUri.length + 2 : 0)
  const bodyBudget = Math.max(256, MAX_CONTEXT_UNITS - reservedUnits)
  const clippedBody =
    dedupedBody.length > bodyBudget
      ? sliceUtf16Safe(dedupedBody, 0, bodyBudget - 1).trimEnd() + '…'
      : sliceUtf16Safe(dedupedBody, 0, bodyBudget)
  const contextText = [safeTitle, clippedBody, safeUrl, refUri].filter(Boolean).join('\n\n')

  closeHubQuickPeek()

  let preparedViaReply = false
  if (input.prepareReply && channelId && postId) {
    try {
      await Promise.resolve(
        input.prepareReply(
          `employee:${targetBot.id}`,
          {
            conversation: `channel:${channelId}`,
            id: postId,
            text: contextText,
          },
          true,
        ),
      )
      preparedViaReply = true
    } catch {
      // Fall back cleanly to draft + direct chat navigation if reference quote fails
    }
  }
  if (!preparedViaReply) {
    try {
      const draftKey = `employee:${targetBot.id}`
      const promptPrefix =
        input.prompt?.trim()
          ? `${input.prompt.trim()}\n\n> ${contextText.replace(/\n/g, '\n> ')}\n\n`
          : isZh
            ? `请提炼以下内容的核心论点、关键事实与待核查点：\n\n> ${contextText.replace(/\n/g, '\n> ')}\n\n`
            : `Summarize the key arguments, facts, and open questions from this context:\n\n> ${contextText.replace(/\n/g, '\n> ')}\n\n`
      await api.call('messenger.draft', { conversation: draftKey, text: promptPrefix }).catch(() => {})
    } catch {}
    await api.call('view.open', { kind: 'messages', employee: targetBot.id })
  }

  recordHubHistoryLocation({
    kind: 'chat',
    conversation: `employee:${targetBot.id}`,
    title: targetBot.title,
  })

  emitAmbientFeedback({
    icon: 'comment-discussion',
    tone: 'accent',
    label: isZh ? `已带入「${targetBot.title}」准备研判` : `Loaded into ${targetBot.title}`,
    ...(input.origin?.onReturn
      ? {
          durationMs: 6500,
          action: {
            label: isZh ? `← 返回 ${input.origin.label}` : `← Back to ${input.origin.label}`,
            onClick: input.origin.onReturn,
          },
        }
      : {}),
  })
  return true
}
