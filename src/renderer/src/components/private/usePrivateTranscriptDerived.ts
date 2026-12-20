import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'
import {
  activeModel,
  enginePermissionModes,
  modelEfforts,
  supportsFast,
} from '../../../../shared/engine-commands'
import { messageTime } from '../../../../shared/messages'
import { conversationKey, messageKey } from '../../../../shared/messenger'
import {
  employeeSettings,
  type Item,
  type ModelInfo,
  type Session,
  type Store,
  type StoredSession,
} from '../../../../shared/types'
import type { ViewState } from '../../../../shared/view'
import { api } from '../../api'
import { useChatFileDrop } from '../../chat/ChatDropOverlay'
import { messageGalleryItems } from '../../chat/MessageImage'
import { messageGroups } from '../../chat/messagePresentation'
import type { MessageViewportHandle } from '../../chat/MessageViewport'
import { useMessageChrome } from '../../chat/useMessageChrome'
import { useReadingPosition, type ReadingPosition } from '../../chat/useReadingPosition'
import { useReadAtBottom, useReplyRead, useVisibleReceipt } from '../../chat/useReplyRead'
import { translate as uiText } from '../../i18n'
import { useDialogFocus } from '../../office/useDialogFocus'
import { resolveScopedPortalContainer, resolveScopedRoot, useHostRuntime } from '../../runtime/hostContext'
import { sessionStore } from '../../state/sessionStore'
import type { PrivateComposerHandle } from '../PrivateComposer'
import type { MessengerActions, MessengerMeta, MessengerUI } from '../useMessenger'

export function usePrivateTranscriptDerived({
  employee,
  active,
  liveActive,
  propStore,
  view,
  messageMode,
  inMessageView,
  opening,
  editingEmployee,
  messageProfile,
  messageSettings,
  menu,
  awayFromLatest,
  setAwayFromLatest,
  setUnseenBelow,
  readingKey,
  savedReading,
  visibleItems,
  privateUnreadId,
  privateIncoming,
  privateReady,
  unreadEntry,
  privatePositioned,
  transcript,
  messageViewport,
  transcriptScroll,
  composerHandleRef,
  surfaceVisibleRef,
  authorNames,
  messengerActions,
  messengerMeta,
  messengerUI,
  scrollToLatest,
  act,
  onClose,
}: {
  employee: StoredSession
  active: Session
  liveActive?: Session
  propStore?: Store
  view: ViewState
  messageMode: boolean
  inMessageView: boolean
  opening: boolean
  editingEmployee: boolean
  messageProfile: boolean
  messageSettings: boolean
  menu: 'engine' | 'model' | 'perm' | 'effort' | null
  awayFromLatest: boolean
  setAwayFromLatest: (v: boolean) => void
  setUnseenBelow: (updater: number | ((prev: number) => number)) => void
  readingKey?: string
  savedReading?: ReadingPosition
  visibleItems: Item[]
  privateUnreadId?: string
  privateIncoming: { messageId: string; sequence: number } | null | undefined
  privateReady: boolean
  unreadEntry: { key?: string; id?: string }
  privatePositioned: MutableRefObject<boolean>
  transcript: MutableRefObject<HTMLDivElement | null>
  messageViewport: MutableRefObject<MessageViewportHandle | null>
  transcriptScroll: MutableRefObject<{ employee?: string; follow: boolean; targetTop?: number }>
  composerHandleRef: MutableRefObject<PrivateComposerHandle | null>
  surfaceVisibleRef: MutableRefObject<boolean>
  authorNames: Record<string, string>
  messengerActions: MessengerActions
  messengerMeta: MessengerMeta
  messengerUI: MessengerUI
  scrollToLatest: (smooth?: boolean) => void
  act: (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
  onClose: () => void
}) {
  const hostRuntime = useHostRuntime()
  const hostRootRef = useRef(hostRuntime.rootElement)
  hostRootRef.current = hostRuntime.rootElement
  const hostPortalRef = useRef(hostRuntime.portalContainer)
  hostPortalRef.current = hostRuntime.portalContainer
  const hostVisibleRef = useRef(hostRuntime.visible)
  hostVisibleRef.current = hostRuntime.visible
  const unseenAnchor = useRef<{ key?: string; lastId?: string }>({})

  const privateUnread =
    messageMode &&
    privateUnreadId &&
    !messengerMeta.state.messages[messageKey(conversationKey('employee', employee.id), privateUnreadId)]?.hidden
      ? privateUnreadId
      : undefined
  const privateEntryReady =
    !!visibleItems.length && (!privateUnread || visibleItems.some((item) => item.id === privateUnread))

  const employeeConversationKey = conversationKey('employee', employee.id)
  const displayItems = useMemo(
    () =>
      visibleItems.map((item) => {
        if (item.role !== 'user' || !item.reply) return item
        const reply = item.reply
        const sameConversation =
          !reply.conversation ||
          reply.conversation === employeeConversationKey ||
          (reply.conversationTitle && reply.conversationTitle === employee.title)
        if (!sameConversation || !reply.conversationTitle) return item
        return { ...item, reply: { ...reply, conversationTitle: undefined } }
      }),
    [visibleItems, employeeConversationKey, employee.title],
  )

  useMessageChrome(
    transcript,
    active.id,
    messageMode && !editingEmployee && !view.tools,
    () => transcriptScroll.current.follow,
    () => {
      transcriptScroll.current.follow = false
    },
    (top) => {
      transcriptScroll.current.targetTop = top
    },
  )

  const reading = useReadingPosition({
    identity: readingKey,
    initial: savedReading,
    ready: messageMode && privateReady && !opening && employee.id === view.employee,
    items: displayItems,
    root: transcript,
    viewport: messageViewport,
    skip: messengerUI.jump?.conversation === readingKey,
    onRestore: (following) => {
      privatePositioned.current = true
      transcriptScroll.current.follow = following
    },
  })

  useLayoutEffect(() => {
    if (!messageMode || !privateEntryReady || !messengerMeta.ready || privatePositioned.current) return
    if (!privateUnread) {
      privatePositioned.current = true
      reading.remember()
      return
    }
    const cancellation = new AbortController()
    transcriptScroll.current.follow = false
    void messageViewport.current
      ?.scrollToMessage(privateUnread, { block: 'start', signal: cancellation.signal })
      .then((node) => {
        if (node && !cancellation.signal.aborted) {
          privatePositioned.current = true
          reading.remember()
        }
      })
    return () => cancellation.abort()
  }, [employee.id, messageMode, privateEntryReady, privateUnread, messengerMeta.ready])

  const searchItems = useMemo(
    () =>
      displayItems
        .filter((item) => item.role !== 'notice')
        .map((item) => ({
          id: item.id,
          images: item.role === 'user' ? [...(item.images ?? []), ...(item.files ?? []).map((file) => file.path)] : [],
          text:
            item.role === 'assistant'
              ? item.blocks
                  .filter((block) => block.kind === 'text')
                  .map((block) => block.text)
                  .join('\n')
              : item.text,
        })),
    [displayItems],
  )

  const galleryImages = useMemo(
    () =>
      displayItems.flatMap((item) =>
        item.role !== 'notice' &&
        !messengerMeta.state.messages[messageKey(conversationKey('employee', employee.id), item.id)]?.hidden
          ? messageGalleryItems(
              { employee: employee.id, messageId: item.id },
              item.images ?? [],
              item.role === 'user'
                ? item.text
                : item.blocks
                    .filter((b) => b.kind === 'text')
                    .map((b) => b.text)
                    .join('\n'),
              item.imageNames,
              item.layout,
            )
          : [],
      ),
    [displayItems, employee.id, messengerMeta.state.messages],
  )
  const galleryValue = useMemo(
    () => ({ images: galleryImages, history: { conversation: conversationKey('employee', employee.id) } }),
    [galleryImages, employee.id],
  )

  const dateMarkers = useMemo(() => {
    const result = new Map<string, number>()
    let day = ''
    for (const item of displayItems) {
      const time = messageTime(item, employee.lastReply)
      if (!time) continue
      const next = new Date(time).toDateString()
      if (next !== day) {
        result.set(item.id, time)
        day = next
      }
    }
    return result
  }, [displayItems, employee.lastReply])

  const bubbleGroups = useMemo(
    () =>
      messageGroups(
        displayItems.map((item) => ({
          id: item.id,
          author:
            item.role === 'user'
              ? item.author?.kind === 'agent'
                ? 'user:' + item.author.employeeId
                : 'user:' + item.author?.kind
              : item.role,
          time: messageTime(item, employee.lastReply),
          breakBefore: unreadEntry.key === employee.id && unreadEntry.id === item.id,
          break:
            item.role === 'notice' ||
            (item.role === 'user' && (!item.author || !!item.reply)) ||
            !!messengerMeta.state.messages[messageKey(conversationKey('employee', employee.id), item.id)]?.hidden,
        })),
      ),
    [displayItems, employee.id, employee.lastReply, messengerMeta.state.messages, unreadEntry],
  )

  const quoteSources = useMemo(
    () =>
      displayItems
        .filter((item) => item.role !== 'notice')
        .map((item) => ({
          id: item.id,
          authorName:
            item.role === 'user'
              ? item.author?.kind === 'agent'
                ? (authorNames[item.author.employeeId] ?? uiText('Former teammate'))
                : uiText('You')
              : (employee.title ?? uiText('Teammate')),
          source:
            item.role === 'assistant'
              ? item.blocks.filter((block) => block.kind === 'text').map((block) => block.text)
              : item.text,
        })),
    [displayItems, authorNames, employee.title],
  )

  useDialogFocus('.conversation-dialog', view.kind === 'conversation' && !view.pluginId && !inMessageView)

  const privateBottomError = useReadAtBottom(
    transcript,
    employee.id + ':' + active.id + ':' + messageMode,
    messageMode &&
      inMessageView &&
      privateReady &&
      !reading.restoring &&
      messengerMeta.ready &&
      !messageProfile &&
      !messageSettings &&
      !messengerUI.library &&
      !editingEmployee &&
      !view.tools &&
      !!(privateUnread || messengerMeta.state.conversations[conversationKey('employee', employee.id)]?.unread) &&
      (!privateIncoming ||
        ((visibleItems.at(-1) as { directSequence?: number } | undefined)?.directSequence ?? 0) >=
          privateIncoming.sequence),
    async (passive = false) => {
      if (privateIncoming) {
        const result = await api.call<{ acknowledged: boolean }>('direct.acknowledge', {
          employee: employee.id,
          messageId: privateIncoming.messageId,
        })
        if (!result.acknowledged) {
          if (passive) return
          throw Error(uiText('Activate this window before marking messages as read.'))
        }
      }
      if (!(await messengerActions.conversations([conversationKey('employee', employee.id)], { unread: false }))) {
        throw Error(uiText('Could not update the unread reminder. Try again.'))
      }
    },
  )

  const configure = useCallback(
    (cmd: string, args: Record<string, unknown>) => act(cmd, { id: active.id, ...args }),
    [act, active.id],
  )

  useLayoutEffect(() => {
    const el = transcript.current
    if (el && transcriptScroll.current.follow) scrollToLatest()
    if (el) setAwayFromLatest(el.scrollHeight - el.clientHeight - el.scrollTop > 80)
  }, [active.cardId, active.id, displayItems, active.busy, unreadEntry.id, scrollToLatest])

  useEffect(() => {
    const key = employee.id
    const lastId = displayItems.at(-1)?.id
    if (!awayFromLatest) {
      unseenAnchor.current = { key, lastId }
      setUnseenBelow(0)
      return
    }
    if (unseenAnchor.current.key !== key) {
      unseenAnchor.current = { key, lastId }
      setUnseenBelow(0)
      return
    }
    const prevId = unseenAnchor.current.lastId
    if (lastId && prevId && lastId !== prevId) {
      const idx = displayItems.findIndex((item) => item.id === prevId)
      if (idx >= 0) {
        const added = displayItems.slice(idx + 1).filter((item) => item.role !== 'notice').length
        if (added > 0) setUnseenBelow((count) => count + added)
      }
      unseenAnchor.current = { key, lastId }
    } else if (lastId && !prevId) {
      unseenAnchor.current = { key, lastId }
    }
  }, [awayFromLatest, employee.id, displayItems])

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const host = transcript.current
      if (!hostVisibleRef.current || !surfaceVisibleRef.current || !host || !host.isConnected) {
        return
      }
      const scopedRoot = resolveScopedRoot(host ?? hostRootRef.current)
      const presentation = scopedRoot.dataset.presentation
      if (
        scopedRoot.dataset.hostVisible === 'false' ||
        host.closest('[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"]') ||
        (host.closest('.message-view') && presentation && presentation !== 'messages')
      ) {
        return
      }
      if (
        !e.defaultPrevented &&
        !e.isComposing &&
        e.key === 'Escape' &&
        (view.kind === 'conversation' || (messageMode && inMessageView && view.employee)) &&
        !(e.target as HTMLElement)?.closest('.xterm,[role=dialog]:not(.conversation-dialog),[role=menu]')
      ) {
        const scopedPortal = hostPortalRef.current ?? resolveScopedPortalContainer(host)
        const modalCandidates = new Set<HTMLElement>(
          scopedRoot.querySelectorAll<HTMLElement>('[aria-modal=true]:not(.conversation-dialog)'),
        )
        if (scopedPortal && !scopedRoot.contains(scopedPortal)) {
          for (const el of scopedPortal.querySelectorAll<HTMLElement>('[aria-modal=true]:not(.conversation-dialog)')) {
            modalCandidates.add(el)
          }
        }
        const hasBlockingModal = [...modalCandidates].some(
          (dialog) =>
            !dialog.closest(
              '[hidden],[inert],[data-view-frozen="true"],[data-host-visible="false"],[aria-hidden=true]',
            ) &&
            !(presentation && presentation !== 'messages' && dialog.closest('.message-view')) &&
            dialog.getClientRects().length,
        )
        if (!hasBlockingModal) {
          e.preventDefault()
          if (messageMode && composerHandleRef.current?.hasReply()) composerHandleRef.current.cancelReply()
          else onClose()
        }
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [active.id, active.busy, act, view.kind, view.employee, messageMode, inMessageView, onClose])

  const [fallbackModels, setFallbackModels] = useState<ModelInfo[]>([])
  const [modelsLoadError, setModelsLoadError] = useState('')
  const [modelsRetryTick, setModelsRetryTick] = useState(0)

  useEffect(() => {
    setFallbackModels([])
    setModelsLoadError('')
    setModelsRetryTick(0)
  }, [employee.id, employee.engine, employee.kind, employee.hostId])

  useEffect(() => {
    if (active.models.length > 0) {
      setFallbackModels((previous) => (previous.length ? [] : previous))
      setModelsLoadError('')
      return
    }
    if (!liveActive || (!messageSettings && menu !== 'model')) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    setModelsLoadError('')

    const fetchEngineFallback = () => {
      void api
        .call<{ models: ModelInfo[] }>('engine.models', {
          engine: employee.engine,
          kind: employee.kind ?? 'worker',
          ...(employee.hostId ? { hostId: employee.hostId } : {}),
        })
        .then((result) => {
          if (cancelled) return
          if (result?.models?.length) {
            setFallbackModels(result.models)
            setModelsLoadError('')
          } else {
            setModelsLoadError(uiText('Unable to load models. Check the engine’s installation and configuration.'))
          }
        })
        .catch((error) => {
          if (cancelled) return
          setModelsLoadError(
            (error as Error)?.message ||
              uiText('Unable to load models. Check the engine’s installation and configuration.'),
          )
        })
    }

    void api
      .call<Session>('session.snapshot', { id: liveActive.id, summary: true })
      .then((snapshot) => {
        if (cancelled) return
        if (snapshot?.models?.length) {
          sessionStore.applySummaryPatch({
            sessionId: snapshot.id,
            cardId: snapshot.cardId ?? employee.id,
            summary: snapshot,
          })
          return
        }
        timer = setTimeout(fetchEngineFallback, modelsRetryTick > 0 ? 0 : 1800)
      })
      .catch(() => {
        if (cancelled) return
        timer = setTimeout(fetchEngineFallback, modelsRetryTick > 0 ? 0 : 1200)
      })

    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [
    active.models.length,
    liveActive?.id,
    messageSettings,
    menu,
    employee.id,
    employee.engine,
    employee.kind,
    employee.hostId,
    modelsRetryTick,
  ])

  const availableModels = active.models.length ? active.models : fallbackModels
  const permissions = enginePermissionModes(active.engine)
  const model = activeModel(availableModels, active.model)
  const efforts = modelEfforts(active.engine, model)
  const fastAvailable = supportsFast(active.engine, model)
  const modelLabel =
    availableModels.find((m) => m.value === active.model)?.displayName ?? active.model ?? uiText('Configured model')
  const work = employeeSettings(propStore ?? ({} as Store), employee).mode === 'work'

  useReplyRead(
    transcript,
    employee.id,
    employee.lastReply,
    view.kind === 'conversation' &&
      !messageProfile &&
      !messengerUI.library &&
      !editingEmployee &&
      !view.tools &&
      !!active.items.some((item) => item.id === employee.lastReply?.itemId),
    view.kind,
  )
  useVisibleReceipt(
    transcript,
    messageMode && privateIncoming && privateUnread
      ? {
          key: employee.id + ':' + privateIncoming.messageId,
          selector: `[data-reply-id="${privateIncoming.messageId}"]`,
          command: 'direct.acknowledge',
          args: { employee: employee.id, messageId: privateIncoming.messageId },
        }
      : undefined,
    messageMode &&
      privateReady &&
      !reading.restoring &&
      messengerMeta.ready &&
      !messageProfile &&
      !messageSettings &&
      !messengerUI.library &&
      !editingEmployee &&
      !view.tools,
    visibleItems,
  )

  const privateDrop = useChatFileDrop({
    enabled: !!liveActive,
    onDropFiles: (droppedFiles) => {
      composerHandleRef.current?.pasteImages(droppedFiles)
    },
  })

  return {
    reading,
    displayItems,
    searchItems,
    galleryValue,
    dateMarkers,
    bubbleGroups,
    quoteSources,
    privateBottomError,
    configure,
    availableModels,
    modelsLoadError,
    setModelsRetryTick,
    permissions,
    model,
    efforts,
    fastAvailable,
    modelLabel,
    work,
    privateDrop,
  }
}
