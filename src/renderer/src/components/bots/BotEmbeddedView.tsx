import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { BotBinding, BotProvider } from '../../../../shared/bot-workers'
import { api } from '../../api'
import { resolveScopedPortalContainer, resolveScopedRoot, useHostRuntime } from '../../runtime/hostContext'
import { BotAvatar } from '../BotAvatar'
import { Icon } from '../Icon'

export type BotEmbeddedViewProps = {
  active: boolean
  id: string
  providerId: 'dots' | 'grokbot'
  provider: BotProvider
  bot?: BotBinding
  providerLabel: string
  url?: string | null
  isZh: boolean
  overlayBlocked?: boolean
  nativeSupported?: boolean
  onBackToNative: () => void
  onSynced?: () => void
}

const BLOCKING_OVERLAY_SELECTOR =
  '.spotlight-backdrop, .cmdk-backdrop, .message-workspace-overlay, .message-image-overlay, .voice-recorder-overlay, .group-editor-overlay, .hub-peek-backdrop, .hub-peek-drawer, .messenger-menu:not([aria-hidden="true"]), .app-select-menu:not([aria-hidden="true"]), .slash-palette, .native-composer-options, .chats-skill-modal-backdrop, .chats-skill-inspect-backdrop, [role="dialog"]:not([aria-hidden="true"]):not([data-state="closed"]), [role="alertdialog"]:not([aria-hidden="true"])'

function hasBlockingDomOverlay(hostEl: HTMLElement | null, portalEl?: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false
  const scopedRoot = resolveScopedRoot(hostEl)
  const scopedPortal = portalEl ?? resolveScopedPortalContainer(hostEl)
  const containers = new Set<ParentNode>([scopedRoot])
  if (scopedPortal && !scopedRoot.contains(scopedPortal)) {
    containers.add(scopedPortal)
  }
  for (const container of containers) {
    for (const node of container.querySelectorAll<HTMLElement>(BLOCKING_OVERLAY_SELECTOR)) {
      if (!node.isConnected) continue
      if (hostEl && hostEl.contains(node)) continue
      if (
        node.closest(
          '[hidden], [inert], [aria-hidden="true"], [data-view-frozen="true"], [data-host-visible="false"], [data-phase="exit"]',
        )
      ) {
        continue
      }
      const style = getComputedStyle(node)
      if (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
        return true
      }
    }
  }
  return false
}

function measureBounds(el: HTMLElement): { x: number; y: number; width: number; height: number } | null {
  const rect = el.getBoundingClientRect()
  const scopedRoot = resolveScopedRoot(el)
  const cssZoom = parseFloat(scopedRoot.style.zoom || getComputedStyle(scopedRoot).zoom) || 1
  const x = Math.round(rect.left * cssZoom)
  const y = Math.round(rect.top * cssZoom)
  const width = Math.round(rect.width * cssZoom)
  const height = Math.round(rect.height * cssZoom)
  if (width < 24 || height < 24) return null
  return { x, y, width, height }
}

export const BotEmbeddedView = memo(function BotEmbeddedView({
  active,
  id,
  providerId,
  provider,
  bot,
  providerLabel,
  url,
  isZh,
  overlayBlocked = false,
  nativeSupported = api.mode !== 'web',
  onBackToNative,
  onSynced,
}: BotEmbeddedViewProps) {
  const hostRuntime = useHostRuntime()
  const hostRef = useRef<HTMLDivElement>(null)
  const attachedRef = useRef(false)
  const lastBoundsRef = useRef<string>('')
  const onSyncedRef = useRef(onSynced)
  onSyncedRef.current = onSynced
  const [domBlocked, setDomBlocked] = useState(false)
  const [domHostHidden, setDomHostHidden] = useState(false)
  const [loading, setLoading] = useState(false)
  const [syncingChrome, setSyncingChrome] = useState(false)
  const [liveUrl, setLiveUrl] = useState(url || '')
  const [error, setError] = useState('')

  useEffect(() => {
    setLiveUrl(url || '')
  }, [url, id])

  useEffect(() => {
    if (!active || !nativeSupported) {
      setDomBlocked(false)
      setDomHostHidden(false)
      return
    }
    const check = () => {
      const anchor = hostRef.current ?? hostRuntime.rootElement
      const scopedRoot = resolveScopedRoot(anchor)
      const hostHidden = scopedRoot.dataset.hostVisible === 'false'
      setDomHostHidden((prev) => (prev === hostHidden ? prev : hostHidden))
      const blocked = hasBlockingDomOverlay(hostRef.current, hostRuntime.portalContainer)
      setDomBlocked((prev) => (prev === blocked ? prev : blocked))
    }
    check()
    const observer = new MutationObserver(check)
    const observeOpts: MutationObserverInit = {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'hidden',
        'inert',
        'aria-hidden',
        'aria-modal',
        'data-phase',
        'data-host-visible',
        'class',
        'style',
      ],
    }
    const anchor = hostRef.current ?? hostRuntime.rootElement
    const scopedRoot = resolveScopedRoot(anchor)
    const scopedPortal = hostRuntime.portalContainer ?? resolveScopedPortalContainer(anchor)
    observer.observe(scopedRoot, observeOpts)
    if (scopedPortal && !scopedRoot.contains(scopedPortal)) {
      observer.observe(scopedPortal, observeOpts)
    }
    window.addEventListener('shell:overlay-open', check)
    return () => {
      observer.disconnect()
      window.removeEventListener('shell:overlay-open', check)
    }
  }, [active, hostRuntime.portalContainer, hostRuntime.rootElement, nativeSupported])

  const shouldAttach =
    active && hostRuntime.visible && !domHostHidden && nativeSupported && !overlayBlocked && !domBlocked

  const detach = useCallback(() => {
    if (!attachedRef.current) return
    attachedRef.current = false
    lastBoundsRef.current = ''
    void api.call('bot.webview-detach', { key: `bot:${id}` }).catch(() => {})
  }, [id])

  useEffect(() => {
    if (!shouldAttach) {
      detach()
      return
    }
    const host = hostRef.current
    if (!host) return
    if (
      resolveScopedRoot(host).dataset.hostVisible === 'false' ||
      hasBlockingDomOverlay(host, hostRuntime.portalContainer)
    ) {
      detach()
      return
    }

    let cancelled = false
    let rafId = 0

    const syncBounds = (initial: boolean) => {
      if (cancelled || !hostRef.current) return
      const bounds = measureBounds(hostRef.current)
      if (!bounds) {
        detach()
        return
      }
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
      if (!initial && attachedRef.current && key === lastBoundsRef.current) return
      lastBoundsRef.current = key

      if (!attachedRef.current) {
        attachedRef.current = true
        setLoading(true)
        setError('')
        void api
          .call<{ ok?: boolean; url?: string }>('bot.webview-attach', {
            id,
            providerId,
            ...(url ? { url } : {}),
            bounds,
          })
          .then((res) => {
            if (cancelled) {
              attachedRef.current = false
              void api.call('bot.webview-detach', { key: `bot:${id}` }).catch(() => {})
              return
            }
            if (res?.url) setLiveUrl(res.url)
            setLoading(false)
            onSyncedRef.current?.()
          })
          .catch((cause) => {
            if (cancelled) return
            attachedRef.current = false
            setLoading(false)
            setError((cause as Error).message)
          })
      } else {
        void api.call('bot.webview-bounds', bounds).catch(() => {})
      }
    }

    const scheduleSync = () => {
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        rafId = 0
        syncBounds(false)
      })
    }

    syncBounds(true)
    const ro = new ResizeObserver(scheduleSync)
    ro.observe(host)
    window.addEventListener('resize', scheduleSync, { passive: true })
    window.addEventListener('scroll', scheduleSync, { passive: true, capture: true })

    const onVisibility = () => {
      if (document.hidden) detach()
      else syncBounds(true)
    }
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      cancelled = true
      if (rafId) cancelAnimationFrame(rafId)
      ro.disconnect()
      window.removeEventListener('resize', scheduleSync)
      window.removeEventListener('scroll', scheduleSync, true)
      document.removeEventListener('visibilitychange', onVisibility)
      detach()
    }
  }, [shouldAttach, hostRuntime.portalContainer, id, providerId, url, detach])

  const handleReload = () => {
    const targetUrl = liveUrl || url || ''
    if (!targetUrl) return
    setLoading(true)
    setError('')
    void api
      .call<{ url?: string }>('bot.webview-navigate', {
        url: targetUrl,
        key: `bot:${id}`,
      })
      .then((res) => {
        if (res?.url) setLiveUrl(res.url)
        setLoading(false)
      })
      .catch((cause) => {
        setLoading(false)
        setError((cause as Error).message)
      })
  }

  const handleOpenAuth = () => {
    setError('')
    void api
      .call('bot.auth-open', {
        providerId,
        ...(liveUrl || url ? { url: liveUrl || url } : {}),
      })
      .catch((cause) => setError((cause as Error).message))
  }

  const handleSyncChrome = () => {
    setSyncingChrome(true)
    setError('')
    void api
      .call('bot.sync-chrome-auth', { providerId })
      .then(() => {
        handleReload()
      })
      .catch((cause) => setError((cause as Error).message))
      .finally(() => setSyncingChrome(false))
  }

  const displayHost = (() => {
    try {
      return liveUrl ? new URL(liveUrl).host + new URL(liveUrl).pathname.slice(0, 36) : providerLabel
    } catch {
      return liveUrl || providerLabel
    }
  })()

  return (
    <div className="bot-embedded-view" data-bot-embedded-view="true">
      <div className="bot-embedded-bar">
        <div className="bot-embedded-meta">
          <span className="bot-embedded-avatar" aria-hidden="true">
            <BotAvatar provider={provider} bot={bot} state="idle" />
          </span>
          <strong>{providerLabel}</strong>
          <span className="bot-embedded-url" title={liveUrl || providerLabel}>
            <Icon name="lock" />
            <span>{displayHost}</span>
          </span>
          {loading && (
            <span className="bot-embedded-status" role="status">
              {isZh ? '加载中…' : 'Loading…'}
            </span>
          )}
        </div>
        <div className="bot-embedded-actions">
          {nativeSupported && (
            <button
              type="button"
              className="bot-embedded-btn"
              onClick={handleReload}
              disabled={loading}
              title={isZh ? '刷新网页端' : 'Reload official web view'}
            >
              <Icon name="refresh" />
              <span>{isZh ? '刷新' : 'Reload'}</span>
            </button>
          )}
          {nativeSupported && (
            <button
              type="button"
              className="bot-embedded-btn"
              onClick={handleSyncChrome}
              disabled={loading || syncingChrome}
              title={isZh ? '从 Chrome 导入当前平台登录态并刷新页面' : 'Sync credentials from Chrome and reload'}
            >
              <Icon name="cloud-download" />
              <span>{syncingChrome ? (isZh ? '同步中…' : 'Syncing…') : (isZh ? '同步 Chrome' : 'Sync Chrome')}</span>
            </button>
          )}
          {nativeSupported && (
            <button
              type="button"
              className="bot-embedded-btn"
              onClick={handleOpenAuth}
              title={isZh ? '在独立登录窗口中登录或验证账号' : 'Open sign-in window'}
            >
              <Icon name="key" />
              <span>{isZh ? '登录窗口' : 'Sign in'}</span>
            </button>
          )}
          {(liveUrl || url) && (
            <button
              type="button"
              className="bot-embedded-icon-btn"
              onClick={() => void api.openExternal(liveUrl || url!)}
              title={isZh ? '在外部浏览器打开' : 'Open in external browser'}
              aria-label={isZh ? '在外部浏览器打开' : 'Open in external browser'}
            >
              <Icon name="link-external" />
            </button>
          )}
          <button
            type="button"
            className="bot-embedded-btn is-primary"
            onClick={onBackToNative}
          >
            <Icon name="comment-discussion" />
            <span>{isZh ? '返回对话' : 'Back to Chat'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="bot-embedded-error" role="alert">
          <Icon name="warning" />
          <span>{error}</span>
          <button type="button" className="bot-embedded-btn" onClick={handleReload}>
            {isZh ? '重试' : 'Retry'}
          </button>
        </div>
      )}

      <div ref={hostRef} className="bot-embedded-host" data-webview-attached={shouldAttach ? 'true' : undefined}>
        {!nativeSupported ? (
          <div className="bot-embedded-placeholder">
            <Icon name="globe" />
            <h3>{isZh ? '桌面端内置网页视图' : 'Desktop Embedded Web View'}</h3>
            <p>
              {isZh
                ? '当前为浏览器远程访问模式，内置官方网页视图仅在 Aexus Bot 桌面客户端中可用。'
                : 'Embedded official web view is available in the Aexus Bot desktop app.'}
            </p>
            {(liveUrl || url) && (
              <button type="button" className="bot-embedded-btn is-primary" onClick={() => void api.openExternal(liveUrl || url!)}>
                <Icon name="link-external" />
                <span>{isZh ? `打开 ${providerLabel}` : `Open ${providerLabel}`}</span>
              </button>
            )}
          </div>
        ) : overlayBlocked || domBlocked ? (
          <div className="bot-embedded-placeholder is-paused">
            <Icon name="globe" />
            <span>{isZh ? '已暂时隐藏网页视图以显示弹窗/菜单' : 'Web view paused while overlay is open'}</span>
          </div>
        ) : (
          <div className="bot-embedded-placeholder is-loading">
            <Icon name="globe" />
            <span>{isZh ? `正在加载 ${providerLabel} 官方网页端…` : `Loading official ${providerLabel}…`}</span>
          </div>
        )}
      </div>
    </div>
  )
})
