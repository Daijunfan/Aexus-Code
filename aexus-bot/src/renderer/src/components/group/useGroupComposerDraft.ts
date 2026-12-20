import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'
import type { ChatComposerChoice, ChatSkill, ChatSkillRef } from '../../../../shared/bot-skills'
import type { ChatGroupView, ChatMessage } from '../../../../shared/chat-groups'
import { reuseDraft } from '../../../../shared/message-drafts'
import { validateQuote, type MessageQuote } from '../../../../shared/message-quotes'
import { useAttachmentUploads } from '../../chat/MessageAttachments'
import { useComposerHeight } from '../../chat/useComposerHeight'
import { mentionLabels, mentionTargets, useMentionPicker } from '../../chat/useMentionPicker'
import { hasVisibleFloatingMenu, isSurfaceNodeActive } from '../../chat/useMessageSurfaceVisible'
import { useReplyReference } from '../../chat/useReplyReference'
import { interfaceLanguage } from '../../i18n'
import { skillToRef } from '../bots/ChatSkillBadges'
import type { ChatSkillModalDraft } from '../bots/ChatsSkillModal'
import { useNativeComposerPicker } from '../bots/NativeComposerPicker'
import { useChatSkills } from '../bots/useChatSkills'
import { hasVisibleModalDialog } from '../../chat/useMessageSurfaceVisible'
import { isEmbeddedKeyInScope } from '../../office/useDialogFocus'
import { resolveScopedPortalContainer, resolveScopedRoot } from '../../runtime/hostContext'
import { useDraftEntry, type MessengerActions, type MessengerMeta, type MessengerUI } from '../useMessenger'
import { observeTopLevelOverlays } from './GroupComposerFooter'
import type { GroupDraft, GroupSend } from './useGroupComposerSend'

export function useGroupComposerDraft({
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
}: {
  group: ChatGroupView
  conversation: string
  draftKey: string
  draftSlot: string
  topicId: string
  topicUnavailable: boolean
  botMode: boolean
  drafts: Record<string, GroupDraft>
  messageToEdit: ChatMessage | null
  surfaceVisible: boolean
  blockedFocus: boolean
  composerElRef: MutableRefObject<HTMLTextAreaElement | null>
  historyByIdRef: MutableRefObject<Map<string, ChatMessage>>
  sendingRef: MutableRefObject<boolean>
  actions: MessengerActions
  meta: MessengerMeta
  ui: MessengerUI
  onClearEdit: () => void
}) {
  const scopeKey = group.id + ':' + topicId
  const surfaceVisibleRef = useRef(surfaceVisible)
  surfaceVisibleRef.current = surfaceVisible
  const composeBoxRef = useRef<HTMLDivElement>(null)
  const playbookWrapRef = useRef<HTMLSpanElement>(null)
  const playbookMenuRef = useRef<HTMLDivElement>(null)
  const mentionTriggerRef = useRef<HTMLButtonElement>(null)
  const [playbookPos, setPlaybookPos] = useState<{ left: number; bottom: number } | null>(null)
  const handoffRafRef = useRef(0)
  const playbookFocusRafRef = useRef(0)
  const cancelComposerRafs = useCallback(() => {
    if (handoffRafRef.current) {
      cancelAnimationFrame(handoffRafRef.current)
      handoffRafRef.current = 0
    }
    if (playbookFocusRafRef.current) {
      cancelAnimationFrame(playbookFocusRafRef.current)
      playbookFocusRafRef.current = 0
    }
  }, [])

  const initialAttachments = actions.getDraft(draftKey) ?? drafts[draftSlot]
  const [images, setImages] = useState<string[]>(initialAttachments?.images ?? [])
  const [files, setFiles] = useState<string[]>(initialAttachments?.files ?? [])
  const attachments = useRef({ images, files })
  attachments.current = { images, files }
  const attachmentInput = useRef<HTMLInputElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const setComposerRef = useCallback(
    (node: HTMLTextAreaElement | null) => {
      composer.current = node
      composerElRef.current = node
    },
    [composerElRef],
  )
  const [text, setText] = useState(initialAttachments?.text ?? '')
  const [composerSelections, setComposerSelections] = useState<ChatComposerChoice[]>(
    initialAttachments?.composerSelections ?? [],
  )
  const [selectedSkills, setSelectedSkills] = useState<ChatSkillRef[]>(initialAttachments?.selectedSkills ?? [])
  const [mentions, setMentions] = useState<string[] | 'all'>(initialAttachments?.mentions ?? [])
  const [replyTo, setReplyTo] = useState<string | undefined>(initialAttachments?.replyTo)
  const [replyQuote, setReplyQuote] = useState<MessageQuote | undefined>(initialAttachments?.replyQuote)
  const [replyOrigin, setReplyOrigin] = useState<{ conversation?: string; textOnly?: boolean }>({
    conversation: initialAttachments?.replyConversation,
    textOnly: initialAttachments?.replyTextOnly,
  })
  const [sending, setSending] = useState(false)
  const [sendingMode, setSendingMode] = useState<'send' | 'steer' | null>(null)
  const [preparing, setPreparing] = useState(false)
  const [error, setError] = useState('')
  const [playbooksOpen, setPlaybooksOpen] = useState(false)
  const pendingSend = useRef<GroupSend | null>(null)
  const editLookup = useRef<symbol | null>(null)
  const editReady = useRef(false)
  const restoreComposer = useRef(false)
  const prevScopeRef = useRef(scopeKey)
  if (prevScopeRef.current !== scopeKey) {
    prevScopeRef.current = scopeKey
    cancelComposerRafs()
    const saved = actions.getDraft(draftKey) ?? drafts[draftSlot]
    const nextImages = saved?.images ?? []
    const nextFiles = saved?.files ?? []
    attachments.current = { images: nextImages, files: nextFiles }
    setImages(nextImages)
    setFiles(nextFiles)
    setText(saved?.text ?? '')
    setMentions(saved?.mentions ?? [])
    setComposerSelections(saved?.composerSelections ?? [])
    setSelectedSkills(saved?.selectedSkills ?? [])
    setReplyTo(saved?.replyTo)
    setReplyQuote(saved?.replyQuote)
    setReplyOrigin({ conversation: saved?.replyConversation, textOnly: saved?.replyTextOnly })
    setSending(false)
    setSendingMode(null)
    setPreparing(false)
    setError('')
    setPlaybooksOpen(false)
    sendingRef.current = false
    pendingSend.current = null
    editLookup.current = null
    restoreComposer.current = false
  }

  const crossReference = useReplyReference(replyOrigin.conversation, replyTo, replyQuote, replyOrigin.textOnly)
  const localReplySource = replyTo ? historyByIdRef.current.get(replyTo) : undefined
  const localQuoteChanged = useMemo(() => {
    if (replyOrigin.conversation || !replyQuote || !localReplySource) return false
    try {
      validateQuote(localReplySource.text, replyQuote)
      return false
    } catch {
      return true
    }
  }, [replyOrigin.conversation, replyQuote, localReplySource?.text])
  useComposerHeight(composer, text, !messageToEdit, group.id, true)
  const picker = useMentionPicker(composer, text, mentionLabels(mentions, group.members))
  const mentionMenu = picker.open
  const mentionIndex = picker.index
  const setMentionIndex = picker.setIndex
  const liveGroupDraft = useDraftEntry(draftKey)
  useEffect(() => {
    if (!meta.ready || drafts[draftSlot]) return
    const saved = actions.getDraft(draftKey)
    if (saved) {
      setImages(saved.images ?? [])
      setFiles(saved.files ?? [])
      setText(saved.text)
      setMentions(saved.mentions ?? [])
      setReplyTo(saved.replyTo)
      setReplyQuote(saved.replyQuote)
      setReplyOrigin({ conversation: saved.replyConversation, textOnly: saved.replyTextOnly })
      setComposerSelections(saved.composerSelections ?? [])
      setSelectedSkills(saved.selectedSkills ?? [])
      drafts[draftSlot] = {
        ...saved,
        mentions: saved.mentions ?? [],
        clientMessageId: saved.clientMessageId ?? crypto.randomUUID(),
      }
    }
  }, [meta.ready, group.id, draftKey, draftSlot, liveGroupDraft, text, images.length, files.length, replyTo])

  const draftFor = (value: Omit<GroupDraft, 'clientMessageId'>): GroupDraft =>
    reuseDraft(
      {
        ...(botMode && composerSelections.length ? { composerSelections } : {}),
        ...(botMode && selectedSkills.length ? { selectedSkills } : {}),
        ...value,
      },
      actions.getDraft(draftKey) ?? drafts[draftSlot],
      'group',
    )
  const persistDraft = (value: Omit<GroupDraft, 'clientMessageId'>) => {
    const draft = draftFor(value)
    drafts[draftSlot] = draft
    actions.scheduleDraft(draftKey, draft)
  }
  const saveDraft = (
    value: string,
    targets: string[] | 'all',
    reply = replyTo,
    quote: MessageQuote | null = replyQuote ?? null,
    origin = replyOrigin,
  ) =>
    persistDraft({
      text: value,
      ...attachments.current,
      mentions: targets,
      replyTo: reply,
      replyQuote: quote ?? undefined,
      replyConversation: origin.conversation,
      replyTextOnly: origin.textOnly,
    })

  const nativeTarget =
    botMode && surfaceVisible && (group.bot?.browserUrl || group.bot?.transport !== 'chrome_extension')
      ? {
          id: group.id,
          binding: group.bot?.browserUrl || `native:${group.bot?.provider || 'bot'}:${group.id}`,
          command: 'bot.composer-options' as const,
        }
      : undefined
  const { skills: localSkills, saveSkill, deleteSkill } = useChatSkills(botMode && surfaceVisible)
  const [skillModal, setSkillModal] = useState<null | {
    mode: 'browse' | 'create'
    skillId?: string
    initialDraft?: ChatSkillModalDraft | null
  }>(null)
  const attachLocalSkill = useCallback(
    (skill: ChatSkill) => {
      const ref = skillToRef(skill)
      setSelectedSkills((prev) => {
        if (prev.some((s) => s.slug.toLowerCase() === ref.slug.toLowerCase())) return prev
        const next = [...prev, ref].slice(0, 10)
        persistDraft({
          text,
          ...attachments.current,
          mentions,
          selectedSkills: next,
          replyTo,
          replyQuote,
          replyConversation: replyOrigin.conversation,
          replyTextOnly: replyOrigin.textOnly,
        })
        return next
      })
    },
    [text, mentions, replyTo, replyQuote, replyOrigin.conversation, replyOrigin.textOnly],
  )
  const nativePicker = useNativeComposerPicker({
    target: nativeTarget,
    input: composer,
    text,
    selections: composerSelections,
    update: (value, selections) => {
      setText(value)
      setComposerSelections(selections)
      persistDraft({
        text: value,
        ...attachments.current,
        mentions,
        composerSelections: selections,
        replyTo,
        replyQuote,
        replyConversation: replyOrigin.conversation,
        replyTextOnly: replyOrigin.textOnly,
      })
    },
    localSkills: botMode ? localSkills : undefined,
    selectedSkills: botMode ? selectedSkills : [],
    onPickSkill: botMode ? attachLocalSkill : undefined,
    allowLocalAt: botMode && surfaceVisible,
  })
  const nativePickerZh = interfaceLanguage() === 'zh-CN'

  useEffect(() => {
    const intent = ui.replyIntent
    if (intent?.conversation !== conversation || topicId !== 'all') return
    onClearEdit()
    editLookup.current = null
    setReplyTo(intent.source.id)
    setReplyQuote(intent.source.quote)
    setReplyOrigin({ conversation: intent.source.conversation, textOnly: intent.textOnly })
    persistDraft({
      text,
      ...attachments.current,
      mentions,
      replyTo: intent.source.id,
      replyQuote: intent.source.quote,
      replyConversation: intent.source.conversation,
      replyTextOnly: intent.textOnly,
    })
    actions.setReplyIntent(null)
  }, [ui.replyIntent, conversation, topicId])

  const uploads = useAttachmentUploads(
    conversation,
    (_conversation, path, kind) => {
      const next = {
        ...attachments.current,
        [kind === 'image' ? 'images' : 'files']: [...attachments.current[kind === 'image' ? 'images' : 'files'], path],
      }
      attachments.current = next
      setImages(next.images)
      setFiles(next.files)
      saveDraft(text, mentions)
    },
    images.length + files.length,
  )
  editReady.current =
    !messageToEdit &&
    !sending &&
    !mentionMenu &&
    text === '' &&
    !replyTo &&
    mentions !== 'all' &&
    !mentions.length &&
    !images.length &&
    !files.length &&
    !uploads.jobs.length

  useLayoutEffect(() => {
    cancelComposerRafs()
    setPlaybooksOpen(false)
    picker.close()
  }, [scopeKey, cancelComposerRafs, picker.close])
  useEffect(() => {
    if (!surfaceVisible || topicUnavailable || messageToEdit) {
      cancelComposerRafs()
      setPlaybooksOpen(false)
      picker.close()
    }
  }, [surfaceVisible, topicUnavailable, messageToEdit, cancelComposerRafs, picker.close])
  useLayoutEffect(() => {
    if (!playbooksOpen) {
      setPlaybookPos(null)
      return
    }
    const updatePos = () => {
      const wrapEl = playbookWrapRef.current
      const rect = wrapEl?.getBoundingClientRect()
      if (!rect) return
      const anchor = wrapEl ?? composeBoxRef.current ?? composer.current
      const scopeRoot = resolveScopedRoot(anchor)
      const portal = resolveScopedPortalContainer(anchor ?? scopeRoot)
      const isEmbedded = scopeRoot.dataset.hostMode === 'embedded'
      const portalRect =
        isEmbedded && portal && portal.tagName !== 'BODY' && getComputedStyle(portal).position !== 'static'
          ? portal.getBoundingClientRect()
          : isEmbedded && scopeRoot !== document.documentElement
            ? scopeRoot.getBoundingClientRect()
            : null
      if (portalRect && portalRect.width > 0 && portalRect.height > 0) {
        const minLeft = portalRect.left + 12
        const maxLeft = Math.max(minLeft, portalRect.right - 324)
        const minBottom = window.innerHeight - portalRect.bottom + 12
        setPlaybookPos({
          left: Math.max(minLeft, Math.min(rect.left, maxLeft)),
          bottom: Math.max(minBottom, window.innerHeight - rect.top + 8),
        })
        return
      }
      setPlaybookPos({
        left: Math.max(12, Math.min(rect.left, window.innerWidth - 324)),
        bottom: Math.max(12, window.innerHeight - rect.top + 8),
      })
    }
    updatePos()
    window.addEventListener('resize', updatePos)
    window.addEventListener('scroll', updatePos, true)
    return () => {
      window.removeEventListener('resize', updatePos)
      window.removeEventListener('scroll', updatePos, true)
    }
  }, [playbooksOpen])
  useEffect(() => {
    if (!playbooksOpen && !mentionMenu) return
    const closeAll = () => {
      setPlaybooksOpen(false)
      picker.close()
    }
    const scopeAnchor = composeBoxRef.current ?? composer.current
    const hostModal = scopeAnchor?.closest<HTMLElement>('[aria-modal="true"]') ?? null
    if (!surfaceVisible || hasVisibleModalDialog(hostModal, scopeAnchor)) {
      closeAll()
      return
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (playbooksOpen && !playbookWrapRef.current?.contains(target) && !playbookMenuRef.current?.contains(target)) {
        setPlaybooksOpen(false)
      }
      if (mentionMenu && !composeBoxRef.current?.contains(target) && !mentionTriggerRef.current?.contains(target)) {
        picker.close()
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      const anchor = composeBoxRef.current ?? composer.current
      if (!isSurfaceNodeActive(anchor)) return
      const scopedRoot = resolveScopedRoot(anchor)
      const scopedPortal = resolveScopedPortalContainer(anchor ?? scopedRoot)
      if (!isEmbeddedKeyInScope(event, scopedRoot, scopedPortal, true)) return
      const modalContainer = anchor?.closest<HTMLElement>('[aria-modal="true"]') ?? null
      if (hasVisibleModalDialog(modalContainer, anchor) || hasVisibleFloatingMenu(anchor)) return
      if (playbooksOpen) {
        event.preventDefault()
        event.stopPropagation()
        setPlaybooksOpen(false)
        playbookWrapRef.current
          ?.querySelector<HTMLButtonElement>('[data-group-playbooks-trigger="true"]')
          ?.focus({ preventScroll: true })
        return
      }
      if (mentionMenu && document.activeElement !== composer.current) {
        event.preventDefault()
        event.stopPropagation()
        picker.close()
      }
    }
    const stopModalObserver = observeTopLevelOverlays(() => {
      const anchor = composeBoxRef.current ?? composer.current
      const modalContainer = anchor?.closest<HTMLElement>('[aria-modal="true"]') ?? null
      if (hasVisibleModalDialog(modalContainer, anchor)) closeAll()
    }, composeBoxRef.current ?? composer.current)
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('shell:overlay-open', closeAll)
    return () => {
      stopModalObserver()
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('shell:overlay-open', closeAll)
    }
  }, [playbooksOpen, mentionMenu, surfaceVisible, picker.close])
  useEffect(
    () => () => {
      cancelComposerRafs()
      editLookup.current = null
      void actions.flushDrafts().catch(() => {})
    },
    [actions, cancelComposerRafs],
  )
  useLayoutEffect(() => {
    if (!messageToEdit && !sending && restoreComposer.current) {
      restoreComposer.current = false
      composer.current?.focus({ preventScroll: true })
    }
  }, [messageToEdit, sending])
  useEffect(() => {
    if (topicUnavailable || messageToEdit || blockedFocus || ui.library || ui.forward || ui.replyTarget) return
    const el = composer.current
    const anchor = composeBoxRef.current ?? el
    const modalContainer = anchor?.closest<HTMLElement>('[aria-modal="true"]') ?? null
    if (hasVisibleModalDialog(modalContainer, anchor)) return
    if (!el || !isSurfaceNodeActive(el)) return
    el.focus({ preventScroll: true })
  }, [group.id, topicId])

  const attachFiles = (selected: File[]) => {
    if (topicUnavailable) {
      setError('This topic is archived. Reopen it from Group info to reply.')
      return
    }
    try {
      uploads.add(selected)
    } catch (cause) {
      setError((cause as Error).message)
    }
  }
  const handledAttachment = useRef('')
  useEffect(() => {
    const request = ui.attachmentRequest
    if (!request || request.conversation !== conversation || handledAttachment.current === request.id) return
    handledAttachment.current = request.id
    attachFiles(request.files)
    actions.setAttachmentRequest((previous) => (previous?.id === request.id ? null : previous))
  }, [ui.attachmentRequest, conversation])
  const removeAttachment = (path: string) => {
    const next = {
      images: images.filter((value) => value !== path),
      files: files.filter((value) => value !== path),
    }
    attachments.current = next
    setImages(next.images)
    setFiles(next.files)
    saveDraft(text, mentions)
  }
  const cancelGroupReply = () => {
    setReplyTo(undefined)
    setReplyQuote(undefined)
    setReplyOrigin({})
    persistDraft({ text, ...attachments.current, mentions })
    composer.current?.focus({ preventScroll: true })
  }
  const chooseReply = (message: ChatMessage, quote?: MessageQuote) => {
    actions.setJump(null)
    setReplyTo(message.id)
    setReplyQuote(quote)
    setReplyOrigin({})
    saveDraft(text, mentions, message.id, quote ?? null, {})
    const el = composer.current
    if (el && isSurfaceNodeActive(el) && !hasVisibleModalDialog(el.closest('[aria-modal="true"]'), el)) {
      el.focus({ preventScroll: true })
    }
  }
  const openHandoff = (message: ChatMessage) => {
    setPlaybooksOpen(false)
    chooseReply(message)
    if (handoffRafRef.current) cancelAnimationFrame(handoffRafRef.current)
    handoffRafRef.current = requestAnimationFrame(() => {
      handoffRafRef.current = 0
      const el = composer.current
      if (
        !surfaceVisibleRef.current ||
        !el ||
        !isSurfaceNodeActive(el) ||
        hasVisibleModalDialog(el.closest('[aria-modal="true"]'), el)
      ) {
        return
      }
      picker.openMenu()
    })
  }
  const changeText = (value: string) => {
    const targets = mentionTargets(value, mentions, group.members)
    setText(value)
    setMentions(targets)
    saveDraft(value, targets)
  }
  const applyPlaybook = (promptText: string, mentionAll = false) => {
    const nextText = mentionAll ? `@all ${promptText}` : promptText
    const nextMentions: string[] | 'all' = mentionAll ? 'all' : mentions
    setText(nextText)
    setMentions(nextMentions)
    saveDraft(nextText, nextMentions)
    setPlaybooksOpen(false)
    if (playbookFocusRafRef.current) cancelAnimationFrame(playbookFocusRafRef.current)
    playbookFocusRafRef.current = requestAnimationFrame(() => {
      playbookFocusRafRef.current = 0
      const el = composer.current
      if (
        surfaceVisibleRef.current &&
        el &&
        isSurfaceNodeActive(el) &&
        !hasVisibleModalDialog(el.closest('[aria-modal="true"]'), el)
      ) {
        el.focus({ preventScroll: true })
      }
    })
  }

  return {
    composeBoxRef,
    playbookWrapRef,
    playbookMenuRef,
    mentionTriggerRef,
    playbookPos,
    images,
    setImages,
    files,
    setFiles,
    attachments,
    attachmentInput,
    composer,
    setComposerRef,
    text,
    setText,
    composerSelections,
    setComposerSelections,
    selectedSkills,
    setSelectedSkills,
    mentions,
    setMentions,
    replyTo,
    setReplyTo,
    replyQuote,
    setReplyQuote,
    replyOrigin,
    setReplyOrigin,
    sending,
    setSending,
    sendingMode,
    setSendingMode,
    preparing,
    setPreparing,
    error,
    setError,
    playbooksOpen,
    setPlaybooksOpen,
    pendingSend,
    editLookup,
    editReady,
    restoreComposer,
    crossReference,
    localReplySource,
    localQuoteChanged,
    picker,
    mentionMenu,
    mentionIndex,
    setMentionIndex,
    draftFor,
    persistDraft,
    saveDraft,
    nativeTarget,
    localSkills,
    saveSkill,
    deleteSkill,
    skillModal,
    setSkillModal,
    attachLocalSkill,
    nativePicker,
    nativePickerZh,
    uploads,
    attachFiles,
    removeAttachment,
    cancelGroupReply,
    chooseReply,
    openHandoff,
    changeText,
    applyPlaybook,
  }
}
