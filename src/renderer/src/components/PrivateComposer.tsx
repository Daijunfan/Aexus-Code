import { memo, type MutableRefObject } from 'react'
import { ENGINE_DEFINITIONS } from '../../../shared/engines'
import { messageReply } from '../../../shared/messages'
import { conversationKey } from '../../../shared/messenger'
import type { Item, Session, StoredSession } from '../../../shared/types'
import type { ViewState } from '../../../shared/view'
import { api } from '../api'
import { AttachmentTransfers, DraftFiles } from '../chat/MessageAttachments'
import { MessageWorking } from '../chat/MessageWorking'
import { isOutboundImageDragActive } from '../chat/nativeImageDrag'
import { ReplyPreview, replyAuthor } from '../chat/ReplyPreview'
import { VoiceRecorder } from '../chat/VoiceRecorder'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { openHubEntity } from '../navigation/hubRouter'
import { ComposerActions } from './ComposerActions'
import { ComposerTools } from './ComposerTools'
import { EngineMark } from './EngineMark'
import { Icon } from './Icon'
import {
  composerDraftCache,
  usePrivateComposerSend,
  type ComposerDraftCache,
  type PrivateComposerHandle,
} from './private/usePrivateComposerSend'
import { SlashCommandMenu } from './SlashCommandMenu'
import { TaskQueue } from './TaskQueue'

export { composerDraftCache, type ComposerDraftCache, type PrivateComposerHandle }

const wording = (english: string, chinese: string) => (interfaceLanguage() === 'en' ? english : chinese)

function compactCwdLabel(raw?: string): string {
  if (!raw) return ''
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length <= 2) return parts.join('/') || raw
  return parts.slice(-2).join('/')
}

function compactPermissionLabel(mode?: string): string {
  switch (mode) {
    case 'bypassPermissions':
    case 'full-auto':
    case 'yolo':
      return wording('Full auto', '免审批')
    case 'acceptEdits':
    case 'auto-edit':
      return wording('Auto edit', '自动编辑')
    case 'plan':
      return wording('Plan', '规划')
    case 'default':
    case 'ask':
      return wording('Ask', '询问')
    default:
      return mode || ''
  }
}

function compactEffortLabel(effort?: string): string {
  switch (effort) {
    case 'minimal':
    case 'low':
      return wording('Low', '低思考')
    case 'medium':
      return wording('Medium', '中思考')
    case 'high':
      return wording('High', '高思考')
    case 'xhigh':
    case 'max':
      return wording('Max', '极高')
    default:
      return effort || ''
  }
}

export type PrivateComposerProps = {
  employee: StoredSession
  active: Session
  liveActive?: Session
  viewKind: ViewState['kind']
  viewEmployee?: string
  viewReturnToKind?: string
  messageMode: boolean
  opening: boolean
  displayItems: Item[]
  authorNames: Record<string, string>
  draftCachesRef: MutableRefObject<{ messages: ComposerDraftCache; work: ComposerDraftCache }>
  transcriptRef: MutableRefObject<HTMLDivElement | null>
  transcriptScrollRef: MutableRefObject<{ employee?: string; follow: boolean; targetTop?: number }>
  privatePositionedRef: MutableRefObject<boolean>
  privateMessagesReady: boolean
  privateMessagesRefresh: () => void
  privateBottomAcknowledge: () => Promise<void>
  awayFromLatest: boolean
  unseenBelow: number
  returnToMessage?: string
  onClearReturnToMessage: () => void
  onAwayFromLatest: (away: boolean) => void
  onUnseenBelow: (count: number) => void
  onInterruptEntry: () => void
  onScrollToLatest: () => void
  onOpenWorkspace: () => void
  onPeekEmployee?: () => void
  onSlashMenu: (menu: 'engine' | 'model' | 'perm' | 'effort' | null) => void
  act: (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
  refresh: (full?: boolean, detail?: boolean, live?: boolean) => Promise<void>
  onError: (message: string) => void
  composerHandleRef: MutableRefObject<PrivateComposerHandle | null>
}

export const PrivateComposer = memo(function PrivateComposer(props: PrivateComposerProps) {
  useI18n()
  const {
    employee,
    active,
    liveActive,
    messageMode,
    displayItems,
    authorNames,
    transcriptScrollRef,
    privateBottomAcknowledge,
    awayFromLatest,
    unseenBelow,
    returnToMessage,
    onClearReturnToMessage,
    onAwayFromLatest,
    onUnseenBelow,
    onInterruptEntry,
    onScrollToLatest,
    onOpenWorkspace,
    onPeekEmployee,
    onSlashMenu,
    refresh,
  } = props

  const resolvedModel = active.model || employee.model || ''
  const resolvedPerm = active.permissionMode || employee.permissionMode
  const resolvedEffort = active.effort || employee.effort
  const cwdShort = compactCwdLabel(employee.cwd)
  const engineLabel = ENGINE_DEFINITIONS[active.engine]?.label ?? active.engine
  const permLabel = compactPermissionLabel(resolvedPerm)
  const effortLabel = compactEffortLabel(resolvedEffort)

  const {
    messengerActions,
    messengerUI,
    input,
    setInput,
    sendPending,
    stopping,
    images,
    files,
    replyTo,
    replyQuote,
    replyOrigin,
    replySource,
    selectedReply,
    crossReference,
    uploads,
    sendRecovery,
    activeSendRecovery,
    cmdIndex,
    setCmdIndex,
    commands,
    imageInput,
    composer,
    privateDraftKey,
    changeInput,
    cancelReply,
    pasteImages,
    removeAttachment,
    send,
    stop,
  } = usePrivateComposerSend(props)

  return (
    <div
      className="composer"
      onDragOver={(event) => {
        if (isOutboundImageDragActive()) return
        if (Array.from(event.dataTransfer.items).some((item) => item.kind === 'file')) {
          event.preventDefault()
          event.dataTransfer.dropEffect = liveActive ? 'copy' : 'none'
        }
      }}
      onDrop={(event) => {
        if (isOutboundImageDragActive()) {
          event.preventDefault()
          return
        }
        const droppedFiles = Array.from(event.dataTransfer.files)
        if (droppedFiles.length) {
          event.preventDefault()
          event.stopPropagation()
          if (liveActive) void pasteImages(droppedFiles)
        }
      }}
    >
      {activeSendRecovery && sendRecovery && (
        <div className="private-send-recovery" role="alert">
          <p>{sendRecovery.error}</p>
          <button onClick={() => void send(input, true)}>{uiText('Send as a new request')}</button>
        </div>
      )}
      {((messageMode &&
        ((active.busy && !!active.currentTask?.directMessageId && !active.approvals?.length) ||
          messengerUI.navigationReturn?.viewing === conversationKey('employee', employee.id) ||
          !!returnToMessage)) ||
        awayFromLatest) && (
        <div className="composer-floating-rail">
          {messageMode && active.busy && !!active.currentTask?.directMessageId && !active.approvals?.length && (
            <MessageWorking
              employee={employee}
              session={active}
              onOpenWorkbench={onOpenWorkspace}
              onPeekEmployee={onPeekEmployee ? () => onPeekEmployee() : undefined}
            />
          )}
          {messageMode && messengerUI.navigationReturn?.viewing === conversationKey('employee', employee.id) ? (
            <button
              className="message-jump-latest message-return-reply"
              onClick={() =>
                void messengerActions.navigate(
                  messengerUI.navigationReturn!.from,
                  undefined,
                  conversationKey('employee', employee.id),
                )
              }
            >
              <Icon name="arrow-left" /> {uiText('Back to reply')}
            </button>
          ) : messageMode && returnToMessage ? (
            <button
              className="message-jump-latest message-return-reply"
              onClick={() => {
                messengerActions.setJump({
                  conversation: conversationKey('employee', employee.id),
                  id: returnToMessage,
                })
                onClearReturnToMessage()
              }}
            >
              <Icon name="arrow-left" /> {uiText('Back to reply')}
            </button>
          ) : (
            awayFromLatest && (
              <button
                className="message-jump-latest"
                data-has-unread={unseenBelow > 0 ? 'true' : undefined}
                onClick={() => {
                  onInterruptEntry()
                  transcriptScrollRef.current.follow = true
                  onScrollToLatest()
                  if (messageMode) void privateBottomAcknowledge()
                  onAwayFromLatest(false)
                  onUnseenBelow(0)
                }}
              >
                <Icon name="arrow-down" />
                <span>{uiText('Latest messages')}</span>
                {unseenBelow > 0 && (
                  <span className="message-jump-badge" aria-hidden="true">
                    {unseenBelow > 99 ? '99+' : unseenBelow}
                  </span>
                )}
              </button>
            )
          )}
        </div>
      )}
      {replyTo && (
        <ReplyPreview
          reply={selectedReply}
          author={selectedReply ? replyAuthor(selectedReply, employee.title, authorNames) : uiText('Original message')}
          unavailable={
            crossReference.loading
              ? uiText('Loading quoted message…')
              : replyOrigin.conversation && crossReference.error
                ? uiText(crossReference.error)
                : replySource && replyQuote && !selectedReply
                  ? uiText('Selected text changed. Choose a new quote.')
                  : undefined
          }
          onNavigate={
            selectedReply
              ? () =>
                  replyOrigin.conversation
                    ? void messengerActions.navigate(
                        { conversation: replyOrigin.conversation, id: replyTo, quote: replyQuote },
                        undefined,
                        conversationKey('employee', employee.id),
                      )
                    : messengerActions.setJump({
                        conversation: conversationKey('employee', employee.id),
                        id: replyTo,
                        quote: replyQuote,
                      })
              : undefined
          }
          onElsewhere={
            selectedReply
              ? () =>
                  messengerActions.setReplyTarget({
                    conversation: replyOrigin.conversation ?? conversationKey('employee', employee.id),
                    id: replyTo,
                    quote: replyQuote,
                    text: selectedReply.text,
                    images:
                      (selectedReply.images?.length ?? selectedReply.omittedImages ?? 0) +
                      (selectedReply.files?.length ?? selectedReply.omittedFiles ?? 0),
                  })
              : undefined
          }
          onCancel={cancelReply}
        />
      )}
      <DraftFiles
        conversation={conversationKey('employee', employee.id)}
        images={images}
        files={files}
        onRemove={removeAttachment}
      />
      <AttachmentTransfers uploads={uploads} />
      <TaskQueue
        key={active.id}
        messages={active.pendingMessages}
        replyLabel={(message) => {
          const source = (messageMode ? displayItems : active.items).find((item) => item.id === message.replyTo)
          const reference = message.crossReply ?? (source ? messageReply(source) : null)
          return reference
            ? uiText('Replying to {0}', [replyAuthor(reference, employee.title ?? uiText('Teammate'), authorNames)])
            : uiText('Reply attached')
        }}
        onRemove={async (messageId) => {
          try {
            await api.call('session.dequeue', { id: active.id, messageId })
          } finally {
            await refresh(true, true)
          }
        }}
      />
      <SlashCommandMenu
        commands={commands}
        index={cmdIndex}
        onChoose={(c) => {
          if (['model', 'effort', 'permissions'].includes(c.name) || !c.argumentHint) void send('/' + c.name)
          else setInput('/' + c.name + ' ')
          composer.current?.focus()
        }}
      />
      <div
        className={`composer-box task-composer${messageMode ? ' message-inline-composer' : ''}${active.busy ? ' is-busy' : ''}`}
      >
        <input
          ref={imageInput}
          type="file"
          multiple
          hidden
          aria-label={uiText('Choose attachments')}
          onChange={(event) => {
            const selected = [...(event.target.files ?? [])]
            event.target.value = ''
            void pasteImages(selected)
          }}
        />
        {messageMode && (
          <div className="composer-leading-tools">
            <button
              className="message-attach"
              disabled={!liveActive}
              aria-label={uiText('Attach files')}
              title={uiText('Attach files')}
              onClick={() => imageInput.current?.click()}
            >
              <Icon name="attach" />
            </button>
            <VoiceRecorder
              key={employee.id}
              conversation={conversationKey('employee', employee.id)}
              disabled={!liveActive}
              onRecorded={(file) => uploads.add([file])}
            />
          </div>
        )}
        <textarea
          ref={composer}
          disabled={!liveActive}
          value={input}
          rows={1}
          placeholder={
            liveActive
              ? uiText('Message {0}…', [active.title])
              : wording('Connect to the workspace to send a message', '连接工作目录后即可发送消息')
          }
          onChange={(event) => changeInput(event.target.value)}
          onPaste={(event) => {
            const pasted = Array.from(event.clipboardData.items)
              .filter((item) => item.kind === 'file')
              .map((item) => item.getAsFile())
              .filter((file): file is File => !!file)
            if (pasted.length) {
              event.preventDefault()
              void pasteImages(pasted)
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Escape' && commands.length) {
              e.preventDefault()
              e.stopPropagation()
              setInput('')
              return
            }
            if (commands.length && ['ArrowDown', 'ArrowUp', 'Tab', 'Enter'].includes(e.key) && !e.shiftKey) {
              e.preventDefault()
              if (e.key === 'ArrowDown') setCmdIndex((i) => (i + 1) % commands.length)
              else if (e.key === 'ArrowUp') setCmdIndex((i) => (i + commands.length - 1) % commands.length)
              else {
                const c = commands[cmdIndex]
                if (
                  e.key === 'Enter' &&
                  (input === '/' + c.name || c.aliases?.includes(input.slice(1)) || !c.argumentHint)
                ) {
                  void send(input === '/' + c.name ? input : '/' + c.name)
                } else {
                  setInput('/' + c.name + (c.argumentHint ? ' ' : ''))
                }
              }
            } else if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send()
            }
          }}
        />
        <div className="composer-bar">
          <div className="composer-utilities">
            {!messageMode && (
              <button
                className="message-attach"
                disabled={!liveActive}
                aria-label={uiText('Attach files')}
                title={uiText('Attach files')}
                onClick={() => imageInput.current?.click()}
              >
                <Icon name="attach" />
              </button>
            )}
            {messageMode && (
              <ComposerTools input={composer} value={input} onChange={changeInput} disabled={!liveActive} />
            )}
          </div>
          {input.length >= 240 && (
            <span className="composer-char-counter" aria-hidden="true">
              {input.length.toLocaleString()}
            </span>
          )}
          {messageMode && active.busy && (Boolean(active.approvals?.length) || !active.currentTask?.directMessageId) && (
            <span className="status-line composer-bar-status">
              <span className="spinner" />
              {active.approvals?.length ? uiText('Waiting for permission') : uiText('Working…')}
            </span>
          )}
          <ComposerActions
            busy={active.busy}
            hasDraft={Boolean(input.trim() || images.length || files.length)}
            disabled={
              !liveActive ||
              !!sendPending[privateDraftKey(employee.id)] ||
              uploads.pending ||
              crossReference.loading ||
              !!(replyTo && !selectedReply) ||
              (!input.trim() && !images.length && !files.length)
            }
            pending={sendPending[privateDraftKey(employee.id)]}
            stopping={stopping}
            queueCount={active.pendingMessages?.length}
            steer={
              ENGINE_DEFINITIONS[active.engine].capabilities.steer
                ? {
                    reason:
                      images.length || files.length
                        ? uiText('Queue attachments as a separate task')
                        : replyTo
                          ? uiText('Queue replies as a separate task')
                          : uploads.pending
                            ? uiText('Wait for attachments to finish uploading')
                            : !input.trim()
                              ? uiText('Write instructions to add to the running task')
                              : undefined,
                    send: () => void send(input, false, true),
                  }
                : undefined
            }
            onSend={() => void send()}
            onStop={() => void stop()}
          />
        </div>
        {messageMode && (
          <div className="private-ide-bar" data-private-ide-bar="true">
            <div className="private-ide-controls">
              <button
                type="button"
                className="private-ide-pill is-model"
                data-ide-model-trigger="true"
                disabled={!liveActive}
                title={
                  resolvedModel
                    ? `${engineLabel} · ${resolvedModel}`
                    : `${engineLabel} · ${wording('Select model', '选择模型')}`
                }
                onClick={() => onSlashMenu('model')}
              >
                <EngineMark engine={active.engine} size={12} />
                <span>{resolvedModel || engineLabel}</span>
              </button>
              {effortLabel && (
                <button
                  type="button"
                  className="private-ide-pill"
                  data-ide-effort-trigger="true"
                  disabled={!liveActive}
                  title={wording('Thinking effort', '思考强度')}
                  onClick={() => onSlashMenu('effort')}
                >
                  <span>{effortLabel}</span>
                </button>
              )}
              {permLabel && (
                <button
                  type="button"
                  className="private-ide-pill"
                  data-ide-perm-trigger="true"
                  disabled={!liveActive}
                  title={wording('Permission mode', '权限模式')}
                  onClick={() => onSlashMenu('perm')}
                >
                  <Icon name="shield" />
                  <span>{permLabel}</span>
                </button>
              )}
              <button
                type="button"
                className="private-ide-pill is-slash"
                data-slash-trigger="true"
                disabled={!liveActive || !!replyTo}
                aria-label={wording('Open slash commands', '打开斜杠命令')}
                title={
                  replyTo
                    ? uiText('Cancel the reply before running a command.')
                    : wording('Slash commands (/)', '斜杠命令 (/)')
                }
                onClick={() => {
                  changeInput('/')
                  composer.current?.focus()
                }}
              >
                <span>/</span>
              </button>
            </div>
            {cwdShort && (
              <button
                type="button"
                className="private-ide-cwd"
                data-composer-cwd="true"
                title={`${employee.cwd} · ${wording('Open workspace in Library', '在资源库中打开工作目录')}`}
                onClick={() =>
                  void openHubEntity({
                    kind: 'library',
                    section: 'files',
                    folderId: `employee:${employee.id}`,
                    title: employee.title,
                  })
                }
              >
                <Icon name="folder-opened" />
                <span>{cwdShort}</span>
              </button>
            )}
          </div>
        )}
      </div>
      {!messageMode && (
        <div className="composer-foot">
          <button
            className="slash-trigger"
            aria-label={wording('Open slash commands', '打开斜杠命令')}
            title={replyTo ? uiText('Cancel the reply before running a command.') : undefined}
            disabled={!liveActive || !!replyTo}
            onClick={() => {
              setInput('/')
              composer.current?.focus()
            }}
          >
            {wording('/ Commands', '/ 命令')}
          </button>
          <span>
            {active.busy ? (
              <span className="status-line">
                <span className="spinner" />
                {active.approvals?.length ? uiText('Waiting for permission') : active.activity || uiText('Working…')}
              </span>
            ) : (
              uiText('Enter to send · Shift Enter for a new line')
            )}
          </span>
          <span>{ENGINE_DEFINITIONS[active.engine].label}</span>
        </div>
      )}
    </div>
  )
})
