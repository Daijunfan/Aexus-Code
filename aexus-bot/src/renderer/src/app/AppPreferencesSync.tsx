import { memo, useEffect, useLayoutEffect, type ReactNode } from 'react'
import {
  DEFAULT_PREFERENCES,
  presentationForView,
  readableLinkColor,
  readableThemeAccent,
  type ShellTheme,
} from '../../../shared/preferences'
import { api } from '../api'
import { EmployeeEngineContext } from '../components/EmployeePortrait'
import { setInterfaceLanguage } from '../i18n'
import { resolveScopedRoot, useHostRuntime } from '../runtime/hostContext'
import { useEmployeeEngines, usePreferencesSlice } from '../state/appStore'

export const EmployeeEngineProvider = memo(function EmployeeEngineProvider({ children }: { children: ReactNode }) {
  const employeeEngines = useEmployeeEngines()
  return <EmployeeEngineContext.Provider value={employeeEngines}>{children}</EmployeeEngineContext.Provider>
})

export const AppPreferencesSync = memo(function AppPreferencesSync({
  presentation,
  act,
}: {
  presentation: ReturnType<typeof presentationForView>
  act: (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
}) {
  const host = useHostRuntime()
  const mergedPreferences = usePreferencesSlice()

  useLayoutEffect(() => {
    const lang = mergedPreferences.language ?? DEFAULT_PREFERENCES.language
    if (host.mode === 'embedded') {
      setInterfaceLanguage(lang, host.rootElement)
    } else {
      if (host.rootElement && host.rootElement.lang !== lang) {
        host.rootElement.lang = lang
      }
      setInterfaceLanguage(lang, typeof document !== 'undefined' ? document.documentElement : null)
    }
  }, [host.mode, host.rootElement, mergedPreferences.language])

  useLayoutEffect(() => {
    const rawZoom = mergedPreferences.pageZoom ?? 1
    const zoom = Number.isFinite(rawZoom) ? Math.min(1.5, Math.max(0.75, rawZoom)) : 1
    if (host.rootElement) {
      host.rootElement.style.setProperty('--page-zoom', String(zoom))
    }
    if (host.mode === 'embedded' || typeof document === 'undefined') {
      return
    }
    const root = document.documentElement
    root.style.setProperty('--page-zoom', String(zoom))
    if (api.mode === 'web') {
      root.style.zoom = zoom === 1 ? '' : String(zoom)
      if (zoom !== 1) {
        root.style.width = `calc(100vw / ${zoom})`
        root.style.height = `calc(100dvh / ${zoom})`
        root.style.minHeight = `calc(100dvh / ${zoom})`
      } else {
        root.style.width = ''
        root.style.height = ''
        root.style.minHeight = ''
      }
    } else {
      root.style.zoom = ''
      root.style.width = ''
      root.style.height = ''
      root.style.minHeight = ''
    }
  }, [host.mode, host.rootElement, mergedPreferences.pageZoom])

  const shellThemePref: ShellTheme = mergedPreferences.shellTheme
  const activeViewAppearance = mergedPreferences.viewAppearance[presentation]
  const activeViewThemeColor =
    activeViewAppearance?.themeColor || mergedPreferences.themeColor || DEFAULT_PREFERENCES.themeColor
  const inAppLinkColorPref = mergedPreferences.inAppLinkColor || DEFAULT_PREFERENCES.inAppLinkColor
  const externalLinkColorPref = mergedPreferences.externalLinkColor || DEFAULT_PREFERENCES.externalLinkColor

  useLayoutEffect(() => {
    const targets: HTMLElement[] = []
    if (host.rootElement) {
      targets.push(host.rootElement)
    }
    if (host.mode === 'standalone' && typeof document !== 'undefined' && document.documentElement) {
      if (!targets.includes(document.documentElement)) {
        targets.push(document.documentElement)
      }
    }
    if (targets.length === 0) return

    const media =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null

    const applyTheme = () => {
      const resolved: 'light' | 'dark' =
        host.themeSource === 'host' && host.hostTheme
          ? host.hostTheme
          : shellThemePref === 'system'
            ? media?.matches
              ? 'dark'
              : 'light'
            : shellThemePref
      const activeTheme = resolved === 'dark' ? 'black' : 'white'
      const themeColor = activeViewThemeColor
      const themeAccent = readableThemeAccent(themeColor)
      const isDarkSurface = resolved === 'dark'
      const resolvedInAppLink = readableLinkColor(inAppLinkColorPref, isDarkSurface)
      const resolvedExternalLink = readableLinkColor(externalLinkColorPref, isDarkSurface)

      for (const target of targets) {
        if (target.dataset.theme !== activeTheme) {
          target.dataset.theme = activeTheme
        }
        if (target.dataset.shellTheme !== resolved) {
          target.dataset.shellTheme = resolved
        }
        if (target.style.getPropertyValue('--custom-theme-color') !== themeColor) {
          target.style.setProperty('--custom-theme-color', themeColor)
        }
        if (target.style.getPropertyValue('--custom-theme-accent') !== themeAccent) {
          target.style.setProperty('--custom-theme-accent', themeAccent)
        }
        if (target.style.getPropertyValue('--link-inapp-color') !== resolvedInAppLink) {
          target.style.setProperty('--link-inapp-color', resolvedInAppLink)
        }
        if (target.style.getPropertyValue('--link-external-color') !== resolvedExternalLink) {
          target.style.setProperty('--link-external-color', resolvedExternalLink)
        }
      }
    }

    applyTheme()
    if (host.themeSource === 'host' && host.hostTheme) return
    if (shellThemePref !== 'system' || !media) return
    media.addEventListener('change', applyTheme)
    return () => media.removeEventListener('change', applyTheme)
  }, [
    host.mode,
    host.rootElement,
    host.themeSource,
    host.hostTheme,
    shellThemePref,
    activeViewThemeColor,
    inAppLinkColorPref,
    externalLinkColorPref,
  ])

  useEffect(() => {
    if (!host.shortcuts.captureZoom) return
    let zoom = mergedPreferences.pageZoom ?? 1
    const key = (e: KeyboardEvent) => {
      const scopeRoot = host.rootElement ?? resolveScopedRoot()
      if (host.mode === 'embedded') {
        const target = e.target instanceof Node ? e.target : document.activeElement
        if (
          !host.visible ||
          (target && !scopeRoot.contains(target) && !host.portalContainer?.contains(target))
        ) {
          return
        }
      }
      if (e.defaultPrevented || scopeRoot.querySelector('.message-image-dialog,.message-media:fullscreen')) return
      if ((e.metaKey || e.ctrlKey) && ['+', '=', '-', '0'].includes(e.key)) {
        e.preventDefault()
        e.stopPropagation()
        zoom =
          e.key === '0'
            ? 1
            : Math.max(0.75, Math.min(1.5, Math.round((zoom + (e.key === '-' ? -0.1 : 0.1)) * 100) / 100))
        void act('settings.set', { pageZoom: zoom })
      }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [
    host.mode,
    host.visible,
    host.rootElement,
    host.portalContainer,
    host.shortcuts.captureZoom,
    mergedPreferences.pageZoom,
    act,
  ])

  return null
})
