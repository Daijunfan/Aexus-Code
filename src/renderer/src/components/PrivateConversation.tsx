import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'
import { readingPosition, useReadingPosition } from '../chat/useReadingPosition'
import { retainEqual } from '../snapshot'
import { useMessageChrome } from '../chat/useMessageChrome'
import { PendingQuestions } from './ChatQuestions'
import type { MessageAvatarState } from './MessageListAvatar'
import { useDirectMessages } from '../chat/useDirectMessages'
import { SOURCE_VIEW_LABELS } from '../../../shared/message-source'
import { MessageGalleryContext, messageGalleryItems } from '../chat/MessageImage'
import { type MessageViewportHandle } from '../chat/MessageViewport'
import { motionAllowed } from '../chat/surfaceMotion'
import { QuoteSelection } from '../chat/QuoteSelection'
import { highlightQuote } from '../chat/quoteTextRange'
import type { MessageQuote } from '../../../shared/message-quotes'
import { translate as uiText, useI18n, interfaceLanguage } from '../i18n'
import { MessageSelectionBar } from './MessageSelectionBar'
import { PinnedMessages, SavedMessages } from './PinnedMessages'
import { useMessengerActions, useMessengerMeta, useMessengerUI } from './useMessenger'
import { conversationKey, messageKey } from '../../../shared/messenger'
import { MessageHeader } from './MessageView'
import { CopyPathButton, MessageSessionSettings, type RuntimeSettingGroup } from './MessageSessionSettings'
import { ConversationBody } from './ConversationBody'
import { ConversationSearch } from '../chat/ConversationSearch'
import { FloatingScrollDate } from '../chat/FloatingScrollDate'
import { ChatDropOverlay, useChatFileDrop } from '../chat/ChatDropOverlay'
import '../styles/creation-forms.css'
import { messageTime, messageReply } from '../../../shared/messages'
import { messageGroups, useMessageMotion } from '../chat/messagePresentation'
import { ENGINE_DEFINITIONS } from '../../../shared/engines'
import { employeeInitializing, employeeReady, employeeSettings, type Item, type ModelInfo, type Session, type Store, type StoredSession } from '../../../shared/types'
import { activeModel, modelEfforts, supportsFast, fastTier, enginePermissionModes } from '../../../shared/engine-commands'
import { useReplyRead, useVisibleReceipt, useReadAtBottom } from '../chat/useReplyRead'
import { Icon } from './Icon'
import { AgentApproval } from './AgentApproval'
import { api } from '../api'
import { sessionStore } from '../state/sessionStore'
import { EngineMark } from './EngineMark'
import { Dropdown } from './Dropdown'
import { useChatTargetJump } from '../chat/Chat'
import { hasVisibleFloatingMenu, hasVisibleModalDialog, isSurfaceNodeActive, useMessageSurfaceState } from '../chat/useMessageSurfaceVisible'
import { useDialogFocus } from '../office/useDialogFocus'
import type { ViewState } from '../../../shared/view'
import { PrivateTranscriptStage } from './PrivateTranscriptStage'
import {
  PrivateComposer,
  composerDraftCache,
  type ComposerDraftCache,
  type PrivateComposerHandle,
} from './PrivateComposer'
import {
  AgentWorkbenchHost,
  AgentWorkbenchOverlays,
  AgentWorkbenchToolbar,
} from './AgentWorkbenchHost'
import { resolveEmployeeHost } from '../../../shared/employee-host'
import { StorageHostBadge } from './StorageHostBadge'
import { useCloudHosts } from './useCloudHosts'

const StorageMigrationModal = lazy(() =>
  import('./StorageMigrationModal').then((m) => ({ default: m.StorageMigrationModal })),
)
const LazyMessageLibrary = lazy(() =>
  import('./MessageLibrary').then((m) => ({ default: m.MessageLibrary })),
)

export { composerDraftCache, type ComposerDraftCache, type PrivateComposerHandle }

const wording = (english: string, chinese: string) => (interfaceLanguage() === 'en' ? english : chinese)
const formatEffortLabel = (value?: string) => {
  if (!value) return uiText('Default')
  const translated = uiText(value)
  if (translated !== value) return translated
  return value.charAt(0).toUpperCase() + value.slice(1)
}

export type PrivateConversationProps = {
  employee: StoredSession
  liveSession?: Session
  store: Store
  view: ViewState
  messageMode: boolean
  embeddedAgentConversation: boolean
  inMessageView: boolean
  viewedSessionRef: MutableRefObject<string | null>
  draftCachesRef: MutableRefObject<{ messages: ComposerDraftCache; work: ComposerDraftCache }>
  lastOpenedRef: MutableRefObject<Map<string, { sessionId: string; mode: 'messages' | 'conversation' }>>
  act: (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
  refresh: (full?: boolean, detail?: boolean, live?: boolean) => Promise<void>
  onClose: () => void
  onError: (message: string) => void
  onClearedSelection?: () => void
}


export const PrivateConversation = memo(function PrivateConversation({
  employee,
  liveSession,
  store,
  view,
  messageMode,
  embeddedAgentConversation,
  inMessageView,
  viewedSessionRef,
  draftCachesRef,
  lastOpenedRef,
  act,
  refresh,
  onClose,
  onError,
  onClearedSelection,
}: PrivateConversationProps) {
  useI18n()
  const messengerActions = useMessengerActions()!
  const messengerMeta = useMessengerMeta()!
  const messengerUI = useMessengerUI()!

  const [activeId, setActiveId] = useState<string | null>(() => liveSession?.id ?? null)
  const [deletingEmployee, setDeletingEmployee] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState('')
  const [savedItems, setSavedItems] = useState<Item[]>([])
  const openSequence = useRef(0)

  const [returnToMessage, setReturnToMessage] = useState<string | undefined>(undefined)
  const [messageSettings, setMessageSettings] = useState(false)
  const [messageProfile, setMessageProfile] = useState(false)
  const [livePeekOpen, setLivePeekOpen] = useState(false)
  const [clearingPrivate, setClearingPrivate] = useState<StoredSession | null>(null)
  const [migratingEmployee, setMigratingEmployee] = useState(false)
  const [messageSearch, setMessageSearch] = useState(false)
  const { hostById } = useCloudHosts(Boolean(employee.hostId || messageSettings || migratingEmployee))
  const hostInfo = useMemo(() => resolveEmployeeHost(employee, hostById), [employee, hostById])
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  const [unseenBelow, setUnseenBelow] = useState(0)
  const unseenAnchor = useRef<{ key?: string; lastId?: string }>({})
  const [menu, setMenu] = useState<'engine' | 'model' | 'perm' | 'effort' | null>(null)

  const currentEmployee = useRef<string | null>(employee.id)
  const transcript = useRef<HTMLDivElement>(null)
  const { visible: surfaceVisible, activationEpoch: surfaceActivationEpoch } = useMessageSurfaceState(transcript)
  const [jumpRetryTick, setJumpRetryTick] = useState(0)
  const surfaceVisibleRef = useRef(surfaceVisible)
  surfaceVisibleRef.current = surfaceVisible

  const activeJumpHighlightRef = useRef<{ target: NonNullable<typeof messengerUI.jump>; cancel: () => void } | null>(null)
  useEffect(() => {
    if (!surfaceVisible) {
      setMenu(null)
      if (activeJumpHighlightRef.current) {
        const landedTarget = activeJumpHighlightRef.current.target
        activeJumpHighlightRef.current.cancel()
        activeJumpHighlightRef.current = null
        messengerActions.setJump((current) => (current === landedTarget ? null : current))
      }
      if (messageMode) {
        setLivePeekOpen(false)
        setMessageProfile(false)
        setMessageSettings(false)
        setClearingPrivate(null)
        setDeletingEmployee(null)
        setMigratingEmployee(false)
      }
    }
  }, [surfaceVisible, messageMode, messengerActions.setJump])
  useEffect(() => {
    if (!menu) return
    const closeMenu = () => setMenu(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      const openPicker =
        typeof document !== 'undefined'
          ? document.querySelector<HTMLElement>(`.picker[data-control="${menu}"] .ctl.open`)?.closest<HTMLElement>('.picker') ??
            document.querySelector<HTMLElement>('.picker .ctl.open')?.closest<HTMLElement>('.picker')
          : null
      const anchorNode = openPicker ?? transcript.current
      if (!isSurfaceNodeActive(anchorNode)) return
      const hostModal = openPicker?.closest<HTMLElement>('[aria-modal="true"]') ?? null
      if (hasVisibleModalDialog(hostModal) || hasVisibleFloatingMenu()) return
      if (
        document.querySelector(
          '.cmdk-backdrop, .spotlight-backdrop:not([hidden]), .spotlight-dialog[aria-modal="true"], .shortcuts-dialog[aria-modal="true"]',
        )
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      setMenu(null)
      const trigger = openPicker?.querySelector<HTMLButtonElement>('.ctl')
      if (isSurfaceNodeActive(trigger)) trigger?.focus({ preventScroll: true })
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('shell:overlay-open', closeMenu)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('shell:overlay-open', closeMenu)
    }
  }, [menu])
  const messageViewport = useRef<MessageViewportHandle | null>(null)
  const transcriptScroll = useRef<{ employee?: string; follow: boolean; targetTop?: number }>({ follow: true })
  const composerHandleRef = useRef<PrivateComposerHandle | null>(null)

  const liveActiveRef = useRef<Session | undefined>(liveSession)
  liveActiveRef.current = liveSession
  const liveActive = liveSession

  const readingKey = messageMode ? 'employee:' + employee.id : undefined
  const savedReading = useMemo(() => readingPosition(readingKey), [readingKey])
  const privateMessages = useDirectMessages(
    messageMode ? employee.id : undefined,
    messageMode,
    messengerUI.jump?.conversation === readingKey ? messengerUI.jump?.id : undefined,
    !savedReading?.following ? savedReading?.messageId : undefined,
  )

  const jumpScope = messageMode || view.kind === 'conversation' ? conversationKey('employee', employee.id) : undefined
  const isSelectedEmployee = view.employee === employee.id
  const jumpActive = view.kind === 'conversation' ? isSelectedEmployee : messageMode && inMessageView && isSelectedEmployee
  useChatTargetJump(jumpScope, transcript, {
    currentConversation: view.kind === 'conversation' && isSelectedEmployee ? jumpScope : undefined,
    active: jumpActive,
  })
  useLayoutEffect(() => {
    if (!jumpScope || !isSelectedEmployee) return
    return () => {
      activeJumpHighlightRef.current?.cancel()
      activeJumpHighlightRef.current = null
      messengerActions.setJump((current) => (current?.conversation === jumpScope ? null : current))
    }
  }, [jumpScope, isSelectedEmployee, messengerActions.setJump])

  useLayoutEffect(() => {
    openSequence.current++
    currentEmployee.current = employee.id
    viewedSessionRef.current = messageMode ? null : liveActiveRef.current?.id ?? null
    setActiveId(liveActiveRef.current?.id ?? null)
    setOpenError(employee.workspaceError ?? '')
    setOpening(!employee.workspaceError && !liveActiveRef.current)
    setSavedItems([])
    setMessageSettings(false)
    setMessageProfile(false)
    setLivePeekOpen(false)
    setClearingPrivate(null)
    setMigratingEmployee(false)
    setMessageSearch(false)
    setAwayFromLatest(false)
    setUnseenBelow(0)
    unseenAnchor.current = {}
    setReturnToMessage(undefined)
    setMenu(null)
    messengerActions.setSelection(null)
  }, [employee.id, view.kind, messageMode, employee.workspaceError, messengerActions.setSelection, viewedSessionRef])
  useEffect(() => setMessageProfile(false), [view.revision])

  const editingEmployee = !!view.details
  const setEditingEmployee = useCallback((enabled: boolean) => void act('view.details', { enabled }), [act])

  const scrollToLatest = useCallback(
    (smooth = false) => {
      if (messageMode) privateMessages.loadLatest()
      const el = transcript.current
      if (el) {
        const useSmooth = smooth && motionAllowed()
        if (messageViewport.current?.managed) {
          messageViewport.current.scrollToEnd(useSmooth ? { behavior: 'smooth' } : undefined)
        } else if (useSmooth) {
          el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
        } else {
          el.scrollTop = el.scrollHeight
        }
        transcriptScroll.current.targetTop = useSmooth ? el.scrollHeight : el.scrollTop
      }
    },
    [messageMode, privateMessages.loadLatest],
  )
  const scrollToLatestSmooth = useCallback(() => scrollToLatest(true), [scrollToLatest])

  const revealMessage = useCallback((id: string, signal?: AbortSignal) => {
    transcriptScroll.current.follow = false
    return messageViewport.current?.scrollToMessage(id, { block: 'center', signal }) ?? Promise.resolve(null)
  }, [])

  const openCard = useCallback(
    async (card: StoredSession, forceReconnect = false) => {
      if (employeeInitializing(card)) {
        await act('view.open', { kind: 'initialization', employee: card.id })
        return
      }
      const mode: 'messages' | 'conversation' = messageMode ? 'messages' : 'conversation'
      const warmLive = !card.workspaceError ? liveActiveRef.current : undefined
      const sequence = ++openSequence.current
      currentEmployee.current = card.id
      viewedSessionRef.current = mode === 'conversation' && warmLive ? warmLive.id : null
      setActiveId(warmLive?.id ?? null)
      setMenu(null)
      setSavedItems([])
      setOpenError(card.workspaceError ?? '')
      setOpening(!card.workspaceError && !warmLive)

      if (forceReconnect) {
        lastOpenedRef.current.delete(card.id)
      }
      const cachedOpen = lastOpenedRef.current.get(card.id)
      if (!forceReconnect && warmLive && cachedOpen?.sessionId === warmLive.id && cachedOpen.mode === mode) {
        if (mode === 'conversation') {
          void api
            .call<{ items: Item[] }>('session.transcript', { id: card.id })
            .then((data) => {
              if (sequence === openSequence.current) setSavedItems(data.items)
            })
            .catch(() => {})
        }
        return
      }

      if (mode === 'conversation') {
        void api
          .call<{ items: Item[] }>('session.transcript', { id: card.id })
          .then((data) => {
            if (sequence === openSequence.current) setSavedItems(data.items)
          })
          .catch(() => {})
      }
      if (card.workspaceError) return
      try {
        const opened = await api.call<{ sessionId: string }>('session.open', { cardId: card.id })
        if (sequence !== openSequence.current) return
        viewedSessionRef.current = mode === 'messages' ? null : opened.sessionId
        lastOpenedRef.current.set(card.id, { sessionId: opened.sessionId, mode })
        setActiveId(opened.sessionId)
        if (!warmLive || mode === 'conversation' || opened.sessionId !== warmLive.id) {
          await refresh(false)
        }
      } catch (error) {
        if (sequence === openSequence.current) setOpenError((error as Error).message)
      } finally {
        if (sequence === openSequence.current) setOpening(false)
      }
    },
    [act, messageMode, refresh, viewedSessionRef, lastOpenedRef],
  )

  useEffect(() => {
    const wantViewed = view.kind === 'conversation'
    const mode = messageMode ? 'messages' : 'conversation'
    const cachedOpen = lastOpenedRef.current.get(employee.id)
    const alreadyWarm =
      currentEmployee.current === employee.id &&
      (liveActiveRef.current?.id ?? activeId) !== null &&
      !employee.workspaceError &&
      Boolean(viewedSessionRef.current) === wantViewed &&
      cachedOpen?.mode === mode
    if (!alreadyWarm) {
      void openCard(employee)
    }
  }, [employee.id, employee.workspaceError, view.kind, messageMode])

  const privateIncoming = privateMessages.latestIncoming
  const privateUnreadId =
    privateIncoming && privateIncoming.sequence > privateMessages.readSequence
      ? privateIncoming.messageId
      : undefined
  const unreadKey = messageMode ? employee.id : undefined
  const [unreadEntry, setUnreadEntry] = useState<{ key?: string; id?: string }>({})
  const privatePositioned = useRef(false)
  const interruptPrivateEntry = useCallback(() => {
    privatePositioned.current = true
    messageViewport.current?.cancelNavigation()
    activeJumpHighlightRef.current?.cancel()
    activeJumpHighlightRef.current = null
    if (jumpScope) {
      messengerActions.setJump((current) => (current?.conversation === jumpScope ? null : current))
    }
  }, [messengerActions.setJump, jumpScope])

  useEffect(() => {
    const id = privateUnreadId
    setUnreadEntry((previous) =>
      previous.key !== unreadKey || !id ? { key: unreadKey, id } : !previous.id ? { key: unreadKey, id } : previous,
    )
  }, [unreadKey, privateUnreadId])

  const active: Session = liveActive ?? {
    id: activeId ?? employee.id,
    cardId: employee.id,
    engine: employee.engine,
    title: employee.title,
    cwd: employee.remote?.directory ?? employee.cwd,
    createdAt: employee.createdAt,
    model: employee.model,
    effort: employee.effort,
    permissionMode: employee.permissionMode ?? 'bypassPermissions',
    thinking: employee.thinking ?? false,
    thinkingSupported: employee.engine === 'claude',
    busy: false,
    items: savedItems,
    commands: [],
    models: [],
  }

  const isDirectItemVisible = (item: { role?: string; delivery?: { state?: string } }) =>
    item.role !== 'user' || !item.delivery || !['queued', 'interrupted'].includes(item.delivery.state ?? '')

  const visibleItems = useMemo(
    () => (messageMode ? privateMessages.items.filter(isDirectItemVisible) : active.items ?? []),
    [messageMode, privateMessages.items, active.items],
  )

  useEffect(() => {
    if (messageMode && active.currentTask?.directMessageId) privateMessages.refresh()
  }, [messageMode, employee.id, active.currentTask?.directMessageId, privateMessages.refresh])

  useLayoutEffect(() => {
    const id = messageMode ? readingKey : active.cardId ?? active.id
    if (transcriptScroll.current.employee !== id) {
      transcriptScroll.current = {
        employee: id,
        follow: messageMode && savedReading ? savedReading.following : true,
      }
      privatePositioned.current = messageMode && !!savedReading
    }
  }, [active.cardId, active.id, readingKey, messageMode, savedReading])

  useEffect(() => {
    const el = transcript.current
    if (!messageMode || !el) return
    const observer = new ResizeObserver(() => {
      if (transcriptScroll.current.follow) scrollToLatest()
      setAwayFromLatest(el.scrollHeight - el.clientHeight - el.scrollTop > 80)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [messageMode, active.id, scrollToLatest])

  const jumpLoaded = visibleItems.some((item) => item.id === messengerUI.jump?.id)
  useLayoutEffect(() => {
    const target = messengerUI.jump
    const empConv = conversationKey('employee', employee.id)
    if (
      (!messageMode && view.kind !== 'conversation') ||
      view.employee !== employee.id ||
      target?.conversation !== empConv
    ) {
      activeJumpHighlightRef.current?.cancel()
      activeJumpHighlightRef.current = null
      return
    }
    if (!surfaceVisible || !jumpActive) return
    if (!isSurfaceNodeActive(transcript.current)) {
      let frame = 0
      let cancelled = false
      let attempts = 0
      const retry = () => {
        if (cancelled) return
        if (isSurfaceNodeActive(transcript.current)) {
          setJumpRetryTick((tick) => tick + 1)
          return
        }
        if (++attempts < 20) frame = requestAnimationFrame(retry)
      }
      frame = requestAnimationFrame(retry)
      return () => {
        cancelled = true
        if (frame) cancelAnimationFrame(frame)
      }
    }
    if (activeJumpHighlightRef.current?.target === target) return
    if (activeJumpHighlightRef.current) {
      activeJumpHighlightRef.current.cancel()
      activeJumpHighlightRef.current = null
    }
    if (!jumpLoaded) {
      if (messageMode) {
        const localRawMatch = privateMessages.items.find((item) => item.id === target.id)
        if (localRawMatch && !isDirectItemVisible(localRawMatch)) {
          messengerActions.setJump((current) => (current === target ? null : current))
          return
        }
        if (!privateMessages.ready || opening) return
        if (privateMessages.nextBefore === null && privateMessages.items.length === 0) {
          messengerActions.setJump((current) => (current === target ? null : current))
          return
        }
        let cancelled = false
        void api
          .call<{ items?: Array<{ id: string; role?: string; delivery?: { state?: string } }> }>('direct.history', {
            employee: employee.id,
            around: target.id,
            limit: 1,
          })
          .then((res) => {
            if (cancelled) return
            const remoteMatch = res?.items?.find((item) => item.id === target.id)
            if (!remoteMatch || !isDirectItemVisible(remoteMatch)) {
              messengerActions.setJump((current) => (current === target ? null : current))
            }
          })
          .catch(() => {
            if (cancelled) return
            messengerActions.setJump((current) => (current === target ? null : current))
          })
        return () => {
          cancelled = true
        }
      }
      if (opening) return
      const timer = setTimeout(() => {
        messengerActions.setJump((current) => (current === target ? null : current))
      }, 120)
      return () => clearTimeout(timer)
    }
    const cancellation = new AbortController()
    setReturnToMessage(target.returnTo)
    privatePositioned.current = true
    transcriptScroll.current.follow = false
    void messageViewport.current?.scrollToMessage(target.id, { block: 'center', signal: cancellation.signal }).then((node) => {
      if (cancellation.signal.aborted) return
      if (!node) {
        messengerActions.setJump((current) => (current === target ? null : current))
        return
      }
      node.dataset.messageJump = 'true'
      node.dataset.replyHighlight = 'true'
      const source = visibleItems.find((item) => item.id === target.id)
      const clearQuote =
        target.quote && source
          ? highlightQuote(
              node,
              source.role === 'assistant' ? source.blocks.filter((b) => b.kind === 'text').map((b) => b.text) : source.text,
              target.quote,
            )
          : () => {}
      if (transcript.current) transcriptScroll.current.targetTop = transcript.current.scrollTop
      const cleanupDom = () => {
        clearQuote()
        delete node.dataset.messageJump
        delete node.dataset.replyHighlight
      }
      const timer = setTimeout(() => {
        cleanupDom()
        if (activeJumpHighlightRef.current?.target === target) activeJumpHighlightRef.current = null
        messengerActions.setJump((current) => (current === target ? null : current))
      }, 2400)
      activeJumpHighlightRef.current = {
        target,
        cancel: () => {
          clearTimeout(timer)
          cleanupDom()
        },
      }
    })
    return () => {
      cancellation.abort()
    }
  }, [
    messengerUI.jump,
    employee.id,
    jumpLoaded,
    messageMode,
    view.kind,
    view.employee,
    surfaceVisible,
    surfaceActivationEpoch,
    jumpRetryTick,
    jumpActive,
    privateMessages.ready,
    privateMessages.nextBefore,
    privateMessages.items.length,
    opening,
    messengerActions.setJump,
  ])

  const privateUnread =
    messageMode &&
    privateUnreadId &&
    !messengerMeta.state.messages[messageKey(conversationKey('employee', employee.id), privateUnreadId)]?.hidden
      ? privateUnreadId
      : undefined
  const privateEntryReady = !!visibleItems.length && (!privateUnread || visibleItems.some((item) => item.id === privateUnread))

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
    ready: messageMode && privateMessages.ready && !opening && employee.id === view.employee,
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

  const openWorkspace = useCallback(
    (details = false) => void act('view.open', { kind: 'conversation', employee: employee.id, details }),
    [act, employee.id],
  )
  const chooseReply = useCallback((item: Item, quote?: MessageQuote) => {
    composerHandleRef.current?.chooseReply(item, quote)
  }, [])
  const toggleLivePeek = useCallback(() => setLivePeekOpen((v) => !v), [])
  const openLivePeek = useCallback(() => setLivePeekOpen(true), [])
  const attachImage = useCallback((path: string) => {
    composerHandleRef.current?.attachImage(path)
  }, [])

  const authorNamesRef = useRef<Record<string, string>>({})
  const authorNames = useMemo(() => {
    const next = Object.fromEntries(store.sessions.map((card) => [card.id, card.title]))
    const retained = retainEqual(authorNamesRef.current, next)
    authorNamesRef.current = retained
    return retained
  }, [store.sessions])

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
              item.role === 'user' ? item.text : item.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('\n'),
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
                ? authorNames[item.author.employeeId] ?? uiText('Former teammate')
                : uiText('You')
              : employee.title ?? uiText('Teammate'),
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
      privateMessages.ready &&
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

  const configure = (cmd: string, args: Record<string, unknown>) => act(cmd, { id: active.id, ...args })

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
      if (
        !surfaceVisibleRef.current ||
        !host ||
        !host.isConnected ||
        host.closest('[hidden], [inert], [data-view-frozen="true"]') ||
        (host.closest('.message-view') &&
          document.documentElement.dataset.presentation &&
          document.documentElement.dataset.presentation !== 'messages')
      ) {
        return
      }
      if (
        !e.defaultPrevented &&
        !e.isComposing &&
        e.key === 'Escape' &&
        (view.kind === 'conversation' || (messageMode && inMessageView && view.employee)) &&
        !(e.target as HTMLElement)?.closest('.xterm,[role=dialog]:not(.conversation-dialog),[role=menu]') &&
        ![...document.querySelectorAll<HTMLElement>('[aria-modal=true]:not(.conversation-dialog)')].some(
          (dialog) =>
            !dialog.closest('[hidden],[inert],[data-view-frozen="true"],[aria-hidden=true]') &&
            !(
              document.documentElement.dataset.presentation &&
              document.documentElement.dataset.presentation !== 'messages' &&
              dialog.closest('.message-view')
            ) &&
            dialog.getClientRects().length,
        )
      ) {
        e.preventDefault()
        if (messageMode && composerHandleRef.current?.hasReply()) composerHandleRef.current.cancelReply()
        else onClose()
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
            (error as Error)?.message || uiText('Unable to load models. Check the engine’s installation and configuration.'),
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
  const work = employeeSettings(store, employee).mode === 'work'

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
      privateMessages.ready &&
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

  const clearReturnToMessage = useCallback(() => setReturnToMessage(undefined), [])
  const jumpingToReading = Boolean(jumpScope && messengerUI.jump?.conversation === jumpScope)
  return (
    <>
      <div
        className={
          messageMode
            ? `message-conversation ${messageSettings ? 'message-controls-open' : ''}`
            : `conversation-layer${embeddedAgentConversation ? ' message-agent-conversation' : ''}`
        }
      >
        {!messageMode && !embeddedAgentConversation && <div className="conversation-backdrop" onClick={onClose} />}
        <section
          className="conversation-dialog"
          role={messageMode || embeddedAgentConversation ? 'region' : 'dialog'}
          aria-modal={messageMode || embeddedAgentConversation ? undefined : !view.shared && !view.pluginId}
          aria-label={uiText('Conversation with {0}', [active.title])}
          data-dragging={privateDrop.dragging ? 'true' : undefined}
          {...privateDrop.dropProps}
        >
          <ChatDropOverlay active={privateDrop.dragging} targetName={active.title} />
          <main className="main session-main">
            <FloatingScrollDate scrollRef={transcript} active={messageMode} />
            {editingEmployee || view.tools ? null : messageMode ? (
              <MessageHeader
                employee={employee}
                session={liveActive}
                opening={opening}
                settings={messageSettings}
                search={messageSearch}
                peekOpen={livePeekOpen}
                onPeek={toggleLivePeek}
                onSearch={() => setMessageSearch(!messageSearch)}
                onFiles={() =>
                  messengerActions.setLibrary({ conversation: conversationKey('employee', employee.id), filter: 'files' })
                }
                onSettings={() => {
                  setMenu(null)
                  setMessageSettings(!messageSettings)
                }}
                onBack={() => void act('view.open', { kind: 'messages' })}
                onWorkspace={() => openWorkspace()}
                onProfile={() => setMessageProfile(!messageProfile)}
              />
            ) : (
              <AgentWorkbenchToolbar
                employee={employee}
                active={active}
                liveActive={liveActive}
                view={view}
                onClose={onClose}
                onEditEmployee={() => setEditingEmployee(true)}
                onOpenTools={() => void act('view.tools', { section: 'skills' })}
                onClone={() => void act('view.open', { kind: 'clone', employee: employee.id })}
                onMigrate={() => setMigratingEmployee(true)}
                onDelete={() => setDeletingEmployee(employee.id)}
              />
            )}
            {messageMode && <MessageSelectionBar conversation={conversationKey('employee', employee.id)} messages={searchItems} />}
            {messageMode && <PinnedMessages conversation={conversationKey('employee', employee.id)} />}
            {messageMode && <SavedMessages conversation={conversationKey('employee', employee.id)} />}
            {!!active.approvals?.length && (
              <div className="agent-requests">
                {active.approvals?.map((p) => (
                  <AgentApproval
                    key={p.id}
                    english={messageMode}
                    compact={messageMode}
                    approval={p}
                    onEnableFullAccess={
                      active.permissionMode !== 'bypassPermissions'
                        ? async () => {
                            await api.call('config.permission', { id: active.id, permissionMode: 'bypassPermissions' })
                          }
                        : undefined
                    }
                    respond={async (decision, answers, form) => {
                      await api.call('approval.respond', { id: active.id, requestId: p.id, decision, answers, form })
                      await refresh()
                    }}
                  />
                ))}
              </div>
            )}
            <AgentWorkbenchHost
              employee={employee}
              active={active}
              liveActive={liveActive}
              store={store}
              view={view}
              editingEmployee={editingEmployee}
              deletingEmployee={deletingEmployee}
              onCloseEditingEmployee={() => setEditingEmployee(false)}
              onCancelDelete={() => setDeletingEmployee(null)}
              onConfirmDelete={async (deleteWorkspace) => {
                await api.call('card.remove', { id: employee.id, deleteWorkspace })
                lastOpenedRef.current.delete(employee.id)
                setDeletingEmployee(null)
                setActiveId(null)
                onClearedSelection?.()
                await act('view.close')
              }}
              onToolsSection={(section) => void act('view.tools', { section })}
            >
              <ConversationBody
                messages={messageMode}
                settingsRevision={(store.revision ?? 0) + (store.preferencesRevision ?? 0)}
                explorerWidth={store.preferences?.explorerWidth}
                explorerCollapsed={store.preferences?.explorerCollapsed}
                explorerTreeCollapsed={store.preferences?.explorerTreeCollapsed}
                terminalHeight={store.preferences?.terminalHeight}
                onAttachImage={attachImage}
                key={'body-' + employee.id}
                employee={employee.id}
              >
                {openError && (
                  <div className="conversation-repair" role="alert">
                    <span>{openError}</span>
                    <button type="button" onClick={() => setEditingEmployee(true)}>
                      {wording('Workspace settings', '配置工作目录')}
                    </button>
                    {!employee.workspaceError && (
                      <button type="button" onClick={() => void openCard(employee, true)}>
                        {wording('Reconnect', '重试连接')}
                      </button>
                    )}
                    <button
                      type="button"
                      data-repair-clone="true"
                      onClick={() => void act('view.open', { kind: 'clone', employee: employee.id })}
                    >
                      {uiText('Clone employee')}
                    </button>
                  </div>
                )}
                {(() => {
                  const turnBusy = Boolean(liveActive && (active.busy || active.approvals?.length || active.pendingMessages?.length))
                  const displayCwd = liveActive ? active.cwd : employee.cwd
                  const closeSettingsModal = () => {
                    setMenu(null)
                    setMessageSettings(false)
                  }
                  const openClone = () => {
                    closeSettingsModal()
                    void act('view.open', { kind: 'clone', employee: employee.id })
                  }
                  const openMigrate = () => {
                    closeSettingsModal()
                    setMigratingEmployee(true)
                  }

                  const engineControl = (
                    <span className="engine-readonly-group" data-control="engine">
                      <span
                        className="engine-readonly"
                        title={wording(
                          'The engine is fixed for this employee. Clone to migrate with full memory context.',
                          '引擎创建后固定；如需更换，可克隆到其他引擎并保留完整记忆',
                        )}
                      >
                        <EngineMark engine={liveActive ? active.engine : employee.engine} size={14} />
                        {ENGINE_DEFINITIONS[liveActive ? active.engine : employee.engine].label}
                      </span>
                      <button
                        type="button"
                        className="engine-clone-link"
                        data-offline-settings-clone={!liveActive ? 'true' : undefined}
                        disabled={turnBusy}
                        title={
                          turnBusy
                            ? uiText('Wait for the current turn and pending approvals to finish before cloning')
                            : uiText('Clone to another engine…')
                        }
                        onClick={openClone}
                      >
                        <Icon name="git-branch" />
                        <span>{wording('Clone engine', '切换引擎')}</span>
                      </button>
                    </span>
                  )

                  const migrateButton = (
                    <button
                      type="button"
                      className="storage-migrate-trigger"
                      data-session-migrate-trigger="true"
                      disabled={turnBusy}
                      title={
                        turnBusy
                          ? uiText('Wait for the active turn to finish before migrating.')
                          : uiText('Migrate host / storage…')
                      }
                      onClick={openMigrate}
                    >
                      <Icon name="arrow-swap" />
                      <span>{messageMode ? wording('Migrate…', '迁移…') : uiText('Migrate host / storage…')}</span>
                    </button>
                  )

                  const modelDropdown = liveActive ? (
                    <Dropdown
                      control="model"
                      icon={<Icon name="symbol-misc" />}
                      open={menu === 'model'}
                      onToggle={() => setMenu(menu === 'model' ? null : 'model')}
                      onClose={() => setMenu(null)}
                      label={modelLabel}
                      width={330}
                    >
                      {availableModels.map((m) => (
                        <button
                          className={`menu-item col ${m.value === active.model ? 'sel' : ''}`}
                          key={m.value}
                          disabled={active.busy}
                          onClick={() => {
                            setMenu(null)
                            void configure('config.model', { model: m.value })
                          }}
                        >
                          <span className="menu-name">
                            {m.value === active.model ? '✓ ' : ''}
                            {m.displayName}
                          </span>
                          <span className="menu-desc">{m.description || m.value}</span>
                        </button>
                      ))}
                      {!availableModels.length &&
                        (modelsLoadError ? (
                          <button
                            className="menu-item col"
                            type="button"
                            onClick={() => setModelsRetryTick((tick) => tick + 1)}
                          >
                            <span className="menu-name">{uiText('Reload')}</span>
                            <span className="menu-desc">{modelsLoadError}</span>
                          </button>
                        ) : (
                          <div className="menu-item">{uiText('Loading models…')}</div>
                        ))}
                    </Dropdown>
                  ) : null

                  const isScopedOrTunnel = Boolean(work || (employee.remote && employee.kind !== 'cloud-native-worker'))
                  const scopeOrPermControl = liveActive ? (
                    isScopedOrTunnel ? (
                      <span className="work-permission" data-control="workspace" title={active.cwd}>
                        <Icon name={employee.remote ? 'remote' : 'folder'} />
                        {employee.remote
                          ? uiText('SSH · {0}', [employee.remote.host])
                          : wording('Current workspace', '当前工作目录')}
                      </span>
                    ) : (
                      <Dropdown
                        control="perm"
                        icon={<Icon name="shield" />}
                        open={menu === 'perm'}
                        onToggle={() => setMenu(menu === 'perm' ? null : 'perm')}
                        onClose={() => setMenu(null)}
                        label={uiText(
                          permissions.find((p) => p.value === active.permissionMode)?.label ?? active.permissionMode,
                        )}
                        width={310}
                      >
                        {permissions.map((p) => (
                          <button
                            key={p.value}
                            className={`menu-item col ${p.value === active.permissionMode ? 'sel' : ''}`}
                            onClick={() => {
                              setMenu(null)
                              void configure('config.permission', { mode: p.value })
                            }}
                          >
                            <span className="menu-name">{uiText(p.label)}</span>
                            <span className="menu-desc">{uiText(p.hint)}</span>
                          </button>
                        ))}
                      </Dropdown>
                    )
                  ) : null

                  const effortControl =
                    liveActive && ENGINE_DEFINITIONS[active.engine].capabilities.effort ? (
                      <Dropdown
                        control="effort"
                        icon={<Icon name="lightbulb" />}
                        open={menu === 'effort'}
                        onToggle={() => setMenu(menu === 'effort' ? null : 'effort')}
                        onClose={() => setMenu(null)}
                        label={
                          messageMode
                            ? formatEffortLabel(active.effort)
                            : `${wording('Reasoning', '思考')} · ${formatEffortLabel(active.effort)}`
                        }
                        width={190}
                      >
                        <button
                          className="menu-item"
                          onClick={() => {
                            setMenu(null)
                            void configure('config.effort', { effort: 'default' })
                          }}
                        >
                          {uiText('Default')}
                        </button>
                        {efforts.map((value) => (
                          <button
                            key={value}
                            className={`menu-item ${value === active.effort ? 'sel' : ''}`}
                            onClick={() => {
                              setMenu(null)
                              void configure('config.effort', { effort: value })
                            }}
                          >
                            {formatEffortLabel(value)}
                          </button>
                        ))}
                      </Dropdown>
                    ) : null

                  const thinkingControl =
                    liveActive && active.engine === 'claude' ? (
                      <button
                        className={`toggle ${active.thinking ? 'on' : ''}`}
                        data-control="thinking"
                        aria-pressed={!!active.thinking}
                        disabled={active.busy || !active.thinkingSupported}
                        onClick={() => void configure('config.thinking', { enabled: !active.thinking })}
                      >
                        <Icon name="lightbulb" />
                        {uiText('Thinking')} {active.thinking ? uiText('on') : uiText('off')}
                      </button>
                    ) : null

                  const planControl =
                    liveActive && ENGINE_DEFINITIONS[active.engine].capabilities.plan ? (
                      <button
                        className={`toggle ${active.planMode ? 'on' : ''}`}
                        data-control="plan"
                        aria-pressed={!!active.planMode}
                        disabled={active.busy}
                        onClick={() => void configure('config.plan', { enabled: !active.planMode })}
                      >
                        <Icon name={active.planMode ? 'checklist' : 'play'} />
                        {active.planMode ? wording('Plan mode', '计划模式') : wording('Act mode', '执行模式')}
                      </button>
                    ) : null

                  const remoteAdminControl =
                    liveActive &&
                    employee.remote &&
                    employee.kind !== 'cloud-native-worker' &&
                    active.engine === 'codex' ? (
                      <button
                        className={`toggle ${active.remoteAdmin ? 'on' : ''}`}
                        data-control="remote-admin"
                        aria-pressed={!!active.remoteAdmin}
                        disabled={active.busy}
                        title={wording(
                          'Allow administration only on the remote host',
                          '仅在远端使用 SSH 用户权限访问硬件和管理服务；不会授权本机执行',
                        )}
                        onClick={() => void configure('config.remote-admin', { enabled: !active.remoteAdmin })}
                      >
                        <Icon name="shield" />
                        {active.remoteAdmin
                          ? wording('Remote administration: on', '远端主机管理：已授权')
                          : wording('Remote administration: off', '远端主机管理：关闭')}
                      </button>
                    ) : null

                  const fastControl =
                    liveActive && (fastAvailable || active.fastMode) ? (
                      <button
                        className={`toggle ${active.fastMode ? 'on' : ''}`}
                        data-control="fast"
                        aria-label={wording('Fast mode', 'Fast 模式')}
                        aria-pressed={!!active.fastMode}
                        disabled={active.busy}
                        onClick={() => void configure('config.fast', { enabled: !active.fastMode })}
                        title={
                          active.fastModeDisabledReason
                            ? uiText('Fast status: {0}', [active.fastModeDisabledReason])
                            : fastTier(model)?.description ?? uiText('Official Fast mode uses more quota when enabled')
                        }
                      >
                        <Icon name="zap" />
                        {active.fastMode
                          ? 'Fast' +
                            (fastTier(model)?.description.match(/(\d+(?:\.\d+)?)x/)?.[1]
                              ? ' · ' + fastTier(model)!.description.match(/(\d+(?:\.\d+)?)x/)![1] + '×'
                              : '')
                          : uiText('Standard')}
                        {active.fastModeState === 'cooldown' ? wording(' · Cooling down', ' · 冷却中') : ''}
                      </button>
                    ) : null

                  if (!messageMode) {
                    if (liveActive) {
                      return (
                        <div className="session-settings controls" data-permission={active.permissionMode}>
                          {engineControl}
                          {modelDropdown}
                          {scopeOrPermControl}
                          {effortControl}
                          {(['cline', 'opencode', 'kilo'].includes(active.engine) || active.engine === 'pi') &&
                            !active.thinkingManaged && (
                              <span className="work-permission">{wording('Standard mode', '标准模式')}</span>
                            )}
                          {active.thinkingManaged && (
                            <span className="ctl-label">{wording('Managed by model', '由模型自动控制')}</span>
                          )}
                          {thinkingControl}
                          {planControl}
                          {remoteAdminControl}
                          {fastControl}
                          <div className="cwd session-directory-wrap" data-control="directory" title={displayCwd}>
                            <div className="session-directory-top">{migrateButton}</div>
                            <code className="storage-summary-path">{displayCwd}</code>
                          </div>
                        </div>
                      )
                    }
                    return (
                      <div className="session-opening">
                        <span>
                          {opening
                            ? wording('Connecting…', '正在连接员工…')
                            : wording(
                                'Conversation opened. Check the workspace to start messaging.',
                                '会话已打开，配置有效工作目录后即可开始。',
                              )}
                        </span>
                        {!opening && (
                          <button
                            type="button"
                            className="engine-clone-link"
                            data-offline-clone-trigger="true"
                            onClick={() => void act('view.open', { kind: 'clone', employee: employee.id })}
                          >
                            <Icon name="git-branch" />
                            <span>{wording('Clone engine', '切换引擎')}</span>
                          </button>
                        )}
                      </div>
                    )
                  }

                  const modeHint =
                    liveActive && active.thinkingManaged
                      ? wording('Reasoning is managed automatically by this model.', '思考策略由当前模型自动控制。')
                      : liveActive &&
                          (['cline', 'opencode', 'kilo'].includes(active.engine) || active.engine === 'pi')
                        ? wording('Standard execution mode.', '标准模式。')
                        : undefined

                  const settingsGroups: (RuntimeSettingGroup | false)[] = [
                    Boolean(liveActive) && {
                      id: 'model',
                      label: wording('Model & Reasoning', '模型与推理'),
                      rows: [
                        modelDropdown && {
                          id: 'model',
                          label: uiText('Model'),
                          icon: 'cpu',
                          growControl: true,
                          control: modelDropdown,
                        },
                        effortControl && {
                          id: 'effort',
                          label: uiText('Reasoning effort'),
                          icon: 'lightbulb',
                          control: effortControl,
                        },
                        thinkingControl && {
                          id: 'thinking',
                          label: uiText('Extended thinking'),
                          icon: 'sparkle',
                          control: thinkingControl,
                        },
                        fastControl && {
                          id: 'fast',
                          label: uiText('Fast mode'),
                          icon: 'zap',
                          control: fastControl,
                        },
                      ],
                      note: modeHint,
                    },
                    Boolean(liveActive) && {
                      id: 'execution',
                      label: wording('Execution & Safety', '执行与权限'),
                      rows: [
                        planControl && {
                          id: 'plan',
                          label: uiText('Planning mode'),
                          icon: 'checklist',
                          control: planControl,
                        },
                        scopeOrPermControl && {
                          id: isScopedOrTunnel ? 'workspace' : 'perm',
                          label: uiText(isScopedOrTunnel ? 'Execution scope' : 'Permissions'),
                          icon: isScopedOrTunnel ? 'folder' : 'shield',
                          control: scopeOrPermControl,
                        },
                        remoteAdminControl && {
                          id: 'remote-admin',
                          label: uiText('Remote administration'),
                          hint: wording('Applies only to the remote host', '仅作用于远端主机'),
                          icon: 'remote',
                          control: remoteAdminControl,
                        },
                      ],
                    },
                    {
                      id: 'host',
                      label: wording('Host & Workspace', '主机与工作区'),
                      rows: [
                        {
                          id: 'directory',
                          dataControl: 'directory',
                          label: uiText('Agent workspace'),
                          hint: hostInfo.isCloud
                            ? wording(
                                'Runs & stores workspace files on this cloud host',
                                '在云端主机运行并存放工作区文件，可随时迁移',
                              )
                            : wording(
                                'Runs & stores workspace files on this device',
                                '在本机运行并存放工作区文件，可随时迁移到云主机',
                              ),
                          icon: hostInfo.isCloud ? 'server' : 'folder-opened',
                          iconTone: hostInfo.isCloud ? 'remote' : 'neutral',
                          stacked: true,
                          control: (
                            <>
                              <StorageHostBadge
                                location={hostInfo.location}
                                hostId={hostInfo.hostId}
                                hostName={hostInfo.hostName}
                                hostAddress={hostInfo.hostAddress}
                                os={hostInfo.os}
                                distribution={hostInfo.distribution}
                                executionKind={hostInfo.executionKind}
                                path={displayCwd}
                                size="sm"
                                showMode={hostInfo.isCloud}
                              />
                              {migrateButton}
                            </>
                          ),
                          body: displayCwd ? (
                            <div className="runtime-path-bar" title={displayCwd}>
                              <code>{displayCwd}</code>
                              <CopyPathButton value={displayCwd} />
                            </div>
                          ) : null,
                        },
                        {
                          id: 'engine',
                          label: uiText('Coding agent'),
                          hint: wording('Fixed per employee · clone to switch', '创建后固定 · 可克隆切换并保留记忆'),
                          icon: 'robot',
                          iconTone: 'neutral',
                          control: engineControl,
                        },
                      ],
                    },
                    {
                      id: 'storage',
                      label: uiText('Private storage'),
                      rows: [
                        {
                          id: 'private-storage',
                          dataControl: 'private-storage',
                          label: wording('Chat files & history', '私聊文件与记录'),
                          hint: wording('Stored locally on this device', '独立保存在本机，不影响工作区文件'),
                          icon: 'archive',
                          iconTone: 'neutral',
                          control: (
                            <div className="runtime-private-actions">
                              <button
                                type="button"
                                className="runtime-btn"
                                onClick={() => {
                                  closeSettingsModal()
                                  messengerActions.setLibrary({
                                    conversation: conversationKey('employee', employee.id),
                                    filter: 'files',
                                  })
                                }}
                              >
                                <Icon name="file-text" />
                                <span>{wording('Files & history', '文件与记录')}</span>
                              </button>
                              <button
                                type="button"
                                className="runtime-btn is-danger"
                                onClick={() => {
                                  closeSettingsModal()
                                  setClearingPrivate(employee)
                                }}
                              >
                                <Icon name="trash" />
                                <span>{wording('Clear…', '清空…')}</span>
                              </button>
                            </div>
                          ),
                        },
                      ],
                    },
                  ]

                  const statusState: 'ready' | 'working' | 'offline' = !liveActive
                    ? 'offline'
                    : active.busy
                      ? 'working'
                      : 'ready'
                  const statusLabel = !liveActive
                    ? opening
                      ? wording('Connecting…', '连接中…')
                      : wording('Offline', '未连接')
                    : active.busy
                      ? uiText('Working')
                      : uiText('Resting')

                  return (
                    <>
                      {!liveActive && (
                        <div className="session-opening">
                          <span>
                            {opening
                              ? wording('Connecting…', '正在连接员工…')
                              : wording(
                                  'Conversation opened. Check the workspace to start messaging.',
                                  '会话已打开，配置有效工作目录后即可开始。',
                                )}
                          </span>
                          {!opening && (
                            <button
                              type="button"
                              className="engine-clone-link"
                              data-offline-clone-trigger="true"
                              onClick={() => void act('view.open', { kind: 'clone', employee: employee.id })}
                            >
                              <Icon name="git-branch" />
                              <span>{wording('Clone engine', '切换引擎')}</span>
                            </button>
                          )}
                        </div>
                      )}
                      <MessageSessionSettings
                        open={messageSettings}
                        title={employee.title ?? active.title}
                        employee={employee}
                        hostInfo={hostInfo}
                        statusState={statusState}
                        statusLabel={statusLabel}
                        groups={settingsGroups}
                        onClose={closeSettingsModal}
                      />
                    </>
                  )
                })()}
                {!messageMode && active.busy && active.currentTask && (
                  <div
                    className="task-provenance"
                    data-message-id={active.currentTask.messageId}
                    data-source-view={active.currentTask.sourceView}
                  >
                    {wording('Current task · From ', '当前任务 · 来自')}
                    {active.currentTask.delegation.requestedBy.kind === 'operator'
                      ? wording('You', '你')
                      : store.sessions.find(
                          (card) =>
                            active.currentTask!.delegation.requestedBy.kind === 'agent' &&
                            card.id === active.currentTask!.delegation.requestedBy.employeeId,
                        )?.title ?? uiText('Agent')}
                    {active.currentTask.sourceView
                      ? ' · ' + uiText('Sent from {0} view', [uiText(SOURCE_VIEW_LABELS[active.currentTask.sourceView])])
                      : ''}
                    {active.currentTask.runId ? wording(' · Scheduled task', ' · 定时任务') : ''}
                  </div>
                )}
                {messageMode && (privateMessages.error || privateBottomError.error) && (
                  <div className="message-read-error" role="alert">
                    <span>{uiText(privateMessages.error || privateBottomError.error)}</span>
                    <button
                      type="button"
                      onClick={() =>
                        privateBottomError.error ? void privateBottomError.acknowledge() : privateMessages.refresh()
                      }
                    >
                      {uiText('Retry')}
                    </button>
                  </div>
                )}
                {messageMode && <PendingQuestions conversation={'employee:' + employee.id} />}
                {messageMode && (
                  <ConversationSearch
                    conversation={conversationKey('employee', employee.id)}
                    key={employee.id}
                    open={messageSearch}
                    onOpen={setMessageSearch}
                    items={searchItems}
                    transcript={transcript}
                    onReveal={revealMessage}
                    onNavigate={(gap) => {
                      transcriptScroll.current.follow = gap < 4
                      if (gap < 4) transcriptScroll.current.targetTop = transcript.current?.scrollTop
                      setAwayFromLatest(gap > 80)
                    }}
                  />
                )}
                <MessageGalleryContext.Provider value={galleryValue}>
                  <PrivateTranscriptStage
                    transcriptRef={transcript}
                    viewportRef={messageViewport}
                    messageMode={messageMode}
                    readingKey={readingKey}
                    readingRestoring={reading.restoring}
                    privateMessagesReady={privateMessages.ready}
                    opening={opening}
                    jumpingToReading={jumpingToReading}
                    privatePositionedRef={privatePositioned}
                    transcriptScrollRef={transcriptScroll}
                    onRememberReading={reading.remember}
                    onLoadOlder={privateMessages.loadOlder}
                    onReachLatest={privateMessages.loadLatest}
                    hasNextBefore={!!privateMessages.nextBefore}
                    onInterruptEntry={interruptPrivateEntry}
                    onAwayFromLatest={setAwayFromLatest}
                    displayItems={displayItems}
                    active={active}
                    employee={employee}
                    liveActive={liveActive}
                    store={store}
                    dateMarkers={dateMarkers}
                    unreadEntry={unreadEntry}
                    hiddenMessages={messengerMeta.state.messages}
                    bubbleGroups={bubbleGroups}
                    chooseReply={chooseReply}
                    authorNames={authorNames}
                    privateIncoming={privateIncoming}
                  />
                </MessageGalleryContext.Provider>
                {messageMode && (
                  <QuoteSelection
                    container={transcript}
                    messages={quoteSources}
                    conversation={conversationKey('employee', employee.id)}
                    sourceTitle={employee.title}
                    identity={employee.id}
                    enabled={
                      messageMode &&
                      inMessageView &&
                      !editingEmployee &&
                      !view.tools &&
                      !messageProfile &&
                      !messageSettings &&
                      !livePeekOpen &&
                      !clearingPrivate &&
                      !deletingEmployee &&
                      !messengerUI.library &&
                      !messengerUI.forward &&
                      !messengerUI.replyTarget
                    }
                    onQuote={(id, quote) => {
                      const item = displayItems.find((item) => item.id === id)
                      if (item) chooseReply(item, quote)
                    }}
                  />
                )}
                <PrivateComposer
                  employee={employee}
                  active={active}
                  liveActive={liveActive}
                  viewKind={view.kind}
                  viewEmployee={view.employee}
                  viewReturnToKind={view.returnTo?.kind}
                  messageMode={messageMode}
                  opening={opening}
                  displayItems={displayItems}
                  authorNames={authorNames}
                  draftCachesRef={draftCachesRef}
                  transcriptRef={transcript}
                  transcriptScrollRef={transcriptScroll}
                  privatePositionedRef={privatePositioned}
                  privateMessagesReady={privateMessages.ready}
                  privateMessagesRefresh={privateMessages.refresh}
                  privateBottomAcknowledge={privateBottomError.acknowledge}
                  awayFromLatest={awayFromLatest}
                  unseenBelow={unseenBelow}
                  returnToMessage={returnToMessage}
                  onClearReturnToMessage={clearReturnToMessage}
                  onAwayFromLatest={setAwayFromLatest}
                  onUnseenBelow={setUnseenBelow}
                  onInterruptEntry={interruptPrivateEntry}
                  onScrollToLatest={scrollToLatestSmooth}
                  onOpenWorkspace={openWorkspace}
                  onPeekEmployee={openLivePeek}
                  onSlashMenu={setMenu}
                  act={act}
                  refresh={refresh}
                  onError={onError}
                  composerHandleRef={composerHandleRef}
                />
              </ConversationBody>
            </AgentWorkbenchHost>
          </main>
        </section>
      </div>
      <AgentWorkbenchOverlays
        employee={employee}
        liveActive={liveActive}
        store={store}
        surfaceVisible={surfaceVisible}
        messageMode={messageMode}
        livePeekOpen={livePeekOpen}
        messageProfile={messageProfile}
        clearingPrivate={clearingPrivate}
        onOpenWorkspace={openWorkspace}
        onCloseLivePeek={() => setLivePeekOpen(false)}
        onCloseMessageProfile={() => setMessageProfile(false)}
        onCloseClearingPrivate={() => setClearingPrivate(null)}
      />
      {surfaceVisible && messengerUI.library?.conversation === conversationKey('employee', employee.id) && (
        <Suspense fallback={null}>
          <LazyMessageLibrary key={JSON.stringify(messengerUI.library)} store={store} />
        </Suspense>
      )}
      {surfaceVisible && migratingEmployee && (
        <Suspense fallback={null}>
          <StorageMigrationModal
            entityKind="employee"
            entityId={employee.id}
            entityName={employee.title}
            employee={employee}
            busyReason={
              active.busy || !!active.approvals?.length || !!active.pendingMessages?.length
                ? 'Wait for the active turn to finish before migrating.'
                : undefined
            }
            current={{
              kind: hostInfo.location,
              hostId: hostInfo.hostId,
              hostName: hostInfo.hostName,
              os: hostInfo.os,
              directory: employee.cwd,
              executionKind: hostInfo.executionKind,
            }}
            onClose={() => setMigratingEmployee(false)}
            onMigrated={() => {
              void refresh(true, false, true)
            }}
          />
        </Suspense>
      )}
    </>
  )
})
