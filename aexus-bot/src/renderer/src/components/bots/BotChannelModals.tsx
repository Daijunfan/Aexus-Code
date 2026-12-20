import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { ChatGroupView, ChatMessage } from '../../../../shared/chat-groups'
import { plainMessagePreview } from '../../../../shared/messenger'
import type { Session, Store } from '../../../../shared/types'
import { api } from '../../api'
import { AgentLivePeekDrawer } from '../../chat/AgentLivePeekDrawer'
import { MessageGalleryContext } from '../../chat/MessageImage'
import { playMessageMotion } from '../../chat/surfaceMotion'
import { isSurfaceNodeActive } from '../../chat/useMessageSurfaceVisible'
import { translate as uiText, useI18n } from '../../i18n'
import { activeDialog, useDialogFocus } from '../../office/useDialogFocus'
import {
  resolveScopedPortalContainer,
  resolveScopedRoot,
  useHostRuntime,
  usePortalContainer,
} from '../../runtime/hostContext'
import { useAvatarCatalog, useEmployeesMap, usePreferencesSlice } from '../../state/appStore'
import { useSessionSummaries } from '../../state/sessionStore'
import { isImeComposing } from '../../utils/clientPlatform'
import type { ChannelFeedView } from '../channel-post-model'
import { GroupEditor } from '../GroupEditor'
import { GroupHub } from '../GroupHub'
import { Icon } from '../Icon'
import { MessageMenu } from '../MessageMenu'
import { usePostsZoom } from '../usePostsZoom'
import type { PublisherItem } from './BotChannelHeader'
import { BotChannelMessageCard } from './BotMessageRow'

const StorageMigrationModal = lazy(() =>
  import('../StorageMigrationModal').then((m) => ({ default: m.StorageMigrationModal })),
)

const queryActiveDialog: (scopeEl?: Element | null) => HTMLElement | undefined = activeDialog

export function BotChannelPostDetailModal({
  message,
  group,
  store: _deprecatedStore,
  conversation,
  onClose,
  onLocateInStream,
  onFilterAuthor,
  onPrivate,
  onWithdraw,
}: {
  message: ChatMessage
  group: ChatGroupView
  /** @deprecated Consumes appStore selectors directly */
  store?: Store
  conversation: string
  onClose: () => void
  onLocateInStream: () => void
  onFilterAuthor: (employeeId: string) => void
  onPrivate: (employeeId: string) => void
  onWithdraw: (message: ChatMessage) => void
}) {
  useI18n()
  const host = useHostRuntime()
  const overlayRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const outsidePress = useRef(false)
  const detailZoom = usePostsZoom(scrollRef, true, `bot-detail:${group.id}:${message.id}`, 1)

  useDialogFocus('.channel-post-detail', true, () => null)

  useLayoutEffect(() => {
    const node = overlayRef.current
    if (!node) return
    const motion =
      panelRef.current &&
      playMessageMotion(
        panelRef.current,
        [
          { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(.985)' },
          { opacity: 1, transform: 'none' },
        ],
        180,
      )
    return () => {
      motion?.cancel()
    }
  }, [])

  useEffect(() => {
    if (host.mode === 'embedded' && !host.visible) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      if (!isSurfaceNodeActive(overlayRef.current)) return
      const scopeRoot = host.rootElement ?? resolveScopedRoot(overlayRef.current)
      if (scopeRoot?.dataset.hostVisible === 'false') return
      const portalRoot = host.portalContainer ?? resolveScopedPortalContainer(scopeRoot)
      if (host.mode === 'embedded' || scopeRoot?.dataset.hostMode === 'embedded') {
        if (!host.visible) return
        const isTop = (n: Node | null) =>
          !n || n === document || n === document.body || n === document.documentElement
        const inScope = (n: Node | null) =>
          Boolean(
            n &&
              !isTop(n) &&
              (scopeRoot?.contains(n) ||
                (portalRoot && portalRoot !== document.body && portalRoot.contains(n))),
          )
        const targetNode = event.target instanceof Node ? event.target : null
        const activeEl = document.activeElement
        if (!isTop(targetNode) && !inScope(targetNode)) return
        if (!isTop(activeEl) && !inScope(activeEl)) return
      }
      const topDialog = queryActiveDialog(scopeRoot)
      if (
        topDialog &&
        panelRef.current &&
        topDialog !== panelRef.current &&
        (host.mode !== 'embedded' ||
          scopeRoot?.contains(topDialog) ||
          Boolean(portalRoot && portalRoot !== document.body && portalRoot.contains(topDialog)))
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [host.mode, host.portalContainer, host.rootElement, host.visible, onClose])

  return (
    <div
      ref={overlayRef}
      className="channel-post-detail-overlay"
      onPointerDown={(event) => {
        outsidePress.current = event.target === overlayRef.current
      }}
      onClick={(event) => {
        if (outsidePress.current && event.target === overlayRef.current) onClose()
        outsidePress.current = false
      }}
    >
      <section ref={panelRef} className="channel-post-detail" role="dialog" aria-modal="true" aria-label={group.name}>
        <header className="channel-post-detail-heading">
          <span>{group.name}</span>
          <div className="channel-post-detail-actions">
            <button type="button" className="channel-post-detail-locate" onClick={onLocateInStream}>
              <Icon name="comment-discussion" />
              <span>{uiText('Locate in channel')}</span>
            </button>
            <button type="button" className="channel-post-detail-close" aria-label={uiText('Close')} onClick={onClose}>
              <Icon name="close" />
            </button>
          </div>
        </header>
        <div ref={scrollRef} className="channel-post-detail-scroll">
          <div className="channel-zoom-sizer">
            <div className="channel-zoom-stage">
              <div className="channel-post-detail-stage">
                <BotChannelMessageCard
                  message={message}
                  group={group}
                  conversation={conversation}
                  onFilterAuthor={(id) => {
                    onClose()
                    onFilterAuthor(id)
                  }}
                  onPrivate={(id) => {
                    onClose()
                    onPrivate(id)
                  }}
                  onWithdraw={(m) => {
                    onClose()
                    onWithdraw(m)
                  }}
                />
              </div>
            </div>
          </div>
        </div>
        <button
          ref={detailZoom.indicator}
          hidden
          type="button"
          className="channel-zoom-indicator is-detail"
          title={uiText('Reset posts size')}
          onClick={() => detailZoom.change(1)}
        />
      </section>
    </div>
  )
}

export function BotChannelModals({
  visible,
  isZh,
  group,
  store: _deprecatedStore,
  sessions: propSessions,
  conversation,
  view,
  savedOnly,
  refreshing,
  zoomValue,
  workingPublishers,
  detailMessage,
  galleryValue,
  options,
  optionsTrigger,
  peekEmployeeId,
  groupInfoOpen,
  editing,
  migrating,
  remoteHostName,
  withdrawTarget,
  withdrawBusy,
  onCloseDetail,
  onLocateInStream,
  onFilterAuthor,
  onPrivate,
  onWithdraw,
  onCloseOptions,
  onRefreshFeed,
  onToggleSavedOnly,
  onOpenSharedFiles,
  onSetPeekEmployee,
  onChangeZoom,
  onOpenEditing,
  onCloseEditing,
  onOpenMigrating,
  onCloseMigrating,
  onMigrated,
  onSetGroupInfoOpen,
  onCancelWithdraw,
  onConfirmWithdraw,
}: {
  visible: boolean
  isZh: boolean
  group: ChatGroupView
  /** @deprecated Consumes appStore selectors directly */
  store?: Store
  sessions?: Session[]
  conversation: string
  view: ChannelFeedView
  savedOnly: boolean
  refreshing: boolean
  zoomValue: number
  workingPublishers: PublisherItem[]
  detailMessage: ChatMessage | null
  galleryValue: { images: any[]; history: { conversation: string } }
  options: { x: number; y: number } | null
  optionsTrigger: HTMLElement | null
  peekEmployeeId: string | null
  groupInfoOpen: 'overview' | 'members' | 'topics' | null
  editing: boolean
  migrating: boolean
  remoteHostName?: string
  withdrawTarget: ChatMessage | null
  withdrawBusy: boolean
  onCloseDetail: () => void
  onLocateInStream: (id: string) => void
  onFilterAuthor: (employeeId: string) => void
  onPrivate: (employeeId: string) => void
  onWithdraw: (message: ChatMessage) => void
  onCloseOptions: () => void
  onRefreshFeed: () => void
  onToggleSavedOnly: () => void
  onOpenSharedFiles: () => void
  onSetPeekEmployee: (id: string | null) => void
  onChangeZoom: (next: number) => void
  onOpenEditing: () => void
  onCloseEditing: () => void
  onOpenMigrating: () => void
  onCloseMigrating: () => void
  onMigrated: () => void
  onSetGroupInfoOpen: (tab: 'overview' | 'members' | 'topics' | null) => void
  onCancelWithdraw: () => void
  onConfirmWithdraw: () => void
}) {
  const portalContainer = usePortalContainer()
  usePreferencesSlice()
  useAvatarCatalog()
  const employeesMap = useEmployeesMap()
  const liveSessions = useSessionSummaries()
  const sessions = propSessions ?? liveSessions
  const activeEmployees = useMemo(() => Array.from(employeesMap.values()), [employeesMap])

  if (!visible) return null

  return (
    <>
      {detailMessage && (
        <MessageGalleryContext.Provider value={galleryValue}>
          <BotChannelPostDetailModal
            message={detailMessage}
            group={group}
            conversation={conversation}
            onClose={onCloseDetail}
            onLocateInStream={() => onLocateInStream(detailMessage.id)}
            onFilterAuthor={onFilterAuthor}
            onPrivate={onPrivate}
            onWithdraw={onWithdraw}
          />
        </MessageGalleryContext.Provider>
      )}

      {options && (
        <MessageMenu
          anchor={options}
          trigger={optionsTrigger}
          label={uiText('Channel options')}
          className="channel-options-menu"
          onClose={onCloseOptions}
        >
          <span className="messenger-menu-label">{group.name}</span>
          {view !== 'conversation' && (
            <button
              role="menuitem"
              disabled={refreshing}
              onClick={() => {
                onCloseOptions()
                onRefreshFeed()
              }}
            >
              <Icon name="refresh" />
              {uiText(view === 'board' ? 'Refresh board' : 'Refresh posts')}
            </button>
          )}
          <button
            role="menuitemcheckbox"
            aria-checked={savedOnly}
            onClick={() => {
              onCloseOptions()
              onToggleSavedOnly()
            }}
          >
            <Icon name="bookmark" />
            {uiText('Saved articles')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              onCloseOptions()
              onOpenSharedFiles()
            }}
          >
            <Icon name="file-text" />
            {uiText('Shared media, files and links')}
          </button>
          {workingPublishers.length > 0 && (
            <button
              role="menuitem"
              onClick={() => {
                onCloseOptions()
                onSetPeekEmployee(workingPublishers[0].id)
              }}
            >
              <Icon name="pulse" />
              {isZh ? `查看工作进度 (${workingPublishers.length})` : `Live progress (${workingPublishers.length})`}
            </button>
          )}
          <div className="channel-posts-zoom" role="group" aria-label={uiText('Posts size')}>
            <span>{uiText('Posts size')}</span>
            <button aria-label={uiText('Zoom out posts')} disabled={zoomValue <= 0.5} onClick={() => onChangeZoom(zoomValue - 0.1)}>
              <Icon name="zoom-out" />
            </button>
            <button aria-label={uiText('Reset posts size')} title={uiText('Pinch to resize posts')} onClick={() => onChangeZoom(1)}>
              {Math.round(zoomValue * 100)}%
            </button>
            <button aria-label={uiText('Zoom in posts')} disabled={zoomValue >= 2} onClick={() => onChangeZoom(zoomValue + 0.1)}>
              <Icon name="zoom-in" />
            </button>
          </div>
          <hr />
          <button
            role="menuitem"
            onClick={() => {
              onCloseOptions()
              onOpenEditing()
            }}
          >
            <Icon name="settings-gear" />
            {uiText('Manage channel')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              onCloseOptions()
              onOpenMigrating()
            }}
          >
            <Icon name="arrow-swap" />
            {uiText('Migrate storage…')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              onCloseOptions()
              onSetGroupInfoOpen('overview')
            }}
          >
            <Icon name="info" />
            {uiText('Channel info')}
          </button>
        </MessageMenu>
      )}

      {peekEmployeeId && (
        <AgentLivePeekDrawer
          employeeId={peekEmployeeId}
          employees={activeEmployees}
          sessions={sessions}
          groupMembers={group.memberIds}
          onSelectEmployee={onSetPeekEmployee}
          onOpenPrivate={onPrivate}
          onOpenWorkbench={(id) => void api.call('view.open', { kind: 'conversation', employee: id })}
          onClose={() => onSetPeekEmployee(null)}
        />
      )}

      {groupInfoOpen && (
        <GroupHub
          group={group}
          initialTab={groupInfoOpen}
          onClose={() => onSetGroupInfoOpen(null)}
          onManage={onOpenEditing}
          onPrivate={onPrivate}
          onTopic={() => {}}
        />
      )}

      {editing && (
        <GroupEditor group={group} onClose={onCloseEditing} onSaved={onCloseEditing} />
      )}

      {migrating && (
        <Suspense fallback={null}>
          <StorageMigrationModal
            entityKind="bot-channel"
            entityId={group.id}
            entityName={group.name}
            expectedRevision={group.revision}
            current={{
              kind: group.storage?.kind ?? 'local',
              hostId: group.storage?.hostId,
              hostName: remoteHostName,
              directory: group.storage?.directory ?? '',
            }}
            onClose={onCloseMigrating}
            onMigrated={onMigrated}
          />
        </Suspense>
      )}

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
              aria-labelledby="channel-message-withdraw-title"
              aria-describedby="channel-message-withdraw-desc"
              onClick={(event) => event.stopPropagation()}
            >
              <h2 id="channel-message-withdraw-title">{isZh ? '确认撤回此消息？' : 'Withdraw message?'}</h2>
              <p id="channel-message-withdraw-desc">
                {isZh
                  ? '此操作将为频道中的所有成员永久撤回该条消息，且无法恢复。'
                  : 'This permanently removes this message for everyone in this channel. This action cannot be undone.'}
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
          portalContainer,
        )}
    </>
  )
}
