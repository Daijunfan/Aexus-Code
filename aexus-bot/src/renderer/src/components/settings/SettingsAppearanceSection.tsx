import { useEffect, useRef, useState, type CSSProperties } from 'react'
import {
  DEFAULT_EXTERNAL_LINK_COLOR,
  DEFAULT_IN_APP_LINK_COLOR,
  EXTERNAL_LINK_PRESETS,
  IN_APP_LINK_PRESETS,
  readableLinkColor,
  type Preferences,
  type PreferencesPatch,
  type ShellTheme,
} from '../../../../shared/preferences'
import { api } from '../../api'
import { translate as uiText } from '../../i18n'
import { resolveScopedRoot, useHostRuntime } from '../../runtime/hostContext'
import { isClientMac } from '../../utils/clientPlatform'
import { AppSelect } from '../AppSelect'
import { Icon } from '../Icon'

export function SettingsAppearanceSection({
  language,
  draft,
  onResetView,
  onResetShared,
  onSelectShellTheme,
  onAutoUpdate,
}: {
  language: string
  draft: Preferences
  onResetView: () => void
  onResetShared: () => void
  onSelectShellTheme: (theme: ShellTheme) => void
  onAutoUpdate: (patch: PreferencesPatch, debounceMs?: number) => void
}) {
  const zoomTitle = isClientMac()
    ? uiText('⌘ + to zoom in, ⌘ − to zoom out, ⌘ 0 to reset. Applies to text, controls and terminals.')
    : uiText('Ctrl + to zoom in, Ctrl − to zoom out, Ctrl 0 to reset. Applies to text, controls and terminals.')
  const zoomPercent = Math.round(((draft.pageZoom - 0.75) / (1.5 - 0.75)) * 100)

  const host = useHostRuntime()
  const sectionRef = useRef<HTMLElement>(null)
  const [, setThemeTick] = useState(0)

  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const target = host.rootElement ?? resolveScopedRoot(sectionRef.current)
    const observer = new MutationObserver(() => setThemeTick((v) => v + 1))
    observer.observe(target, { attributes: true, attributeFilter: ['data-shell-theme', 'data-theme'] })
    return () => observer.disconnect()
  }, [host.rootElement])

  const scopedRoot =
    host.rootElement ?? (typeof document !== 'undefined' ? resolveScopedRoot(sectionRef.current) : null)
  const scopedDark =
    Boolean(scopedRoot) &&
    (scopedRoot!.dataset.shellTheme === 'dark' ||
      (!scopedRoot!.dataset.shellTheme &&
        ['default', 'black', 'space', 'midnight', 'sage', 'dark'].includes(scopedRoot!.dataset.theme ?? '')))
  const shellTheme =
    draft.shellTheme === 'system'
      ? 'system'
      : host.themeSource === 'host' && host.hostTheme
        ? host.hostTheme
        : draft.shellTheme
  const darkSurface = shellTheme === 'dark' || (shellTheme === 'system' && scopedDark)
  const inAppHex = (draft.inAppLinkColor || DEFAULT_IN_APP_LINK_COLOR).toLowerCase()
  const extHex = (draft.externalLinkColor || DEFAULT_EXTERNAL_LINK_COLOR).toLowerCase()
  const previewInApp = readableLinkColor(inAppHex, darkSurface)
  const previewExt = readableLinkColor(extHex, darkSurface)
  const linkColorsModified =
    inAppHex !== DEFAULT_IN_APP_LINK_COLOR.toLowerCase() ||
    extHex !== DEFAULT_EXTERNAL_LINK_COLOR.toLowerCase()

  return (
    <>
      <section
        ref={sectionRef}
        id="settings-view-panel"
        className="settings-view-section settings-card"
        role="tabpanel"
        aria-labelledby="settings-header-title"
      >
        <div className="settings-section-heading">
          <div className="settings-card-title-group">
            <span className="settings-card-icon" aria-hidden="true">
              <Icon name="color-mode" />
            </span>
            <div>
              <h3>{language === 'zh-CN' ? '外观主题' : 'Appearance'}</h3>
              <p>
                {language === 'zh-CN'
                  ? '极简黑白界面，应用于 Bots 与资源库'
                  : 'Minimalist monochrome theme across Bots and Library'}
              </p>
            </div>
          </div>
          <div className="settings-card-actions">
            <button type="button" className="settings-ghost-btn" onClick={onResetView}>
              {uiText('Reset appearance')}
            </button>
          </div>
        </div>

        <div
          className="settings-mono-themes"
          role="group"
          aria-label={language === 'zh-CN' ? '外观主题' : 'Appearance'}
        >
          {(
            [
              {
                id: 'light' as ShellTheme,
                label: language === 'zh-CN' ? '浅色' : 'Light',
                sub: language === 'zh-CN' ? '纯白画布 · 高对比深字' : 'Pure white canvas',
              },
              {
                id: 'dark' as ShellTheme,
                label: language === 'zh-CN' ? '深色' : 'Dark',
                sub: language === 'zh-CN' ? '纯黑画布 · 柔和浅字' : 'Pure dark canvas',
              },
              {
                id: 'system' as ShellTheme,
                label: language === 'zh-CN' ? '跟随系统' : 'System',
                sub: language === 'zh-CN' ? '随系统外观自动切换' : 'Match OS appearance',
              },
            ] as const
          ).map((opt) => {
            const active = shellTheme === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                className={`settings-mono-theme-card${active ? ' is-active' : ''}`}
                data-shell-theme-option={opt.id}
                aria-pressed={active}
                onClick={() => {
                  if (host.themeSource === 'host') {
                    const prefersDark =
                      typeof window !== 'undefined' &&
                      typeof window.matchMedia === 'function' &&
                      window.matchMedia('(prefers-color-scheme: dark)').matches
                    const resolved =
                      opt.id === 'dark' ? 'dark' : opt.id === 'light' ? 'light' : prefersDark ? 'dark' : 'light'
                    window.__aexusHostControl?.setTheme(resolved)
                  }
                  onSelectShellTheme(opt.id)
                }}
              >
                <span className={`settings-mono-thumb is-${opt.id}`} aria-hidden="true">
                  <span className="mono-thumb-rail" />
                  <span className="mono-thumb-main">
                    <i className="mono-thumb-line is-title" />
                    <i className="mono-thumb-line is-body" />
                    <i className="mono-thumb-line is-short" />
                  </span>
                </span>
                <span className="settings-mono-theme-meta">
                  <strong>{opt.label}</strong>
                  <small>{opt.sub}</small>
                </span>
                {active && (
                  <span className="settings-mono-theme-check" aria-hidden="true">
                    <Icon name="check" />
                  </span>
                )}
              </button>
            )
          })}
        </div>

        <details className="settings-link-colors-fold">
          <summary className="settings-link-colors-summary">
            <span>{uiText('Link colors')}</span>
            <span className="settings-link-colors-dots" aria-hidden="true">
              <i style={{ backgroundColor: previewInApp }} />
              <i style={{ backgroundColor: previewExt }} />
            </span>
          </summary>
          <div className="settings-link-colors" data-settings-link-colors="true">
            <div className="settings-link-colors-head">
              <h4 className="settings-theme-group-label">{uiText('Link colors')}</h4>
              {linkColorsModified && (
                <button
                  type="button"
                  className="settings-link-reset-btn"
                  onClick={() =>
                    onAutoUpdate({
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
                <span className="settings-link-preview-sep" aria-hidden="true">
                  ·
                </span>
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
                      onClick={() => onAutoUpdate({ inAppLinkColor: hex })}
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
                  onChange={(event) => onAutoUpdate({ inAppLinkColor: event.target.value }, 160)}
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
                      onClick={() => onAutoUpdate({ externalLinkColor: hex })}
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
                  onChange={(event) => onAutoUpdate({ externalLinkColor: event.target.value }, 160)}
                />
                <output className="settings-link-hex">{extHex.toUpperCase()}</output>
              </div>
            </div>
          </div>
        </details>
      </section>

      <section id="settings-shared" className="settings-shared settings-card" aria-label={uiText('Shared settings')}>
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
          <button type="button" className="settings-ghost-btn" onClick={onResetShared}>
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
              onChange={(event) => onAutoUpdate({ language: event.target.value as Preferences['language'] })}
            >
              <option value="en">English</option>
              <option value="zh-CN">简体中文</option>
            </AppSelect>
          </div>

          <label className="settings-range settings-row-range">
            <span className="settings-range-head">
              <span className="settings-row-copy">
                <strong>{uiText('Page size')}</strong>
                <small>
                  {uiText('Scale interface text and controls')} · {uiText('Double-click slider to reset')}
                </small>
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
              onDoubleClick={() => onAutoUpdate({ pageZoom: 1 })}
              onChange={(event) => onAutoUpdate({ pageZoom: +event.target.value }, 180)}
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
                onChange={(event) => onAutoUpdate({ keepBackgroundTasksRunning: event.target.checked })}
              />
            </label>
          )}
        </div>
      </section>
    </>
  )
}
