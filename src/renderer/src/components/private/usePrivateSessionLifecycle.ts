import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
} from 'react'
import { resolveEmployeeHost } from '../../../../shared/employee-host'
import type { MessageQuote } from '../../../../shared/message-quotes'
import { conversationKey } from '../../../../shared/messenger'
import {
  employeeInitializing,
  type Item,
  type Session,
  type Store,
  type StoredSession,
} from '../../../../shared/types'
import type { ViewState } from '../../../../shared/view'
import { api } from '../../api'
import { useChatTargetJump } from '../../chat/Chat'
import type { MessageViewportHandle } from '../../chat/MessageViewport'
import { highlightQuote } from '../../chat/quoteTextRange'
import { motionAllowed } from '../../chat/surfaceMotion'
import { useDirectMessages } from '../../chat/useDirectMessages'
import {
  hasVisibleFloatingMenu,
  hasVisibleModalDialog,
  isSurfaceNodeActive,
  useMessageSurfaceState,
} from '../../chat/useMessageSurfaceVisible'
import { readingPosition } from '../../chat/useReadingPosition'
import { isEmbeddedKeyInScope } from '../../office/useDialogFocus'
import { resolveScopedPortalContainer, resolveScopedRoot } from '../../runtime/hostContext'
import { retainEqual } from '../../snapshot'
import { appStore } from '../../state/appStore'
import type { PrivateComposerHandle } from '../PrivateComposer'
import { useCloudHosts } from '../useCloudHosts'
import { useMessengerActions, useMessengerMeta, useMessengerUI } from '../useMessenger'
import { usePrivateTranscriptDerived } from './usePrivateTranscriptDerived'

const noopSub = () => () => {}

/**
 * Subscribes only to employee title changes (`id -> title`), returning the exact
 * prior object reference via `retainEqual` whenever non-title employee fields
 * (`lastReply`, `model`, `effort`, `workspaceError`, etc.) mutate.
 */
export function useEmployeeTitlesRecord(propStore?: Store): Record<string, string> {
  const cacheRef = useRef<Record<string, string>>({})
  const getSnapshot = useCallback(() => {
    if (propStore) {
      const next = Object.fromEntries(propStore.sessions.map((card) => [card.id, card.title]))
      cacheRef.current = retainEqual(cacheRef.current, next)
      return cacheRef.current
    }
    const next: Record<string, string> = {}
    for (const [id, card] of appStore.getEmployeesMap()) {
      next[id] = card.title
    }
    cacheRef.current = retainEqual(cacheRef.current, next)
    return cacheRef.current
  }, [propStore])

  return useSyncExternalStore(
    propStore ? noopSub : appStore.subscribeEmployeesMap,
    getSnapshot,
    getSnapshot,
  )
}

export function usePrivateSessionLifecycle({
  employee,
  liveSession,
  propStore,
  view,
  messageMode,
  inMessageView,
  viewedSessionRef,
  lastOpenedRef,
  act,
  refresh,
  onClose,
}: {
  employee: StoredSession
  liveSession?: Session
  propStore?: Store
  view: ViewState
  messageMode: boolean
  inMessageView: boolean
  viewedSessionRef: MutableRefObject<string | null>
  lastOpenedRef: MutableRefObject<Map<string, { sessionId: string; mode: 'messages' | 'conversation' }>>
  act: (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
  refresh: (full?: boolean, detail?: boolean, live?: boolean) => Promise<void>
  onClose: () => void
}) {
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
  const [menu, setMenu] = useState<'engine' | 'model' | 'perm' | 'effort' | null>(null)

  const currentEmployee = useRef<string | null>(employee.id)
  const transcript = useRef<HTMLDivElement>(null)
  const { visible: surfaceVisible, activationEpoch: surfaceActivationEpoch } = useMessageSurfaceState(transcript)
  const [jumpRetryTick, setJumpRetryTick] = useState(0)
  const surfaceVisibleRef = useRef(surfaceVisible)
  surfaceVisibleRef.current = surfaceVisible

  const activeJumpHighlightRef = useRef<{ target: NonNullable<typeof messengerUI.jump>; cancel: () => void } | null>(
    null,
  )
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
      const scopedRoot = resolveScopedRoot(transcript.current)
      const scopedPortal = resolveScopedPortalContainer(transcript.current ?? scopedRoot)
      const queryScoped = <T extends Element>(sel: string): T | null =>
        scopedRoot?.querySelector<T>(sel) ??
        (scopedPortal && !scopedRoot?.contains(scopedPortal)
          ? scopedPortal.querySelector<T>(sel)
          : null)
      const openPicker =
        typeof document !== 'undefined'
          ? (queryScoped<HTMLElement>(`.picker[data-control="${menu}"] .ctl.open`)?.closest<HTMLElement>('.picker') ??
            queryScoped<HTMLElement>('.picker .ctl.open')?.closest<HTMLElement>('.picker') ??
            null)
          : null
      const anchorNode = openPicker ?? transcript.current
      if (!isSurfaceNodeActive(anchorNode)) return
      if (!isEmbeddedKeyInScope(event, scopedRoot, scopedPortal, true)) return
      const hostModal = anchorNode?.closest<HTMLElement>('[aria-modal="true"]') ?? null
      if (hasVisibleModalDialog(hostModal, anchorNode) || hasVisibleFloatingMenu(anchorNode)) return
      if (
        queryScoped(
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
    viewedSessionRef.current = messageMode ? null : (liveActiveRef.current?.id ?? null)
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

      if (forceReconnect) lastOpenedRef.current.delete(card.id)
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
    if (!alreadyWarm) void openCard(employee)
  }, [employee.id, employee.workspaceError, view.kind, messageMode])

  const privateIncoming = privateMessages.latestIncoming
  const privateUnreadId =
    privateIncoming && privateIncoming.sequence > privateMessages.readSequence ? privateIncoming.messageId : undefined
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
    () => (messageMode ? privateMessages.items.filter(isDirectItemVisible) : (active.items ?? [])),
    [messageMode, privateMessages.items, active.items],
  )

  useEffect(() => {
    if (messageMode && active.currentTask?.directMessageId) privateMessages.refresh()
  }, [messageMode, employee.id, active.currentTask?.directMessageId, privateMessages.refresh])

  useLayoutEffect(() => {
    const id = messageMode ? readingKey : (active.cardId ?? active.id)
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
    void messageViewport.current
      ?.scrollToMessage(target.id, { block: 'center', signal: cancellation.signal })
      .then((node) => {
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
    return () => cancellation.abort()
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
  const clearReturnToMessage = useCallback(() => setReturnToMessage(undefined), [])
  const jumpingToReading = Boolean(jumpScope && messengerUI.jump?.conversation === jumpScope)
  const authorNames = useEmployeeTitlesRecord(propStore)

  const derived = usePrivateTranscriptDerived({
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
    privateReady: privateMessages.ready,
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
  })

  return {
    messengerActions,
    messengerMeta,
    messengerUI,
    active,
    liveActive,
    setActiveId,
    deletingEmployee,
    setDeletingEmployee,
    opening,
    openError,
    openCard,
    returnToMessage,
    clearReturnToMessage,
    messageSettings,
    setMessageSettings,
    messageProfile,
    setMessageProfile,
    livePeekOpen,
    setLivePeekOpen,
    toggleLivePeek,
    openLivePeek,
    clearingPrivate,
    setClearingPrivate,
    migratingEmployee,
    setMigratingEmployee,
    messageSearch,
    setMessageSearch,
    hostInfo,
    awayFromLatest,
    setAwayFromLatest,
    unseenBelow,
    setUnseenBelow,
    menu,
    setMenu,
    transcript,
    surfaceVisible,
    messageViewport,
    transcriptScroll,
    composerHandleRef,
    readingKey,
    privateMessages,
    privateIncoming,
    unreadEntry,
    privatePositioned,
    interruptPrivateEntry,
    editingEmployee,
    setEditingEmployee,
    scrollToLatestSmooth,
    revealMessage,
    openWorkspace,
    chooseReply,
    attachImage,
    authorNames,
    jumpingToReading,
    ...derived,
  }
}
