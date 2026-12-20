import { memo, useEffect, useRef, useState } from 'react'
import type { MessageWallpaperSettings } from '../../../shared/message-wallpaper'
import { resolveScopedRoot, useHostRuntime } from '../runtime/hostContext'

function detectDomDarkTheme(
  rootElement?: HTMLElement | null,
  themeSource?: 'self' | 'host',
  hostTheme?: 'light' | 'dark',
): boolean {
  if (themeSource === 'host' && hostTheme) return hostTheme === 'dark'
  if (typeof document === 'undefined' && !rootElement) return false
  const root = rootElement ?? resolveScopedRoot(null)
  if (root.dataset.shellTheme === 'dark') return true
  if (root.dataset.shellTheme === 'light') return false
  return ['default', 'black', 'space', 'midnight', 'sage', 'dark'].includes(root.dataset.theme ?? '')
}

export function wallpaperColors(_settings: Partial<MessageWallpaperSettings> | undefined, _dark: boolean): readonly string[] {
  return []
}

export function wallpaperIsDark(_colors: readonly string[], fallback: boolean): boolean {
  return fallback
}

/** Flat monochrome canvas backdrop shared by Bots and conversation views. */
export const MessageWallpaper = memo(function MessageWallpaper({
  dark,
  className = '',
}: {
  settings?: Partial<MessageWallpaperSettings>
  dark?: boolean
  className?: string
}) {
  const host = useHostRuntime()
  const wallRef = useRef<HTMLDivElement>(null)
  const [, setThemeTick] = useState(0)

  useEffect(() => {
    if (dark !== undefined || typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const target = host.rootElement ?? resolveScopedRoot(wallRef.current)
    const observer = new MutationObserver(() => setThemeTick((t) => t + 1))
    observer.observe(target, { attributes: true, attributeFilter: ['data-theme', 'data-shell-theme'] })
    return () => observer.disconnect()
  }, [dark, host.rootElement])

  const scopedRoot =
    host.rootElement ?? (typeof document !== 'undefined' ? resolveScopedRoot(wallRef.current) : null)
  const effectiveDark = dark ?? detectDomDarkTheme(scopedRoot, host.themeSource, host.hostTheme)
  return (
    <div
      ref={wallRef}
      className={`message-wallpaper ${className}`.trim()}
      aria-hidden="true"
      data-wallpaper-pattern="none"
      data-wallpaper-tone={effectiveDark ? 'dark' : 'light'}
      style={{ background: 'var(--surface-canvas)' }}
    />
  )
})
