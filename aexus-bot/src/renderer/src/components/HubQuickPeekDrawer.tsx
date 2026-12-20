import '../styles/hub-bridge.css'
import '../styles/channels.css'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowUpRight,
  GripVertical,
  Loader2,
  MessageSquare,
  Pin,
  PinOff,
  X,
} from 'lucide-react'
import { plainMessagePreview, type MessengerMessage, type MessengerResults } from '../../../shared/messenger'
import {
  hubEntityDomain,
  hubEntityKey,
  hubEntitySummaryLabel,
  type HubEntityRef,
} from '../../../shared/hub-entity'
import { api } from '../api'
import { emitAmbientFeedback } from '../chat/ambientFeedback'
import { askBotWithContext } from '../chat/askBotWithContext'
import { hasVisibleModalDialog } from '../chat/useMessageSurfaceVisible'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import {
  closeHubSplit,
  fetchHubEntityPreview,
  getHubSplitOrigin,
  openHubEntity,
  peekCachedHubEntityPreview,
  pinHubSplit,
  setHubSplitWidth,
  useHubSplitState,
  type HubEntityPreview,
  type HubNavigationOrigin,
} from '../navigation/hubRouter'
import { isImeComposing } from '../utils/clientPlatform'
import { resolveScopedRoot, useHostRootElement, usePortalContainer } from '../runtime/hostContext'
import { entityContextPills, HubQuickPeekBody, renderDomainIcon } from './HubQuickPeekBody'

const EXIT_DURATION_MS = 165
const DEFAULT_PINNED_WIDTH_RATIO = 0.42

export function HubSplitStage() {
  useI18n()
  const portalTarget = usePortalContainer()
  const hostRoot = useHostRootElement()
  const isZh = interfaceLanguage() === 'zh-CN'
  const splitState = useHubSplitState()
  const activeRef = splitState.open ? splitState.ref : null
  const activeOrigin = activeRef ? getHubSplitOrigin() : undefined

  const [renderedRef, setRenderedRef] = useState<HubEntityRef | null>(activeRef)
  const [renderedOrigin, setRenderedOrigin] = useState<HubNavigationOrigin | undefined>(activeOrigin)
  const [phase, setPhase] = useState<'idle' | 'enter' | 'exit'>(activeRef ? 'enter' : 'idle')
  const [preview, setPreview] = useState<HubEntityPreview | null>(() =>
    activeRef ? peekCachedHubEntityPreview(activeRef) : null,
  )
  const [loading, setLoading] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [busyAction, setBusyAction] = useState<'ask' | null>(null)
  const [savedClips, setSavedClips] = useState<MessengerMessage[]>([])
  const [savedClipsLoading, setSavedClipsLoading] = useState(false)
  const [clipBusy, setClipBusy] = useState<Record<string, 'ask' | 'unsave'>>({})
  const drawerRef = useRef<HTMLElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const activeKeyRef = useRef('')

  const entityKey = activeRef ? hubEntityKey(activeRef) : ''
  activeKeyRef.current = activeRef ? entityKey : ''

  useEffect(() => {
    if (activeRef) {
      if (!renderedRef && typeof document !== 'undefined') {
        const activeEl = document.activeElement
        previousFocusRef.current = activeEl instanceof HTMLElement ? activeEl : null
      }
      setRenderedRef(activeRef)
      setRenderedOrigin(activeOrigin)
      setBusyAction(null)
      if (!splitState.pinned && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('shell:overlay-open'))
      }
      const raf = requestAnimationFrame(() => {
        setPhase('enter')
        if (!splitState.pinned) {
          closeBtnRef.current?.focus({ preventScroll: true })
        }
      })
      return () => cancelAnimationFrame(raf)
    }

    if (!renderedRef) return
    setPhase('exit')
    const timer = setTimeout(() => {
      setRenderedRef(null)
      setRenderedOrigin(undefined)
      setPhase('idle')
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev && prev.isConnected) {
        try {
          prev.focus({ preventScroll: true })
        } catch {}
      }
    }, EXIT_DURATION_MS)
    return () => clearTimeout(timer)
  }, [activeRef, entityKey, splitState.pinned])

  useEffect(() => {
    if (!activeRef) return
    const targetRef = activeRef
    const cached = peekCachedHubEntityPreview(targetRef)
    setPreview(cached)
    if (cached && (cached.body || cached.excerpt)) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    void fetchHubEntityPreview(targetRef)
      .then((res) => {
        if (!alive) return
        setPreview(res)
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [activeRef, entityKey])

  const isSavedClips = activeRef?.kind === 'library' && activeRef.section === 'saved-clips'

  useEffect(() => {
    if (!isSavedClips) {
      setSavedClips([])
      setSavedClipsLoading(false)
      return
    }
    let alive = true
    const loadClips = async (initial = false) => {
      if (initial) setSavedClipsLoading(true)
      try {
        const res = await api.call<MessengerResults>('messenger.search', { filter: 'saved', limit: 24 })
        if (alive) setSavedClips(Array.isArray(res?.messages) ? res.messages : [])
      } catch {
        if (alive && initial) setSavedClips([])
      } finally {
        if (alive && initial) setSavedClipsLoading(false)
      }
    }
    void loadClips(true)
    const off = api.onEvent((event) => {
      if (event.channel === 'chat:changed' || event.channel === 'direct:changed' || event.channel === 'messenger:changed') {
        void loadClips(false)
      }
    })
    return () => {
      alive = false
      off()
    }
  }, [isSavedClips, entityKey])

  useEffect(() => {
    if (!activeRef || splitState.pinned) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event)) return
      if (event.key !== 'Escape') return
      if (hasVisibleModalDialog(drawerRef.current)) return
      event.preventDefault()
      event.stopPropagation()
      closeHubSplit()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [activeRef, splitState.pinned])

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || typeof window === 'undefined') return
    event.preventDefault()
    event.stopPropagation()
    setResizing(true)
    const onMove = (moveEvent: PointerEvent) => {
      const scopeEl = hostRoot ?? resolveScopedRoot(drawerRef.current ?? portalTarget)
      const box = scopeEl.dataset.hostMode === 'embedded' ? scopeEl.getBoundingClientRect() : null
      const vw = Math.max(320, box && box.width > 0 ? box.width : window.innerWidth)
      const rightEdge = box && box.width > 0 ? box.right : window.innerWidth
      const nextRatio = (rightEdge - moveEvent.clientX) / vw
      setHubSplitWidth(nextRatio)
    }
    const onUp = () => {
      setResizing(false)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const ref: HubEntityRef | null = activeRef ?? renderedRef
  const origin = activeRef ? activeOrigin : renderedOrigin
  const showingSavedClips = Boolean(ref?.kind === 'library' && ref.section === 'saved-clips')

  const handleOpenSavedClip = (msg: MessengerMessage) => {
    const previewText = plainMessagePreview(msg.text || '') || msg.files?.[0]?.name || msg.conversationTitle
    void openHubEntity(
      {
        kind: 'chat',
        conversation: msg.conversation,
        messageId: msg.id,
        title: msg.conversationTitle || previewText,
      },
      { mode: 'jump', origin },
    )
  }

  const handleAskBotSavedClip = async (msg: MessengerMessage) => {
    const clipKey = `${msg.conversation}/${msg.id}`
    if (clipBusy[clipKey]) return
    const title = msg.conversationTitle || msg.author
    setClipBusy((prev) => ({ ...prev, [clipKey]: 'ask' }))
    try {
      await askBotWithContext({
        title,
        text: msg.text.trim() || plainMessagePreview(msg.text || '') || title,
        sourceRef: {
          kind: 'chat',
          conversation: msg.conversation,
          messageId: msg.id,
          title,
        },
        origin,
      })
    } finally {
      setClipBusy((prev) => {
        const next = { ...prev }
        delete next[clipKey]
        return next
      })
    }
  }

  const handleUnsaveClip = async (msg: MessengerMessage) => {
    const clipKey = `${msg.conversation}/${msg.id}`
    if (clipBusy[clipKey]) return
    setClipBusy((prev) => ({ ...prev, [clipKey]: 'unsave' }))
    try {
      await api.call('messenger.message', {
        conversation: msg.conversation,
        id: msg.id,
        patch: { saved: false },
      })
      setSavedClips((prev) => prev.filter((item) => !(item.conversation === msg.conversation && item.id === msg.id)))
      emitAmbientFeedback({
        icon: 'bookmark',
        tone: 'info',
        label: uiText('Remove from saved'),
      })
    } finally {
      setClipBusy((prev) => {
        const next = { ...prev }
        delete next[clipKey]
        return next
      })
    }
  }

  const derived = useMemo(() => {
    if (!ref) return null
    const domain = hubEntityDomain(ref)
    const domainLabel =
      domain === 'bots'
        ? isZh
          ? 'Bots · 会话'
          : 'Bots · Chat'
        : domain === 'news'
          ? isZh
            ? 'Channels · 频道'
            : 'Channels · Feeds'
          : isZh
            ? 'Library · 知识馆藏'
            : 'Library · Files & Clips'
    const viewName = uiText(domain === 'bots' ? 'Bots' : domain === 'news' ? 'Channels' : 'Library')
    const currentPresentation =
      typeof document !== 'undefined'
        ? (hostRoot ?? resolveScopedRoot(portalTarget)).dataset.presentation
        : undefined
    const inSameDomain =
      (splitState.sourceDomain !== undefined && splitState.sourceDomain === domain) ||
      (domain === 'news' && currentPresentation === 'news') ||
      (domain === 'bots' && currentPresentation === 'messages') ||
      (domain === 'library' && currentPresentation === 'library')
    const openFullLabel =
      inSameDomain && domain === 'news'
        ? isZh
          ? '在频道中定位'
          : 'Locate in Channel'
        : isZh
          ? `在 ${viewName} 中打开完整视图`
          : `Open Full View in ${viewName}`
    const title = preview?.title || hubEntitySummaryLabel(ref, isZh)
    const bodyText = preview?.body || preview?.excerpt || ('quote' in ref && ref.quote ? ref.quote : '')
    const contextPills = entityContextPills(ref, isZh)
    return { domain, domainLabel, viewName, openFullLabel, inSameDomain, title, bodyText, contextPills }
  }, [ref, preview, isZh, splitState.sourceDomain, hostRoot, portalTarget])

  if (!ref || !derived || typeof document === 'undefined') return null

  const quoteHighlight =
    'quote' in ref && ref.quote && preview?.body && preview.body !== ref.quote ? ref.quote : ''
  const widthPct = `${Math.round(splitState.widthRatio * 1000) / 10}%`

  const backdropStyle: CSSProperties | undefined = splitState.pinned
    ? {
        backgroundColor: 'transparent',
        pointerEvents: 'none',
        padding: 0,
      }
    : undefined

  const drawerStyle: CSSProperties = splitState.pinned
    ? {
        pointerEvents: 'auto',
        width: `clamp(320px, ${widthPct}, calc(var(--aexus-vw, 100vw) * 0.72))`,
        height: 'var(--aexus-vh, 100dvh)',
        maxHeight: 'var(--aexus-vh, 100dvh)',
        borderRadius: '14px 0 0 14px',
        borderRight: 'none',
        borderTop: 'none',
        borderBottom: 'none',
        transition: resizing ? 'none' : undefined,
      }
    : {
        width: `clamp(360px, ${widthPct}, calc(var(--aexus-vw, 100vw) - 24px))`,
        transition: resizing ? 'none' : undefined,
      }

  const handleOpenFull = () => {
    void openHubEntity(ref, { mode: 'jump', origin })
  }

  const handleAskBot = async () => {
    if (busyAction) return
    const runKey = hubEntityKey(ref)
    setBusyAction('ask')
    try {
      await askBotWithContext({
        title: derived.title,
        text: derived.bodyText || derived.title,
        url: preview?.url,
        sourceRef: ref,
        channelPost: preview?.channelPost,
        origin,
      })
    } finally {
      if (activeKeyRef.current === runKey) {
        setBusyAction(null)
      }
    }
  }

  return createPortal(
    <div
      className="hub-peek-backdrop"
      style={backdropStyle}
      data-phase={phase === 'enter' ? 'enter' : 'exit'}
      data-hub-peek-open={phase === 'enter' ? 'true' : 'false'}
      data-hub-split-pinned={splitState.pinned ? 'true' : 'false'}
      onMouseDown={(event) => {
        if (!splitState.pinned && event.target === event.currentTarget) {
          closeHubSplit()
        }
      }}
    >
      <aside
        ref={drawerRef}
        className="hub-peek-drawer"
        style={drawerStyle}
        role="complementary"
        aria-label={isZh ? `双栏共读：${derived.title}` : `Co-Read Split: ${derived.title}`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={isZh ? '拖拽调整双栏宽度' : 'Drag to resize split pane'}
          title={isZh ? '拖拽调整宽度 · 双击恢复 42%' : 'Drag to resize · Double-click to reset to 42%'}
          onPointerDown={handleResizePointerDown}
          onDoubleClick={() => setHubSplitWidth(DEFAULT_PINNED_WIDTH_RATIO)}
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: 10,
            cursor: 'col-resize',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 4,
            opacity: resizing ? 0.9 : 0.35,
          }}
        >
          <GripVertical size={12} strokeWidth={1.8} />
        </div>

        <header className="hub-peek-header">
          <span className="hub-peek-domain-badge" data-domain={derived.domain}>
            {renderDomainIcon(ref)}
            <span>{derived.domainLabel}</span>
          </span>
          <div className="hub-peek-header-actions">
            <button
              type="button"
              className="hub-peek-icon-btn"
              data-hub-split-pin={splitState.pinned ? 'true' : 'false'}
              aria-pressed={splitState.pinned}
              onClick={() => pinHubSplit(!splitState.pinned)}
              title={
                splitState.pinned
                  ? isZh
                    ? '取消固定分屏'
                    : 'Unpin co-read split'
                  : isZh
                    ? '固定为右侧 42% 双栏共读'
                    : 'Pin as 42% co-read split'
              }
              aria-label={splitState.pinned ? (isZh ? '取消固定分屏' : 'Unpin split') : isZh ? '固定双栏共读' : 'Pin split'}
              style={
                splitState.pinned
                  ? {
                      color: 'var(--accent, #2563eb)',
                      backgroundColor: 'color-mix(in srgb, var(--accent, #2563eb) 14%, transparent)',
                    }
                  : undefined
              }
            >
              {splitState.pinned ? <PinOff size={14} strokeWidth={1.9} /> : <Pin size={14} strokeWidth={1.9} />}
            </button>
            <button
              type="button"
              className="hub-peek-icon-btn"
              onClick={handleOpenFull}
              title={derived.openFullLabel}
              aria-label={derived.openFullLabel}
            >
              <ArrowUpRight size={15} strokeWidth={1.9} />
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className="hub-peek-icon-btn"
              data-hub-peek-close="true"
              onClick={() => closeHubSplit()}
              title={
                splitState.pinned
                  ? isZh
                    ? '关闭分屏'
                    : 'Close Split Stage'
                  : isZh
                    ? '关闭速览 (Esc)'
                    : 'Close Split Stage (Esc)'
              }
              aria-label={isZh ? '关闭分屏' : 'Close Split Stage'}
            >
              <X size={15} strokeWidth={1.9} />
            </button>
          </div>
        </header>

        <HubQuickPeekBody
          isZh={isZh}
          title={derived.title}
          bodyText={derived.bodyText}
          contextPills={derived.contextPills}
          preview={preview}
          origin={origin}
          quoteHighlight={quoteHighlight}
          showingSavedClips={showingSavedClips}
          savedClips={savedClips}
          savedClipsLoading={savedClipsLoading}
          loading={loading}
          clipBusy={clipBusy}
          onOpenSavedClip={handleOpenSavedClip}
          onAskBotSavedClip={(msg) => void handleAskBotSavedClip(msg)}
          onUnsaveClip={(msg) => void handleUnsaveClip(msg)}
        />

        <footer className="hub-peek-footer">
          <div className="hub-flow-actions">
            <button
              type="button"
              className="hub-flow-btn"
              data-hub-peek-action="ask-bot"
              disabled={busyAction !== null}
              onClick={() => void handleAskBot()}
            >
              {busyAction === 'ask' ? (
                <Loader2 size={13} strokeWidth={2} className="spin" />
              ) : (
                <MessageSquare size={13} strokeWidth={1.9} />
              )}
              <span>{isZh ? '交由 Bot 解读' : 'Ask Bot'}</span>
            </button>
          </div>

          <button
            type="button"
            className="hub-peek-primary-jump"
            data-hub-peek-action="open-full"
            onClick={handleOpenFull}
          >
            <ArrowUpRight size={14} strokeWidth={2} />
            <span>{derived.openFullLabel}</span>
          </button>
        </footer>
      </aside>
    </div>,
    portalTarget,
  )
}

/** Backward-compatible export for lazy shell consumers (`App.tsx`). */
export const HubQuickPeekDrawer = HubSplitStage
export default HubSplitStage
