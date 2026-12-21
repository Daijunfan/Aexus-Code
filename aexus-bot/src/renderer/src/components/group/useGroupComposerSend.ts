import { useEffect, useMemo, type MutableRefObject } from 'react'
import type { ChatComposerChoice, ChatSkillRef } from '../../../../shared/bot-skills'
import { isBotChannel, type ChatGroupView, type ChatHistory, type ChatMessage } from '../../../../shared/chat-groups'
import { ENGINE_DEFINITIONS } from '../../../../shared/engines'
import { groupMessagePolicy } from '../../../../shared/group-collaboration'
import type { MessageQuote } from '../../../../shared/message-quotes'
import { messageKey, type MessengerResults } from '../../../../shared/messenger'
import type { Session } from '../../../../shared/types'
import { api } from '../../api'
import type { useAttachmentUploads } from '../../chat/MessageAttachments'
import type { useMentionPicker } from '../../chat/useMentionPicker'
import type { useReplyReference } from '../../chat/useReplyReference'
import { translate as uiText } from '../../i18n'
import { botProviderLabel } from '../BotAvatar'
import { requiresBotSignIn } from '../BotIssueNotice'
import type { useNativeComposerPicker } from '../bots/NativeComposerPicker'
import type { MessengerActions, MessengerMeta } from '../useMessenger'

export const mentionError = 'Choose a member from the mention menu before sending.'

export type GroupDraft = {
  text: string
  images?: string[]
  files?: string[]
  mentions: string[] | 'all'
  composerSelections?: ChatComposerChoice[]
  selectedSkills?: ChatSkillRef[]
  clientMessageId: string
  replyTo?: string
  replyQuote?: MessageQuote
  replyConversation?: string
  replyTextOnly?: boolean
}

export type GroupSend = { draft: GroupDraft; accepted: boolean }

export function useGroupComposerSend({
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
  text,
  setText,
  images,
  setImages,
  files,
  setFiles,
  mentions,
  setMentions,
  composerSelections,
  setComposerSelections,
  selectedSkills,
  setSelectedSkills,
  replyTo,
  setReplyTo,
  replyQuote,
  setReplyQuote,
  replyOrigin,
  setReplyOrigin,
  attachments,
  composer,
  uploads,
  picker,
  nativePicker,
  crossReference,
  localQuoteChanged,
  editReady,
  editLookup,
  pendingSend,
  restoreComposer,
  sendingRef,
  historyRef,
  historyByIdRef,
  actions,
  meta,
  draftFor,
  persistDraft,
  setSending,
  setSendingMode,
  setPreparing,
  setError,
  prepareMessageSend,
  onStartEdit,
  onSendStart,
  onSendingChange,
  onOptimisticSend,
  onOptimisticResult,
}: {
  group: ChatGroupView
  sessions: Session[]
  conversation: string
  draftKey: string
  draftSlot: string
  topicId: string
  topicQuery: { topicId?: string }
  topicUnavailable: boolean
  botMode: boolean
  drafts: Record<string, GroupDraft>
  text: string
  setText: (v: string) => void
  images: string[]
  setImages: (v: string[]) => void
  files: string[]
  setFiles: (v: string[]) => void
  mentions: string[] | 'all'
  setMentions: (v: string[] | 'all') => void
  composerSelections: ChatComposerChoice[]
  setComposerSelections: (v: ChatComposerChoice[]) => void
  selectedSkills: ChatSkillRef[]
  setSelectedSkills: (v: ChatSkillRef[]) => void
  replyTo?: string
  setReplyTo: (v: string | undefined) => void
  replyQuote?: MessageQuote
  setReplyQuote: (v: MessageQuote | undefined) => void
  replyOrigin: { conversation?: string; textOnly?: boolean }
  setReplyOrigin: (v: { conversation?: string; textOnly?: boolean }) => void
  attachments: MutableRefObject<{ images: string[]; files: string[] }>
  composer: MutableRefObject<HTMLTextAreaElement | null>
  uploads: ReturnType<typeof useAttachmentUploads>
  picker: ReturnType<typeof useMentionPicker>
  nativePicker: ReturnType<typeof useNativeComposerPicker>
  crossReference: ReturnType<typeof useReplyReference>
  localQuoteChanged: boolean
  editReady: MutableRefObject<boolean>
  editLookup: MutableRefObject<symbol | null>
  pendingSend: MutableRefObject<GroupSend | null>
  restoreComposer: MutableRefObject<boolean>
  sendingRef: MutableRefObject<boolean>
  historyRef: MutableRefObject<ChatMessage[]>
  historyByIdRef: MutableRefObject<Map<string, ChatMessage>>
  actions: MessengerActions
  meta: MessengerMeta
  draftFor: (value: Omit<GroupDraft, 'clientMessageId'>) => GroupDraft
  persistDraft: (value: Omit<GroupDraft, 'clientMessageId'>) => void
  setSending: (v: boolean) => void
  setSendingMode: (v: 'send' | 'steer' | null) => void
  setPreparing: (v: boolean) => void
  setError: (v: string) => void
  prepareMessageSend: (text: string) => () => void
  onStartEdit: (message: ChatMessage) => void
  onSendStart: () => void
  onSendingChange: (sending: boolean) => void
  onOptimisticSend?: (draft: GroupDraft) => void
  onOptimisticResult?: (clientMessageId: string, message?: ChatMessage) => void
}) {
  const editLatest = async () => {
    if (!editReady.current || editLookup.current) return
    const own = [...historyRef.current]
      .reverse()
      .find(
        (message) =>
          !message.deletedAt &&
          message.author.kind === 'operator' &&
          !meta.state.messages[messageKey(conversation, message.id)]?.hidden,
      )
    if (own) {
      editLookup.current = null
      picker.close()
      onStartEdit(own)
      return
    }
    const ticket = Symbol()
    editLookup.current = ticket
    const current = () =>
      editLookup.current === ticket &&
      editReady.current &&
      composer.current?.value === '' &&
      document.activeElement === composer.current
    try {
      const results = await api.call<MessengerResults>('messenger.search', {
        conversation,
        ...topicQuery,
        author: 'you',
        limit: 1,
      })
      const target = results.messages[0]
      if (!current() || !target) return
      const page = await api.call<ChatHistory>('chat.history', {
        id: group.id,
        ...topicQuery,
        around: target.id,
        limit: 1,
      })
      const message = page.messages.find((item) => item.id === target.id)
      if (current() && message?.author.kind === 'operator') {
        editLookup.current = null
        picker.close()
        onStartEdit(message)
      }
    } catch (cause) {
      if (current()) setError((cause as Error).message)
    } finally {
      if (editLookup.current === ticket) editLookup.current = null
    }
  }

  const acceptSend = (attempt: GroupSend) => {
    if (attempt.accepted) return
    attempt.accepted = true
    const clearing = actions.clearDraft(draftKey, attempt.draft.clientMessageId)
    const syncDraft = () => {
      if (drafts[draftSlot] && drafts[draftSlot].clientMessageId !== attempt.draft.clientMessageId) return
      const remaining = actions.getDraft(draftKey)
      if (remaining) {
        drafts[draftSlot] = {
          ...remaining,
          mentions: remaining.mentions ?? [],
          clientMessageId: remaining.clientMessageId ?? crypto.randomUUID(),
        }
      } else {
        delete drafts[draftSlot]
      }
      setText(remaining?.text ?? '')
      setImages(remaining?.images ?? [])
      setFiles(remaining?.files ?? [])
      setMentions(remaining?.mentions ?? [])
      setReplyTo(remaining?.replyTo)
      setReplyQuote(remaining?.replyQuote)
      setReplyOrigin({ conversation: remaining?.replyConversation, textOnly: remaining?.replyTextOnly })
      setComposerSelections(remaining?.composerSelections ?? [])
    }
    syncDraft()
    void clearing.then((ok) => {
      if (pendingSend.current !== attempt) return
      if (ok) syncDraft()
      else setError('Message was sent, but its draft could not be cleared.')
    })
    if (pendingSend.current === attempt) {
      sendingRef.current = false
      onSendingChange(false)
      restoreComposer.current = true
      setSending(false)
      setSendingMode(null)
      setPreparing(false)
      setError('')
    }
  }

  useEffect(() => {
    const attempt = pendingSend.current
    if (
      attempt &&
      !attempt.accepted &&
      historyRef.current.some(
        (message) =>
          message.author.kind === 'operator' &&
          message.clientMessageId === attempt.draft.clientMessageId &&
          (!botMode || message.bot?.delivery === 'accepted'),
      )
    ) {
      acceptSend(attempt)
    }
  }, [historyRef.current, botMode])

  const busyTargetState = useMemo(() => {
    if (botMode || isBotChannel(group)) return { busyCount: 0, steerableCount: 0 }
    const mentionedOnly = groupMessagePolicy(group.details?.messagePolicy).userMessages === 'mentioned'
    const replySource = replyTo && !replyOrigin.conversation ? historyByIdRef.current.get(replyTo) : undefined
    const replyTarget =
      !mentionedOnly &&
      replySource?.author.kind === 'agent' &&
      group.memberIds.includes(replySource.author.employeeId)
        ? replySource.author.employeeId
        : undefined
    const explicit = mentions === 'all' ? group.memberIds : mentions
    const targetIds =
      mentions === 'all'
        ? group.memberIds
        : explicit.length > 0
          ? [...new Set([...explicit, ...(replyTarget ? [replyTarget] : [])])]
          : replyTarget
            ? [replyTarget]
            : mentionedOnly
              ? []
              : group.memberIds
    const activeScopeTopic = topicId === 'all' ? (replySource?.topicId ?? 'general') : topicId
    let busyCount = 0
    let steerableCount = 0
    for (const id of targetIds) {
      const live = sessions.find((item) => (item.cardId ?? item.id) === id)
      const ctx = live?.currentTask?.chat
      if (
        live?.busy &&
        !live.acknowledging &&
        !live.currentTask?.runId &&
        ctx &&
        'groupId' in ctx &&
        ctx.groupId === group.id &&
        (ctx.topicId ?? 'general') === activeScopeTopic &&
        !live.currentTask?.delegation?.groupNotice &&
        !live.currentTask?.delegation?.channelNotice
      ) {
        busyCount++
        if (ENGINE_DEFINITIONS[live.engine]?.capabilities.steer) steerableCount++
      }
    }
    return { busyCount, steerableCount }
  }, [botMode, group, topicId, mentions, replyTo, replyOrigin.conversation, sessions])

  const send = async (mode: 'enqueue' | 'steer' = 'enqueue') => {
    if (nativePicker.open && (nativePicker.selectedSkill || nativePicker.selected)) {
      if (nativePicker.selectedSkill) nativePicker.pickSkill(nativePicker.selectedSkill)
      else if (nativePicker.selected) nativePicker.pick(nativePicker.selected)
      return
    }
    if (
      topicUnavailable ||
      (!text.trim() && !images.length && !files.length) ||
      uploads.pending ||
      (!botMode && sendingRef.current) ||
      crossReference.loading
    ) {
      return
    }
    if (mode === 'steer' && (images.length || files.length || !text.trim())) return
    if (localQuoteChanged) {
      setError(uiText('Selected text changed. Choose a new quote.'))
      return
    }
    if (replyOrigin.conversation && !crossReference.reply) {
      setError(uiText('Original message unavailable'))
      return
    }
    if (!botMode && picker.active) {
      setError(mentionError)
      return
    }
    const outgoingSkills = botMode && selectedSkills.length ? [...selectedSkills] : undefined
    const draft = draftFor({
      text,
      images,
      files,
      mentions,
      replyTo,
      replyQuote,
      replyConversation: replyOrigin.conversation,
      replyTextOnly: replyOrigin.textOnly,
    })
    drafts[draftSlot] = draft
    if (botMode) {
      setError('')
      onSendStart()
      onOptimisticSend?.(draft)
      setText('')
      setImages([])
      setFiles([])
      setMentions([])
      setComposerSelections([])
      setSelectedSkills([])
      setReplyTo(undefined)
      setReplyQuote(undefined)
      setReplyOrigin({})
      attachments.current = { images: [], files: [] }
      if (drafts[draftSlot]?.clientMessageId === draft.clientMessageId) delete drafts[draftSlot]
      void actions.clearDraft(draftKey, draft.clientMessageId).catch(() => {})
      requestAnimationFrame(() => composer.current?.focus({ preventScroll: true }))
      try {
        const message = await api.call<ChatMessage>('chat.send', {
          id: group.id,
          ...topicQuery,
          ...draft,
          text: draft.text.trim(),
          ...(outgoingSkills?.length ? { skillIds: outgoingSkills.map((s) => s.id || s.slug) } : {}),
        })
        onOptimisticResult?.(draft.clientMessageId, message)
        if (drafts[draftSlot]?.clientMessageId === draft.clientMessageId) delete drafts[draftSlot]
        void actions.clearDraft(draftKey, draft.clientMessageId).catch(() => {})
      } catch (cause) {
        onOptimisticResult?.(draft.clientMessageId)
        const composerStillEmpty =
          !composer.current?.value && !attachments.current.images.length && !attachments.current.files.length
        if (composerStillEmpty) {
          const restoredImages = draft.images ?? []
          const restoredFiles = draft.files ?? []
          const restoredSelections = draft.composerSelections ?? []
          attachments.current = { images: restoredImages, files: restoredFiles }
          setText(draft.text)
          setImages(restoredImages)
          setFiles(restoredFiles)
          setMentions(draft.mentions)
          setComposerSelections(restoredSelections)
          if (outgoingSkills?.length) setSelectedSkills(outgoingSkills)
          setReplyTo(draft.replyTo)
          setReplyQuote(draft.replyQuote)
          setReplyOrigin({ conversation: draft.replyConversation, textOnly: draft.replyTextOnly })
          persistDraft({
            text: draft.text,
            images: restoredImages,
            files: restoredFiles,
            mentions: draft.mentions,
            composerSelections: restoredSelections,
            replyTo: draft.replyTo,
            replyQuote: draft.replyQuote,
            replyConversation: draft.replyConversation,
            replyTextOnly: draft.replyTextOnly,
          })
        }
        const failure = cause as Error & { code?: string }
        setError(
          group.bot && requiresBotSignIn(failure.code)
            ? uiText('Sign in to {0} and try sending again.', [botProviderLabel(group.bot.provider)])
            : failure.message,
        )
      }
      return
    }
    sendingRef.current = true
    onSendingChange(true)
    setSending(true)
    setSendingMode(mode === 'steer' ? 'steer' : 'send')
    setPreparing(true)
    setError('')
    onSendStart()
    const attempt: GroupSend = { draft, accepted: false }
    pendingSend.current = attempt
    let cancelMotion: (() => void) | undefined
    try {
      await actions.prepareSend(draftKey, draft)
      if (pendingSend.current === attempt) setPreparing(false)
      cancelMotion = prepareMessageSend(draft.text)
      await api.call<ChatMessage>('chat.send', {
        id: group.id,
        ...topicQuery,
        ...draft,
        text: draft.text.trim(),
        ...(mode === 'steer' ? { mode: 'steer' } : {}),
      })
      cancelMotion = undefined
      acceptSend(attempt)
    } catch (cause) {
      if (!attempt.accepted) {
        cancelMotion?.()
        setError((cause as Error).message)
      }
    } finally {
      if (pendingSend.current === attempt && sendingRef.current) {
        sendingRef.current = false
        onSendingChange(false)
        restoreComposer.current = true
        setSending(false)
        setSendingMode(null)
        setPreparing(false)
      }
    }
  }

  return { editLatest, busyTargetState, send }
}
