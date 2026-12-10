import { useContext, useMemo } from 'react'
import {
  ConnectedBotsContext,
  NativeBotDirectoryContext,
  OfficialGrokGroupCluster,
  type GroupAvatarMember,
} from '../BotDirectory'
import type { ChatGroupView } from '../../../../shared/chat-groups'
import type { MessageAvatarState } from '../MessageListAvatar'
import { BotAvatar } from '../BotAvatar'
import '../../styles/group-avatar.css'

export function BotGroupAvatar({
  group,
  large = false,
  state = 'idle',
  activeMemberId,
  interactive = false,
  followLiveState = true,
}: {
  group: ChatGroupView
  large?: boolean
  state?: MessageAvatarState
  activeMemberId?: string
  interactive?: boolean
  followLiveState?: boolean
}) {
  const directory = useContext(NativeBotDirectoryContext)
  const connectedBots = useContext(ConnectedBotsContext)
  const bot = group.bot!

  const native = useMemo(
    () =>
      directory.find(
        (item) =>
          item.provider === bot.provider &&
          (item.nativeId === bot.nativeId || item.messagingId === bot.remoteId),
      ),
    [directory, bot.provider, bot.nativeId, bot.remoteId],
  )

  const resolvedMembers = useMemo<GroupAvatarMember[]>(() => {
    if (bot.kind !== 'group') return []
    const ids = (native?.members?.length ? native.members : bot.participantIds) ?? []
    return ids.slice(0, 4).map((id) => {
      const dirMatch = directory.find(
        (item) => item.provider === bot.provider && (item.nativeId === id || item.messagingId === id),
      )
      const localMatch = connectedBots.find(
        (g) => g.bot?.provider === bot.provider && (g.bot.nativeId === id || g.bot.remoteId === id),
      )?.bot
      return {
        id,
        provider: bot.provider,
        grokShape: dirMatch?.grokShape ?? localMatch?.grokShape,
        grokColor: dirMatch?.grokColor ?? localMatch?.grokColor,
        avatarUrl: dirMatch?.avatarUrl ?? localMatch?.avatarUrl,
        liveState: dirMatch?.isRunning ? 'thinking' : localMatch?.liveState,
      }
    })
  }, [bot.kind, bot.participantIds, bot.provider, connectedBots, directory, native?.members])

  const effectiveState: MessageAvatarState =
    !followLiveState
      ? state
      : state !== 'idle'
        ? state
        : bot.liveState === 'idle'
          ? 'idle'
          : bot.liveState === 'streaming'
            ? 'responding'
            : bot.liveState === 'thinking' ||
                bot.liveState === 'searching' ||
                bot.liveState === 'working' ||
                native?.isRunning
              ? 'working'
              : 'idle'

  const effectiveActiveMember = activeMemberId || bot.activeGroupMemberId || native?.activeGroupMemberId

  // Enrich single-bot binding with latest directory appearance (shape, color, photo) when available
  const enrichedBot = useMemo(
    () =>
      native
        ? {
            ...bot,
            grokShape: native.grokShape ?? bot.grokShape,
            grokColor: native.grokColor ?? bot.grokColor,
            avatarUrl: native.avatarUrl ?? bot.avatarUrl,
          }
        : bot,
    [bot, native],
  )

  return (
    <span
      className={`group-avatar bot-group-avatar ${large ? 'large' : ''}${bot.kind === 'group' ? ' is-bot-group' : ''}`}
      data-live-state={effectiveState}
      aria-hidden="true"
    >
      {bot.kind === 'group' ? (
        <OfficialGrokGroupCluster
          members={resolvedMembers}
          state={effectiveState}
          groupLiveState={bot.liveState}
          activeMemberId={effectiveActiveMember}
          interactive={interactive}
        />
      ) : (
        <BotAvatar
          provider={bot.provider}
          bot={enrichedBot}
          state={effectiveState}
          interactive={interactive}
        />
      )}
    </span>
  )
}
