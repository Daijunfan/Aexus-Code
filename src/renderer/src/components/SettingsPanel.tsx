import { CharacterLibrary } from './CharacterLibrary'
import { useEnabledAvatars } from './AvatarCatalog'
import { EmployeePortrait } from './EmployeePortrait'
import { translate as uiText, useI18n } from '../i18n'
import { WallpaperSettings } from './WallpaperSettings'
import { DEFAULT_MESSAGE_WALLPAPER } from '../../../shared/message-wallpaper'
import { AppSelect } from './AppSelect'
import { EngineSettings } from './EngineSettings'
import { Icon } from './Icon'
import { BackButton } from './BackButton'
import { LibraryAccessDialog } from './LibraryAccessDialog'
import { CloudHostModal } from '../library/CloudHostModal'
import { api } from '../api'
import { logoutWeb } from '../web/transport'
import { resolveEmployeeHost } from '../../../shared/employee-host'
import type { CloudHost } from '../../../shared/remote'
import { isClientMac } from '../utils/clientPlatform'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { Store } from '../../../shared/types'
import type { ViewState } from '../../../shared/view'
import { activeDialog, useDialogFocus } from '../office/useDialogFocus'
import { usePreferencesAutosave } from './usePreferencesAutosave'
import { onPluginFlush } from '../plugins'
import { useBeforeUnloadGuard } from './useBeforeUnloadGuard'
import {
  DEFAULT_PREFERENCES,
  DEFAULT_VIEW_APPEARANCE,
  DEFAULT_IN_APP_LINK_COLOR,
  DEFAULT_EXTERNAL_LINK_COLOR,
  IN_APP_LINK_PRESETS,
  EXTERNAL_LINK_PRESETS,
  PRESENTATION_VIEWS,
  COLOR_THEMES,
  THEMES,
  THEME_LABELS,
  isDarkThemeId,
  mergePreferences,
  readableLinkColor,
  readableThemeAccent,
  type Preferences,
  type PreferencesPatch,
  type PresentationView,
  type ViewAppearance,
} from '../../../shared/preferences'
import '../styles/view-preferences.css'
import '../styles/creation-forms.css'
import '../styles/settings-studio.css'

const LazySchedulesView = lazy(() => import('./SettingsSchedulesView').then((m) => ({ default: m.SettingsSchedulesView })))

const viewLabels: Record<PresentationView, string> = { library: 'Library', messages: 'Bots', news: 'Channels' }
const viewIcons: Record<PresentationView, string> = { library: 'library', messages: 'robot', news: 'broadcast' }
const neutralThemes = THEMES.filter((theme) => !COLOR_THEMES.some((color) => color === theme))
type EmployeeDefaults = Pick<Preferences, 'defaultPermissionMode' | 'employeeWorkspacesRoot'>
const employeeDefaults: EmployeeDefaults = {
  defaultPermissionMode: DEFAULT_PREFERENCES.defaultPermissionMode,
  employeeWorkspacesRoot: DEFAULT_PREFERENCES.employeeWorkspacesRoot,
}

type SectionId = 'appearance' | 'wallpaper' | 'shared' | 'characters' | 'employee' | 'engines' | 'hosts' | 'license'

export function SettingsPanel({
  value,
  onSave,
  onClose,
  initialView = 'messages',
  backLabel = 'Back to Bots',
  store,
  view: currentView,
  act,
}: {
  value: Preferences
  onSave: (patch: PreferencesPatch) => Promise<unknown>
  onClose: () => void
  initialView?: PresentationView
  backLabel?: string
  store: Store
  view: ViewState
  act: (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
}) {
  const { language } = useI18n()
  const enabledCharacters = useEnabledAvatars()
  const [characterLibrary, setCharacterLibrary] = useState(false)
  const [enginesVisited, setEnginesVisited] = useState(false)
  const [hostsVisited, setHostsVisited] = useState(false)
  const [cloudHosts, setCloudHosts] = useState<CloudHost[]>([])
  const [hostsLoading, setHostsLoading] = useState(false)
  const [hostModal, setHostModal] = useState<{ open: boolean; host?: CloudHost | null }>({ open: false })
  const [hostAccessOpen, setHostAccessOpen] = useState<{ open: boolean; hostId?: string }>({ open: false })
  const [licenseText, setLicenseText] = useState<string | null>(null)
  const [mode, setMode] = useState<'appearance' | 'schedules'>(() =>
    currentView.settings === 'schedules' ? 'schedules' : 'appearance',
  )
  const [activeSection, setActiveSection] = useState<SectionId>('appearance')
  const modeRef = useRef(mode)
  modeRef.current = mode

  const employeeSection = useRef<HTMLDetailsElement>(null)
  const enginesSection = useRef<HTMLDetailsElement>(null)
  const hostsSection = useRef<HTMLDetailsElement>(null)
  const licenseSection = useRef<HTMLDetailsElement>(null)

  useEffect(() => {
    setMode(currentView.settings === 'schedules' ? 'schedules' : 'appearance')
  }, [currentView.settings, currentView.revision])

  useEffect(() => {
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
  const [view, setView] = useState<PresentationView>(initialView)
  useEffect(() => {
    setView(initialView)
  }, [initialView])
  const [employeeDraft, setEmployeeDraft] = useState<Partial<EmployeeDefaults>>({})
  const [employeeSaving, setEmployeeSaving] = useState(false)
  const [employeeError, setEmployeeError] = useState('')
  const [employeeSaved, setEmployeeSaved] = useState(false)
  const tabs = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)

  const draft = mergePreferences(mergePreferences(value, auto.changes), employeeDraft)
  const appearance = draft.viewAppearance[view]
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

  // Deep-link support for view.open({ kind: 'settings', settings: 'hosts' })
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

  const customStyle = {
    '--custom-theme-color': appearance.themeColor,
    '--custom-theme-accent': readableThemeAccent(appearance.themeColor),
  } as CSSProperties

  const changeAppearance = (patch: Partial<ViewAppearance>, delay = 0) =>
    auto.update(
      {
        ...(patch.theme ? { theme: patch.theme, shellTheme: isDarkThemeId(patch.theme) ? 'dark' : 'light' } : {}),
        ...(patch.themeColor ? { themeColor: patch.themeColor } : {}),
        viewAppearance: Object.fromEntries(PRESENTATION_VIEWS.map((key) => [key, patch])),
        ...(patch.theme && (!draft.messageWallpaper || draft.messageWallpaper.palette === 'theme')
          ? { messageWallpaper: { palette: 'theme' as const } }
          : {}),
      },
      delay,
    )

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

  const resetView = () =>
    auto.update({
      theme: DEFAULT_VIEW_APPEARANCE[view].theme,
      themeColor: DEFAULT_VIEW_APPEARANCE[view].themeColor,
      inAppLinkColor: DEFAULT_IN_APP_LINK_COLOR,
      externalLinkColor: DEFAULT_EXTERNAL_LINK_COLOR,
      shellTheme: isDarkThemeId(DEFAULT_VIEW_APPEARANCE[view].theme) ? 'dark' : 'light',
      viewAppearance: Object.fromEntries(PRESENTATION_VIEWS.map((key) => [key, DEFAULT_VIEW_APPEARANCE[key]])),
      messageWallpaper: { ...DEFAULT_MESSAGE_WALLPAPER, palette: 'theme', colors: ['#bdcd8c'], rotation: 0 },
    })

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

  // Focus the non-chrome title anchor cleanly so opening Settings never leaves a harsh blue outline ring on Back.
  useDialogFocus('.view-preferences-panel', true, undefined, '.settings-header-title')

  const shouldYieldEscape = (event: { target: EventTarget | null }) => {
    if (
      characterLibrary ||
      hostModal.open ||
      hostAccessOpen.open ||
      document.querySelector(
        '.spotlight-dialog[aria-modal="true"],.shortcuts-dialog[aria-modal="true"],.app-select-menu,.character-library,.message-image-dialog,.library-modal-backdrop,.library-quicklook-backdrop,.library-inspect-shell,.quicklook-backdrop,.quicklook-dialog',
      )
    )
      return true
    const target = event.target as HTMLInputElement | null
    if (target?.closest?.('.library-view') && target.tagName === 'INPUT' && Boolean(target.value)) return true
    const active = activeDialog()
    return Boolean(active && !active.classList.contains('view-preferences-panel'))
  }
  const shouldYieldEscapeRef = useRef(shouldYieldEscape)
  shouldYieldEscapeRef.current = shouldYieldEscape

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (shouldYieldEscapeRef.current(event)) return
      event.preventDefault()
      event.stopPropagation()
      void closeRef.current()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  // Smooth scroll-spy for the left section navigation rail (locked briefly after programmatic jump clicks)
  const scrollSpyLockUntilRef = useRef(0)
  const lastJumpedSectionRef = useRef<SectionId | null>(null)
  useEffect(() => {
    if (mode !== 'appearance') return
    const container = body.current
    if (!container) return
    const sectionMap: Array<[string, SectionId]> = [
      ['#settings-view-panel', 'appearance'],
      ['#settings-wallpaper', 'wallpaper'],
      ['#settings-shared', 'shared'],
      ['#settings-characters', 'characters'],
      ['#settings-employee', 'employee'],
      ['#settings-engines', 'engines'],
      ['#settings-hosts', 'hosts'],
      ['#settings-license', 'license'],
    ]
    const onScroll = () => {
      if (performance.now() < scrollSpyLockUntilRef.current) return
      const top = container.scrollTop
      if (top < 24) {
        lastJumpedSectionRef.current = null
        setActiveSection('appearance')
        return
      }
      const atBottom = top + container.clientHeight >= container.scrollHeight - 12
      if (atBottom) {
        if (lastJumpedSectionRef.current === 'hosts' || lastJumpedSectionRef.current === 'license') {
          setActiveSection(lastJumpedSectionRef.current)
          return
        }
        if (licenseSection.current?.open) {
          setActiveSection('license')
          return
        }
        if (hostsSection.current?.open) {
          setActiveSection('hosts')
          return
        }
      } else {
        lastJumpedSectionRef.current = null
      }
      const containerTop = container.getBoundingClientRect().top
      const threshold = Math.min(180, Math.max(112, Math.round(container.clientHeight * 0.25)))
      let current: SectionId = 'appearance'
      for (const [sel, id] of sectionMap) {
        const el = container.querySelector<HTMLElement>(sel)
        if (!el) continue
        if (el.getBoundingClientRect().top - containerTop <= threshold) {
          current = id
        }
      }
      setActiveSection(current)
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => container.removeEventListener('scroll', onScroll)
  }, [mode, view])

  const jumpToSection = (sectionId: SectionId) => {
    scrollSpyLockUntilRef.current = performance.now() + 900
    lastJumpedSectionRef.current = sectionId
    setActiveSection(sectionId)
    if (sectionId === 'employee' && employeeSection.current) employeeSection.current.open = true
    if (sectionId === 'engines') {
      setEnginesVisited(true)
      if (enginesSection.current) enginesSection.current.open = true
    }
    if (sectionId === 'hosts') {
      setHostsVisited(true)
      if (hostsSection.current) hostsSection.current.open = true
    }
    if (sectionId === 'license' && licenseSection.current) licenseSection.current.open = true

    const selectorById: Record<SectionId, string> = {
      appearance: '#settings-view-panel',
      wallpaper: '#settings-wallpaper',
      shared: '#settings-shared',
      characters: '#settings-characters',
      employee: '#settings-employee',
      engines: '#settings-engines',
      hosts: '#settings-hosts',
      license: '#settings-license',
    }
    requestAnimationFrame(() => {
      if (sectionId === 'appearance') {
        body.current?.scrollTo({ top: 0, behavior: 'smooth' })
        return
      }
      body.current?.querySelector(selectorById[sectionId])?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    })
  }

  const openGeneralSettings = () => {
    setMode('appearance')
    setActiveSection('appearance')
    body.current?.scrollTo({ top: 0, behavior: 'instant' })
  }
  const openSchedulesTab = () => {
    setMode('schedules')
  }
  const totalTabs = 2
  const moveTab = (event: React.KeyboardEvent, index: number) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? totalTabs - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + totalTabs) % totalTabs
    if (next === 0) {
      openGeneralSettings()
    } else {
      openSchedulesTab()
    }
    tabs.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus()
  }

  const themeButton = (theme: Preferences['theme']) => (
    <button
      type="button"
      key={theme}
      data-theme-option={theme}
      aria-pressed={appearance.theme === theme}
      onClick={() => changeAppearance({ theme })}
    >
      <span
        className={`settings-color-swatch theme-sample sample-${theme}`}
        style={theme === 'custom' ? customStyle : undefined}
        aria-hidden="true"
      />
      <span>{uiText(THEME_LABELS[theme])}</span>
      {appearance.theme === theme && <Icon name="check" />}
    </button>
  )

  const loadLicense = () => {
    if (licenseText !== null) return
    void import('../../../../LICENSE?raw')
      .then((mod) => setLicenseText(mod.default))
      .catch(() => setLicenseText('GNU GPL v3'))
  }

  const zoomTitle = isClientMac()
    ? uiText('⌘ + to zoom in, ⌘ − to zoom out, ⌘ 0 to reset. Applies to text, controls and terminals.')
    : uiText('Ctrl + to zoom in, Ctrl − to zoom out, Ctrl 0 to reset. Applies to text, controls and terminals.')
  const zoomPercent = Math.round(((draft.pageZoom - 0.75) / (1.5 - 0.75)) * 100)
  const previewAvatars = useMemo(() => enabledCharacters.slice(0, 5), [enabledCharacters])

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
        className="office-panel preferences-panel view-preferences-panel"
        data-settings-mode={mode}
        role="dialog"
        aria-modal="true"
        aria-label={uiText('Application settings')}
      >
        <header className="panel-header settings-back-header">
          <div className="settings-header-left">
            <BackButton
              label={backLabel}
              ariaLabel={uiText('Close settings')}
              disabled={employeeSaving}
              onClick={() => void close()}
            />
            <button
              id="settings-header-title"
              type="button"
              className={`settings-header-title${mode !== 'appearance' ? ' is-returnable' : ''}`}
              aria-current={mode === 'appearance' ? 'page' : undefined}
              title={mode !== 'appearance' ? uiText('Settings') : undefined}
              onClick={() => {
                if (mode !== 'appearance') openGeneralSettings()
              }}
            >
              <span className="settings-header-emblem" aria-hidden="true">
                <Icon name="gear" />
              </span>
              <h2>{uiText('Settings')}</h2>
            </button>
          </div>

          <div
            ref={tabs}
            className="settings-view-tabs"
            role="tablist"
            aria-label={uiText('Settings')}
            style={{ gridTemplateColumns: 'repeat(2, minmax(110px, auto))' }}
          >
            <button
              id="settings-tab-general"
              data-settings-tab="general"
              type="button"
              role="tab"
              aria-controls="settings-general-panel"
              aria-selected={mode === 'appearance'}
              tabIndex={mode === 'appearance' ? 0 : -1}
              onClick={openGeneralSettings}
              onKeyDown={(event) => moveTab(event, 0)}
            >
              <Icon name="sliders" />
              <span>{language === 'zh-CN' ? '常规' : 'General'}</span>
            </button>
            <button
              id="settings-tab-schedules"
              data-settings-tab="schedules"
              type="button"
              role="tab"
              aria-controls="settings-schedules-panel"
              aria-selected={mode === 'schedules'}
              tabIndex={mode === 'schedules' ? 0 : -1}
              onClick={openSchedulesTab}
              onKeyDown={(event) => moveTab(event, 1)}
            >
              <Icon name="clock" />
              <span>{uiText('Schedules')}</span>
            </button>
          </div>

          <div className="settings-header-right">
            {mode === 'appearance' ? (
              <span
                className="settings-save-status"
                role="status"
                data-state={['saving', 'error'].includes(auto.status) ? auto.status : employeePending ? 'pending' : auto.status}
              >
                <Icon
                  name={
                    auto.status === 'saving'
                      ? 'sync'
                      : auto.status === 'error'
                        ? 'warning'
                        : employeePending
                          ? 'circle-filled'
                          : auto.status === 'saved'
                            ? 'check'
                            : 'cloud-upload'
                  }
                />
                <span>
                  {uiText(
                    auto.status === 'saving'
                      ? 'Saving…'
                      : auto.status === 'error'
                        ? 'Save failed'
                        : employeePending
                          ? 'Employee defaults not applied'
                          : auto.status === 'saved'
                            ? 'Auto-saved'
                            : 'Auto-save on',
                  )}
                </span>
              </span>
            ) : null}
            {api.mode === 'web' && (
              <button
                type="button"
                className="settings-reset"
                onClick={() => void logoutWeb().catch(() => {})}
              >
                <Icon name="sign-out" />
                <span>{uiText('Sign out')}</span>
              </button>
            )}
          </div>
        </header>

        {auto.error && (
          <div className="settings-autosave-error" role="alert">
            <Icon name="warning" />
            <span>{uiText(auto.error)}</span>
            <button type="button" onClick={auto.retry}>
              {uiText('Retry save')}
            </button>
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
                store={store}
                keepBackgroundTasksRunning={draft.keepBackgroundTasksRunning}
                onToggleBackgroundTasks={(enabled) => auto.update({ keepBackgroundTasksRunning: enabled })}
              />
            </Suspense>
          </div>
        ) : (
          <div
            id="settings-general-panel"
            className="settings-workbench"
            role="tabpanel"
            aria-labelledby="settings-tab-general"
          >
            <aside className="settings-nav-rail" aria-label={uiText('Settings sections')}>
              <div className="settings-nav-group">
                <div className="settings-nav-group-title">{uiText('Appearance')}</div>
                <button
                  type="button"
                  className={`settings-nav-item${activeSection === 'appearance' ? ' is-active' : ''}`}
                  data-settings-nav="appearance"
                  onClick={() => jumpToSection('appearance')}
                >
                  <Icon name="color-mode" />
                  <span>{uiText('Color scheme')}</span>
                </button>
                <button
                  type="button"
                  className={`settings-nav-item${activeSection === 'wallpaper' ? ' is-active' : ''}`}
                  data-settings-nav="wallpaper"
                  onClick={() => jumpToSection('wallpaper')}
                >
                  <Icon name="symbol-misc" />
                  <span>{uiText('Chat wallpaper')}</span>
                </button>
              </div>

              <div className="settings-nav-group">
                <div className="settings-nav-group-title">{uiText('General & characters')}</div>
                <button
                  type="button"
                  className={`settings-nav-item${activeSection === 'shared' ? ' is-active' : ''}`}
                  data-settings-nav="shared"
                  onClick={() => jumpToSection('shared')}
                >
                  <Icon name="sliders" />
                  <span>{uiText('Shared settings')}</span>
                </button>
                <button
                  type="button"
                  className={`settings-nav-item${activeSection === 'characters' ? ' is-active' : ''}`}
                  data-settings-nav="characters"
                  onClick={() => jumpToSection('characters')}
                >
                  <Icon name="person" />
                  <span>{uiText('Characters')}</span>
                  <small className="settings-nav-pill">{enabledCharacters.length}</small>
                </button>
              </div>

              <div className="settings-nav-group">
                <div className="settings-nav-group-title">{uiText('System & compute')}</div>
                <button
                  type="button"
                  className={`settings-nav-item${activeSection === 'employee' ? ' is-active' : ''}`}
                  data-settings-nav="employee"
                  onClick={() => jumpToSection('employee')}
                >
                  <Icon name="folder-opened" />
                  <span>{uiText('Employee defaults')}</span>
                  {employeePending && <i className="settings-nav-dot" aria-hidden="true" />}
                </button>
                <button
                  type="button"
                  className={`settings-nav-item${activeSection === 'engines' ? ' is-active' : ''}`}
                  data-settings-nav="engines"
                  onClick={() => jumpToSection('engines')}
                >
                  <Icon name="terminal" />
                  <span>{uiText('Coding agent engines')}</span>
                </button>
                <button
                  type="button"
                  className={`settings-nav-item${activeSection === 'hosts' ? ' is-active' : ''}`}
                  data-settings-nav="hosts"
                  onClick={() => jumpToSection('hosts')}
                >
                  <Icon name="server" />
                  <span>{uiText('Cloud Hosts')}</span>
                  {cloudHosts.length > 0 && <small className="settings-nav-pill">{cloudHosts.length}</small>}
                </button>
              </div>

              <div className="settings-nav-group">
                <div className="settings-nav-group-title">{uiText('About')}</div>
                <button
                  type="button"
                  className={`settings-nav-item${activeSection === 'license' ? ' is-active' : ''}`}
                  data-settings-nav="license"
                  onClick={() => jumpToSection('license')}
                >
                  <Icon name="book" />
                  <span>{uiText('Open-source license')}</span>
                </button>
              </div>
            </aside>

            <div ref={body} className="settings-scroll-body">
              <div className="settings-stage-inner">
                {/* 1. Color Scheme Card */}
                <section
                  id="settings-view-panel"
                  className="settings-view-section settings-card"
                  role="tabpanel"
                  aria-labelledby="settings-header-title"
                >
                  <div className="settings-section-heading">
                    <div className="settings-card-title-group">
                      <span className="settings-card-icon" aria-hidden="true">
                        <Icon name={viewIcons[view]} />
                      </span>
                      <div>
                        <h3>{uiText('Color scheme')}</h3>
                        <p>{uiText('Applies across Library, Bots, and Channels')}</p>
                      </div>
                    </div>
                    <div className="settings-card-actions">
                      <button type="button" className="settings-ghost-btn" onClick={resetView}>
                        {uiText('Reset appearance')}
                      </button>
                    </div>
                  </div>

                  <div
                    className={`settings-appearance-preview theme-sample sample-${appearance.theme}`}
                    data-preview-view={view}
                    style={customStyle}
                    role="img"
                    aria-label={uiText('{0} appearance preview', [viewLabels[view]])}
                  >
                    <div className="settings-preview-identity">
                      <Icon name={viewIcons[view]} />
                      <span>
                        <small>{uiText('Live preview')}</small>
                        <strong>{uiText(THEME_LABELS[appearance.theme])}</strong>
                      </span>
                    </div>
                    {view === 'news' ? (
                      <div className="settings-preview-article">
                        <Icon name="broadcast" />
                        <span>
                          <strong>{uiText('Morning briefing')}</strong>
                          <small>{uiText('Today')}</small>
                        </span>
                      </div>
                    ) : (
                      <div className="settings-preview-messages">
                        <span>{uiText('The draft is ready.')}</span>
                        <span>{uiText('I’ll take a look.')}</span>
                      </div>
                    )}
                  </div>

                  <div className="settings-swatch-block">
                    <h4 className="settings-theme-group-label">{uiText('Accent colors')}</h4>
                    <div className="theme-presets theme-presets-accent" role="group" aria-label={uiText('Accent colors')}>
                      {COLOR_THEMES.map(themeButton)}
                    </div>
                  </div>

                  <div className="settings-swatch-block">
                    <h4 className="settings-theme-group-label">{uiText('Neutral themes')}</h4>
                    <div className="theme-presets theme-presets-neutral" role="group" aria-label={uiText('Neutral themes')}>
                      {neutralThemes.map(themeButton)}
                    </div>
                  </div>

                  {appearance.theme === 'custom' && (
                    <label className="custom-theme-color" htmlFor="custom-theme-color">
                      <span>{uiText('Custom color')}</span>
                      <input
                        id="custom-theme-color"
                        name="themeColor"
                        type="color"
                        aria-label={uiText('Custom color')}
                        value={appearance.themeColor}
                        onChange={(event) =>
                          changeAppearance({ theme: 'custom', themeColor: event.target.value }, 180)
                        }
                      />
                      <output>{appearance.themeColor.toUpperCase()}</output>
                    </label>
                  )}

                  {(() => {
                    const darkSurface = isDarkThemeId(appearance.theme)
                    const inAppHex = (draft.inAppLinkColor || DEFAULT_IN_APP_LINK_COLOR).toLowerCase()
                    const extHex = (draft.externalLinkColor || DEFAULT_EXTERNAL_LINK_COLOR).toLowerCase()
                    const previewInApp = readableLinkColor(inAppHex, darkSurface)
                    const previewExt = readableLinkColor(extHex, darkSurface)
                    const linkColorsModified =
                      inAppHex !== DEFAULT_IN_APP_LINK_COLOR.toLowerCase() ||
                      extHex !== DEFAULT_EXTERNAL_LINK_COLOR.toLowerCase()
                    return (
                      <div className="settings-link-colors" data-settings-link-colors="true">
                        <div className="settings-link-colors-head">
                          <h4 className="settings-theme-group-label">{uiText('Link colors')}</h4>
                          {linkColorsModified && (
                            <button
                              type="button"
                              className="settings-link-reset-btn"
                              onClick={() =>
                                auto.update({
                                  inAppLinkColor: DEFAULT_IN_APP_LINK_COLOR,
                                  externalLinkColor: DEFAULT_EXTERNAL_LINK_COLOR,
                                })
                              }
                            >
                              {uiText('Reset defaults')}
                            </button>
                          )}
                        </div>

                        <div className="settings-link-preview" data-settings-link-preview="true">
                          <span className="settings-link-preview-label">{uiText('Live preview')}</span>
                          <span className="settings-link-preview-samples">
                            <span
                              className="settings-link-sample is-inapp"
                              data-preview-link="inapp"
                              style={{ color: previewInApp }}
                            >
                              {uiText('In-app post link')}
                            </span>
                            <span className="settings-link-preview-sep" aria-hidden="true">·</span>
                            <span
                              className="settings-link-sample is-external"
                              data-preview-link="external"
                              style={{ color: previewExt }}
                            >
                              {uiText('External web link')}
                            </span>
                          </span>
                        </div>

                        <div className="settings-link-color-row" data-settings-link-row="inapp">
                          <div className="settings-link-color-meta">
                            <label htmlFor="settings-inapp-link-color">{uiText('In-app links')}</label>
                            <code>aexus://</code>
                          </div>
                          <div className="settings-link-color-controls">
                            <div className="settings-link-swatches" role="group" aria-label={uiText('In-app links')}>
                              {IN_APP_LINK_PRESETS.map((hex) => (
                                <button
                                  key={hex}
                                  type="button"
                                  className={`settings-link-swatch${inAppHex === hex.toLowerCase() ? ' is-selected' : ''}`}
                                  data-link-preset={hex}
                                  aria-label={hex}
                                  aria-pressed={inAppHex === hex.toLowerCase()}
                                  style={{ backgroundColor: hex }}
                                  onClick={() => auto.update({ inAppLinkColor: hex })}
                                />
                              ))}
                            </div>
                            <input
                              id="settings-inapp-link-color"
                              className="settings-link-picker"
                              data-settings-inapp-link-color="true"
                              type="color"
                              aria-label={uiText('In-app links')}
                              value={inAppHex}
                              onChange={(event) => auto.update({ inAppLinkColor: event.target.value }, 160)}
                            />
                            <output className="settings-link-hex">{inAppHex.toUpperCase()}</output>
                          </div>
                        </div>

                        <div className="settings-link-color-row" data-settings-link-row="external">
                          <div className="settings-link-color-meta">
                            <label htmlFor="settings-external-link-color">{uiText('External links')}</label>
                            <code>https://</code>
                          </div>
                          <div className="settings-link-color-controls">
                            <div className="settings-link-swatches" role="group" aria-label={uiText('External links')}>
                              {EXTERNAL_LINK_PRESETS.map((hex) => (
                                <button
                                  key={hex}
                                  type="button"
                                  className={`settings-link-swatch${extHex === hex.toLowerCase() ? ' is-selected' : ''}`}
                                  data-link-preset={hex}
                                  aria-label={hex}
                                  aria-pressed={extHex === hex.toLowerCase()}
                                  style={{ backgroundColor: hex }}
                                  onClick={() => auto.update({ externalLinkColor: hex })}
                                />
                              ))}
                            </div>
                            <input
                              id="settings-external-link-color"
                              className="settings-link-picker"
                              data-settings-external-link-color="true"
                              type="color"
                              aria-label={uiText('External links')}
                              value={extHex}
                              onChange={(event) => auto.update({ externalLinkColor: event.target.value }, 160)}
                            />
                            <output className="settings-link-hex">{extHex.toUpperCase()}</output>
                          </div>
                        </div>
                      </div>
                    )
                  })()}
                </section>

                {/* 2. Chat Wallpaper Card (always accessible across views) */}
                <WallpaperSettings
                  value={draft.messageWallpaper}
                  appearance={appearance}
                  onChange={(messageWallpaper, delay) => auto.update({ messageWallpaper }, delay)}
                />

                {/* 3. Shared Settings Card */}
                <section
                  id="settings-shared"
                  className="settings-shared settings-card"
                  aria-label={uiText('Shared settings')}
                >
                  <div className="settings-section-heading">
                    <div className="settings-card-title-group">
                      <span className="settings-card-icon" aria-hidden="true">
                        <Icon name="sliders" />
                      </span>
                      <div>
                        <h3>{uiText('Shared settings')}</h3>
                        <p>{uiText('Global preferences across all views')}</p>
                      </div>
                    </div>
                    <button type="button" className="settings-ghost-btn" onClick={resetShared}>
                      {uiText('Restore shared defaults')}
                    </button>
                  </div>

                  <div className="settings-group-rows">
                    <div className="settings-language settings-row">
                      <div className="settings-row-copy">
                        <label htmlFor="interface-language">{uiText('Interface language')}</label>
                        <small>{uiText('Display language for menus, buttons, and labels')}</small>
                      </div>
                      <AppSelect
                        id="interface-language"
                        name="language"
                        aria-label={uiText('Interface language')}
                        value={draft.language}
                        onChange={(event) =>
                          auto.update({ language: event.target.value as Preferences['language'] })
                        }
                      >
                        <option value="en">English</option>
                        <option value="zh-CN">简体中文</option>
                      </AppSelect>
                    </div>

                    <label className="settings-range settings-row-range">
                      <span className="settings-range-head">
                        <span className="settings-row-copy">
                          <strong>{uiText('Page size')}</strong>
                          <small>{uiText('Scale interface text and controls')} · {uiText('Double-click slider to reset')}</small>
                        </span>
                        <output className="settings-range-badge">{Math.round(draft.pageZoom * 100)}%</output>
                      </span>
                      <input
                        aria-label={uiText('Page size')}
                        title={zoomTitle}
                        type="range"
                        min="0.75"
                        max="1.5"
                        step="0.05"
                        value={draft.pageZoom}
                        style={{ '--range-pct': `${zoomPercent}%` } as CSSProperties}
                        onDoubleClick={() => auto.update({ pageZoom: 1 })}
                        onChange={(event) => auto.update({ pageZoom: +event.target.value }, 180)}
                      />
                    </label>

                    {api.mode === 'desktop' && (
                      <label className="settings-background-tasks">
                        <span>
                          <strong>{uiText('Keep background tasks running')}</strong>
                          <small id="background-tasks-help">
                            {uiText('After ⌘Q closes the windows, scheduled and active tasks continue on this Mac.')}
                          </small>
                        </span>
                        <input
                          type="checkbox"
                          role="switch"
                          data-settings-keep-background="true"
                          aria-label={uiText('Keep background tasks running')}
                          aria-describedby="background-tasks-help"
                          checked={draft.keepBackgroundTasksRunning}
                          onChange={(event) =>
                            auto.update({ keepBackgroundTasksRunning: event.target.checked })
                          }
                        />
                      </label>
                    )}
                  </div>
                </section>

                {/* 4. Characters Card */}
                <section id="settings-characters" className="settings-character-library settings-card">
                  <div className="settings-character-left">
                    <div className="settings-avatar-cluster" aria-hidden="true">
                      {previewAvatars.map((id) => (
                        <span key={id} className="settings-avatar-chip">
                          <EmployeePortrait avatar={id} />
                        </span>
                      ))}
                    </div>
                    <div>
                      <h3>{uiText('Characters')}</h3>
                      <p>{uiText('{0} enabled characters', [enabledCharacters.length])}</p>
                    </div>
                  </div>
                  <button type="button" className="settings-tonal-btn" onClick={() => setCharacterLibrary(true)}>
                    <Icon name="person" />
                    <span>{uiText('Manage characters')}</span>
                  </button>
                </section>

                {/* 5. Employee Defaults Card */}
                <details
                  id="settings-employee"
                  ref={employeeSection}
                  className="settings-disclosure settings-employee-defaults settings-card"
                >
                  <summary>
                    <span className="settings-card-icon" aria-hidden="true">
                      <Icon name="folder-opened" />
                    </span>
                    <span className="settings-disclosure-copy">
                      <strong>{uiText('Employee defaults')}</strong>
                      <small>{uiText('Workspace root & default permissions for new employees')}</small>
                    </span>
                    {employeePending && <span className="settings-pending-pill">{uiText('Not applied')}</span>}
                    <span className="settings-disclosure-chevron" aria-hidden="true">
                      <Icon name="chevron-down" />
                    </span>
                  </summary>
                  <div className="settings-disclosure-body">
                    <form
                      onSubmit={(event) => {
                        event.preventDefault()
                        void saveEmployee()
                      }}
                    >
                      <fieldset disabled={employeeSaving}>
                        <div className="settings-form-grid">
                          <label className="settings-field-block">
                            <span>{uiText('Unified workspaces folder')}</span>
                            <input
                              type="text"
                              aria-label={uiText('Unified workspaces folder')}
                              value={draft.employeeWorkspacesRoot}
                              placeholder="~/Aexus-bot-workspaces"
                              onChange={(event) =>
                                changeEmployee({ employeeWorkspacesRoot: event.target.value })
                              }
                            />
                            <small>
                              {uiText(
                                'Leave empty to store all new local employee workspaces under ~/Aexus-bot-workspaces/<employee-name>.',
                              )}
                            </small>
                          </label>
                          <label className="settings-field-block">
                            <span>{uiText('Default permissions')}</span>
                            <AppSelect
                              aria-label={uiText('Default permissions')}
                              value={draft.defaultPermissionMode}
                              onChange={(event) =>
                                changeEmployee({
                                  defaultPermissionMode: event.target.value as Preferences['defaultPermissionMode'],
                                })
                              }
                            >
                              <option value="default">{uiText('Ask · Approve when needed')}</option>
                              <option value="acceptEdits">{uiText('Workspace write · Allow workspace edits')}</option>
                              <option value="bypassPermissions">
                                {uiText('Full access · Trust the engine’s system account')}
                              </option>
                            </AppSelect>
                            <small>
                              {uiText(
                                'Full access keeps all capabilities but does not provide operating-system isolation. Existing employee permissions are not raised automatically.',
                              )}
                            </small>
                          </label>
                        </div>
                        <p className="settings-help">
                          {uiText('Employee defaults require Apply. They affect newly created employees.')}{' '}
                          {uiText('Model defaults come from the native Coding Agent configuration.')}
                        </p>
                        {employeeError && (
                          <p className="settings-employee-error" role="alert">
                            {uiText(employeeError)}
                          </p>
                        )}
                        <div className="settings-employee-actions">
                          <button
                            type="button"
                            className="settings-ghost-btn settings-reset"
                            onClick={() => changeEmployee(employeeDefaults)}
                          >
                            {uiText('Restore employee defaults')}
                          </button>
                          <div className="settings-employee-actions-right">
                            {employeeSaved && !employeePending && (
                              <small className="settings-employee-saved" role="status">
                                <Icon name="check" />
                                {uiText('Employee defaults saved')}
                              </small>
                            )}
                            {employeePending && (
                              <button
                                type="button"
                                className="settings-secondary-btn"
                                onClick={() => {
                                  setEmployeeDraft({})
                                  setEmployeeError('')
                                  setEmployeeSaved(false)
                                }}
                              >
                                {uiText('Discard changes')}
                              </button>
                            )}
                            <button
                              type="submit"
                              className="btn primary settings-primary-btn"
                              disabled={employeeSaving || !employeePending}
                            >
                              {uiText(employeeSaving ? 'Saving…' : 'Apply employee defaults')}
                            </button>
                          </div>
                        </div>
                      </fieldset>
                    </form>
                  </div>
                </details>

                {/* 6. Coding Agent Engines Card */}
                <details
                  id="settings-engines"
                  ref={enginesSection}
                  className="settings-disclosure settings-engines settings-card"
                  onToggle={(event) => {
                    if (event.currentTarget.open) setEnginesVisited(true)
                  }}
                >
                  <summary>
                    <span className="settings-card-icon" aria-hidden="true">
                      <Icon name="terminal" />
                    </span>
                    <span className="settings-disclosure-copy">
                      <strong>{uiText('Coding agent engines')}</strong>
                      <small>{uiText('Local CLI runtime health, authentication & providers')}</small>
                    </span>
                    <span className="settings-disclosure-chevron" aria-hidden="true">
                      <Icon name="chevron-down" />
                    </span>
                  </summary>
                  <div className="settings-disclosure-body">{enginesVisited && <EngineSettings />}</div>
                </details>

                {/* 7. Compute & Cloud Hosts Card */}
                <details
                  id="settings-hosts"
                  ref={hostsSection}
                  className="settings-disclosure settings-cloud-hosts settings-card"
                  data-settings-cloud-hosts="true"
                  onToggle={(event) => {
                    if (event.currentTarget.open) setHostsVisited(true)
                  }}
                >
                  <summary>
                    <span className="settings-card-icon" aria-hidden="true">
                      <Icon name="server" />
                    </span>
                    <span className="settings-disclosure-copy">
                      <strong>{uiText('Compute & Cloud Hosts')}</strong>
                      <small>{uiText('Remote SSH/SFTP compute nodes & employee access')}</small>
                    </span>
                    {cloudHosts.length > 0 && <span className="settings-count-pill">{cloudHosts.length}</span>}
                    <span className="settings-disclosure-chevron" aria-hidden="true">
                      <Icon name="chevron-down" />
                    </span>
                  </summary>
                  <div className="settings-disclosure-body">
                    {hostsVisited && (
                      <div className="settings-cloud-hosts-body">
                        <p className="settings-help">
                          {uiText(
                            'Manage remote SSH/SFTP compute hosts and agent permissions here. Remote bot workspace output folders remain browsable under Library → Workspaces.',
                          )}
                        </p>
                        <div className="settings-hosts-toolbar">
                          <button
                            type="button"
                            className="btn primary settings-primary-btn"
                            data-settings-add-host="true"
                            onClick={() => setHostModal({ open: true, host: null })}
                          >
                            <Icon name="add" />
                            <span>{uiText('Add Cloud Host')}</span>
                          </button>
                          <button
                            type="button"
                            className="settings-secondary-btn"
                            data-settings-host-access="true"
                            onClick={() => setHostAccessOpen({ open: true })}
                          >
                            <Icon name="shield" />
                            <span>{uiText('Host Permissions')}</span>
                          </button>
                          <button
                            type="button"
                            className="settings-secondary-btn"
                            disabled={hostsLoading}
                            onClick={() => void loadCloudHosts()}
                          >
                            <Icon name="refresh" />
                            <span>{uiText(hostsLoading ? 'Refreshing…' : 'Refresh')}</span>
                          </button>
                        </div>
                        {(() => {
                          const activeEmployees = store.sessions.filter((c) => !c.deleting)
                          const localCount = activeEmployees.filter((c) => !resolveEmployeeHost(c, cloudHosts).isCloud).length
                          const countByHostId = new Map<string, number>()
                          for (const c of activeEmployees) {
                            const info = resolveEmployeeHost(c, cloudHosts)
                            if (info.isCloud && info.hostId) {
                              countByHostId.set(info.hostId, (countByHostId.get(info.hostId) ?? 0) + 1)
                            }
                          }
                          const isZhHosts = language === 'zh-CN'
                          return (
                            <>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                                <span className="settings-host-emp-count">
                                  <Icon name="device-desktop" />
                                  <span>
                                    {isZhHosts ? `本机 · ${localCount} 名员工` : `Local · ${localCount} ${localCount === 1 ? 'employee' : 'employees'}`}
                                  </span>
                                </span>
                                <span className={`settings-host-emp-count${activeEmployees.length - localCount > 0 ? ' has-workers' : ''}`}>
                                  <Icon name="server" />
                                  <span>
                                    {isZhHosts
                                      ? `云端 · ${activeEmployees.length - localCount} 名员工`
                                      : `Cloud · ${activeEmployees.length - localCount} ${activeEmployees.length - localCount === 1 ? 'employee' : 'employees'}`}
                                  </span>
                                </span>
                              </div>
                              {hostsLoading && cloudHosts.length === 0 ? (
                                <div className="settings-hosts-empty">{uiText('Loading cloud hosts…')}</div>
                              ) : cloudHosts.length === 0 ? (
                                <div className="settings-hosts-empty">
                                  <Icon name="server" />
                                  <span>{uiText('No cloud hosts configured yet.')}</span>
                                </div>
                              ) : (
                                <ul className="settings-cloud-hosts-list">
                                  {cloudHosts.map((host) => {
                                    const empCount = countByHostId.get(host.id) ?? 0
                                    return (
                                      <li key={host.id} className="settings-cloud-host-row" data-settings-host-id={host.id}>
                                        <span
                                          className={`settings-host-dot${host.status?.connected ? ' is-connected' : ''}`}
                                          aria-hidden="true"
                                        />
                                        <div className="settings-host-meta">
                                          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                                            <span>{host.name}</span>
                                            <span className={`settings-host-emp-count${empCount > 0 ? ' has-workers' : ''}`}>
                                              {isZhHosts ? `${empCount} 名员工` : `${empCount} ${empCount === 1 ? 'employee' : 'employees'}`}
                                            </span>
                                          </strong>
                                          <small>
                                            {host.host}
                                            {host.port && host.port !== 22 ? `:${host.port}` : ''} · {host.os}
                                            {host.status?.connected ? ` · ${uiText('Connected')}` : ''}
                                          </small>
                                        </div>
                                        <div className="settings-cloud-host-actions">
                                          <button
                                            type="button"
                                            className="settings-secondary-btn"
                                            onClick={() => setHostAccessOpen({ open: true, hostId: host.id })}
                                          >
                                            {uiText('Permissions')}
                                          </button>
                                          <button
                                            type="button"
                                            className="settings-secondary-btn"
                                            onClick={() => setHostModal({ open: true, host })}
                                          >
                                            {uiText('Configure')}
                                          </button>
                                        </div>
                                      </li>
                                    )
                                  })}
                                </ul>
                              )}
                            </>
                          )
                        })()}
                      </div>
                    )}
                  </div>
                </details>

                {/* 8. Open-Source License Card */}
                <details
                  id="settings-license"
                  ref={licenseSection}
                  className="settings-disclosure settings-license settings-card"
                >
                  <summary>
                    <span className="settings-card-icon" aria-hidden="true">
                      <Icon name="book" />
                    </span>
                    <span className="settings-disclosure-copy">
                      <strong>{uiText('Open-source license')}</strong>
                      <small>{uiText('GNU GPL v3 · Third-party runtimes & asset notices')}</small>
                    </span>
                    <span className="settings-disclosure-chevron" aria-hidden="true">
                      <Icon name="chevron-down" />
                    </span>
                  </summary>
                  <div className="settings-disclosure-body">
                    <p className="settings-help">
                      {uiText(
                        'Aexus Bot is distributed under GNU GPL v3, with modification and redistribution permitted under its terms and no warranty. Character assets and third-party components retain their own notices. Coding agent runtimes are installed separately under their own licenses.',
                      )}
                    </p>
                    <details
                      className="settings-license-raw"
                      onToggle={(event) => {
                        if (event.currentTarget.open) loadLicense()
                      }}
                    >
                      <summary>{uiText('Read GNU GPL v3')}</summary>
                      <pre>{licenseText ?? uiText('Loading…')}</pre>
                    </details>
                  </div>
                </details>
              </div>
            </div>
          </div>
        )}
      </section>

      {characterLibrary && <CharacterLibrary onClose={() => setCharacterLibrary(false)} />}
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
