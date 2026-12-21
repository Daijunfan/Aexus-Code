import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'
import { activeModel, mergeCommands } from '../../../../shared/engine-commands'
import { isEngine } from '../../../../shared/engines'
import { BUILD_API_CAPABILITY, hasBuildApiMention } from '../../../../shared/message-inline-format'
import { draftContent as privateDraftContent, reuseDraft } from '../../../../shared/message-drafts'
import type { MessageQuote } from '../../../../shared/message-quotes'
import { messageReply } from '../../../../shared/messages'
import { conversationKey, workDraftKey, type MessageDraft } from '../../../../shared/messenger'
import type { Item, Session, StoredSession } from '../../../../shared/types'
import type { ViewState } from '../../../../shared/view'
import { api } from '../../api'
import { useAttachmentUploads } from '../../chat/MessageAttachments'
import { useComposerHeight } from '../../chat/useComposerHeight'
import { useMessageMotion } from '../../chat/useMessageMotion'
import { useReplyReference } from '../../chat/useReplyReference'
import { translate as uiText } from '../../i18n'
import { useDraftEntry, useMessengerActions, useMessengerMeta, useMessengerUI } from '../useMessenger'

export function composerDraftCache() {
  return {
    drafts: { current: {} as Record<string, string> },
    imageDrafts: { current: {} as Record<string, string[]> },
    fileDrafts: { current: {} as Record<string, string[]> },
    replyDrafts: { current: {} as Record<string, string | undefined> },
    quoteDrafts: { current: {} as Record<string, MessageQuote | undefined> },
    originDrafts: { current: {} as Record<string, { conversation?: string; textOnly?: boolean }> },
  }
}

export type ComposerDraftCache = ReturnType<typeof composerDraftCache>

export type PrivateComposerHandle = {
  chooseReply: (item: Item, quote?: MessageQuote) => void
  cancelReply: () => void
  pasteImages: (files: File[]) => void
  attachImage: (path: string) => void
  hasReply: () => boolean
}

export function usePrivateComposerSend({
  employee,
  active,
  canCompose,
  viewKind,
  viewEmployee,
  viewReturnToKind,
  messageMode,
  opening,
  displayItems,
  draftCachesRef,
  transcriptRef,
  transcriptScrollRef,
  privatePositionedRef,
  privateMessagesReady,
  privateMessagesRefresh,
  privateBottomAcknowledge,
  onClearReturnToMessage,
  onAwayFromLatest,
  onScrollToLatest,
  act,
  refresh,
  onError,
  composerHandleRef,
}: {
  employee: StoredSession
  active: Session
  canCompose: boolean
  viewKind: ViewState['kind']
  viewEmployee?: string
  viewReturnToKind?: string
  messageMode: boolean
  opening: boolean
  displayItems: Item[]
  draftCachesRef: MutableRefObject<{ messages: ComposerDraftCache; work: ComposerDraftCache }>
  transcriptRef: MutableRefObject<HTMLDivElement | null>
  transcriptScrollRef: MutableRefObject<{ employee?: string; follow: boolean; targetTop?: number }>
  privatePositionedRef: MutableRefObject<boolean>
  privateMessagesReady: boolean
  privateMessagesRefresh: () => void
  privateBottomAcknowledge: () => Promise<void>
  onClearReturnToMessage: () => void
  onAwayFromLatest: (away: boolean) => void
  onScrollToLatest: () => void
  act: (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
  refresh: (full?: boolean, detail?: boolean, live?: boolean) => Promise<void>
  onError: (message: string) => void
  composerHandleRef: MutableRefObject<PrivateComposerHandle | null>
}) {
  const messengerActions = useMessengerActions()!
  const messengerMeta = useMessengerMeta()!
  const messengerUI = useMessengerUI()!

  const [input, setInput] = useState('')
  const [sendPending, setSendPending] = useState<Record<string, 'send' | 'steer'>>({})
  const [stopping, setStopping] = useState(false)
  const [images, setImages] = useState<string[]>([])
  const [files, setFiles] = useState<string[]>([])
  const [replyTo, setReplyTo] = useState<string | undefined>(undefined)
  const [replyQuote, setReplyQuote] = useState<MessageQuote | undefined>(undefined)
  const [replyOrigin, setReplyOrigin] = useState<{ conversation?: string; textOnly?: boolean }>({})
  const [sendRecovery, setSendRecovery] = useState<{
    employeeId: string
    clientMessageId: string
    content: string
    error: string
  } | null>(null)
  const [cmdIndex, setCmdIndex] = useState(0)

  const imageInput = useRef<HTMLInputElement>(null)
  const currentEmployee = useRef<string | null>(employee.id)
  const sending = useRef(new Set<string>())
  const composer = useRef<HTMLTextAreaElement>(null)

  // Cloud Bots use GroupComposer, including private Dot/Grok conversations.
  const buildApiMentions = messageMode && isEngine(employee.engine)
  const inputSource = messageMode ? 'messages' : 'work'
  const cache = draftCachesRef.current[inputSource]
  const { drafts, imageDrafts, fileDrafts, replyDrafts, quoteDrafts, originDrafts } = cache
  const privateDraftKey = useCallback(
    (id: string) => (messageMode ? conversationKey('employee', id) : workDraftKey(id)),
    [messageMode],
  )
  const currentSurface = useRef(inputSource)
  currentSurface.current = inputSource

  const privateDraftFor = useCallback(
    (id: string, value: Omit<MessageDraft, 'updatedAt'>) =>
      reuseDraft(value, messengerActions.getDraft(privateDraftKey(id))),
    [messengerActions.getDraft, privateDraftKey],
  )
  const localPrivateDraft = useCallback(
    (id: string) => ({
      text: drafts.current[id] ?? '',
      images: imageDrafts.current[id] ?? [],
      files: fileDrafts.current[id] ?? [],
      replyTo: replyDrafts.current[id],
      replyQuote: quoteDrafts.current[id],
      replyConversation: originDrafts.current[id]?.conversation,
      replyTextOnly: originDrafts.current[id]?.textOnly,
    }),
    [cache],
  )
  const schedulePrivateDraft = useCallback(
    (id: string, value: Omit<MessageDraft, 'updatedAt'>) => {
      const draft = privateDraftFor(id, value)
      drafts.current[id] = draft.text
      imageDrafts.current[id] = draft.images ?? []
      fileDrafts.current[id] = draft.files ?? []
      replyDrafts.current[id] = draft.replyTo
      quoteDrafts.current[id] = draft.replyQuote
      originDrafts.current[id] = { conversation: draft.replyConversation, textOnly: draft.replyTextOnly }
      messengerActions.scheduleDraft(privateDraftKey(id), draft)
    },
    [privateDraftFor, messengerActions.scheduleDraft, privateDraftKey, cache],
  )

  const restorePrivateDraft = useCallback(
    (id: string, saved: ReturnType<typeof messengerActions.getDraft>) => {
      drafts.current[id] = saved?.text ?? ''
      imageDrafts.current[id] = saved?.images ?? []
      fileDrafts.current[id] = saved?.files ?? []
      replyDrafts.current[id] = saved?.replyTo
      setReplyTo(saved?.replyTo)
      quoteDrafts.current[id] = saved?.replyQuote
      setReplyQuote(saved?.replyQuote)
      originDrafts.current[id] = { conversation: saved?.replyConversation, textOnly: saved?.replyTextOnly }
      setReplyOrigin(originDrafts.current[id])
      setInput(saved?.text ?? '')
      setImages(saved?.images ?? [])
      setFiles(saved?.files ?? [])
    },
    [cache],
  )

  useLayoutEffect(() => {
    currentEmployee.current = employee.id
    setStopping(false)
    setCmdIndex(0)
    const id = employee.id
    const saved = messengerMeta.ready ? messengerActions.getDraft(privateDraftKey(id)) : undefined
    if (messengerMeta.ready && (messageMode || viewKind === 'conversation')) {
      restorePrivateDraft(id, saved)
    } else {
      setInput(drafts.current[id] ?? saved?.text ?? '')
      setImages(imageDrafts.current[id] ?? saved?.images ?? [])
      const nextFiles = fileDrafts.current[id] ?? saved?.files ?? []
      setFiles(nextFiles)
      fileDrafts.current[id] ??= nextFiles
      setReplyTo(Object.hasOwn(drafts.current, id) ? replyDrafts.current[id] : saved?.replyTo)
      setReplyQuote(Object.hasOwn(drafts.current, id) ? quoteDrafts.current[id] : saved?.replyQuote)
      setReplyOrigin(
        Object.hasOwn(drafts.current, id)
          ? (originDrafts.current[id] ?? {})
          : { conversation: saved?.replyConversation, textOnly: saved?.replyTextOnly },
      )
    }
  }, [employee.id, viewKind, messageMode, inputSource, messengerMeta.ready])

  const livePrivateDraft = useDraftEntry(messageMode ? privateDraftKey(employee.id) : undefined)
  useEffect(() => {
    if (!messageMode || input !== '' || images.length || files.length || replyTo) return
    const saved = messengerActions.getDraft(privateDraftKey(employee.id))
    if (saved) restorePrivateDraft(employee.id, saved)
  }, [livePrivateDraft, employee.id, messageMode, input, images.length, files.length, replyTo])

  useEffect(() => {
    const intent = messengerUI.replyIntent
    if (!messageMode || intent?.conversation !== conversationKey('employee', employee.id)) return
    replyDrafts.current[employee.id] = intent.source.id
    quoteDrafts.current[employee.id] = intent.source.quote
    originDrafts.current[employee.id] = { conversation: intent.source.conversation, textOnly: intent.textOnly }
    setReplyTo(intent.source.id)
    setReplyQuote(intent.source.quote)
    setReplyOrigin(originDrafts.current[employee.id])
    messengerActions.setReplyIntent(null)
  }, [messengerUI.replyIntent, employee.id, messengerActions.setReplyIntent, messageMode, cache])

  const crossReference = useReplyReference(replyOrigin.conversation, replyTo, replyQuote, replyOrigin.textOnly)

  const changeInput = useCallback(
    (value: string) => {
      setInput(value)
      drafts.current[employee.id] = value
      schedulePrivateDraft(employee.id, {
        text: value,
        images,
        files,
        replyTo,
        replyQuote,
        replyConversation: replyOrigin.conversation,
        replyTextOnly: replyOrigin.textOnly,
      })
    },
    [employee.id, images, files, replyTo, replyQuote, replyOrigin.conversation, replyOrigin.textOnly, schedulePrivateDraft, drafts],
  )
  const removeImage = (path: string) => {
    const next = images.filter((value) => value !== path)
    setImages(next)
    imageDrafts.current[employee.id] = next
    schedulePrivateDraft(employee.id, {
      text: input,
      images: next,
      files,
      replyTo,
      replyQuote,
      replyConversation: replyOrigin.conversation,
      replyTextOnly: replyOrigin.textOnly,
    })
  }
  const chooseReply = useCallback(
    (item: Item, quote?: MessageQuote) => {
      const id = currentEmployee.current
      if (!id || !messageReply(item)) return
      messengerActions.setJump(null)
      onClearReturnToMessage()
      replyDrafts.current[id] = item.id
      setReplyTo(item.id)
      quoteDrafts.current[id] = quote
      setReplyQuote(quote)
      originDrafts.current[id] = {}
      setReplyOrigin({})
      schedulePrivateDraft(id, {
        text: drafts.current[id] ?? '',
        images: imageDrafts.current[id] ?? [],
        files: fileDrafts.current[id] ?? [],
        replyTo: item.id,
        replyQuote: quote,
      })
      composer.current?.focus()
    },
    [schedulePrivateDraft, messengerActions.setJump, onClearReturnToMessage, cache],
  )
  const cancelReply = useCallback(() => {
    const id = currentEmployee.current
    if (!id) return
    replyDrafts.current[id] = undefined
    setReplyTo(undefined)
    quoteDrafts.current[id] = undefined
    setReplyQuote(undefined)
    originDrafts.current[id] = {}
    setReplyOrigin({})
    schedulePrivateDraft(id, {
      text: drafts.current[id] ?? '',
      images: imageDrafts.current[id] ?? [],
      files: fileDrafts.current[id] ?? [],
    })
    composer.current?.focus()
  }, [schedulePrivateDraft, cache])

  const replySource = displayItems.find((item) => item.id === replyTo)
  const localReply = useMemo(() => {
    try {
      return replySource ? messageReply(replySource, replyQuote) : null
    } catch {
      return null
    }
  }, [replySource, replyQuote])
  const selectedReply = replyOrigin.conversation ? crossReference.reply : localReply

  useComposerHeight(composer, input, true, viewKind + ':' + active.id, messageMode)

  const motionItems = useMemo(
    () =>
      displayItems
        .filter((item) => item.role !== 'notice')
        .map((item) => ({ id: item.id, outgoing: item.role === 'user', text: item.role === 'user' ? item.text : undefined })),
    [displayItems],
  )

  const persistAttachments = (id: string) => schedulePrivateDraft(id, localPrivateDraft(id))
  const attachFor = (id: string, path: string, kind: 'image' | 'file' = 'image') => {
    const saved = messengerActions.getDraft(privateDraftKey(id)) ?? localPrivateDraft(id)
    const field = kind === 'image' ? 'images' : 'files'
    const next = [...new Set([...(saved[field] ?? []), path])]
    schedulePrivateDraft(id, { ...saved, [field]: next })
    if (currentEmployee.current === id && currentSurface.current === inputSource) {
      ;(kind === 'image' ? setImages : setFiles)(next)
    }
  }
  const attachImage = (path: string) => attachFor(employee.id, path)
  const uploads = useAttachmentUploads(
    conversationKey('employee', employee.id),
    (conversation, path, kind) => attachFor(conversation.slice(9), path, kind),
    images.length + files.length,
    privateDraftKey(employee.id),
  )
  const pasteImages = (selected: File[]) => {
    try {
      uploads.add(selected)
    } catch (cause) {
      onError((cause as Error).message)
    }
  }
  const removeAttachment = (path: string) => {
    if (images.includes(path)) removeImage(path)
    else {
      const next = files.filter((file) => file !== path)
      fileDrafts.current[employee.id] = next
      setFiles(next)
      persistAttachments(employee.id)
    }
  }

  composerHandleRef.current = {
    chooseReply,
    cancelReply,
    pasteImages,
    attachImage,
    hasReply: () => !!replyTo,
  }

  const prepareMessageSend = useMessageMotion({
    conversation: messageMode ? employee.id : undefined,
    ready: messageMode && privateMessagesReady && !opening && canCompose,
    items: motionItems,
    transcript: transcriptRef,
    composer,
    following: () => transcriptScrollRef.current.follow,
  })

  const send = async (value = input, newRequest = false, steering = false) => {
    const requestKey = privateDraftKey(employee.id)
    if (
      sending.current.has(requestKey) ||
      uploads.pending ||
      !canCompose ||
      (!value.trim() && !images.length && !files.length)
    ) {
      return
    }
    if (crossReference.loading) return
    if (!messageMode && replyTo && value.trim().startsWith('/')) {
      onError(uiText('Cancel the reply before running a command.'))
      return
    }
    if (replyTo && !selectedReply) {
      onError(
        uiText(
          replySource && replyQuote
            ? 'Selected text changed. Choose a new quote.'
            : 'Original message unavailable. Cancel this reply to send a new message.',
        ),
      )
      return
    }
    const text = value.trim()
    const id = employee.id
    const conversation = privateDraftKey(id)
    const slash = !steering && !messageMode && text.startsWith('/')
    // Built-in controls leave attachments in the draft. Native skills need the full prompt.
    const command = slash && (images.length || files.length) ? text.slice(1).split(/\s/, 1)[0] : ''
    const keepAttachments = !!command && mergeCommands([], active.engine, activeModel(active.models, active.model))
      .some((c) => c.name === command || c.aliases?.includes(command))
    // The queue accepts the request before the engine validates command attachments.
    if (command && !keepAttachments && active.busy) {
      onError(uiText('Wait for the current task to finish before sending a command with attachments.'))
      return
    }
    const snapshot = privateDraftFor(id, {
      text: input,
      images,
      files,
      replyTo,
      replyQuote,
      replyConversation: replyOrigin.conversation,
      replyTextOnly: replyOrigin.textOnly,
    })
    const persistent = !slash || messageMode || !!replyTo || !!messengerActions.getDraft(conversation)
    if (newRequest) {
      if (
        slash ||
        !sendRecovery ||
        sendRecovery.employeeId !== id ||
        messengerActions.getDraft(conversation)?.clientMessageId !== sendRecovery.clientMessageId ||
        privateDraftContent(snapshot) !== sendRecovery.content
      ) {
        return
      }
      snapshot.clientMessageId = crypto.randomUUID()
      delete snapshot.sourceView
    }
    const outgoingSourceView = messageMode ? 'messages' : viewReturnToKind === 'news' ? 'news' : undefined
    if (!slash && outgoingSourceView) snapshot.sourceView ??= outgoingSourceView
    else delete snapshot.sourceView
    drafts.current[id] = snapshot.text
    imageDrafts.current[id] = snapshot.images ?? []
    fileDrafts.current[id] = snapshot.files ?? []
    replyDrafts.current[id] = snapshot.replyTo
    quoteDrafts.current[id] = snapshot.replyQuote
    originDrafts.current[id] = { conversation: snapshot.replyConversation, textOnly: snapshot.replyTextOnly }
    sending.current.add(requestKey)
    setSendPending((previous) => ({ ...previous, [requestKey]: steering ? 'steer' : 'send' }))
    onError('')
    setSendRecovery(null)
    if (messageMode) privatePositionedRef.current = true
    transcriptScrollRef.current.follow = true
    onScrollToLatest()
    if (messageMode) void privateBottomAcknowledge()
    onAwayFromLatest(false)
    let cancelMotion: (() => void) | undefined
    try {
      if (persistent) await messengerActions.prepareSend(conversation, snapshot)
      cancelMotion = messageMode && !active.busy && !slash ? prepareMessageSend(text) : undefined
      const declaredSourceView = messageMode ? undefined : slash ? outgoingSourceView : snapshot.sourceView
      const sent = await api.call<{ sent?: boolean }>(
        messageMode ? 'direct.send' : steering ? 'session.steer' : active.busy ? 'session.enqueue' : 'session.send',
        {
          ...(messageMode
            ? { employee: employee.id, mode: steering ? 'steer' : active.busy ? 'enqueue' : 'send' }
            : { id: active.id }),
          text,
          ...(buildApiMentions && hasBuildApiMention(text) ? { capabilityGrants: [BUILD_API_CAPABILITY] } : {}),
          ...(declaredSourceView ? { sourceView: declaredSourceView } : {}),
          ...(!steering
            ? {
                images: keepAttachments ? [] : images,
                files: keepAttachments ? [] : files,
                replyTo,
                replyQuote,
                replyConversation: replyOrigin.conversation,
                replyTextOnly: replyOrigin.textOnly,
              }
            : {}),
          ...(!slash && (!steering || messageMode) ? { clientMessageId: snapshot.clientMessageId } : {}),
        },
      )
      if (!sent || sent.sent === false) {
        cancelMotion?.()
        onError(uiText('The request was not accepted. Your draft is retained.'))
        return
      }
      cancelMotion = undefined
      if (messageMode) privateMessagesRefresh()
      const retained = keepAttachments ? privateDraftFor(id, { text: '', images, files }) : undefined
      const clearing = !persistent
        ? Promise.resolve(true)
        : retained
          ? messengerActions.draft(conversation, retained, snapshot.clientMessageId)
          : messengerActions.clearDraft(conversation, snapshot.clientMessageId)
      const cleared = messageMode ? undefined : await clearing
      if (cleared === false) onError(uiText('Message was sent, but its draft could not be cleared.'))
      const remaining = persistent ? messengerActions.getDraft(conversation) : retained
      if (
        (messageMode || cleared) &&
        privateDraftContent(localPrivateDraft(id)) === privateDraftContent(snapshot)
      ) {
        drafts.current[id] = remaining?.text ?? ''
        imageDrafts.current[id] = remaining?.images ?? []
        fileDrafts.current[id] = remaining?.files ?? []
        replyDrafts.current[id] = remaining?.replyTo
        quoteDrafts.current[id] = remaining?.replyQuote
        originDrafts.current[id] = {
          conversation: remaining?.replyConversation,
          textOnly: remaining?.replyTextOnly,
        }
        if (currentEmployee.current === id && currentSurface.current === inputSource) {
          if (!messageMode) transcriptScrollRef.current.follow = true
          if (transcriptScrollRef.current.follow) onAwayFromLatest(false)
          setInput(drafts.current[id])
          setImages(imageDrafts.current[id])
          setFiles(fileDrafts.current[id])
          setReplyTo(remaining?.replyTo)
          setReplyQuote(remaining?.replyQuote)
          setReplyOrigin(originDrafts.current[id])
          onClearReturnToMessage()
        }
      }
      if (messageMode && !(await clearing)) onError(uiText('Message was sent, but its draft could not be cleared.'))
      await refresh(true, true).catch((cause) => onError((cause as Error).message ?? String(cause)))
    } catch (cause) {
      cancelMotion?.()
      if (messageMode) privateMessagesRefresh()
      const code = (cause as { code?: string }).code
      const recovery =
        code === 'PRIVATE_SEND_UNCERTAIN'
          ? 'The previous request could not be confirmed. Review the conversation before starting a new request.'
          : code === 'PRIVATE_SEND_INTERRUPTED'
            ? 'The previous queue was interrupted. Review the conversation before starting a new request.'
            : undefined
      const detail = uiText(recovery ?? (cause as Error).message ?? String(cause))
      const message = active.title + ': ' + detail
      if (recovery) {
        onError('')
        setSendRecovery({
          employeeId: id,
          clientMessageId: snapshot.clientMessageId,
          content: privateDraftContent(snapshot),
          error: message,
        })
      } else {
        onError(message)
      }
    } finally {
      sending.current.delete(requestKey)
      setSendPending((previous) => {
        const next = { ...previous }
        delete next[requestKey]
        return next
      })
      if (currentEmployee.current === id && currentSurface.current === inputSource) composer.current?.focus()
    }
  }

  const activeSendRecovery = Boolean(
    sendRecovery &&
      viewEmployee === sendRecovery.employeeId &&
      (viewKind === 'messages' || viewKind === 'conversation') &&
      messengerActions.getDraft(privateDraftKey(sendRecovery.employeeId))?.clientMessageId ===
        sendRecovery.clientMessageId &&
      privateDraftContent({
        text: input,
        images,
        files,
        replyTo,
        replyQuote,
        replyConversation: replyOrigin.conversation,
        replyTextOnly: replyOrigin.textOnly,
      }) === sendRecovery.content,
  )

  const stop = async () => {
    if (stopping) return
    setStopping(true)
    try {
      await act('session.interrupt', { id: active.id, expectedMessageId: active.currentTask?.messageId })
    } finally {
      setStopping(false)
    }
  }

  const commands = useMemo(() => {
    if (replyTo || !input.startsWith('/') || /\s/.test(input)) return []
    const term = input.slice(1).toLowerCase()
    const matches = active.commands
      .filter((c) => !active.terminalCommands?.includes(c.name))
      .filter(
        (c) =>
          c.name.includes(term) ||
          c.aliases?.some((a) => a.includes(term)) ||
          c.description.toLowerCase().includes(term),
      )
    // A command name or alias takes precedence over another command's description.
    const exact = matches.findIndex((c) => c.name === term || c.aliases?.includes(term))
    if (exact > 0) matches.unshift(...matches.splice(exact, 1))
    return matches
  }, [active, input, replyTo])

  useEffect(() => setCmdIndex(0), [input])
  useEffect(() => {
    document.querySelector('.commands [aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [cmdIndex, input])

  return {
    buildApiMentions,
    messengerActions,
    messengerUI,
    input,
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
  }
}
