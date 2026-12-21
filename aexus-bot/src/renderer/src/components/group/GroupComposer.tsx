import { forwardRef, memo, useEffect, useImperativeHandle, useState, type ReactNode } from 'react'
import { isBotChannel, type ChatGroupView, type ChatMessage } from '../../../../shared/chat-groups'
import { groupMessagePolicy } from '../../../../shared/group-collaboration'
import type { MessageQuote } from '../../../../shared/message-quotes'
import type { Session, Store } from '../../../../shared/types'
import { EditMessageComposer } from '../../chat/EditMessageComposer'
import { AttachmentTransfers, DraftFiles } from '../../chat/MessageAttachments'
import { MotionStrip } from '../../chat/MotionStrip'
import { isOutboundImageDragActive } from '../../chat/nativeImageDrag'
import { ReplyPreview, replyAuthor } from '../../chat/ReplyPreview'
import { mentionTargets } from '../../chat/useMentionPicker'
import { VoiceRecorder } from '../../chat/VoiceRecorder'
import { translate as uiText, useI18n } from '../../i18n'
import { resolveScopedRoot, useHostRuntime } from '../../runtime/hostContext'
import { useAvatarCatalog, useEmployeesMap } from '../../state/appStore'
import { ChatSkillChips } from '../bots/ChatSkillBadges'
import { ChatsSkillModal } from '../bots/ChatsSkillModal'
import {
  pastedFiles,
  readNativeClipboardImage,
  shouldProbeNativeClipboardImage,
} from '../bots/composer-attachments'
import {
  NativeComposerChips,
  NativeComposerOptions,
  type NativeComposerGroupMember,
} from '../bots/NativeComposerPicker'
import { Icon } from '../Icon'
import { useMessengerActions, useMessengerMeta, useMessengerUI } from '../useMessenger'
import { GroupComposerFooter, GroupMentionDropdown } from './GroupComposerFooter'
import { useGroupComposerDraft } from './useGroupComposerDraft'
import { mentionError, useGroupComposerSend, type GroupDraft } from './useGroupComposerSend'

export type { GroupDraft }

export type GroupComposerHandle = {
  focus: (options?: FocusOptions) => void
  setReply: (message: ChatMessage, quote?: MessageQuote) => void
  handoff: (message: ChatMessage) => void
  attachFiles: (files: File[]) => void
  hasPendingUploads: () => boolean
}

export const GroupComposer = memo(
  forwardRef<
    GroupComposerHandle,
    {
      group: ChatGroupView
      propStore?: Store
      sessions: Session[]
      conversation: string
      draftKey: string
      draftSlot: string
      topicId: string
      topicUnavailable: boolean
      botMode: boolean
      botProviderLabel?: string
      botGroupMembers?: NativeComposerGroupMember[]
      drafts: Record<string, GroupDraft>
      names: Record<string, string>
      messageToEdit: ChatMessage | null
      loadError: string
      bottomReadErrorText: string
      surfaceVisible: boolean
      blockedFocus: boolean
      composerElRef: { current: HTMLTextAreaElement | null }
      historyRef: { current: ChatMessage[] }
      historyByIdRef: { current: Map<string, ChatMessage> }
      sendingRef: { current: boolean }
      prepareMessageSend: (text: string) => () => void
      onAcknowledgeBottom: () => Promise<unknown>
      onOpenStickers: () => void
      onOpenCardComposer: (kind: 'poll' | 'checklist') => void
      onStartEdit: (message: ChatMessage) => void
      onClearEdit: () => void
      onCancelEdit: () => void
      onSavedEdit: (updated: ChatMessage) => void
      onSendStart: () => void
      onSendingChange: (sending: boolean) => void
      onOptimisticSend?: (draft: GroupDraft) => void
      onOptimisticResult?: (clientMessageId: string, message?: ChatMessage) => void
      floatingRail: ReactNode
    }
  >(function GroupComposer(
    {
      group,
      propStore,
      sessions,
      conversation,
      draftKey,
      draftSlot,
      topicId,
      topicUnavailable,
      botMode,
      botProviderLabel,
      botGroupMembers,
      drafts,
      names,
      messageToEdit,
      loadError,
      bottomReadErrorText,
      surfaceVisible,
      blockedFocus,
      composerElRef,
      historyRef,
      historyByIdRef,
      sendingRef,
      prepareMessageSend,
      onAcknowledgeBottom,
      onOpenStickers,
      onOpenCardComposer,
      onStartEdit,
      onClearEdit,
      onCancelEdit,
      onSavedEdit,
      onSendStart,
      onSendingChange,
      onOptimisticSend,
      onOptimisticResult,
      floatingRail,
    },
    ref,
  ) {
    const hostRuntime = useHostRuntime()
    const [, setThemeTick] = useState(0)
    useI18n()
    useAvatarCatalog()
    const employeesMap = useEmployeesMap()
    const findCard = (id: string) =>
      propStore ? propStore.sessions.find((item) => item.id === id) : employeesMap.get(id)

    const actions = useMessengerActions()!
    const meta = useMessengerMeta()!
    const ui = useMessengerUI()!
    const topicQuery = topicId === 'all' ? {} : { topicId }

    const d = useGroupComposerDraft({
      group,
      conversation,
      draftKey,
      draftSlot,
      topicId,
      topicUnavailable,
      botMode,
      drafts,
      messageToEdit,
      surfaceVisible,
      blockedFocus,
      composerElRef,
      historyByIdRef,
      sendingRef,
      actions,
      meta,
      ui,
      onClearEdit,
    })

    useEffect(() => {
      if (!botMode || !d.skillModal || typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
      const target = hostRuntime.rootElement ?? resolveScopedRoot(d.composeBoxRef.current)
      const observer = new MutationObserver(() => setThemeTick((v) => v + 1))
      observer.observe(target, { attributes: true, attributeFilter: ['data-theme', 'data-shell-theme'] })
      return () => observer.disconnect()
    }, [botMode, d.composeBoxRef, d.skillModal, hostRuntime.rootElement])

    useImperativeHandle(ref, () => ({
      focus: (options?: FocusOptions) => d.composer.current?.focus(options),
      setReply: d.chooseReply,
      handoff: d.openHandoff,
      attachFiles: d.attachFiles,
      hasPendingUploads: () => d.uploads.pending,
    }))

    const { editLatest, busyTargetState, send } = useGroupComposerSend({
      group,
      sessions,
      conversation,
      draftKey,
      draftSlot,
      topicId,
      topicQuery,
      topicUnavailable,
      botMode,
      drafts,
      text: d.text,
      setText: d.setText,
      images: d.images,
      setImages: d.setImages,
      files: d.files,
      setFiles: d.setFiles,
      mentions: d.mentions,
      setMentions: d.setMentions,
      composerSelections: d.composerSelections,
      setComposerSelections: d.setComposerSelections,
      selectedSkills: d.selectedSkills,
      setSelectedSkills: d.setSelectedSkills,
      replyTo: d.replyTo,
      setReplyTo: d.setReplyTo,
      replyQuote: d.replyQuote,
      setReplyQuote: d.setReplyQuote,
      replyOrigin: d.replyOrigin,
      setReplyOrigin: d.setReplyOrigin,
      attachments: d.attachments,
      composer: d.composer,
      uploads: d.uploads,
      picker: d.picker,
      nativePicker: d.nativePicker,
      crossReference: d.crossReference,
      localQuoteChanged: d.localQuoteChanged,
      editReady: d.editReady,
      editLookup: d.editLookup,
      pendingSend: d.pendingSend,
      restoreComposer: d.restoreComposer,
      sendingRef,
      historyRef,
      historyByIdRef,
      actions,
      meta,
      draftFor: d.draftFor,
      persistDraft: d.persistDraft,
      setSending: d.setSending,
      setSendingMode: d.setSendingMode,
      setPreparing: d.setPreparing,
      setError: d.setError,
      prepareMessageSend,
      onStartEdit,
      onSendStart,
      onSendingChange,
      onOptimisticSend,
      onOptimisticResult,
    })

    const memberName = (id: string) =>
      group.members.find((member) => member.id === id)?.title ?? names[id] ?? uiText('Former member')
    const messageAuthor = (id: string) => {
      const message = historyByIdRef.current.get(id)
      return message?.author.kind === 'operator' ? uiText('You') : message?.authorName
    }
    const term = d.picker.query
    const choices = [{ id: 'all', title: 'All members' }, ...group.members].filter((member) =>
      member.id === 'all'
        ? !term || 'all'.includes(term) || uiText('All members').toLowerCase().includes(term)
        : member.title.toLowerCase().includes(term),
    )
    // Keep the unresolved range active so another Send still validates the same draft.
    const showMentions = !botMode && d.mentionMenu && d.error !== mentionError
    const selectMention = (id: string) => {
      const next = d.picker.consume(id === 'all' ? 'all' : memberName(id))
      const value = mentionTargets(
        next,
        id === 'all' ? 'all' : d.mentions === 'all' ? [id] : [...new Set([...d.mentions, id])],
        group.members,
      )
      d.setText(next)
      d.setMentions(value)
      d.saveDraft(next, value)
    }

    return (
      <div
        className="group-composer"
        onDragOver={(event) => {
          if (isOutboundImageDragActive()) return
          if ([...event.dataTransfer.items].some((item) => item.kind === 'file')) {
            event.preventDefault()
            event.dataTransfer.dropEffect = messageToEdit ? 'none' : 'copy'
          }
        }}
        onDrop={(event) => {
          if (isOutboundImageDragActive()) {
            event.preventDefault()
            return
          }
          const selected = [...event.dataTransfer.files]
          if (selected.length) {
            event.preventDefault()
            event.stopPropagation()
            if (!messageToEdit) d.attachFiles(selected)
          }
        }}
      >
        {floatingRail}
        {messageToEdit ? (
          <EditMessageComposer
            key={messageToEdit.id}
            groupId={group.id}
            message={messageToEdit}
            onCancel={() => {
              d.restoreComposer.current = true
              onCancelEdit()
            }}
            onSaved={(updated) => {
              onSavedEdit(updated)
              d.restoreComposer.current = true
            }}
          />
        ) : (
          <>
            {(d.error || loadError || bottomReadErrorText) && (
              <p className="group-error" role="alert">
                {uiText(d.error || loadError || bottomReadErrorText)}
                {bottomReadErrorText && (
                  <button type="button" onClick={() => void onAcknowledgeBottom()}>
                    {uiText('Retry')}
                  </button>
                )}
              </p>
            )}
            {d.replyTo && d.replyOrigin.conversation ? (
              <ReplyPreview
                reply={d.crossReference.reply}
                author={d.crossReference.reply ? replyAuthor(d.crossReference.reply, '', names) : uiText('Original message')}
                unavailable={
                  d.crossReference.loading
                    ? uiText('Loading quoted message…')
                    : d.crossReference.error
                      ? uiText(d.crossReference.error)
                      : undefined
                }
                onNavigate={
                  d.crossReference.reply
                    ? () =>
                        void actions.navigate(
                          { conversation: d.replyOrigin.conversation!, id: d.replyTo!, quote: d.replyQuote },
                          undefined,
                          conversation,
                        )
                    : undefined
                }
                onElsewhere={
                  d.crossReference.reply
                    ? () =>
                        actions.setReplyTarget({
                          conversation: d.replyOrigin.conversation!,
                          id: d.replyTo!,
                          quote: d.replyQuote,
                          text: d.crossReference.reply!.text,
                          images: (d.crossReference.reply!.omittedImages ?? 0) + (d.crossReference.reply!.omittedFiles ?? 0),
                        })
                    : undefined
                }
                onCancel={d.cancelGroupReply}
              />
            ) : (
              d.replyTo && (
                <MotionStrip className="group-replying">
                  <button
                    className="group-reply-source"
                    aria-label={uiText('Go to original message')}
                    onClick={() => actions.setJump({ conversation, id: d.replyTo!, quote: d.replyQuote })}
                  >
                    <strong>
                      {d.replyQuote ? uiText('Quoting') : uiText('Replying to')} {messageAuthor(d.replyTo) ?? uiText('a message')}
                    </strong>
                    <small role={d.localQuoteChanged ? 'alert' : undefined}>
                      {d.localQuoteChanged
                        ? uiText('Selected text changed. Choose a new quote.')
                        : (d.replyQuote?.text ?? d.localReplySource?.text)}
                    </small>
                  </button>
                  <button
                    className="message-reply-elsewhere"
                    aria-label={uiText('Reply in another conversation')}
                    title={uiText('Reply in another conversation')}
                    onClick={() =>
                      actions.setReplyTarget({
                        conversation,
                        id: d.replyTo!,
                        quote: d.replyQuote,
                        text: d.replyQuote?.text ?? historyByIdRef.current.get(d.replyTo!)?.text ?? '',
                        images: historyByIdRef.current.get(d.replyTo!)?.attachments?.length ?? 0,
                      })
                    }
                  >
                    <Icon name="arrow-swap" />
                  </button>
                  <button aria-label={uiText('Cancel group reply')} onClick={d.cancelGroupReply}>
                    ×
                  </button>
                </MotionStrip>
              )
            )}
            <DraftFiles conversation={conversation} images={d.images} files={d.files} onRemove={d.removeAttachment} />
            <AttachmentTransfers uploads={d.uploads} />
            {botMode && (d.selectedSkills.length > 0 || d.composerSelections.length > 0) && (
              <div className="chats-composer-chips-row">
                <ChatSkillChips
                  skills={d.selectedSkills}
                  isZh={d.nativePickerZh}
                  onRemove={(skill) =>
                    d.setSelectedSkills((prev) => {
                      const next = prev.filter((s) => s.slug.toLowerCase() !== skill.slug.toLowerCase())
                      d.persistDraft({
                        text: d.text,
                        ...d.attachments.current,
                        mentions: d.mentions,
                        selectedSkills: next,
                        replyTo: d.replyTo,
                        replyQuote: d.replyQuote,
                        replyConversation: d.replyOrigin.conversation,
                        replyTextOnly: d.replyOrigin.textOnly,
                      })
                      return next
                    })
                  }
                  onInspect={(skill) => d.setSkillModal({ mode: 'browse', skillId: skill.id })}
                />
                <NativeComposerChips
                  selections={d.composerSelections}
                  isZh={d.nativePickerZh}
                  providerLabel={botProviderLabel}
                  groupMembers={botGroupMembers}
                  onRemove={d.nativePicker.remove}
                />
              </div>
            )}
            {!botMode && groupMessagePolicy(group.details?.messagePolicy).userMessages === 'mentioned' && (
              <div className="group-audience-note" role="status">
                <Icon name="lock" />
                {uiText(
                  d.mentions === 'all'
                    ? 'Visible to everyone'
                    : d.mentions.length
                      ? '{0} mentioned employees can read this'
                      : 'Visible to you · @mention to share',
                  [d.mentions.length],
                )}
              </div>
            )}
            <div ref={d.composeBoxRef} className="group-compose-box" aria-busy={d.sending}>
              <NativeComposerOptions
                picker={d.nativePicker}
                isZh={d.nativePickerZh}
                providerLabel={botProviderLabel}
                groupMembers={botGroupMembers}
                hasDraftToSave={botMode && Boolean(d.text.replace(/(?:^|\s)@[^\s]*$/, '').trim())}
                onSaveDraftAsSkill={
                  botMode
                    ? () => {
                        const clean = d.text.replace(/(?:^|\s)@[^\s]*$/, '').trim()
                        d.setSkillModal({ mode: 'create', initialDraft: clean ? { instructions: clean } : null })
                      }
                    : undefined
                }
                onOpenSkillModal={botMode ? (mode) => d.setSkillModal({ mode }) : undefined}
              />
              <input
                ref={d.attachmentInput}
                type="file"
                multiple
                hidden
                aria-label={uiText('Choose attachments')}
                onChange={(event) => {
                  const selected = [...(event.target.files ?? [])]
                  event.target.value = ''
                  d.attachFiles(selected)
                }}
              />
              <button
                className="message-attach"
                aria-label={uiText('Attach files')}
                title={uiText('Attach files')}
                disabled={d.sending || topicUnavailable}
                onClick={() => d.attachmentInput.current?.click()}
              >
                <Icon name="attach" />
              </button>
              <VoiceRecorder
                conversation={conversation}
                disabled={d.sending || topicUnavailable}
                onRecorded={(file) => d.uploads.add([file])}
              />
              {(d.nativeTarget || botMode) && (
                <>
                  <button
                    type="button"
                    className="native-composer-trigger"
                    data-open={d.nativePicker.open ? 'true' : undefined}
                    aria-label={d.nativePickerZh ? '选择本地技能与应用' : 'Choose local skills and apps'}
                    title={d.nativePickerZh ? '选择本地 @Skill 与应用 (@)' : 'Choose local @Skills & apps (@)'}
                    onClick={() => d.nativePicker.openWith('@')}
                  >
                    @
                  </button>
                  <span className="native-composer-divider" aria-hidden="true" />
                </>
              )}
              {showMentions && (
                <GroupMentionDropdown
                  group={group}
                  choices={choices}
                  mentionIndex={d.mentionIndex}
                  findCard={findCard}
                  onSetMentionIndex={d.setMentionIndex}
                  onSelectMention={selectMention}
                />
              )}
              <textarea
                ref={d.setComposerRef}
                {...d.picker.inputProps}
                onPaste={(event) => {
                  const selected = pastedFiles(event.clipboardData)
                  if (selected.length) {
                    event.preventDefault()
                    d.attachFiles(selected)
                    return
                  }
                  const probe = shouldProbeNativeClipboardImage(event.clipboardData)
                  if (probe.probe) {
                    const pastedText = probe.likelyFilenameOnly ? event.clipboardData.getData('text/plain') : ''
                    void readNativeClipboardImage().then((nativeImg) => {
                      if (!nativeImg) return
                      d.attachFiles([nativeImg])
                      if (pastedText) {
                        const el = d.composer.current
                        const cur = el?.value ?? d.text
                        if (cur.endsWith(pastedText)) d.changeText(cur.slice(0, -pastedText.length))
                      }
                    })
                  }
                }}
                aria-label={uiText(isBotChannel(group) ? 'Channel message' : 'Group message')}
                placeholder={
                  botMode
                    ? uiText('Message {0}…', [group.name])
                    : isBotChannel(group)
                      ? uiText('Message the channel…')
                      : uiText('Message the group…')
                }
                value={d.text}
                rows={1}
                disabled={d.preparing}
                readOnly={topicUnavailable}
                onChange={(event) => {
                  if (d.error === mentionError) d.setError('')
                  d.changeText(event.currentTarget.value)
                  if (botMode) d.nativePicker.sync(event.currentTarget)
                  else d.picker.sync(event.currentTarget)
                }}
                onSelect={botMode ? (event) => d.nativePicker.sync(event.currentTarget) : d.picker.inputProps.onSelect}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (d.nativePicker.onKeyDown(event)) return
                  if (showMentions && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) {
                    event.preventDefault()
                    event.stopPropagation()
                    if (event.key === 'Escape') d.picker.close()
                    else if ((event.key === 'Enter' || event.key === 'Tab') && choices[d.mentionIndex]) {
                      selectMention(choices[d.mentionIndex].id)
                    } else {
                      d.setMentionIndex(
                        (index) => (index + (event.key === 'ArrowUp' ? -1 : 1) + choices.length) % Math.max(1, choices.length),
                      )
                    }
                    return
                  }
                  if (event.key === 'Escape' && d.replyTo) {
                    event.preventDefault()
                    event.stopPropagation()
                    d.cancelGroupReply()
                    return
                  }
                  if (
                    !botMode &&
                    event.key === 'ArrowUp' &&
                    !event.altKey &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    !event.shiftKey &&
                    d.editReady.current
                  ) {
                    event.preventDefault()
                    void editLatest()
                    return
                  }
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    const steerShortcut =
                      (event.metaKey || event.ctrlKey) &&
                      !botMode &&
                      busyTargetState.steerableCount > 0 &&
                      Boolean(d.text.trim()) &&
                      !d.images.length &&
                      !d.files.length
                    void send(steerShortcut ? 'steer' : 'enqueue')
                  }
                }}
              />
              {d.text.length >= 240 && (
                <span className="composer-char-counter" aria-hidden="true">
                  {d.text.length.toLocaleString()}
                </span>
              )}
              {!botMode && busyTargetState.steerableCount > 0 && Boolean(d.text.trim() || d.sendingMode === 'steer') && (
                <button
                  type="button"
                  className="group-steer-btn"
                  data-group-steer-send="true"
                  aria-busy={d.sendingMode === 'steer'}
                  aria-label={uiText('Steer now')}
                  title={
                    d.images.length || d.files.length
                      ? uiText('Queue attachments as a separate task')
                      : !d.text.trim()
                        ? uiText('Write instructions to add to the running task')
                        : uiText('Append instructions directly into {0} active turn(s)', [busyTargetState.steerableCount])
                  }
                  disabled={
                    d.sending ||
                    topicUnavailable ||
                    d.uploads.pending ||
                    d.crossReference.loading ||
                    d.localQuoteChanged ||
                    !!(d.replyOrigin.conversation && !d.crossReference.reply) ||
                    !d.text.trim() ||
                    d.images.length > 0 ||
                    d.files.length > 0
                  }
                  onClick={() => void send('steer')}
                >
                  {d.sendingMode === 'steer' ? <span className="spinner" /> : <Icon name="arrow-up-right" />}
                  <span>{uiText('Steer now')}</span>
                </button>
              )}
              <button
                className="group-send"
                aria-busy={d.sendingMode === 'send'}
                aria-label={uiText(busyTargetState.busyCount > 0 ? 'Queue message' : 'Send group message')}
                title={uiText(busyTargetState.busyCount > 0 ? 'Queue after current turn · Enter to queue' : 'Send group message')}
                disabled={
                  d.sending ||
                  topicUnavailable ||
                  d.uploads.pending ||
                  d.crossReference.loading ||
                  d.localQuoteChanged ||
                  !!(d.replyOrigin.conversation && !d.crossReference.reply) ||
                  (!d.text.trim() && !d.images.length && !d.files.length)
                }
                onClick={() => void send('enqueue')}
              >
                {d.sendingMode === 'send' ? <span className="spinner" /> : <Icon name="arrow-up" />}
              </button>
            </div>
            <GroupComposerFooter
              composer={d.composer}
              text={d.text}
              botMode={botMode}
              sending={d.sending}
              topicUnavailable={topicUnavailable}
              playbooksOpen={d.playbooksOpen}
              playbookPos={d.playbookPos}
              playbookWrapRef={d.playbookWrapRef}
              playbookMenuRef={d.playbookMenuRef}
              mentionTriggerRef={d.mentionTriggerRef}
              onChangeText={d.changeText}
              onTogglePlaybooks={() => d.setPlaybooksOpen((v) => !v)}
              onClosePlaybooks={() => d.setPlaybooksOpen(false)}
              onApplyPlaybook={d.applyPlaybook}
              onOpenStickers={onOpenStickers}
              onOpenCardComposer={onOpenCardComposer}
              onToggleMentionPicker={() => d.picker.toggle()}
              onSelectAllMentions={() => selectMention('all')}
            />
            {botMode && d.skillModal && (
              <ChatsSkillModal
                theme={(() => {
                  if (hostRuntime.themeSource === 'host' && hostRuntime.hostTheme) {
                    return hostRuntime.hostTheme
                  }
                  if (typeof document === 'undefined' && !hostRuntime.rootElement) return 'light'
                  const scopedRoot = hostRuntime.rootElement ?? resolveScopedRoot(d.composeBoxRef.current)
                  const shell = scopedRoot.getAttribute('data-shell-theme')
                  if (shell === 'dark') return 'dark'
                  if (shell === 'light') return 'light'
                  const attrTheme =
                    scopedRoot.querySelector('.chats-view')?.getAttribute('data-theme') ??
                    scopedRoot.getAttribute('data-theme') ??
                    ''
                  return ['default', 'black', 'space', 'midnight', 'sage', 'dark'].includes(attrTheme)
                    ? 'dark'
                    : 'light'
                })()}
                isZh={d.nativePickerZh}
                skills={d.localSkills}
                initialMode={d.skillModal.mode}
                initialSkillId={d.skillModal.skillId}
                initialDraft={d.skillModal.initialDraft}
                onSave={d.saveSkill}
                onDelete={d.deleteSkill}
                onPickSkill={(skill) => {
                  d.attachLocalSkill(skill)
                  requestAnimationFrame(() => d.composer.current?.focus({ preventScroll: true }))
                }}
                onClose={() => d.setSkillModal(null)}
              />
            )}
          </>
        )}
      </div>
    )
  }),
)
