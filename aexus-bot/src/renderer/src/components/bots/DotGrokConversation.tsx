import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { LivePresenceBar, botPresenceEntry } from '../../chat/LivePresenceBar'
import type { BotBinding } from '../../../../shared/bot-workers'
import type { ChatGroupView, ChatMessage } from '../../../../shared/chat-groups'
import type { Session, Store } from '../../../../shared/types'
import { translate as uiText, useI18n } from '../../i18n'
import { useAvatarCatalog, useEmployeesMap, usePreferencesSlice } from '../../state/appStore'
import { useSessionSummaries } from '../../state/sessionStore'
import { BotAvatar, botProviderLabel } from '../BotAvatar'
import { ConnectedBotsContext, NativeBotDirectoryContext, NativeBotManageContext } from '../BotDirectory'
import { BotIssueNotice, requiresBotSignIn } from '../BotIssueNotice'
import { BotAccessDialog, BotAppearanceDialog } from '../BotWorkerParts'
import {
  GroupConversationCore,
  type BotConversationAdapter,
  type GroupConversationProps,
} from '../GroupConversationCore'
import { api } from '../../api'
import { Icon } from '../Icon'
import { BotGroupAvatar } from './BotGroupAvatar'
import { BotEmbeddedView } from './BotEmbeddedView'

export function DotGrokConversation({
  store: _deprecatedStore,
  sessions: _deprecatedSessions,
  active = true,
  nativeWebViewAvailable = false,
  parentOverlayOpen = false,
  onLinkChrome,
  ...props
}: Omit<GroupConversationProps, 'store' | 'sessions'> & {
  /** @deprecated Consumes appStore selectors directly */
  store?: Store
  /** @deprecated Consumes sessionStore selectors directly */
  sessions?: Session[]
  active?: boolean
  nativeWebViewAvailable?: boolean
  parentOverlayOpen?: boolean
  onLinkChrome?: () => void
}) {
  const { language } = useI18n()
  const zh = language === 'zh-CN'
  usePreferencesSlice()
  useEmployeesMap()
  useAvatarCatalog()
  useSessionSummaries()

  const manageNative = useContext(NativeBotManageContext)
  const nativeDirectory = useContext(NativeBotDirectoryContext)
  const connectedBots = useContext(ConnectedBotsContext)
  const [webviewOpen, setWebviewOpen] = useState(false)
  const [authWaiting, setAuthWaiting] = useState(false)
  const [authError, setAuthError] = useState('')
  const pkceUuidRef = useRef<string | null>(null)
  const bot = props.group.bot!
  const authProviderId = bot.provider === 'grok' ? 'grokbot' : 'dots'
  const officialUrl =
    bot.browserUrl ||
    (bot.provider === 'dots' ? 'https://chatgpt.com/dots/home' : 'https://cursor.com/bot/onboarding')

  useEffect(() => {
    const off = api.onEvent((event) => {
      if (event.channel !== 'bot:changed') return
      const payload = event.payload as
        | { kind?: string; providerId?: string; uuid?: string; state?: string; error?: string }
        | undefined
      if (payload?.kind === 'auth') {
        if (payload.providerId && payload.providerId !== authProviderId) return
        if (payload.uuid && pkceUuidRef.current && payload.uuid !== pkceUuidRef.current) return
        pkceUuidRef.current = null
        setAuthWaiting(false)
        setAuthError(payload.state === 'error' ? payload.error || '' : '')
      }
    })
    return () => {
      off?.()
    }
  }, [authProviderId])

  const handleSignIn = useCallback(() => {
    setAuthError('')
    void api
      .call<{ opened?: boolean; mode?: string; url?: string; uuid?: string }>('bot.auth-open', {
        providerId: authProviderId,
        url: officialUrl,
      })
      .then((res) => {
        if (res?.mode === 'external_pkce' && res.url) {
          pkceUuidRef.current = res.uuid ?? null
          setAuthWaiting(true)
          void api.openExternal(res.url).catch((cause) => {
            pkceUuidRef.current = null
            setAuthWaiting(false)
            setAuthError((cause as Error).message)
          })
        } else if (res?.mode === 'external_url' && res.url) {
          void api.openExternal(res.url).catch((cause) => setAuthError((cause as Error).message))
        }
      })
      .catch((cause) => setAuthError((cause as Error).message))
  }, [authProviderId, officialUrl])

  const nativeTarget = useMemo(
    () =>
      nativeDirectory.find(
        (item) =>
          item.connectionId === props.group.id ||
          (item.provider === bot.provider &&
            (item.nativeId === bot.nativeId || item.messagingId === bot.remoteId)),
      ),
    [nativeDirectory, props.group.id, bot.provider, bot.nativeId, bot.remoteId],
  )

  const resolveMemberBinding = useCallback(
    (fallbackBot: BotBinding, authorAgentId?: string, authorName?: string): { binding: BotBinding; name?: string } => {
      if (fallbackBot.kind !== 'group') {
        const enriched: BotBinding = nativeTarget
          ? {
              ...fallbackBot,
              grokShape: fallbackBot.grokShape ?? nativeTarget.grokShape,
              grokColor: fallbackBot.grokColor ?? nativeTarget.grokColor,
              avatarUrl: fallbackBot.avatarUrl ?? nativeTarget.avatarUrl,
            }
          : fallbackBot
        return { binding: enriched, name: props.group.name }
      }

      const normName = authorName?.trim().toLowerCase()
      const dirMember = nativeDirectory.find(
        (item) =>
          item.provider === fallbackBot.provider &&
          item.kind === 'private' &&
          ((authorAgentId && (item.nativeId === authorAgentId || item.messagingId === authorAgentId)) ||
            (!authorAgentId && normName && item.name.trim().toLowerCase() === normName)),
      )
      if (dirMember) {
        return {
          name: dirMember.name,
          binding: {
            provider: dirMember.provider,
            remoteId: dirMember.nativeId,
            nativeId: dirMember.nativeId,
            kind: 'private',
            role: 'worker',
            grokShape: dirMember.grokShape,
            grokColor: dirMember.grokColor,
            avatarUrl: dirMember.avatarUrl,
          },
        }
      }

      const localMember = connectedBots.find(
        (g) =>
          g.bot?.provider === fallbackBot.provider &&
          g.bot.kind === 'private' &&
          ((authorAgentId && (g.bot.nativeId === authorAgentId || g.bot.remoteId === authorAgentId)) ||
            (!authorAgentId && normName && g.name.trim().toLowerCase() === normName)),
      )
      if (localMember?.bot) {
        return {
          name: localMember.name,
          binding: localMember.bot,
        }
      }

      if (authorAgentId) {
        return {
          name: authorName,
          binding: {
            provider: fallbackBot.provider,
            remoteId: authorAgentId,
            nativeId: authorAgentId,
            kind: 'private',
            role: 'worker',
          },
        }
      }
      return { binding: fallbackBot, name: authorName || props.group.name }
    },
    [connectedBots, nativeDirectory, nativeTarget, props.group.name],
  )

  const resolvedNativeTarget = useMemo(
    () =>
      nativeTarget ??
      (bot.nativeId || bot.remoteId
        ? { provider: bot.provider, nativeId: bot.nativeId || bot.remoteId }
        : undefined),
    [nativeTarget, bot.provider, bot.nativeId, bot.remoteId],
  )

  const memberCount = nativeTarget?.members?.length ?? bot.participantIds?.length ?? 0

  const groupMembers = useMemo(() => {
    if (bot.kind !== 'group' || !nativeTarget?.members?.length) return undefined
    return nativeTarget.members.map((member) => {
      const resolved = resolveMemberBinding(bot, member, member)
      return {
        id: resolved.binding.nativeId || resolved.binding.remoteId || member,
        name: resolved.name || member,
        grokShape: resolved.binding.grokShape,
        grokColor: resolved.binding.grokColor,
        avatarUrl: resolved.binding.avatarUrl,
      }
    })
  }, [bot, nativeTarget?.members, resolveMemberBinding])

  const botAdapter = useMemo<BotConversationAdapter>(
    () => ({
      bot,
      providerLabel: botProviderLabel(bot.provider),
      groupMembers,
      resolveAuthorName: (b, opts) =>
        b.kind === 'private'
          ? props.group.name
          : resolveMemberBinding(b, opts?.authorAgentId, opts?.authorName).name || opts?.authorName || props.group.name,
      webviewOpen,
      onToggleWebview: () => setWebviewOpen((open) => !open),
      renderWebview: (overlayBlocked) => (
        <BotEmbeddedView
          active={active && webviewOpen}
          id={props.group.id}
          providerId={bot.provider === 'grok' ? 'grokbot' : 'dots'}
          provider={bot.provider}
          bot={bot}
          providerLabel={`${props.group.name} (${botProviderLabel(bot.provider)})`}
          url={officialUrl}
          isZh={zh}
          nativeSupported={api.mode !== 'web' && nativeWebViewAvailable}
          overlayBlocked={overlayBlocked || parentOverlayOpen}
          onBackToNative={() => setWebviewOpen(false)}
        />
      ),
      renderGroupAvatar: (group: ChatGroupView, _store, large = false, opts) => (
        <BotGroupAvatar
          group={group}
          large={large}
          state={opts?.state}
          activeMemberId={opts?.activeMemberId}
          interactive
        />
      ),
      renderAuthorAvatar: (b, opts) => {
        const resolved = resolveMemberBinding(b, opts?.authorAgentId, opts?.authorName)
        return (
          <span
            className="message-author-avatar bot-message-avatar"
            data-bot-author-id={resolved.binding.nativeId || resolved.binding.remoteId}
            aria-label={resolved.name || uiText(botProviderLabel(b.provider) + ' Bot')}
          >
            <BotAvatar
              provider={resolved.binding.provider}
              bot={resolved.binding}
              state={opts?.state ?? 'idle'}
              interactive
            />
          </span>
        )
      },
      renderHeaderAvatar: (waiting, onOpenAppearance, groupAvatar, activeMemberId, avatarState) => {
        const headerState = avatarState ?? (waiting ? 'working' : 'idle')
        return bot.provider === 'dots' ? (
          <button
            type="button"
            className="message-header-avatar bot-header-avatar"
            aria-label={uiText('Dot native appearance')}
            onClick={onOpenAppearance}
          >
            <BotAvatar provider={bot.provider} bot={bot} state={headerState} />
          </button>
        ) : (
          <span className="message-header-avatar bot-header-avatar">
            {bot.kind === 'group' ? (
              groupAvatar
            ) : (
              <BotAvatar
                provider={bot.provider}
                bot={resolveMemberBinding(bot, activeMemberId).binding}
                state={headerState}
                isFollowingPointer
                interactive
              />
            )}
          </span>
        )
      },
      renderHeaderSubtitle: (b) => {
        if (b.kind === 'group') {
          const groupLabel = b.provider === 'dots' ? (zh ? 'Dot 群组' : 'Dot Group') : (zh ? 'Grok 群组' : 'Grok Group')
          const countLabel = zh
            ? `${memberCount} 位成员`
            : `${memberCount} ${memberCount === 1 ? 'member' : 'members'}`
          return (
            <>
              {groupLabel} <b>·</b> {countLabel}
            </>
          )
        }
        return <>{b.provider === 'dots' ? 'Dot' : 'Grok Bot'}</>
      },
      renderBanner: (b) => (
        <>
          {b.connection === 'error' && (
            <div className="group-context-note bot-connection-note" role="status">
              <Icon name="info" />
              <span>
                {authError ||
                  (authWaiting
                    ? (zh ? '等待浏览器授权完成…' : 'Waiting for browser authorization…')
                    : (!requiresBotSignIn(b.issue?.code) && b.error) ||
                      (zh
                        ? '远端会话连接异常，请重新登录后自动同步。'
                        : 'Session unavailable. Sign in to resume syncing.'))}
              </span>
              {!nativeWebViewAvailable ? (
                <button type="button" onClick={handleSignIn}>
                  {zh ? '登录' : 'Sign in'}
                </button>
              ) : (
                <button type="button" onClick={() => setWebviewOpen(true)}>
                  {zh ? '打开网页端' : 'Open Web View'}
                </button>
              )}
              {onLinkChrome && (
                <button type="button" onClick={onLinkChrome}>
                  {zh ? '检查链接' : 'Check link'}
                </button>
              )}
            </div>
          )}
        </>
      ),
      renderRowNotice: (message: ChatMessage) =>
        message.bot?.failure ? <BotIssueNotice issue={message.bot.failure} inline /> : null,
      renderPresence: (b, opts) => {
        const resolved = resolveMemberBinding(b, opts?.activeAgentId || b.activeGroupMemberId, opts?.authorName)
        const liveState = opts?.liveState && opts.liveState !== 'idle' ? opts.liveState : b.liveState
        const presenceBot: BotBinding = liveState ? { ...resolved.binding, liveState } : resolved.binding
        return (
          <LivePresenceBar
            mode="bot"
            entries={[
              botPresenceEntry(presenceBot, {
                title: resolved.name || props.group.name,
                detail: opts?.activity,
              }),
            ]}
          />
        )
      },
      renderDialogs: ({ group, appearanceOpen, accessOpen, onCloseAppearance, onCloseAccess }) => (
        <>
          {appearanceOpen && <BotAppearanceDialog id={group.id} onClose={onCloseAppearance} />}
          {accessOpen && <BotAccessDialog id={group.id} name={group.name} onClose={onCloseAccess} />}
        </>
      ),
      onManageNative: manageNative && resolvedNativeTarget ? () => manageNative(resolvedNativeTarget) : undefined,
      onManageMembers:
        manageNative && resolvedNativeTarget && bot.provider === 'grok' && bot.kind === 'group'
          ? () => manageNative(resolvedNativeTarget, undefined, { initialTab: 'members' })
          : undefined,
    }),
    [
      active,
      authError,
      authWaiting,
      bot,
      groupMembers,
      handleSignIn,
      manageNative,
      memberCount,
      nativeWebViewAvailable,
      officialUrl,
      onLinkChrome,
      parentOverlayOpen,
      props.group.id,
      props.group.name,
      resolveMemberBinding,
      resolvedNativeTarget,
      webviewOpen,
      zh,
    ],
  )

  return <GroupConversationCore {...props} botAdapter={botAdapter} />
}
