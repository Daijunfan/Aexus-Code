import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { translate as uiText, useI18n } from '../i18n'
import type { Store } from '../../../shared/types'
import type { ViewState } from '../../../shared/view'
import { APP_VIEWS } from '../../../shared/app-views'
import { isDarkThemeId, presentationForView } from '../../../shared/preferences'
import { Icon } from './Icon'
import { useCatalog } from './useCatalog'
import { affectsInbox } from '../../../shared/store-changes'
import type { InboxEntry } from '../../../shared/messages'
import {
  hasVisibleModalDialog as checkVisibleModalDialog,
  isSurfaceNodeActive as checkSurfaceNodeActive,
} from '../chat/useMessageSurfaceVisible'
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../chat/telegramRipple'
import { useHubActivities } from '../navigation/hubActivityStore'
import { clientModSymbol, isImeComposing } from '../utils/clientPlatform'

type Action = (cmd: string, args?: Record<string, unknown>) => Promise<any>

export function isSurfaceNodeActive(el: Element | null | undefined): boolean {
  return checkSurfaceNodeActive(el)
}

export function hasVisibleModalDialog(exclude?: Element | null): boolean {
  return checkVisibleModalDialog(exclude)
}

export const TeamViews = memo(function TeamViews({
  store,
  view,
  act,
  groupUnread = 0,
  channelUnread = 0,
}: {
  store: Store
  view: ViewState
  act: Action
  groupUnread?: number
  channelUnread?: number
}) {
  const { language } = useI18n()

  const committedMode = presentationForView(view)
  const [pendingMode, setPendingMode] = useState<string | null>(null)
  const pendingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const navRef = useRef<HTMLElement>(null)
  const pillRef = useRef<HTMLSpanElement>(null)
  const pillPositionedRef = useRef(false)

  const { value: inbox } = useCatalog<InboxEntry>(
    'session.inbox',
    true,
    (event) =>
      event.channel === 'direct:changed' ||
      (event.channel === 'store:changed' && affectsInbox(event.payload)),
    80,
  )
  const unread =
    inbox.filter(
      (entry) =>
        entry.unread && store.sessions.some((card) => card.id === entry.employeeId && !card.deleting),
    ).length + groupUnread
  const hubActivities = useHubActivities()
  const domainPulse = useMemo(() => {
    let news: 'running' | 'attention' | null = null
    for (const item of hubActivities) {
      if (item.status === 'completed') continue
      if (item.domain === 'news') {
        if (item.status === 'attention') news = 'attention'
        else if (!news) news = 'running'
      }
    }
    return { news }
  }, [hubActivities])
  const modKey = clientModSymbol()

  useEffect(() => {
    setPendingMode(null)
    clearTimeout(pendingTimer.current)
  }, [committedMode])

  useEffect(() => () => clearTimeout(pendingTimer.current), [])

  const triggerPending = (id: string) => {
    setPendingMode(id)
    clearTimeout(pendingTimer.current)
    pendingTimer.current = setTimeout(() => setPendingMode(null), 450)
  }

  const viewKindRef = useRef(view.kind)
  viewKindRef.current = view.kind
  const activeMode = pendingMode ?? committedMode
  const select = (id: string) => {
    if (['employee', 'clone', 'plugin'].includes(viewKindRef.current)) triggerPending(id)
    void act('view.select', { id })
  }

  // Sync `.company-header` dark appearance whenever active view/shell theme is dark.
  useLayoutEffect(() => {
    const header = navRef.current?.closest<HTMLElement>('.company-header')
    if (!header) return
    const syncHeaderTheme = () => {
      const root = document.documentElement
      const shellPref = store.preferences?.shellTheme
      const activeViewTheme = store.preferences?.viewAppearance?.[activeMode as 'library' | 'messages' | 'news']?.theme
      const rootDark =
        root.dataset.shellTheme === 'dark' ||
        root.dataset.theme === 'dark' ||
        isDarkThemeId(root.dataset.theme ?? '')
      const prefDark =
        shellPref !== 'system' && isDarkThemeId(activeViewTheme ?? '')
      const isDark = Boolean(rootDark || prefDark)
      if (isDark) header.dataset.headerTheme = 'dark'
      else delete header.dataset.headerTheme
    }
    syncHeaderTheme()
    const observer = new MutationObserver(syncHeaderTheme)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-shell-theme', 'data-presentation'],
    })
    return () => observer.disconnect()
  }, [activeMode, store.preferences?.shellTheme, store.preferences?.viewAppearance])

  // Persistent GPU-composited sliding `.nav-active-pill` driven by ResizeObserver + translate3d.
  useLayoutEffect(() => {
    const nav = navRef.current
    const pill = pillRef.current
    if (!nav || !pill) return

    const updatePill = (animate: boolean) => {
      const activeBtn = nav.querySelector<HTMLElement>('.app-view-button.active')
      if (!activeBtn || nav.offsetWidth === 0) {
        pill.style.opacity = '0'
        return
      }
      const x = activeBtn.offsetLeft
      const w = activeBtn.offsetWidth
      const h = activeBtn.offsetHeight
      if (!animate || !pillPositionedRef.current) {
        pill.dataset.instant = 'true'
      } else {
        delete pill.dataset.instant
      }
      pill.style.width = `${w}px`
      pill.style.height = `${h}px`
      pill.style.transform = `translate3d(${x}px, 0, 0)`
      pill.style.opacity = '1'
      if (!pillPositionedRef.current) {
        pillPositionedRef.current = true
        requestAnimationFrame(() => {
          if (pillRef.current) delete pillRef.current.dataset.instant
        })
      }
    }

    updatePill(pillPositionedRef.current)

    const ro = new ResizeObserver(() => updatePill(false))
    ro.observe(nav)
    for (const child of nav.querySelectorAll<HTMLElement>('.app-view-button')) {
      ro.observe(child)
    }
    return () => ro.disconnect()
  }, [activeMode, language, unread, channelUnread, domainPulse.news])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event) || event.altKey || event.shiftKey) return
      if (!(event.metaKey || event.ctrlKey)) return
      const index = event.key === '1' ? 0 : event.key === '2' ? 1 : event.key === '3' ? 2 : null
      if (index === null || index >= APP_VIEWS.length) return
      if (hasVisibleModalDialog()) return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return
      }
      const mode = APP_VIEWS[index]
      if (!mode) return
      event.preventDefault()
      if (['employee', 'clone', 'plugin'].includes(viewKindRef.current)) triggerPending(mode.id)
      void act('view.select', { id: mode.id })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [act])

  return (
    <nav
      ref={navRef}
      className="company-navigation"
      data-active-view={activeMode}
      data-pill-nav="true"
      aria-label={uiText('Main views')}
      onPointerDownCapture={(event) => handleTelegramRipplePointerDown(event, '.app-view-button')}
      onClickCapture={(event) => handleTelegramRippleClick(event, '.app-view-button')}
    >
      <span ref={pillRef} className="nav-active-pill" aria-hidden="true" />
      {APP_VIEWS.map((mode, index) => {
        const text = uiText(mode.label)
        const pulse = mode.id === 'news' ? domainPulse.news : null
        return (
          <button
            key={mode.id}
            type="button"
            data-view-id={mode.id}
            className={`app-view-button ${mode.id}-view-trigger ${activeMode === mode.id ? 'active' : ''}`}
            aria-label={text}
            title={`${text} · ${modKey}${index + 1}`}
            aria-pressed={activeMode === mode.id}
            onClick={() => select(mode.id)}
          >
            <Icon name={mode.icon} />
            <span>{text}</span>
            {mode.id === 'messages' && unread > 0 && (
              <b className="nav-unread" aria-label={uiText('{0} unread conversations', [unread])}>
                {unread > 99 ? '99+' : unread}
              </b>
            )}
            {mode.id === 'news' && channelUnread > 0 && (
              <b className="nav-unread" aria-label={uiText('{0} unread updates', [channelUnread])}>
                {channelUnread > 99 ? '99+' : channelUnread}
              </b>
            )}
            {pulse && <i className="nav-activity-dot" data-tone={pulse} aria-hidden="true" />}
          </button>
        )
      })}
    </nav>
  )
})
