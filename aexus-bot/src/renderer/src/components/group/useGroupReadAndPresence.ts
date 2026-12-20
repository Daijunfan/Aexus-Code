import { useEffect, useMemo, type MutableRefObject } from 'react'
import type { ChatGroupView, ChatMessage } from '../../../../shared/chat-groups'
import type { Session, StoredSession } from '../../../../shared/types'
import { resolveSessionPresence } from '../../chat/LivePresenceBar'
import { useMessageMotion } from '../../chat/useMessageMotion'
import { hasVisibleFloatingMenu, isSurfaceNodeActive } from '../../chat/useMessageSurfaceVisible'
import type { useReadingPosition } from '../../chat/useReadingPosition'
import { useReadAtBottom, useVisibleReceipt } from '../../chat/useReplyRead'
import { hasVisibleModalDialog } from '../../chat/useMessageSurfaceVisible'
import { isEmbeddedKeyInScope } from '../../office/useDialogFocus'
import { resolveScopedPortalContainer, resolveScopedRoot } from '../../runtime/hostContext'
import type { MessengerMeta, MessengerUI } from '../useMessenger'
import type { BotConversationAdapter } from './GroupConversationHeader'
import type { LiveBotStreamState } from './groupHistoryCache'

export function useGroupReadAndPresence({
  group,
  topicId,
  topicQuery,
  conversation,
  bot,
  botMode,
  botAdapter,
  botWaiting,
  hasGeneratingBotReply,
  liveBotStream,
  sessions,
  findActiveEmployee,
  history,
  loading,
  reading,
  threadId,
  groupInfoOpen,
  editing,
  search,
  selecting,
  filterOpen,
  filterActive,
  setFilterOpen,
  conversationJump,
  scopeUnread,
  hasLatestTailRef,
  follow,
  transcript,
  composerProxy,
  markLatestRead,
  meta,
  ui,
}: {
  group: ChatGroupView
  topicId: string
  topicQuery: { topicId?: string }
  conversation: string
  bot: ChatGroupView['bot']
  botMode: boolean
  botAdapter?: BotConversationAdapter
  botWaiting: boolean
  hasGeneratingBotReply: boolean
  liveBotStream: LiveBotStreamState | null
  sessions: Session[]
  findActiveEmployee: (id: string) => StoredSession | undefined
  history: ChatMessage[]
  loading: boolean
  reading: ReturnType<typeof useReadingPosition>
  threadId: string | null
  groupInfoOpen: 'overview' | 'topics' | null
  editing: boolean
  search: boolean
  selecting: boolean
  filterOpen: boolean
  filterActive: boolean
  setFilterOpen: (open: boolean) => void
  conversationJump: unknown
  scopeUnread: boolean
  hasLatestTailRef: MutableRefObject<boolean>
  follow: MutableRefObject<boolean>
  transcript: MutableRefObject<HTMLDivElement | null>
  composerProxy: MutableRefObject<HTMLTextAreaElement | null>
  markLatestRead: (passive?: boolean) => Promise<void>
  meta: MessengerMeta
  ui: MessengerUI
}) {
  const thinkingMembers = useMemo(
    () =>
      bot
        ? []
        : group.members.flatMap((member) => {
            const session = sessions.find((item) => {
              const context = item.currentTask?.chat
              return (
                (item.cardId ?? item.id) === member.id &&
                (item.busy || item.acknowledging) &&
                !item.approvals?.length &&
                context &&
                'groupId' in context &&
                context.groupId === group.id
              )
            })
            const employee = session ? findActiveEmployee(member.id) : undefined
            return employee && session ? [{ employee, session }] : []
          }),
    [bot, group.id, group.members, sessions, findActiveEmployee],
  )

  const presenceEntries = useMemo(
    () =>
      thinkingMembers.map(({ employee, session }) => ({
        id: employee.id,
        title: employee.title,
        employee,
        ...resolveSessionPresence(session),
      })),
    [thinkingMembers],
  )

  const motionItems = useMemo(
    () => history.map((message) => ({ id: message.id, outgoing: message.author.kind === 'operator', text: message.text })),
    [history],
  )
  const bottomReadError = useReadAtBottom(
    transcript,
    group.id + ':' + topicId,
    !loading &&
      !reading.restoring &&
      !threadId &&
      !groupInfoOpen &&
      !editing &&
      !search &&
      !ui.library &&
      !ui.forward &&
      !conversationJump &&
      !!(scopeUnread || meta.state.conversations[conversation]?.unread),
    markLatestRead,
  )
  const prepareMessageSend = useMessageMotion({
    conversation,
    ready: !loading,
    items: motionItems,
    transcript,
    composer: composerProxy,
    following: () => follow.current,
  })
  const newest = history.at(-1)
  useVisibleReceipt(
    transcript,
    hasLatestTailRef.current && newest && scopeUnread
      ? {
          key: group.id + ':' + topicId + ':' + newest.id,
          selector: `[data-group-read="${newest.id}"]`,
          command: 'chat.acknowledge',
          args: { id: group.id, ...topicQuery, messageId: newest.id },
        }
      : undefined,
    meta.ready && !reading.restoring && !threadId && !groupInfoOpen && !editing && !ui.library,
    group.id + ':' + topicId,
  )

  useEffect(() => {
    if (!filterOpen || filterActive) return
    const closeFilter = () => setFilterOpen(false)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      const containerEl = transcript.current
      if (!isSurfaceNodeActive(containerEl) || search || selecting) return
      const scopedRoot = resolveScopedRoot(containerEl)
      const scopedPortal = resolveScopedPortalContainer(containerEl ?? scopedRoot)
      const hostModal = containerEl?.closest<HTMLElement>('[aria-modal="true"]') ?? null
      if (!isEmbeddedKeyInScope(event, scopedRoot, scopedPortal, Boolean(hostModal))) return
      if (hasVisibleModalDialog(hostModal, containerEl) || hasVisibleFloatingMenu(containerEl)) return
      const menuSel = '[data-group-playbooks-menu="true"], .group-mention-menu'
      if (
        scopedRoot.querySelector(menuSel) ||
        (scopedPortal && !scopedRoot.contains(scopedPortal) && scopedPortal.querySelector(menuSel))
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      setFilterOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('shell:overlay-open', closeFilter)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('shell:overlay-open', closeFilter)
    }
  }, [filterOpen, filterActive, search, selecting, setFilterOpen, transcript])

  const hasLiveBotReply = Boolean(botMode && (liveBotStream?.text || hasGeneratingBotReply))
  const activeBotSpeakerId = liveBotStream?.activeAgentId || bot?.activeGroupMemberId
  const activeBotAvatarState: 'idle' | 'working' | 'responding' = hasLiveBotReply
    ? 'responding'
    : botWaiting || bot?.liveState === 'thinking' || bot?.liveState === 'searching' || bot?.liveState === 'working'
      ? 'working'
      : bot?.liveState === 'streaming'
        ? 'responding'
        : 'idle'
  const renderBotAuthorAvatar = useMemo(
    () =>
      bot && botAdapter
        ? (opts?: { authorAgentId?: string; authorName?: string; state?: 'idle' | 'working' | 'responding' }) =>
            botAdapter.renderAuthorAvatar(bot, opts)
        : undefined,
    [bot, botAdapter],
  )

  return {
    thinkingMembers,
    presenceEntries,
    bottomReadError,
    prepareMessageSend,
    newest,
    hasLiveBotReply,
    activeBotSpeakerId,
    activeBotAvatarState,
    renderBotAuthorAvatar,
  }
}
