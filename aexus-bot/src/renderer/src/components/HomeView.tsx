import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ChannelView } from '../../../shared/channels'
import { isBotChannel, type ChatGroupView } from '../../../shared/chat-groups'
import type { PluginDescriptor } from '../../../shared/plugins'
import { PRESENTATION_VIEWS, presentationForView } from '../../../shared/preferences'
import type { StoredSession } from '../../../shared/types'
import type { ViewState } from '../../../shared/view'
import { api } from '../api'
import { emitAmbientFeedback } from '../chat/ambientFeedback'
import { motionAllowed, playViewReveal } from '../chat/surfaceMotion'
import { translate as uiText, useI18n } from '../i18n'
import { useDialogFocus } from '../office/useDialogFocus'
import { onPluginFlush } from '../plugins'
import { retainEqual } from '../snapshot'
import { useEmployeesMap, useLastEmployeeTemplate, usePreferencesSlice } from '../state/appStore'
import { resolveScopedRoot, useHostRuntime } from '../runtime/hostContext'
import { useSessionSummaries } from '../state/sessionStore'
import { clientModSymbol } from '../utils/clientPlatform'
import { HomeOverlays } from './home/HomeOverlays'
import { HomeWorkspaceRail } from './home/HomeWorkspaceRail'
import { MODAL_EXIT_MS, useHomeNavigationHistory, type HomeAction } from './home/useHomeNavigationHistory'
import { useBeforeUnloadGuard } from './useBeforeUnloadGuard'

export const HomeView = memo(
  function HomeView({
    groupUnread = 0,
    groups = [],
    channels = [],
    view,
    act,
    children,
    underHeader,
  }: {
    groupUnread?: number
    children?: ReactNode
    underHeader?: ReactNode
    groups?: ChatGroupView[]
    channels?: ChannelView[]
    view: ViewState
    act: HomeAction
  }) {
    const { language } = useI18n()
    const host = useHostRuntime()
    const preferences = usePreferencesSlice()
    const liveSessions = useSessionSummaries()
    const employeesById = useEmployeesMap()
    const lastEmployeeTemplate = useLastEmployeeTemplate()

    const isDarkTheme = useMemo(() => {
      if (host.themeSource === 'host' && host.hostTheme) return host.hostTheme === 'dark'
      if (preferences.shellTheme === 'dark') return true
      if (preferences.shellTheme === 'light') return false
      return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
        : false
    }, [host.themeSource, host.hostTheme, preferences.shellTheme])

    const workingCount = useMemo(
      () => liveSessions.filter((s) => s.busy || Boolean(s.approvals?.length)).length,
      [liveSessions],
    )
    useEffect(() => {
      host.callbacks.onBadgeChange?.({ unread: groupUnread, working: workingCount })
    }, [host.callbacks, groupUnread, workingCount])

    const channelUnread = useMemo(
      () =>
        channels.reduce((sum, ch) => sum + Math.max(0, Number(ch.unreadCount) || 0), 0) +
        groups.filter((g) => isBotChannel(g) && g.unread).length,
      [channels, groups],
    )
    const [spotlightOpen, setSpotlightOpen] = useState(false)
    const [spotlightClosing, setSpotlightClosing] = useState(false)
    const [shortcutsOpen, setShortcutsOpen] = useState(false)
    const [shortcutsClosing, setShortcutsClosing] = useState(false)
    const [focusMode, setFocusMode] = useState(false)
    const spotlightExitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    const shortcutsExitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    const homeRef = useRef<HTMLDivElement>(null)
    const layoutRef = useRef<HTMLDivElement>(null)
    const viewRevealVeilRef = useRef<HTMLDivElement>(null)
    const activeMode = presentationForView(view)
    const prevActiveModeRef = useRef(activeMode)
    const viewRevealAnimRef = useRef<Animation | undefined>(undefined)
    const modKey = clientModSymbol()

    useEffect(
      () => () => {
        clearTimeout(spotlightExitTimerRef.current)
        clearTimeout(shortcutsExitTimerRef.current)
      },
      [],
    )

    const openSpotlight = useCallback(() => {
      clearTimeout(spotlightExitTimerRef.current)
      clearTimeout(shortcutsExitTimerRef.current)
      window.dispatchEvent(new CustomEvent('shell:overlay-open'))
      setShortcutsOpen(false)
      setShortcutsClosing(false)
      setSpotlightClosing(false)
      setSpotlightOpen(true)
    }, [])

    const closeSpotlight = useCallback((immediate = false) => {
      clearTimeout(spotlightExitTimerRef.current)
      if (immediate || !motionAllowed()) {
        setSpotlightClosing(false)
        setSpotlightOpen(false)
        return
      }
      setSpotlightClosing(true)
      spotlightExitTimerRef.current = setTimeout(() => {
        spotlightExitTimerRef.current = undefined
        setSpotlightClosing(false)
        setSpotlightOpen(false)
      }, MODAL_EXIT_MS)
    }, [])

    const openShortcuts = useCallback(() => {
      clearTimeout(shortcutsExitTimerRef.current)
      clearTimeout(spotlightExitTimerRef.current)
      window.dispatchEvent(new CustomEvent('shell:overlay-open'))
      setSpotlightClosing(false)
      setSpotlightOpen(false)
      setShortcutsClosing(false)
      setShortcutsOpen(true)
    }, [])

    const closeShortcuts = useCallback((immediate = false) => {
      clearTimeout(shortcutsExitTimerRef.current)
      if (immediate || !motionAllowed()) {
        setShortcutsClosing(false)
        setShortcutsOpen(false)
        return
      }
      setShortcutsClosing(true)
      shortcutsExitTimerRef.current = setTimeout(() => {
        shortcutsExitTimerRef.current = undefined
        setShortcutsClosing(false)
        setShortcutsOpen(false)
      }, MODAL_EXIT_MS)
    }, [])

    const toggleFocusMode = useCallback(() => {
      setFocusMode((prev) => {
        const next = !prev
        emitAmbientFeedback(
          next
            ? {
                icon: 'screen-full',
                tone: 'accent',
                label: uiText('Focus mode on'),
                action: {
                  label: uiText('Exit'),
                  onClick: () => setFocusMode(false),
                },
              }
            : {
                icon: 'screen-normal',
                tone: 'info',
                label: uiText('Focus mode off'),
              },
        )
        return next
      })
    }, [])

    useLayoutEffect(() => {
      if (prevActiveModeRef.current === activeMode) return
      prevActiveModeRef.current = activeMode
      viewRevealAnimRef.current?.cancel()
      viewRevealAnimRef.current = undefined

      const veil = viewRevealVeilRef.current
      if (veil && veil.isConnected) {
        viewRevealAnimRef.current = playViewReveal(veil)
      }
      return () => {
        viewRevealAnimRef.current?.cancel()
        viewRevealAnimRef.current = undefined
      }
    }, [activeMode])

    const {
      inSettingsRef,
      navSnapshotRef,
      subscribeNavState,
      getNavSnapshot,
      closeSettingsCleanly,
      navigateBack,
      navigateForward,
    } = useHomeNavigationHistory({
      view,
      activeMode,
      act,
      employeesById,
      groups,
      channels,
      language,
      rootRef: homeRef,
      spotlightOpen,
      spotlightClosing,
      shortcutsOpen,
      shortcutsClosing,
      openSpotlight,
      closeSpotlight,
      openShortcuts,
      closeShortcuts,
      toggleFocusMode,
    })

    const creationAttempt = useRef({ panel: '', signature: '', id: crypto.randomUUID() })
    const formIdentity = `${view.kind}:${view.employee ?? ''}`
    if (creationAttempt.current.panel !== formIdentity) {
      creationAttempt.current = { panel: formIdentity, signature: '', id: crypto.randomUUID() }
    }

    const panel: { kind: 'employee'; card?: StoredSession } | null =
      view.kind === 'employee'
        ? { kind: 'employee' as const, card: view.employee ? employeesById.get(view.employee) : undefined }
        : null
    const editablePanel = !!panel && !panel.card
    const formExit = useRef({ dirty: false, saving: false, done: false })
    const panelActive = useRef(editablePanel)
    panelActive.current = editablePanel
    const [discardForm, setDiscardForm] = useState(false)

    useBeforeUnloadGuard(
      () => panelActive.current && !formExit.current.done && (formExit.current.dirty || formExit.current.saving),
    )
    useEffect(() => {
      if (!editablePanel) {
        formExit.current = { dirty: false, saving: false, done: false }
        setDiscardForm(false)
      }
    }, [editablePanel])
    useEffect(
      () =>
        onPluginFlush(async () => {
          if (!panelActive.current || formExit.current.done) return
          if (formExit.current.saving) throw Error('Wait for this form to finish saving.')
          if (formExit.current.dirty) {
            setDiscardForm(true)
            throw Error('Save or discard this form before leaving.')
          }
        }),
      [],
    )

    const initializing =
      view.kind === 'initialization' && view.employee ? employeesById.get(view.employee) : undefined
    const cloning = view.kind === 'clone' && view.employee ? employeesById.get(view.employee) : undefined
    const pluginId = view.pluginId ?? null

    const [plugins, setPlugins] = useState<PluginDescriptor[]>([])
    useEffect(() => {
      const load = () =>
        void api
          .call<PluginDescriptor[]>('plugin.list')
          .then((value) => setPlugins((previous) => retainEqual(previous, value)))
          .catch(() => {})
      load()
      return api.onEvent((e) => {
        if (e.channel === 'store:changed') load()
      })
    }, [])

    const [checkingHosts, setCheckingHosts] = useState(false)
    const checkingHostsRef = useRef(false)
    const refreshHosts = useCallback(async () => {
      if (checkingHostsRef.current) return
      checkingHostsRef.current = true
      setCheckingHosts(true)
      try {
        const hosts = await api.call<Array<{ id: string }>>('host.list')
        await Promise.all(hosts.map((host) => api.call('host.check', { id: host.id }).catch(() => {})))
      } finally {
        checkingHostsRef.current = false
        setCheckingHosts(false)
      }
    }, [])

    const queryScoped = useCallback(
      <T extends Element>(selector: string): T | null => {
        const scope =
          host.rootElement ??
          (typeof document !== 'undefined'
            ? resolveScopedRoot(homeRef.current ?? layoutRef.current)
            : null)
        return scope?.querySelector<T>(selector) ?? null
      },
      [host.rootElement],
    )
    const handleRefreshHosts = useCallback(() => void refreshHosts(), [refreshHosts])
    const handlePluginOpen = useCallback((id: string) => void act('plugin.open', { id }), [act])
    const handleOpenSettings = useCallback(() => {
      if (inSettingsRef.current || queryScoped('.view-preferences-panel')) {
        closeSettingsCleanly()
      } else {
        void act('view.open', { kind: 'settings' })
      }
    }, [act, closeSettingsCleanly, inSettingsRef, queryScoped])
    const handleOpenLibrary = useCallback(() => {
      const settingsPanel = queryScoped<HTMLElement>('.view-preferences-panel')
      const alreadyInLibrary =
        (inSettingsRef.current || Boolean(settingsPanel)) &&
        (settingsPanel?.dataset.settingsMode === 'library' || view.settings === 'library')
      if (alreadyInLibrary) {
        closeSettingsCleanly()
      } else {
        void act('view.open', { kind: 'settings', settings: 'library' })
      }
    }, [act, closeSettingsCleanly, inSettingsRef, queryScoped, view.settings])
    const handleToggleTheme = useCallback(() => {
      const nextShell = isDarkTheme ? 'light' : 'dark'
      const nextTheme = nextShell === 'dark' ? 'black' : 'white'
      void act('settings.set', {
        shellTheme: nextShell,
        theme: nextTheme,
        viewAppearance: Object.fromEntries(PRESENTATION_VIEWS.map((v) => [v, { theme: nextTheme }])),
      })
    }, [act, isDarkTheme])
    const handleOpenShortcuts = useCallback(() => openShortcuts(), [openShortcuts])
    const handleCloseSpotlight = useCallback(() => closeSpotlight(), [closeSpotlight])
    const handleCloseShortcuts = useCallback(() => closeShortcuts(), [closeShortcuts])
    const handleToggleSpotlight = useCallback(() => {
      if (spotlightOpen && !spotlightClosing) closeSpotlight()
      else openSpotlight()
    }, [spotlightOpen, spotlightClosing, closeSpotlight, openSpotlight])
    const handleCloseCreatePanel = useCallback(() => void act('view.close'), [act])

    const returnLabel =
      view.returnTo?.kind === 'chats'
        ? 'Back to Chats'
        : view.returnTo?.kind === 'news'
          ? 'Back to Channels'
          : 'Back to Bots'

    useDialogFocus('.office-panel', !!panel || !!cloning)

    const lastEmployee = useMemo<StoredSession | undefined>(() => {
      if (lastEmployeeTemplate) return lastEmployeeTemplate
      let latest: StoredSession | undefined
      for (const card of employeesById.values()) {
        if (!latest || card.createdAt > latest.createdAt) latest = card
      }
      return latest
    }, [lastEmployeeTemplate, employeesById])

    const messageSurface =
      activeMode === 'news'
        ? 'channel'
        : activeMode === 'messages'
          ? view.chatId
            ? 'group'
            : view.employee
              ? 'private'
              : undefined
          : undefined

    return (
      <div
        ref={homeRef}
        className="home office-home"
        data-focus-mode={focusMode ? 'true' : undefined}
        data-message-surface={messageSurface}
      >
        <HomeWorkspaceRail
          view={view}
          act={act}
          groupUnread={groupUnread}
          channelUnread={channelUnread}
          plugins={plugins}
          pluginId={pluginId}
          checkingHosts={checkingHosts}
          focusMode={focusMode}
          modKey={modKey}
          spotlightOpen={spotlightOpen}
          isDarkTheme={isDarkTheme}
          subscribeNavState={subscribeNavState}
          getNavSnapshot={getNavSnapshot}
          onBack={navigateBack}
          onForward={navigateForward}
          onRefreshHosts={handleRefreshHosts}
          onPluginOpen={handlePluginOpen}
          onOpenSettings={handleOpenSettings}
          onOpenLibrary={handleOpenLibrary}
          onToggleTheme={handleToggleTheme}
          onOpenShortcuts={handleOpenShortcuts}
          onToggleFocusMode={toggleFocusMode}
          onToggleSpotlight={handleToggleSpotlight}
        />
        {underHeader}
        <div ref={layoutRef} className="office-layout" data-active-view={activeMode}>
          <div
            ref={viewRevealVeilRef}
            className="office-view-reveal-veil"
            data-view-reveal-veil="true"
            aria-hidden="true"
          />
          {children}
        </div>
        <HomeOverlays
          preferences={preferences}
          view={view}
          act={act}
          groups={groups}
          channels={channels}
          focusMode={focusMode}
          spotlightOpen={spotlightOpen}
          spotlightClosing={spotlightClosing}
          shortcutsOpen={shortcutsOpen}
          shortcutsClosing={shortcutsClosing}
          canBack={navSnapshotRef.current.canBack}
          canForward={navSnapshotRef.current.canForward}
          returnLabel={returnLabel}
          initializing={initializing}
          cloning={cloning}
          panel={panel}
          lastEmployee={lastEmployee}
          discardForm={discardForm}
          formExitRef={formExit}
          creationAttemptRef={creationAttempt}
          onBack={navigateBack}
          onForward={navigateForward}
          onToggleFocusMode={toggleFocusMode}
          onOpenShortcuts={handleOpenShortcuts}
          onCloseShortcuts={handleCloseShortcuts}
          onCloseSpotlight={handleCloseSpotlight}
          onRefreshHosts={handleRefreshHosts}
          onSetDiscardForm={setDiscardForm}
          onCloseCreatePanel={handleCloseCreatePanel}
        />
      </div>
    )
  },
  (prev, next) =>
    prev.groupUnread === next.groupUnread &&
    prev.groups === next.groups &&
    prev.channels === next.channels &&
    prev.view === next.view &&
    prev.act === next.act &&
    prev.children === next.children &&
    prev.underHeader === next.underHeader,
)
