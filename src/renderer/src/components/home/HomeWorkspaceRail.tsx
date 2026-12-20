import type { PluginDescriptor } from '../../../../shared/plugins'
import type { ViewState } from '../../../../shared/view'
import { translate as uiText, useI18n } from '../../i18n'
import { useHostRuntime } from '../../runtime/hostContext'
import { ApplicationLauncher } from '../ApplicationLauncher'
import { GlobalActivityPill } from '../GlobalActivityPill'
import { Icon } from '../Icon'
import type { HomeAction, NavSnapshot } from './useHomeNavigationHistory'

export function HomeWorkspaceRail({
  view,
  act,
  plugins,
  pluginId,
  checkingHosts,
  focusMode,
  modKey,
  spotlightOpen,
  isDarkTheme,
  subscribeNavState,
  getNavSnapshot,
  onBack,
  onForward,
  onRefreshHosts,
  onPluginOpen,
  onOpenSettings,
  onOpenLibrary,
  onToggleTheme,
  onOpenShortcuts,
  onToggleFocusMode,
  onToggleSpotlight,
}: {
  view: ViewState
  act: HomeAction
  groupUnread?: number
  channelUnread?: number
  plugins: PluginDescriptor[]
  pluginId: string | null
  checkingHosts: boolean
  focusMode: boolean
  modKey: string
  spotlightOpen: boolean
  isDarkTheme: boolean
  subscribeNavState: (listener: () => void) => () => void
  getNavSnapshot: () => NavSnapshot
  onBack: () => void
  onForward: () => void
  onRefreshHosts: () => void
  onPluginOpen: (id: string) => void
  onOpenSettings: () => void
  onOpenLibrary: () => void
  onToggleTheme: () => void
  onOpenShortcuts: () => void
  onToggleFocusMode: () => void
  onToggleSpotlight: () => void
}) {
  const host = useHostRuntime()
  const { language } = useI18n()
  const isZh = language === 'zh-CN'
  if (!host.chrome.showWindowHeader && !host.chrome.showWorkspaceToolbar) return null

  const libraryActive = view.kind === 'settings' && view.settings === 'library'
  const themeLabel = isDarkTheme
    ? isZh
      ? '切换浅色外观'
      : 'Switch to light mode'
    : isZh
      ? '切换深色外观'
      : 'Switch to dark mode'

  return (
    <header
      className="company-header"
      data-embedded-toolbar={!host.chrome.showWindowHeader ? 'true' : undefined}
    >
      <ApplicationLauncher
        settingsOpen={view.kind === 'settings' && !libraryActive}
        libraryOpen={libraryActive}
        showTrafficLights={host.chrome.showWindowHeader && host.chrome.showTrafficLights}
        checkingHosts={checkingHosts}
        subscribeNavState={subscribeNavState}
        getNavSnapshot={getNavSnapshot}
        onBack={onBack}
        onForward={onForward}
        onRefreshHosts={onRefreshHosts}
        plugins={plugins}
        active={pluginId}
        onOpen={onPluginOpen}
        onSettings={onOpenSettings}
        onLibrary={onOpenLibrary}
        onShortcuts={onOpenShortcuts}
        act={act}
      />
      <div className="company-header-spacer" aria-hidden="true" />
      <div className="company-header-right">
        <GlobalActivityPill view={view} act={act} />
        {focusMode && (
          <button
            type="button"
            className="header-focus-exit"
            aria-label={uiText('Exit focus mode')}
            title={`${uiText('Exit focus mode')} · ${modKey}⇧\\`}
            onClick={onToggleFocusMode}
          >
            <Icon name="screen-normal" />
            <span>{uiText('Exit focus')}</span>
          </button>
        )}
        {host.themeSource !== 'host' && (
          <button
            type="button"
            className="header-theme-toggle"
            data-theme-toggle="true"
            data-current-theme={isDarkTheme ? 'dark' : 'light'}
            aria-label={themeLabel}
            title={themeLabel}
            onClick={onToggleTheme}
          >
            {isDarkTheme ? (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="8" cy="8" r="3.2" stroke="currentColor" strokeWidth="1.4" />
                <path
                  d="M8 1.5V3M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.05 1.05M11.55 11.55l1.05 1.05M12.6 3.4l-1.05 1.05M4.45 11.55L3.4 12.6"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M13.2 9.9A5.4 5.4 0 0 1 6.1 2.8a5.6 5.6 0 1 0 7.1 7.1Z"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </button>
        )}
        {host.chrome.showGlobalSearch && (
          <button
            type="button"
            className="header-spotlight-trigger"
            aria-label={uiText('Command palette')}
            title={`${uiText('Global search & commands')} · ${modKey}K`}
            aria-haspopup="dialog"
            aria-expanded={spotlightOpen}
            onClick={onToggleSpotlight}
          >
            <Icon name="search" />
            <span className="header-spotlight-hint" aria-hidden="true">
              {uiText('Search…')}
            </span>
            <kbd>{modKey}K</kbd>
          </button>
        )}
      </div>
    </header>
  )
}
