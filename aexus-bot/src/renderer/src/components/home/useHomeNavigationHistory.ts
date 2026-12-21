import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { ChannelView } from '../../../../shared/channels'
import type { ChatGroupView } from '../../../../shared/chat-groups'
import { hubEntityKey, hubEntitySummaryLabel, type HubEntityRef } from '../../../../shared/hub-entity'
import type { StoredSession } from '../../../../shared/types'
import type { ViewState } from '../../../../shared/view'
import { emitAmbientFeedback } from '../../chat/ambientFeedback'
import { translate as uiText } from '../../i18n'
import { HUB_HISTORY_RECORD_EVENT } from '../../navigation/hubActivityStore'
import { openHubEntity } from '../../navigation/hubRouter'
import { isImeComposing } from '../../utils/clientPlatform'
import { hasVisibleModalDialog } from '../../chat/useMessageSurfaceVisible'
import { resolveScopedRoot, useHostRuntime } from '../../runtime/hostContext'

export type HomeAction = (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>

export type NavTarget =
  | { kind: 'chats'; chatsSubpage?: ViewState['chatsSubpage']; chatId?: string }
  | { kind: 'library'; librarySection?: ViewState['librarySection']; libraryHostId?: string }
  | { kind: 'messages'; employee?: string; chatId?: string }
  | { kind: 'news'; channelId?: string; sourceId?: string; chatId?: string }
  | { kind: 'hub'; ref: HubEntityRef; crossJump?: boolean }

export type NavSnapshot = {
  canBack: boolean
  canForward: boolean
  backLabel?: string
  forwardLabel?: string
  returnPrompt?: boolean
}

export const MAX_NAV_HISTORY = 30
export const MODAL_EXIT_MS = 135

export function extractNavTarget(view: ViewState): NavTarget | null {
  if (view.kind === 'chats') return { kind: 'chats', chatsSubpage: view.chatsSubpage, chatId: view.chatId }
  if (view.kind === 'library') {
    return {
      kind: 'library',
      librarySection: view.librarySection ?? 'files',
      ...(view.libraryHostId ? { libraryHostId: view.libraryHostId } : {}),
    }
  }
  if (view.kind === 'messages') {
    return {
      kind: 'messages',
      employee: view.employee,
      chatId: view.chatId,
    }
  }
  if (view.kind === 'news') {
    return {
      kind: 'news',
      channelId: view.channelId,
      sourceId: view.sourceId,
      chatId: view.chatId,
    }
  }
  return null
}

export function navTargetKey(target: NavTarget): string {
  if (target.kind === 'chats') return 'chats:' + target.chatsSubpage + ':' + (target.chatId ?? '')
  if (target.kind === 'hub') return `hub:${hubEntityKey(target.ref)}`
  if (target.kind === 'library') {
    return `library:${target.librarySection ?? 'files'}:${target.libraryHostId ?? ''}`
  }
  if (target.kind === 'news') {
    if (target.chatId) return `news:bot:${target.chatId}`
    return target.channelId ? `news:chn:${target.channelId}:${target.sourceId ?? ''}` : 'news:root'
  }
  if (target.employee) return `messages:emp:${target.employee}`
  if (target.chatId) return `messages:grp:${target.chatId}`
  return 'messages:root'
}

export function navTargetDomain(target: NavTarget): 'chats' | 'library' | 'messages' | 'news' {
  if (target.kind === 'hub') {
    if (target.ref.kind === 'library') return 'library'
    if (target.ref.channelId || target.ref.conversation.startsWith('channel:')) return 'news'
    return 'messages'
  }
  return target.kind
}

export function sameChatLocation(
  msgTarget: Extract<NavTarget, { kind: 'messages' }>,
  ref: HubEntityRef,
): boolean {
  if (ref.kind !== 'chat') return false
  if (msgTarget.employee) return ref.conversation === `employee:${msgTarget.employee}`
  if (msgTarget.chatId) return ref.conversation === `group:${msgTarget.chatId}`
  return !ref.conversation
}

export function sameNewsLocation(
  newsTarget: Extract<NavTarget, { kind: 'news' }>,
  ref: HubEntityRef,
): boolean {
  if (ref.kind !== 'chat') return false
  if (newsTarget.chatId) {
    return ref.conversation === `group:${newsTarget.chatId}`
  }
  if (newsTarget.channelId) {
    if (ref.conversation !== `channel:${newsTarget.channelId}`) return false
    return !newsTarget.sourceId || !ref.sourceId || newsTarget.sourceId === ref.sourceId
  }
  return false
}

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(
    target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable ||
      target.closest('.xterm'),
  )
}

function hasScopedModalDialog(
  scopeRoot: HTMLElement | null,
  portalRoot: HTMLElement | null,
  embedded: boolean,
  exclude?: Element | null,
): boolean {
  if (!embedded || typeof document === 'undefined' || !scopeRoot || scopeRoot === document.documentElement) {
    return hasVisibleModalDialog(exclude)
  }
  const containers: HTMLElement[] = [scopeRoot]
  if (portalRoot && portalRoot !== document.body && !scopeRoot.contains(portalRoot)) {
    containers.push(portalRoot)
  }
  for (const container of containers) {
    for (const el of container.querySelectorAll<HTMLElement>('[aria-modal="true"]')) {
      if (!el.isConnected) continue
      if (exclude && (el === exclude || exclude.contains(el))) continue
      if (el.closest('[hidden], [inert], [data-view-frozen="true"], [aria-hidden="true"]')) continue
      let hiddenByCss = false
      for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
        const style = getComputedStyle(cur)
        if (style.display === 'none' || style.visibility === 'hidden') {
          hiddenByCss = true
          break
        }
      }
      if (!hiddenByCss) return true
    }
  }
  return false
}

export function useHomeNavigationHistory({
  view,
  activeMode,
  act,
  employeesById,
  groups,
  channels,
  language,
  rootRef,
  spotlightOpen,
  spotlightClosing,
  shortcutsOpen,
  shortcutsClosing,
  openSpotlight,
  closeSpotlight,
  openShortcuts,
  closeShortcuts,
  toggleFocusMode,
}: {
  view: ViewState
  activeMode: string
  act: HomeAction
  employeesById: ReadonlyMap<string, StoredSession>
  groups: ChatGroupView[]
  channels: ChannelView[]
  language: string
  rootRef?: RefObject<HTMLElement | null>
  spotlightOpen: boolean
  spotlightClosing: boolean
  shortcutsOpen: boolean
  shortcutsClosing: boolean
  openSpotlight: () => void
  closeSpotlight: (immediate?: boolean) => void
  openShortcuts: () => void
  closeShortcuts: (immediate?: boolean) => void
  toggleFocusMode: () => void
}) {
  const host = useHostRuntime()
  const getScopeRoot = useCallback((): HTMLElement | null => {
    if (host.rootElement) return host.rootElement
    if (typeof document === 'undefined') return null
    const scoped = resolveScopedRoot(rootRef?.current ?? null)
    if (scoped !== document.documentElement) return scoped
    return host.mode === 'embedded' && rootRef?.current ? rootRef.current : scoped
  }, [host.mode, host.rootElement, rootRef])

  const navHistoryRef = useRef<{
    entries: NavTarget[]
    index: number
    navigating: boolean
    navigatingUntil: number
  }>({
    entries: [],
    index: -1,
    navigating: false,
    navigatingUntil: 0,
  })

  const inSettings = view.kind === 'settings'
  const inSettingsRef = useRef(inSettings)
  inSettingsRef.current = inSettings
  const settingsModeRef = useRef<'appearance' | 'schedules' | 'library'>(
    view.settings === 'library' ? 'library' : view.settings === 'schedules' ? 'schedules' : 'appearance',
  )
  const inLibraryView = view.kind === 'library'
  const inLibraryViewRef = useRef(inLibraryView)
  inLibraryViewRef.current = inLibraryView
  const libraryNavRef = useRef({ canBack: false, canForward: false })
  const lastNavWasLibraryRef = useRef(false)
  const navSnapshotRef = useRef<NavSnapshot>({ canBack: false, canForward: false })
  const navListenersRef = useRef(new Set<() => void>())
  const describeNavTargetRef = useRef<(target: NavTarget) => string>(() => '')

  const subscribeNavState = useCallback((listener: () => void) => {
    navListenersRef.current.add(listener)
    return () => {
      navListenersRef.current.delete(listener)
    }
  }, [])

  const getNavSnapshot = useCallback(() => navSnapshotRef.current, [])

  const syncNavState = useCallback(() => {
    const { entries, index } = navHistoryRef.current
    const settingsPanel = getScopeRoot()?.querySelector<HTMLElement>('.view-preferences-panel') ?? null
    const settingsOpen = inSettingsRef.current || Boolean(settingsPanel)
    const inSettingsLibrary =
      settingsOpen &&
      (settingsPanel?.dataset.settingsMode === 'library' || settingsModeRef.current === 'library')
    const inLibrary = inSettingsLibrary || (!settingsOpen && inLibraryViewRef.current)
    const canBack = index > 0 || (inLibrary && libraryNavRef.current.canBack) || settingsOpen
    const canForward = settingsOpen
      ? inSettingsLibrary && libraryNavRef.current.canForward
      : (index >= 0 && index < entries.length - 1) || (inLibrary && libraryNavRef.current.canForward)
    const prevEntry = index > 0 ? entries[index - 1] : undefined
    const nextEntry = index >= 0 && index < entries.length - 1 ? entries[index + 1] : undefined
    const currEntry = index >= 0 ? entries[index] : undefined
    const backLabel = settingsOpen
      ? inSettingsLibrary && libraryNavRef.current.canBack
        ? uiText('Library')
        : currEntry
          ? describeNavTargetRef.current(currEntry)
          : undefined
      : prevEntry
        ? describeNavTargetRef.current(prevEntry)
        : undefined
    const forwardLabel = nextEntry ? describeNavTargetRef.current(nextEntry) : undefined
    const returnPrompt = Boolean(
      !inLibrary &&
        !settingsOpen &&
        currEntry?.kind === 'hub' &&
        currEntry.crossJump &&
        prevEntry &&
        navTargetKey(currEntry) !== navTargetKey(prevEntry),
    )
    const prev = navSnapshotRef.current
    if (
      prev.canBack === canBack &&
      prev.canForward === canForward &&
      prev.backLabel === backLabel &&
      prev.forwardLabel === forwardLabel &&
      prev.returnPrompt === returnPrompt
    ) {
      return
    }
    navSnapshotRef.current = { canBack, canForward, backLabel, forwardLabel, returnPrompt }
    for (const listener of navListenersRef.current) listener()
  }, [getScopeRoot])

  useEffect(() => {
    const onLibraryNavState = (event: Event) => {
      const detail = (event as CustomEvent<{ canBack?: boolean; canForward?: boolean }>).detail
      libraryNavRef.current = {
        canBack: Boolean(detail?.canBack),
        canForward: Boolean(detail?.canForward),
      }
      syncNavState()
    }
    const onSettingsModeChange = (event: Event) => {
      const detail = (event as CustomEvent<'appearance' | 'schedules' | 'library'>).detail
      if (detail === 'appearance' || detail === 'schedules' || detail === 'library') {
        settingsModeRef.current = detail
      }
      syncNavState()
    }
    window.addEventListener('library:nav-state', onLibraryNavState)
    window.addEventListener('settings:mode-change', onSettingsModeChange)
    return () => {
      window.removeEventListener('library:nav-state', onLibraryNavState)
      window.removeEventListener('settings:mode-change', onSettingsModeChange)
    }
  }, [syncNavState])

  useEffect(() => {
    syncNavState()
  }, [activeMode, inSettings, inLibraryView, syncNavState])

  useEffect(() => {
    const onHubRecord = (event: Event) => {
      const raw = (event as CustomEvent<HubEntityRef & { __crossJump?: boolean }>).detail
      if (!raw || typeof raw !== 'object') return
      const crossJump = Boolean(raw.__crossJump)
      const ref: HubEntityRef = raw.__crossJump ? (({ __crossJump: _, ...rest }) => rest as HubEntityRef)(raw) : raw
      const target: NavTarget = { kind: 'hub', ref, ...(crossJump ? { crossJump: true } : {}) }
      const key = navTargetKey(target)
      const state = navHistoryRef.current
      const inSettlingWindow = state.navigating || performance.now() < state.navigatingUntil
      if (inSettlingWindow) {
        const expected = state.entries[state.index]
        if (expected && navTargetKey(expected) === key) {
          state.navigating = false
          syncNavState()
          return
        }
        if (expected && navTargetDomain(expected) === navTargetDomain(target)) {
          state.navigating = false
          if (expected.kind !== 'hub') {
            state.entries[state.index] = target
          }
          syncNavState()
          return
        }
      }
      state.navigating = false
      state.navigatingUntil = 0
      const current = state.entries[state.index]
      if (current && navTargetKey(current) === key) {
        state.entries[state.index] =
          current.kind === 'hub' && current.crossJump && !crossJump ? { ...target, crossJump: true } : target
        syncNavState()
        return
      }
      if (
        !crossJump &&
        current?.kind === 'hub' &&
        current.ref.kind === 'chat' &&
        ref.kind === 'chat' &&
        current.ref.conversation === ref.conversation &&
        !ref.messageId
      ) {
        if (ref.title && !current.ref.title) {
          state.entries[state.index] = { ...current, ref: { ...current.ref, title: ref.title } }
        }
        syncNavState()
        return
      }
      lastNavWasLibraryRef.current = false
      const sameCoarseDomain =
        current &&
        ((current.kind === 'news' && sameNewsLocation(current, ref)) ||
          (current.kind === 'messages' && sameChatLocation(current, ref)))
      if (sameCoarseDomain) {
        state.entries[state.index] = target
        syncNavState()
        return
      }
      const nextEntries = state.entries.slice(0, state.index + 1)
      nextEntries.push(target)
      if (nextEntries.length > MAX_NAV_HISTORY) {
        nextEntries.splice(0, nextEntries.length - MAX_NAV_HISTORY)
      }
      state.entries = nextEntries
      state.index = nextEntries.length - 1
      syncNavState()
    }
    window.addEventListener(HUB_HISTORY_RECORD_EVENT, onHubRecord)
    return () => window.removeEventListener(HUB_HISTORY_RECORD_EVENT, onHubRecord)
  }, [syncNavState])

  useLayoutEffect(() => {
    const target = extractNavTarget(view)
    if (!target) return
    const key = navTargetKey(target)
    const state = navHistoryRef.current
    const inSettlingWindow = state.navigating || performance.now() < state.navigatingUntil
    if (inSettlingWindow) {
      const expected = state.entries[state.index]
      state.navigating = false
      if (expected && (navTargetKey(expected) === key || navTargetDomain(expected) === navTargetDomain(target))) {
        syncNavState()
        return
      }
    }
    state.navigatingUntil = 0
    const current = state.entries[state.index]
    if (current && navTargetKey(current) === key) {
      state.entries[state.index] = target
      syncNavState()
      return
    }
    if (
      current?.kind === 'hub' &&
      ((target.kind === 'news' && sameNewsLocation(target, current.ref)) ||
        (target.kind === 'messages' && sameChatLocation(target, current.ref)))
    ) {
      syncNavState()
      return
    }
    lastNavWasLibraryRef.current = false
    const nextEntries = state.entries.slice(0, state.index + 1)
    nextEntries.push(target)
    if (nextEntries.length > MAX_NAV_HISTORY) {
      nextEntries.splice(0, nextEntries.length - MAX_NAV_HISTORY)
    }
    state.entries = nextEntries
    state.index = nextEntries.length - 1
    syncNavState()
  }, [
    view.kind,
    view.librarySection,
    view.libraryHostId,
    view.employee,
    view.chatId,
    view.channelId,
    view.sourceId,
    syncNavState,
  ])

  const describeNavTarget = useCallback(
    (target: NavTarget): string => {
      if (target.kind === 'hub') {
        return hubEntitySummaryLabel(target.ref, language === 'zh-CN')
      }
      if (target.kind === 'library') {
        return uiText('Library')
      }
      if (target.kind === 'news') {
        if (target.chatId) {
          return groups.find((g) => g.id === target.chatId)?.name ?? uiText('Channels')
        }
        if (target.channelId) {
          return channels.find((c) => c.id === target.channelId)?.name ?? uiText('Channels')
        }
        return uiText('Channels')
      }
      if (target.kind === 'chats') return uiText('Chats')
      if (target.employee) {
        return employeesById.get(target.employee)?.title ?? uiText('Bots')
      }
      if (target.chatId) {
        return groups.find((g) => g.id === target.chatId)?.name ?? uiText('Bots')
      }
      return uiText('Bots')
    },
    [employeesById, groups, channels, language],
  )
  describeNavTargetRef.current = describeNavTarget
  useEffect(() => {
    syncNavState()
  }, [describeNavTarget, syncNavState])

  const closeSettingsCleanly = useCallback(() => {
    const backBtn =
      getScopeRoot()?.querySelector<HTMLButtonElement>('.view-preferences-panel .employee-back') ??
      null
    if (backBtn) backBtn.click()
    else void act('view.close')
  }, [act, getScopeRoot])

  const navigateHistory = useCallback(
    (delta: -1 | 1) => {
      const state = navHistoryRef.current
      const settingsPanel =
        getScopeRoot()?.querySelector<HTMLElement>('.view-preferences-panel') ?? null
      const settingsOpen = inSettingsRef.current || Boolean(settingsPanel)
      const inSettingsLibrary =
        settingsOpen &&
        (settingsPanel?.dataset.settingsMode === 'library' || settingsModeRef.current === 'library')
      const inLibrary = inSettingsLibrary || (!settingsOpen && inLibraryViewRef.current)
      if (inLibrary) {
        const allowLibraryStep =
          delta < 0
            ? libraryNavRef.current.canBack
            : libraryNavRef.current.canForward &&
              (inSettingsLibrary || state.index >= state.entries.length - 1 || lastNavWasLibraryRef.current)
        if (
          allowLibraryStep &&
          !window.dispatchEvent(new CustomEvent('shell:history-hotkey', { cancelable: true, detail: { delta } }))
        ) {
          lastNavWasLibraryRef.current = true
          return
        }
      }
      if (settingsOpen) {
        lastNavWasLibraryRef.current = false
        if (delta < 0) closeSettingsCleanly()
        return
      }
      lastNavWasLibraryRef.current = false
      const nextIndex = state.index + delta
      if (nextIndex < 0 || nextIndex >= state.entries.length) return
      const target = state.entries[nextIndex]
      if (!target) return
      state.index = nextIndex
      state.navigating = true
      state.navigatingUntil = performance.now() + 800
      syncNavState()

      if (target.kind === 'hub') {
        void openHubEntity(target.ref, { mode: 'jump', recordHistory: false })
      } else if (target.kind === 'chats') {
        void act('view.open', target)
      } else if (target.kind === 'library') {
        void act('view.open', {
          kind: 'settings',
          settings: 'library',
          librarySection: target.librarySection ?? 'files',
          ...(target.libraryHostId ? { libraryHostId: target.libraryHostId } : {}),
        })
      } else if (target.kind === 'news') {
        if (target.chatId) {
          void act('view.open', { kind: 'news', chatId: target.chatId })
        } else if (target.channelId) {
          void act('view.open', {
            kind: 'news',
            channelId: target.channelId,
            ...(target.sourceId ? { sourceId: target.sourceId } : {}),
          })
        } else {
          void act('view.select', { id: 'news' })
        }
      } else if (target.employee || target.chatId) {
        void act('view.open', {
          kind: 'messages',
          ...(target.employee ? { employee: target.employee } : {}),
          ...(target.chatId ? { chatId: target.chatId } : {}),
        })
      } else {
        void act('view.select', { id: 'messages' })
      }

      emitAmbientFeedback({
        icon: delta < 0 ? 'arrow-left' : 'arrow-right',
        tone: 'info',
        label: describeNavTarget(target),
        durationMs: 1500,
      })
    },
    [act, closeSettingsCleanly, describeNavTarget, getScopeRoot, syncNavState],
  )

  const navigateBack = useCallback(() => navigateHistory(-1), [navigateHistory])
  const navigateForward = useCallback(() => navigateHistory(1), [navigateHistory])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event)) return
      const embedded = host.mode === 'embedded'
      if (embedded && host.visible === false) return

      const scopeRoot = getScopeRoot()
      const portalRoot = host.portalContainer
      const targetNode = event.target instanceof Node ? event.target : null
      const activeNode = typeof document !== 'undefined' ? document.activeElement : null
      const inEmbeddedScope = (node: Node | null): boolean =>
        Boolean(
          node &&
            (typeof document === 'undefined' ||
              (node !== document.body && node !== document.documentElement)) &&
            ((scopeRoot &&
              (typeof document === 'undefined' || scopeRoot !== document.documentElement) &&
              scopeRoot.contains(node)) ||
              (portalRoot &&
                (typeof document === 'undefined' || portalRoot !== document.body) &&
                portalRoot.contains(node))),
        )
      const isRootBodyNode =
        typeof document !== 'undefined' &&
        (targetNode === document.body || targetNode === document.documentElement)
      const isActiveRootOrInScope =
        !activeNode ||
        (typeof document !== 'undefined' &&
          (activeNode === document.body || activeNode === document.documentElement)) ||
        inEmbeddedScope(activeNode)
      const scopeContainsTarget =
        !embedded ||
        inEmbeddedScope(targetNode) ||
        ((!targetNode || isRootBodyNode) && isActiveRootOrInScope)
      if (embedded && !scopeContainsTarget) return

      const mod = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      const querySettingsPanel = () =>
        scopeRoot?.querySelector<HTMLElement>('.view-preferences-panel') ?? null
      const hasModal = (exclude?: Element | null) =>
        hasScopedModalDialog(scopeRoot, portalRoot, embedded, exclude)

      if (host.shortcuts.captureCommandPalette && mod && !event.altKey && (key === 'k' || event.code === 'KeyK')) {
        if ((!spotlightOpen || spotlightClosing) && hasModal()) return
        event.preventDefault()
        event.stopPropagation()
        if (spotlightOpen && !spotlightClosing) closeSpotlight()
        else openSpotlight()
        return
      }

      if (
        host.shortcuts.captureCommandPalette &&
        mod &&
        event.shiftKey &&
        !event.altKey &&
        (event.key === '\\' || event.key === '|' || event.code === 'Backslash')
      ) {
        if (hasModal()) return
        event.preventDefault()
        event.stopPropagation()
        toggleFocusMode()
        return
      }

      if (host.shortcuts.captureSettings && mod && event.shiftKey && !event.altKey && key === 'l') {
        if (isEditableKeyboardTarget(event.target)) return
        const settingsPanel = querySettingsPanel()
        if (hasModal(settingsPanel)) return
        event.preventDefault()
        event.stopPropagation()
        const inSettingsLibrary =
          (settingsPanel || inSettingsRef.current) &&
          (settingsPanel?.dataset.settingsMode === 'library' || settingsModeRef.current === 'library')
        if (inSettingsLibrary) closeSettingsCleanly()
        else void act('view.open', { kind: 'settings', settings: 'library' })
        return
      }

      if (host.shortcuts.captureSettings && mod && !event.altKey && !event.shiftKey && event.key === ',') {
        const settingsPanel = querySettingsPanel()
        if (hasModal(settingsPanel)) return
        event.preventDefault()
        event.stopPropagation()
        if (settingsPanel || inSettingsRef.current) closeSettingsCleanly()
        else void act('view.open', { kind: 'settings' })
        return
      }

      if (
        host.shortcuts.captureHistory &&
        mod &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === '[' || event.key === ']')
      ) {
        const settingsPanel = querySettingsPanel()
        if (hasModal(settingsPanel)) return
        if (isEditableKeyboardTarget(event.target)) return
        const delta: -1 | 1 = event.key === '[' ? -1 : 1
        event.preventDefault()
        event.stopPropagation()
        navigateHistory(delta)
        return
      }

      if (
        host.shortcuts.captureHistory &&
        !mod &&
        event.altKey &&
        !event.shiftKey &&
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
      ) {
        const settingsPanel = querySettingsPanel()
        if (hasModal(settingsPanel)) return
        if (isEditableKeyboardTarget(event.target)) return
        const el = event.target instanceof HTMLElement ? event.target : null
        if (el?.closest('[data-sort-start], [aria-keyshortcuts*="Alt+Arrow"]')) return
        const delta: -1 | 1 = event.key === 'ArrowLeft' ? -1 : 1
        event.preventDefault()
        event.stopPropagation()
        navigateHistory(delta)
        return
      }

      if (
        (host.mode === 'standalone' || host.shortcuts.captureCommandPalette || scopeContainsTarget) &&
        mod &&
        !event.altKey &&
        !event.shiftKey &&
        event.key === '/'
      ) {
        if ((!shortcutsOpen || shortcutsClosing) && hasModal()) return
        event.preventDefault()
        event.stopPropagation()
        if (shortcutsOpen && !shortcutsClosing) closeShortcuts()
        else openShortcuts()
        return
      }

      if (
        (host.mode === 'standalone' || host.shortcuts.captureCommandPalette || scopeContainsTarget) &&
        !mod &&
        !event.altKey &&
        event.key === '?'
      ) {
        if (isEditableKeyboardTarget(event.target)) return
        if (hasModal()) return
        event.preventDefault()
        event.stopPropagation()
        openShortcuts()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    host.mode,
    host.visible,
    host.portalContainer,
    host.shortcuts.captureCommandPalette,
    host.shortcuts.captureSettings,
    host.shortcuts.captureHistory,
    getScopeRoot,
    spotlightOpen,
    spotlightClosing,
    shortcutsOpen,
    shortcutsClosing,
    activeMode,
    act,
    closeSettingsCleanly,
    toggleFocusMode,
    navigateHistory,
    openSpotlight,
    closeSpotlight,
    openShortcuts,
    closeShortcuts,
  ])

  return {
    inSettingsRef,
    navSnapshotRef,
    subscribeNavState,
    getNavSnapshot,
    closeSettingsCleanly,
    navigateBack,
    navigateForward,
  }
}
