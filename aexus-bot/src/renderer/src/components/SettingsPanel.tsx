import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_MESSAGE_WALLPAPER } from '../../../shared/message-wallpaper'
import {
  DEFAULT_EXTERNAL_LINK_COLOR,
  DEFAULT_IN_APP_LINK_COLOR,
  DEFAULT_PREFERENCES,
  mergePreferences,
  PRESENTATION_VIEWS,
  type Preferences,
  type PreferencesPatch,
  type PresentationView,
  type ShellTheme,
} from '../../../shared/preferences'
import type { CloudHost } from '../../../shared/remote'
import type { Store, StoredSession } from '../../../shared/types'
import type { ViewState } from '../../../shared/view'
import { api } from '../api'
import { translate as uiText, useI18n } from '../i18n'
import { CloudHostModal } from '../library/CloudHostModal'
import { activeDialog, isEmbeddedKeyInScope, useDialogFocus } from '../office/useDialogFocus'
import { onPluginFlush } from '../plugins'
import {
  resolveScopedPortalContainer,
  resolveScopedRoot,
  useHostRuntime,
} from '../runtime/hostContext'
import { useEmployeesMap, usePreferencesSlice } from '../state/appStore'
import '../styles/creation-forms.css'
import '../styles/settings-studio.css'
import '../styles/view-preferences.css'
import { LibraryAccessDialog } from './LibraryAccessDialog'
import {
  SettingsGeneralSections,
  type EmployeeDefaults,
  type SettingsSectionId,
} from './SettingsGeneralSections'
import {
  SettingsPanelHeader,
  useSettingsScrollSpy,
  type SettingsTabMode,
} from './settings/SettingsPanelHeader'
import { useBeforeUnloadGuard } from './useBeforeUnloadGuard'
import { usePreferencesAutosave } from './usePreferencesAutosave'

const LazySchedulesView = lazy(() =>
  import('./SettingsSchedulesView').then((m) => ({ default: m.SettingsSchedulesView })),
)
const LazyLibraryView = lazy(() => import('./LibraryView').then((m) => ({ default: m.LibraryView })))

const FALLBACK_SETTINGS_VIEW: ViewState = { kind: 'settings', revision: 0 }
const defaultSettingsAct = (cmd: string, args?: Record<string, unknown>) => api.call(cmd, args)

export function SettingsPanel({
  value: propValue,
  onSave,
  onClose,
  initialView: _initialView = 'messages',
  backLabel = 'Back to Bots',
  store: _deprecatedStore,
  view: propView,
  act: propAct,
}: {
  value?: Preferences
  onSave: (patch: PreferencesPatch) => Promise<unknown>
  onClose: () => void
  initialView?: PresentationView
  backLabel?: string
  /** @deprecated Unused internally; SettingsPanel reads granular `appStore` slices directly. */
  store?: Store
  view?: ViewState
  act?: (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
}) {
  const currentView = propView ?? FALLBACK_SETTINGS_VIEW
  const act = propAct ?? defaultSettingsAct
  const { language } = useI18n()
  const host = useHostRuntime()
  const hostRef = useRef(host)
  hostRef.current = host
  const panelRef = useRef<HTMLElement>(null)
  const slicePreferences = usePreferencesSlice()
  const sliceEmployeesMap = useEmployeesMap()
  const value = useMemo(
    () => propValue ?? mergePreferences(slicePreferences),
    [propValue, slicePreferences],
  )
  const activeEmployees = useMemo<StoredSession[]>(
    () => Array.from(sliceEmployeesMap.values()).filter((c) => !c.deleting),
    [sliceEmployeesMap],
  )

  const [enginesVisited, setEnginesVisited] = useState(false)
  const [hostsVisited, setHostsVisited] = useState(false)
  const [cloudHosts, setCloudHosts] = useState<CloudHost[]>([])
  const [hostsLoading, setHostsLoading] = useState(false)
  const [hostModal, setHostModal] = useState<{ open: boolean; host?: CloudHost | null }>({ open: false })
  const [hostAccessOpen, setHostAccessOpen] = useState<{ open: boolean; hostId?: string }>({ open: false })
  const [licenseText, setLicenseText] = useState<string | null>(null)
  const [mode, setMode] = useState<SettingsTabMode>(() =>
    currentView.settings === 'library'
      ? 'library'
      : currentView.settings === 'schedules'
        ? 'schedules'
        : 'appearance',
  )
  const [libraryVisited, setLibraryVisited] = useState(() => currentView.settings === 'library')
  const [manualLibraryTab, setManualLibraryTab] = useState(false)
  const [activeSection, setActiveSection] = useState<SettingsSectionId>('appearance')
  const modeRef = useRef(mode)
  modeRef.current = mode

  const employeeSection = useRef<HTMLDetailsElement>(null)
  const enginesSection = useRef<HTMLDetailsElement>(null)
  const hostsSection = useRef<HTMLDetailsElement>(null)
  const licenseSection = useRef<HTMLDetailsElement>(null)

  useEffect(() => {
    setManualLibraryTab(false)
    setMode(
      currentView.settings === 'library'
        ? 'library'
        : currentView.settings === 'schedules'
          ? 'schedules'
          : 'appearance',
    )
  }, [currentView.settings, currentView.revision])

  useEffect(() => {
    if (mode === 'library') setLibraryVisited(true)
    window.dispatchEvent(new CustomEvent('settings:mode-change', { detail: mode }))
  }, [mode])

  const loadCloudHosts = useCallback(async () => {
    setHostsLoading(true)
    try {
      const list = await api.call<CloudHost[]>('host.list')
      setCloudHosts(Array.isArray(list) ? list : [])
    } catch {
      setCloudHosts([])
    } finally {
      setHostsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadCloudHosts()
  }, [loadCloudHosts])

  const auto = usePreferencesAutosave(onSave)
  const [employeeDraft, setEmployeeDraft] = useState<Partial<EmployeeDefaults>>({})
  const [employeeSaving, setEmployeeSaving] = useState(false)
  const [employeeError, setEmployeeError] = useState('')
  const [employeeSaved, setEmployeeSaved] = useState(false)
  const tabs = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)

  const draft = mergePreferences(mergePreferences(value, auto.changes), employeeDraft)
  const employeePatch = Object.fromEntries(
    Object.entries(employeeDraft).filter(([key, next]) => next !== value[key as keyof EmployeeDefaults]),
  ) as Partial<EmployeeDefaults>
  const employeePending = Object.keys(employeePatch).length > 0
  useBeforeUnloadGuard(employeePending || employeeSaving || auto.status === 'saving' || auto.status === 'error')

  const pendingRevealEmployeeRef = useRef(false)
  const revealEmployeeError = () => {
    const el = employeeSection.current
    if (!el) return false
    el.open = true
    setActiveSection('employee')
    el.scrollIntoView({ block: 'nearest' })
    el.querySelector<HTMLButtonElement>('button[type=submit]')?.focus({ preventScroll: true })
    return true
  }

  useEffect(() => {
    if (mode === 'appearance' && pendingRevealEmployeeRef.current) {
      pendingRevealEmployeeRef.current = false
      if (employeeSection.current) employeeSection.current.open = true
      requestAnimationFrame(() => {
        revealEmployeeError()
      })
    }
  }, [mode])

  useEffect(() => {
    if (currentView.settings !== 'hosts' || mode !== 'appearance') return
    setHostsVisited(true)
    requestAnimationFrame(() => {
      if (hostsSection.current) {
        hostsSection.current.open = true
        setActiveSection('hosts')
        hostsSection.current.scrollIntoView({ block: 'start', behavior: 'smooth' })
      }
    })
  }, [currentView.settings, currentView.revision, mode])

  const employeeReady = () => {
    if (!employeePending && !employeeSaving) return true
    setEmployeeError(
      employeeSaving
        ? 'Wait for employee defaults to finish saving.'
        : 'Apply or discard employee defaults before leaving settings.',
    )
    if (modeRef.current !== 'appearance' || !employeeSection.current) {
      pendingRevealEmployeeRef.current = true
      setMode('appearance')
    } else {
      revealEmployeeError()
    }
    return false
  }

  useEffect(
    () =>
      onPluginFlush(async () => {
        if (!employeeReady())
          throw Error(
            employeeSaving
              ? 'Wait for employee defaults to finish saving.'
              : 'Apply or discard employee defaults before leaving settings.',
          )
      }),
    [employeePending, employeeSaving],
  )

  const selectShellTheme = (shellTheme: ShellTheme) => {
    const prefersDark =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
    const resolvedShell: 'light' | 'dark' =
      shellTheme === 'dark' ? 'dark' : shellTheme === 'light' ? 'light' : prefersDark ? 'dark' : 'light'
    const theme: Preferences['theme'] = resolvedShell === 'dark' ? 'black' : 'white'
    if (hostRef.current.themeSource === 'host') {
      window.__aexusHostControl?.setTheme(resolvedShell)
    }
    auto.update({
      shellTheme,
      theme,
      viewAppearance: Object.fromEntries(PRESENTATION_VIEWS.map((key) => [key, { theme }])),
      messageWallpaper: { ...DEFAULT_MESSAGE_WALLPAPER, pattern: 'none', opacity: 0, palette: 'theme' },
    })
  }

  const changeEmployee = (patch: Partial<EmployeeDefaults>) => {
    setEmployeeDraft((previous) => ({ ...previous, ...patch }))
    setEmployeeSaved(false)
    setEmployeeError('')
  }

  useEffect(() => {
    setEmployeeDraft((previous) => {
      const entries = Object.entries(previous).filter(([key, next]) => next !== value[key as keyof EmployeeDefaults])
      return entries.length === Object.keys(previous).length ? previous : Object.fromEntries(entries)
    })
  }, [value.defaultPermissionMode, value.employeeWorkspacesRoot])

  const saveEmployee = async () => {
    if (employeeSaving || !employeePending) return
    setEmployeeSaving(true)
    setEmployeeError('')
    try {
      if (await onSave(employeePatch)) setEmployeeSaved(true)
      else setEmployeeError('Settings could not be saved. Your changes are still here.')
    } catch (cause) {
      setEmployeeError((cause as Error).message)
    } finally {
      setEmployeeSaving(false)
    }
  }

  const resetView = () => {
    if (hostRef.current.themeSource === 'host') {
      window.__aexusHostControl?.setTheme('light')
    }
    auto.update({
      shellTheme: 'light',
      theme: 'white',
      inAppLinkColor: DEFAULT_IN_APP_LINK_COLOR,
      externalLinkColor: DEFAULT_EXTERNAL_LINK_COLOR,
      viewAppearance: Object.fromEntries(PRESENTATION_VIEWS.map((key) => [key, { theme: 'white' as const }])),
      messageWallpaper: { ...DEFAULT_MESSAGE_WALLPAPER, pattern: 'none', opacity: 0, palette: 'theme' },
    })
  }

  const resetShared = () =>
    auto.update({
      language: DEFAULT_PREFERENCES.language,
      pageZoom: DEFAULT_PREFERENCES.pageZoom,
      sidebarWidth: DEFAULT_PREFERENCES.sidebarWidth,
      explorerWidth: DEFAULT_PREFERENCES.explorerWidth,
      terminalHeight: DEFAULT_PREFERENCES.terminalHeight,
    })

  const close = async () => {
    if (employeeReady() && (await auto.flush())) onClose()
  }
  const closeRef = useRef(close)
  closeRef.current = close

  useDialogFocus('.view-preferences-panel', true, undefined, '.settings-header-title', panelRef)

  const SETTINGS_OVERLAY_YIELD_SELECTOR =
    '.spotlight-dialog[aria-modal="true"],.shortcuts-dialog[aria-modal="true"],.app-select-menu,.message-image-dialog,.library-modal-backdrop,.library-quicklook-backdrop,.library-inspect-shell,.quicklook-backdrop,.quicklook-dialog'

  const shouldYieldEscape = (event: { target: EventTarget | null }) => {
    const anchor = panelRef.current
    const currentHost = hostRef.current
    const scopedRoot = currentHost.rootElement ?? resolveScopedRoot(anchor)
    const scopedPortal =
      currentHost.portalContainer ?? resolveScopedPortalContainer(anchor ?? scopedRoot)
    const hasScopedOverlay = Boolean(
      scopedRoot?.querySelector(SETTINGS_OVERLAY_YIELD_SELECTOR) ||
        (scopedPortal &&
          !scopedRoot?.contains(scopedPortal) &&
          scopedPortal.querySelector(SETTINGS_OVERLAY_YIELD_SELECTOR)),
    )
    if (hostModal.open || hostAccessOpen.open || hasScopedOverlay) return true
    const target = event.target as HTMLInputElement | null
    if (target?.closest?.('.library-view') && target.tagName === 'INPUT' && Boolean(target.value)) return true
    const active = activeDialog(anchor)
    return Boolean(active && active !== anchor && !active.classList.contains('view-preferences-panel'))
  }
  const shouldYieldEscapeRef = useRef(shouldYieldEscape)
  shouldYieldEscapeRef.current = shouldYieldEscape

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      const currentHost = hostRef.current
      if (currentHost.visible === false) return
      const anchor = panelRef.current
      const scopedRoot = currentHost.rootElement ?? resolveScopedRoot(anchor)
      const scopedPortal =
        currentHost.portalContainer ?? resolveScopedPortalContainer(anchor ?? scopedRoot)
      if (!isEmbeddedKeyInScope(event, scopedRoot, scopedPortal, Boolean(anchor?.isConnected))) return
      if (shouldYieldEscapeRef.current(event)) return
      event.preventDefault()
      event.stopPropagation()
      void closeRef.current()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  const jumpToSection = useSettingsScrollSpy({
    mode,
    bodyRef: body,
    employeeSectionRef: employeeSection,
    enginesSectionRef: enginesSection,
    hostsSectionRef: hostsSection,
    licenseSectionRef: licenseSection,
    setActiveSection,
    setEnginesVisited,
    setHostsVisited,
  })

  const openGeneralSettings = () => {
    setManualLibraryTab(false)
    setMode('appearance')
    setActiveSection('appearance')
    body.current?.scrollTo({ top: 0, behavior: 'instant' })
  }
  const openSchedulesTab = () => {
    setManualLibraryTab(false)
    setMode('schedules')
  }
  const openLibraryTab = () => {
    setManualLibraryTab(true)
    setMode('library')
  }

  const loadLicense = () => {
    if (licenseText !== null) return
    void import('../../../../LICENSE?raw')
      .then((mod) => setLicenseText(mod.default))
      .catch(() => setLicenseText('GNU GPL v3'))
  }

  const libraryViewProp = manualLibraryTab
    ? {
        ...currentView,
        settings: undefined,
        librarySection: undefined,
        libraryHostId: undefined,
        libraryQuery: undefined,
      }
    : currentView

  return (
    <div
      className="office-panel-wrap settings-panel-wrap"
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          event.nativeEvent.keyCode !== 229 &&
          !shouldYieldEscape(event)
        ) {
          event.preventDefault()
          event.stopPropagation()
          void close()
        }
      }}
    >
      <div className="panel-backdrop" onClick={() => void close()} />
      <section
        ref={panelRef}
        className="office-panel preferences-panel view-preferences-panel"
        data-settings-mode={mode}
        role="dialog"
        aria-modal="true"
        aria-label={uiText('Application settings')}
      >
        <SettingsPanelHeader
          language={language}
          mode={mode}
          backLabel={backLabel}
          employeeSaving={employeeSaving}
          employeePending={employeePending}
          autoStatus={auto.status}
          autoError={auto.error}
          tabsRef={tabs}
          onClose={() => void close()}
          onOpenGeneralSettings={openGeneralSettings}
          onOpenSchedulesTab={openSchedulesTab}
          onOpenLibraryTab={openLibraryTab}
          onRetryAutosave={auto.retry}
        />

        {libraryVisited && (
          <div
            id="settings-library-panel"
            className="settings-library-host"
            role="tabpanel"
            aria-labelledby="settings-tab-library"
            hidden={mode !== 'library'}
            style={mode !== 'library' ? { display: 'none' } : undefined}
          >
            <Suspense fallback={null}>
              <LazyLibraryView
                view={libraryViewProp}
                act={act}
                active={mode === 'library'}
                embeddedInSettings={true}
              />
            </Suspense>
          </div>
        )}

        {mode === 'schedules' ? (
          <div
            id="settings-schedules-panel"
            className="settings-schedules-host"
            role="tabpanel"
            aria-labelledby="settings-tab-schedules"
          >
            <Suspense fallback={null}>
              <LazySchedulesView
                keepBackgroundTasksRunning={draft.keepBackgroundTasksRunning}
                onToggleBackgroundTasks={(enabled) => auto.update({ keepBackgroundTasksRunning: enabled })}
                onOpenBotsTarget={(target) => void act('view.open', { kind: 'messages', ...target })}
              />
            </Suspense>
          </div>
        ) : mode === 'library' ? null : (
          <SettingsGeneralSections
            language={language}
            activeSection={activeSection}
            draft={draft}
            employeePending={employeePending}
            employeeSaving={employeeSaving}
            employeeError={employeeError}
            employeeSaved={employeeSaved}
            enginesVisited={enginesVisited}
            hostsVisited={hostsVisited}
            cloudHosts={cloudHosts}
            hostsLoading={hostsLoading}
            activeEmployees={activeEmployees}
            licenseText={licenseText}
            bodyRef={body}
            employeeSectionRef={employeeSection}
            enginesSectionRef={enginesSection}
            hostsSectionRef={hostsSection}
            licenseSectionRef={licenseSection}
            onJumpToSection={jumpToSection}
            onResetView={resetView}
            onResetShared={resetShared}
            onSelectShellTheme={selectShellTheme}
            onAutoUpdate={(patch, debounceMs) => auto.update(patch, debounceMs)}
            onChangeEmployee={changeEmployee}
            onDiscardEmployee={() => {
              setEmployeeDraft({})
              setEmployeeError('')
              setEmployeeSaved(false)
            }}
            onSaveEmployee={saveEmployee}
            onSetEnginesVisited={setEnginesVisited}
            onSetHostsVisited={setHostsVisited}
            onOpenAddHost={() => setHostModal({ open: true, host: null })}
            onOpenHostAccess={(hostId) => setHostAccessOpen({ open: true, hostId })}
            onEditHost={(host) => setHostModal({ open: true, host })}
            onLoadCloudHosts={loadCloudHosts}
            onBrowseHostInLibrary={(hostId) => {
              setManualLibraryTab(false)
              setMode('library')
              void act('view.open', {
                kind: 'settings',
                settings: 'library',
                librarySection: 'hosts',
                libraryHostId: hostId,
              })
            }}
            onLoadLicense={loadLicense}
          />
        )}
      </section>

      <CloudHostModal
        open={hostModal.open}
        host={hostModal.host}
        onClose={() => setHostModal({ open: false })}
        onSaved={() => {
          setHostModal({ open: false })
          void loadCloudHosts()
        }}
        onRemoved={() => {
          setHostModal({ open: false })
          void loadCloudHosts()
        }}
        onOpenAccess={(hostId) => {
          setHostModal({ open: false })
          setHostAccessOpen({ open: true, hostId })
        }}
      />
      {hostAccessOpen.open && (
        <LibraryAccessDialog
          target="host"
          initialResourceIds={hostAccessOpen.hostId ? [hostAccessOpen.hostId] : undefined}
          onClose={() => setHostAccessOpen({ open: false })}
          onSaved={() => void loadCloudHosts()}
        />
      )}
    </div>
  )
}
