import { memo, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ChatGroupView, ChatMessage } from '../../../../shared/chat-groups'
import { GROUP_COLORS, type GroupTopic } from '../../../../shared/group-collaboration'
import { plainMessagePreview } from '../../../../shared/messenger'
import type { Session, Store, StoredSession } from '../../../../shared/types'
import { api } from '../../api'
import { AgentLivePeekDrawer } from '../../chat/AgentLivePeekDrawer'
import { GroupLiveSituationBar, type LivePresenceEntry } from '../../chat/LivePresenceBar'
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../../chat/telegramRipple'
import { interfaceLanguage, translate as uiText, useI18n } from '../../i18n'
import { usePortalContainer } from '../../runtime/hostContext'
import { isClientMac } from '../../utils/clientPlatform'
import type { NativeComposerGroupMember } from '../bots/NativeComposerPicker'
import { PendingQuestions } from '../ChatQuestions'
import { GroupAvatar } from '../GroupAvatar'
import { GroupCardComposer } from '../GroupCards'
import { GroupEditor } from '../GroupEditor'
import { GroupHub } from '../GroupHub'
import { GroupStickerPicker } from '../GroupStickerPicker'
import { GroupThread } from '../GroupThread'
import { Icon } from '../Icon'
import { MessageSelectionBar } from '../MessageSelectionBar'
import { PinnedMessages, SavedMessages } from '../PinnedMessages'

export type GroupMessageFilter = 'all' | 'decisions' | 'blockers' | 'media'

export type BotConversationAdapter = {
  bot: NonNullable<ChatGroupView['bot']>
  providerLabel: string
  groupMembers?: NativeComposerGroupMember[]
  webviewOpen?: boolean
  onToggleWebview?: () => void
  renderWebview?: (overlayBlocked: boolean) => ReactNode
  renderGroupAvatar: (
    group: ChatGroupView,
    store?: Store,
    large?: boolean,
    opts?: { state?: 'idle' | 'working' | 'responding'; activeMemberId?: string },
  ) => ReactNode
  renderAuthorAvatar: (
    bot: NonNullable<ChatGroupView['bot']>,
    opts?: { authorAgentId?: string; authorName?: string; state?: 'idle' | 'working' | 'responding' },
  ) => ReactNode
  resolveAuthorName?: (
    bot: NonNullable<ChatGroupView['bot']>,
    opts?: { authorAgentId?: string; authorName?: string },
  ) => string
  renderHeaderAvatar: (
    waiting: boolean,
    onOpenAppearance: () => void,
    groupAvatar: ReactNode,
    activeMemberId?: string,
    state?: 'idle' | 'working' | 'responding',
  ) => ReactNode
  renderHeaderSubtitle: (bot: NonNullable<ChatGroupView['bot']>) => ReactNode
  renderBanner: (bot: NonNullable<ChatGroupView['bot']>) => ReactNode
  renderRowNotice: (message: ChatMessage) => ReactNode
  renderPresence: (
    bot: NonNullable<ChatGroupView['bot']>,
    opts?: {
      activeAgentId?: string
      authorName?: string
      activity?: string
      liveState?: 'idle' | 'thinking' | 'searching' | 'working' | 'streaming'
    },
  ) => ReactNode
  renderDialogs: (opts: {
    group: ChatGroupView
    appearanceOpen: boolean
    accessOpen: boolean
    onCloseAppearance: () => void
    onCloseAccess: () => void
  }) => ReactNode
  onManageNative?: () => void
  onManageMembers?: () => void
}

export const GroupConversationHeader = memo(function GroupConversationHeader({
  group,
  propStore,
  ownerTitle,
  conversation,
  channelMode,
  botMode,
  bot,
  botAdapter,
  botWaiting,
  activeBotAvatarState,
  activeBotSpeakerId,
  thinkingMembers,
  presenceEntries,
  peekEmployeeId,
  filterOpen,
  filterActive,
  messageFilter,
  memberFilter,
  displayedCount,
  historyCount,
  search,
  accessOpen,
  editing,
  searchItems,
  topicId,
  topics,
  topicUnavailable,
  renderGroupOrBotAvatar,
  onBack,
  onOpenAppearance,
  onSetGroupInfoOpen,
  onSetAccessOpen,
  onToggleFilter,
  onToggleSearch,
  onOpenSharedFiles,
  onOpenEditing,
  onPeekEmployee,
  onInterruptAll,
  onSetMessageFilter,
  onSetMemberFilter,
  onSelectTopic,
}: {
  group: ChatGroupView
  propStore?: Store
  ownerTitle?: string
  conversation: string
  channelMode: boolean
  botMode: boolean
  bot: ChatGroupView['bot']
  botAdapter?: BotConversationAdapter
  botWaiting: boolean
  activeBotAvatarState: 'idle' | 'working' | 'responding'
  activeBotSpeakerId?: string
  thinkingMembers: Array<{ employee: StoredSession; session: Session }>
  presenceEntries: LivePresenceEntry[]
  peekEmployeeId: string | null
  filterOpen: boolean
  filterActive: boolean
  messageFilter: GroupMessageFilter
  memberFilter: string | null
  displayedCount: number
  historyCount: number
  search: boolean
  accessOpen: boolean
  editing: boolean
  searchItems: Array<{ id: string; text: string; images?: string[] }>
  topicId: string
  topics: Array<GroupTopic & { unread?: boolean }>
  topicUnavailable: boolean
  renderGroupOrBotAvatar: (large?: boolean) => ReactNode
  onBack: () => void
  onOpenAppearance: () => void
  onSetGroupInfoOpen: (tab: 'overview' | 'topics' | null) => void
  onSetAccessOpen: (open: boolean) => void
  onToggleFilter: () => void
  onToggleSearch: () => void
  onOpenSharedFiles: () => void
  onOpenEditing: () => void
  onPeekEmployee: (id: string) => void
  onInterruptAll: () => void
  onSetMessageFilter: (filter: GroupMessageFilter) => void
  onSetMemberFilter: (updater: (cur: string | null) => string | null) => void
  onSelectTopic: (id: string) => void
}) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  return (
    <>
      <header
        className="message-thread-header"
        onPointerDownCapture={(event) => handleTelegramRipplePointerDown(event, '.message-thread-actions > button')}
        onClickCapture={(event) => handleTelegramRippleClick(event, '.message-thread-actions > button')}
      >
        <button className="message-back" aria-label={uiText('Back to conversations')} onClick={onBack}>
          <Icon name="arrow-left" />
        </button>
        {botAdapter ? (
          botAdapter.renderHeaderAvatar(
            botWaiting || activeBotAvatarState !== 'idle',
            onOpenAppearance,
            renderGroupOrBotAvatar(false),
            activeBotSpeakerId,
            activeBotAvatarState,
          )
        ) : (
          <button
            className="group-header-profile"
            aria-label={uiText(channelMode ? 'Channel info' : 'Group info')}
            title={uiText(channelMode ? 'Channel info' : 'Group info')}
            onClick={() => onSetGroupInfoOpen('overview')}
          >
            <GroupAvatar group={group} store={propStore} />
          </button>
        )}
        <button
          className="group-title"
          title={
            botMode
              ? bot!.kind === 'group'
                ? isZh
                  ? '点击管理 Grok 群组成员与设置'
                  : 'Click to manage Grok group members & settings'
                : undefined
              : channelMode
                ? uiText(
                    group.details?.messagePolicy?.employeeMessages === 'everyone'
                      ? 'Channel · Publishers post independently and can read each other’s published messages'
                      : 'Channel · Publishers post independently without seeing each other’s messages',
                  )
                : uiText(
                    group.details?.messagePolicy?.employeeMessages === 'user-and-author' ||
                      group.details?.messagePolicy?.userMessages === 'mentioned'
                      ? 'This group uses advanced message visibility'
                      : 'Everyone receives every message. Replies and mentions identify the main participants; public replies are optional.',
                  )
          }
          onClick={() => {
            if (botMode) {
              if (bot!.kind === 'group' && (botAdapter?.onManageMembers || botAdapter?.onManageNative)) {
                ;(botAdapter.onManageMembers ?? botAdapter.onManageNative)!()
              } else {
                onSetAccessOpen(true)
              }
            } else {
              onSetGroupInfoOpen('overview')
            }
          }}
        >
          <strong>{group.name}</strong>
          <small>
            {botAdapter ? (
              botAdapter.renderHeaderSubtitle(bot!)
            ) : (
              <>
                <span className="group-header-meta">
                  {channelMode
                    ? `${uiText('Channel')} · ${uiText(group.members.length === 1 ? '{0} publisher' : '{0} publishers', [group.members.length])}`
                    : uiText(group.members.length === 1 ? '{0} member' : '{0} members', [group.members.length])}
                  {group.ownerId && (
                    <>
                      {' '}
                      · {uiText(channelMode ? 'Channel owner' : 'Group owner')}: {ownerTitle ?? '—'}
                    </>
                  )}
                </span>
                {thinkingMembers.length > 0 && (
                  <span className="group-header-live">
                    <i aria-hidden="true" />
                    {thinkingMembers.length === 1
                      ? uiText('{0} is thinking', [thinkingMembers[0].employee.title])
                      : uiText('{0} thinking', [thinkingMembers.length])}
                  </span>
                )}
              </>
            )}
          </small>
        </button>
        <div className="message-thread-actions">
          {botAdapter?.onManageMembers && (
            <button
              type="button"
              className="chats-toolbar-btn dot-grok-group-members-btn"
              data-grok-group-members="true"
              aria-label={isZh ? '管理群组成员' : 'Manage group members'}
              title={isZh ? '添加或移除 Grok 群组成员' : 'Add or remove Grok group members'}
              onClick={botAdapter.onManageMembers}
            >
              <Icon name="organization" />
              <span>{isZh ? '成员' : 'Members'}</span>
            </button>
          )}
          {botAdapter?.onToggleWebview && (
            <button
              type="button"
              className={`chats-toolbar-btn dot-grok-webview-btn${botAdapter.webviewOpen ? ' is-active' : ''}`}
              aria-pressed={botAdapter.webviewOpen}
              title={isZh ? '切换内置官方网页端视图' : 'Toggle embedded official web view'}
              onClick={botAdapter.onToggleWebview}
            >
              <Icon name="globe" />
              <span>{isZh ? '网页端' : 'Web'}</span>
            </button>
          )}
          {botAdapter?.onManageNative && (
            <button
              aria-label={uiText('Native bot settings')}
              title={uiText('Native bot settings')}
              onClick={botAdapter.onManageNative}
            >
              <Icon name="settings-gear" />
            </button>
          )}
          {!botMode && (
            <button
              type="button"
              data-group-filter-toggle="true"
              aria-pressed={filterOpen || filterActive}
              aria-label={uiText('Filter messages')}
              title={uiText('Filter messages')}
              onClick={onToggleFilter}
            >
              <Icon name="filter" />
            </button>
          )}
          <button
            data-message-search-trigger
            aria-label={uiText('Search conversation')}
            title={uiText('Search conversation · {0} F', [isClientMac() ? '⌘' : uiText('Ctrl')])}
            aria-expanded={search}
            onClick={onToggleSearch}
          >
            <Icon name="search" />
          </button>
          <button
            aria-label={uiText('Group shared content')}
            title={uiText('Shared media, files and links')}
            onClick={onOpenSharedFiles}
          >
            <Icon name="file-text" />
          </button>
          {botMode ? (
            <button
              aria-label={uiText('Authorized people')}
              title={uiText('Employee access permissions')}
              aria-expanded={accessOpen}
              aria-haspopup="dialog"
              onClick={() => onSetAccessOpen(true)}
            >
              <Icon name="person" />
            </button>
          ) : (
            <button
              type="button"
              className="group-manage"
              aria-label={uiText(channelMode ? 'Manage channel' : 'Manage group')}
              title={uiText(channelMode ? 'Channel settings' : 'Group settings')}
              aria-expanded={editing}
              aria-haspopup="dialog"
              onClick={onOpenEditing}
            >
              <Icon name="settings-gear" />
            </button>
          )}
        </div>
      </header>

      {!botMode && presenceEntries.length > 0 && (
        <GroupLiveSituationBar
          entries={presenceEntries}
          peekEmployeeId={peekEmployeeId}
          onPeekEmployee={onPeekEmployee}
          onInterruptAll={onInterruptAll}
        />
      )}

      {!botMode && (filterOpen || filterActive) && (
        <div className="group-filter-bar" data-group-filter-bar="true" role="toolbar" aria-label={uiText('Filter messages')}>
          {(
            [
              ['all', 'All'],
              ['decisions', 'Decisions & results'],
              ['blockers', 'Blockers & questions'],
              ['media', 'Cards & files'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`group-filter-chip${messageFilter === key ? ' is-active' : ''}`}
              data-group-filter-chip={key}
              onClick={() => onSetMessageFilter(key)}
            >
              {uiText(label)}
            </button>
          ))}
          {group.members.length > 0 && <span className="group-filter-divider" aria-hidden="true" />}
          {group.members.slice(0, 6).map((member) => (
            <button
              key={member.id}
              type="button"
              className={`group-filter-chip${memberFilter === member.id ? ' is-active' : ''}`}
              data-group-filter-member={member.id}
              onClick={() => onSetMemberFilter((cur) => (cur === member.id ? null : member.id))}
            >
              {member.title}
            </button>
          ))}
          {filterActive && (
            <span className="group-filter-count">
              {uiText('Showing {0} of {1} messages', [displayedCount, historyCount])}
            </span>
          )}
          {filterActive && (
            <button
              type="button"
              className="group-filter-chip"
              data-group-filter-clear="true"
              onClick={() => {
                onSetMessageFilter('all')
                onSetMemberFilter(() => null)
              }}
            >
              {uiText('Clear filter')}
            </button>
          )}
        </div>
      )}

      {!botMode && <PendingQuestions conversation={conversation} />}
      <MessageSelectionBar conversation={conversation} messages={searchItems} />
      <PinnedMessages conversation={conversation} />
      <SavedMessages conversation={conversation} />

      {!botMode && (group.details?.topicsEnabled || topicId !== 'all') && (
        <nav
          className="group-topic-bar"
          aria-label={uiText('Group topics')}
          onPointerDownCapture={(event) => handleTelegramRipplePointerDown(event, '.group-topic-bar > button')}
          onClickCapture={(event) => handleTelegramRippleClick(event, '.group-topic-bar > button')}
        >
          <button aria-pressed={topicId === 'all'} onClick={() => onSelectTopic('all')}>
            <Icon name="list-unordered" />
            {uiText('All topics')}
          </button>
          {topics
            .filter((topic) => !topic.archived || topic.id === topicId)
            .map((topic) => (
              <button
                key={topic.id}
                aria-label={topic.id === 'general' && topic.name === 'General' ? uiText('General') : topic.name}
                aria-pressed={topicId === topic.id}
                style={{ '--topic-color': GROUP_COLORS[topic.color] } as CSSProperties}
                onClick={() => onSelectTopic(topic.id)}
              >
                <span>{topic.icon}</span>
                {topic.id === 'general' && topic.name === 'General' ? uiText('General') : topic.name}
                {topic.closed && <Icon name="lock" />}
                {topic.unread && <i aria-label={uiText('Unread')} />}
              </button>
            ))}
          <button
            className="group-topic-manage"
            type="button"
            aria-label={uiText('Manage topics')}
            title={uiText('Manage topics')}
            onClick={() => onSetGroupInfoOpen('topics')}
          >
            <Icon name="add" />
          </button>
        </nav>
      )}

      {topicUnavailable && (
        <div className="group-context-note">
          <Icon name="lock" />
          <span>{uiText('This topic is archived. Reopen it from Group info to reply.')}</span>
          <button onClick={() => onSetGroupInfoOpen('overview')}>{uiText('Group info')}</button>
        </div>
      )}

      {botAdapter ? botAdapter.renderBanner(bot!) : null}
    </>
  )
})

export const GroupConversationModals = memo(function GroupConversationModals({
  surfaceVisible,
  botMode,
  channelMode,
  group,
  propStore,
  sessions,
  topicId,
  peekEmployeeId,
  threadId,
  stickersOpen,
  cardComposer,
  groupInfoOpen,
  editing,
  withdrawTarget,
  withdrawBusy,
  appearanceOpen,
  accessOpen,
  botAdapter,
  onPrivate,
  onSetPeekEmployee,
  onCloseThread,
  onCloseStickers,
  onSelectSticker,
  onCloseCardComposer,
  onCloseGroupInfo,
  onOpenEditing,
  onCloseEditing,
  onSelectTopic,
  onCancelWithdraw,
  onConfirmWithdraw,
  onCloseAppearance,
  onCloseAccess,
}: {
  surfaceVisible: boolean
  botMode: boolean
  channelMode: boolean
  group: ChatGroupView
  propStore?: Store
  sessions: Session[]
  topicId: string
  peekEmployeeId: string | null
  threadId: string | null
  stickersOpen: boolean
  cardComposer: 'poll' | 'checklist' | null
  groupInfoOpen: 'overview' | 'topics' | null
  editing: boolean
  withdrawTarget: ChatMessage | null
  withdrawBusy: boolean
  appearanceOpen: boolean
  accessOpen: boolean
  botAdapter?: BotConversationAdapter
  onPrivate: (id: string) => void
  onSetPeekEmployee: (id: string | null) => void
  onCloseThread: () => void
  onCloseStickers: () => void
  onSelectSticker: (file: File) => void
  onCloseCardComposer: () => void
  onCloseGroupInfo: () => void
  onOpenEditing: () => void
  onCloseEditing: () => void
  onSelectTopic: (id: string) => Promise<void>
  onCancelWithdraw: () => void
  onConfirmWithdraw: () => void
  onCloseAppearance: () => void
  onCloseAccess: () => void
}) {
  useI18n()
  const portalTarget = usePortalContainer()
  if (!surfaceVisible) return null
  const isZh = interfaceLanguage() === 'zh-CN'

  return (
    <>
      {!botMode && peekEmployeeId && (
        <AgentLivePeekDrawer
          employeeId={peekEmployeeId}
          employees={propStore?.sessions}
          sessions={sessions}
          groupMembers={group.memberIds}
          onSelectEmployee={onSetPeekEmployee}
          onOpenPrivate={onPrivate}
          onOpenWorkbench={(id) => void api.call('view.open', { kind: 'conversation', employee: id })}
          onClose={() => onSetPeekEmployee(null)}
        />
      )}
      {threadId && <GroupThread key={threadId} group={group} messageId={threadId} store={propStore} onClose={onCloseThread} />}
      {!channelMode && stickersOpen && <GroupStickerPicker onClose={onCloseStickers} onSelect={onSelectSticker} />}
      {!channelMode && cardComposer && (
        <GroupCardComposer group={group} kind={cardComposer} topicId={topicId} onClose={onCloseCardComposer} />
      )}
      {!botMode && groupInfoOpen && (
        <GroupHub
          group={group}
          store={propStore}
          initialTab={groupInfoOpen}
          onClose={onCloseGroupInfo}
          onManage={onOpenEditing}
          onPrivate={onPrivate}
          onTopic={onSelectTopic}
        />
      )}
      {!botMode && editing && <GroupEditor group={group} store={propStore} onClose={onCloseEditing} onSaved={onCloseEditing} />}
      {withdrawTarget &&
        createPortal(
          <div
            className="office-panel-wrap message-withdraw-layer"
            onClick={() => {
              if (!withdrawBusy) onCancelWithdraw()
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !withdrawBusy) {
                event.preventDefault()
                event.stopPropagation()
                onCancelWithdraw()
              }
            }}
          >
            <div className="panel-backdrop" />
            <section
              className="office-panel message-withdraw-dialog"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="message-withdraw-title"
              aria-describedby="message-withdraw-desc"
              onClick={(event) => event.stopPropagation()}
            >
              <h2 id="message-withdraw-title">{isZh ? '确认撤回此消息？' : 'Withdraw message?'}</h2>
              <p id="message-withdraw-desc">
                {isZh
                  ? '此操作将为会话中的所有成员永久撤回该消息，且无法恢复。'
                  : 'This permanently removes the message for everyone in this conversation. This action cannot be undone.'}
              </p>
              {!!plainMessagePreview(withdrawTarget.text) && (
                <div className="message-withdraw-preview">{plainMessagePreview(withdrawTarget.text)}</div>
              )}
              <div className="message-withdraw-footer">
                <button type="button" autoFocus disabled={withdrawBusy} onClick={onCancelWithdraw}>
                  {uiText('Cancel')}
                </button>
                <button
                  type="button"
                  className="message-withdraw-confirm"
                  data-danger="true"
                  disabled={withdrawBusy}
                  onClick={onConfirmWithdraw}
                >
                  {withdrawBusy ? (isZh ? '正在撤回…' : 'Withdrawing…') : isZh ? '确认撤回' : 'Withdraw message'}
                </button>
              </div>
            </section>
          </div>,
          portalTarget,
        )}
      {botAdapter?.renderDialogs({
        group,
        appearanceOpen,
        accessOpen,
        onCloseAppearance,
        onCloseAccess,
      })}
    </>
  )
})
