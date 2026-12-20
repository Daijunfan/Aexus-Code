import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Bot, Cpu, PlusCircle, Send, X } from 'lucide-react'
import type { HubAgentDispatchResult, HubAgentPresetId, HubContextSource, HubPostSynthesis } from '../../../shared/hub-agent'
import { employeeReady, type Store, type StoredSession } from '../../../shared/types'
import { api } from '../api'
import { interfaceLanguage, useI18n } from '../i18n'
import { openHubEntity } from '../navigation/hubRouter'
import { resolveScopedRoot, useHostRootElement, usePortalContainer } from '../runtime/hostContext'
import { useEmployeesMap } from '../state/appStore'
import { dispatchHubAgent, HUB_AGENT_PRESETS, pickRememberedHubBot, rememberHubBotId } from './bots/hubBotDispatchEngine'

export {
  dispatchHubAgent, getCachedPostSynthesis, HUB_AGENT_PRESETS, pickRememberedHubBot,
  rememberHubBotId, setCachedPostSynthesis, usePostSynthesis, type HubAgentPresetDescriptor,
} from './bots/hubBotDispatchEngine'

export type HubBotPopoverProps = {
  source: HubContextSource
  anchorRect?: DOMRect | null
  sessions?: readonly StoredSession[]
  onClose: () => void
  onDispatched?: (synthesis: HubPostSynthesis, result: HubAgentDispatchResult) => void
  onDirectChat?: (employeeId: string, prompt?: string) => void
}

/**
 * Floating frosted-glass Bot dispatch popover triggered by pressing `B` or clicking "问 Bot".
 * Remembers last-used Bot/Secretary, offers 4 structured presets + custom prompt, and dispatches in-place.
 */
export const HubBotPopover = memo(function HubBotPopover({
  source,
  anchorRect,
  sessions: propSessions,
  onClose,
  onDispatched,
  onDirectChat,
}: HubBotPopoverProps) {
  useI18n()
  const portalTarget = usePortalContainer()
  const hostRoot = useHostRootElement()
  const isZh = interfaceLanguage() === 'zh-CN'
  const employeesMap = useEmployeesMap()
  const sliceSessions = useMemo(() => Array.from(employeesMap.values()), [employeesMap])
  const panelRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [loadedSessions, setLoadedSessions] = useState<readonly StoredSession[]>(
    propSessions && propSessions.length > 0 ? propSessions : sliceSessions,
  )
  const [customPrompt, setCustomPrompt] = useState('')
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (propSessions && propSessions.length > 0) {
      setLoadedSessions(propSessions)
      return
    }
    if (sliceSessions.length > 0) {
      setLoadedSessions(sliceSessions)
      return
    }
    let alive = true
    void api
      .call<Store>('session.list')
      .then((store) => {
        if (alive && Array.isArray(store?.sessions)) setLoadedSessions(store.sessions)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [propSessions, sliceSessions])

  const readyBots = useMemo(
    () => loadedSessions.filter((s) => !s.deleting && employeeReady(s)),
    [loadedSessions],
  )

  const [selectedBotId, setSelectedBotId] = useState<string>(() => pickRememberedHubBot(propSessions)?.id ?? '')

  useEffect(() => {
    if (!selectedBotId && readyBots.length > 0) {
      const picked = pickRememberedHubBot(readyBots)
      if (picked) setSelectedBotId(picked.id)
    }
  }, [readyBots, selectedBotId])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) {
        onClose()
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [onClose])

  const runDispatch = useCallback(
    async (preset: HubAgentPresetId, promptOverride?: string) => {
      if (submitting) return
      setSubmitting(true)
      const employeeId = selectedBotId || pickRememberedHubBot(readyBots)?.id
      if (employeeId) rememberHubBotId(employeeId)
      try {
        const res = await dispatchHubAgent(
          {
            source,
            writeBack: 'inline-card',
            employeeId,
            preset,
            ...(promptOverride ? { prompt: promptOverride } : {}),
            title: source.title,
          },
          { sessions: readyBots },
        )
        if (res.synthesis) {
          onDispatched?.(res.synthesis, res)
        }
        onClose()
      } finally {
        setSubmitting(false)
      }
    },
    [submitting, selectedBotId, readyBots, source, onDispatched, onClose],
  )

  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null)
  const popoverWidth = 328

  useLayoutEffect(() => {
    if (typeof window === 'undefined') return
    const scopeRoot = hostRoot ?? resolveScopedRoot(portalTarget)
    const isEmbedded = scopeRoot.dataset.hostMode === 'embedded'
    const portalRect = isEmbedded && portalTarget !== document.body ? portalTarget.getBoundingClientRect() : null
    const offsetX = portalRect ? portalRect.left : 0
    const offsetY = portalRect ? portalRect.top : 0
    const vw = portalRect && portalRect.width > 0 ? portalRect.width : window.innerWidth
    const vh = portalRect && portalRect.height > 0 ? portalRect.height : window.innerHeight
    const pad = 12
    const measuredHeight = panelRef.current?.offsetHeight || (readyBots.length > 0 ? 290 : 172)

    if (!anchorRect) {
      setCoords({
        top: Math.max(pad, Math.min(vh - measuredHeight - pad, 64)),
        left: Math.max(pad, vw - popoverWidth - 16),
      })
      return
    }

    const preferredLeft = anchorRect.right - offsetX - popoverWidth
    const left = Math.max(pad, Math.min(vw - popoverWidth - pad, preferredLeft))
    const belowTop = anchorRect.bottom - offsetY + 8
    const fitsBelow = belowTop + measuredHeight <= vh - pad
    const aboveTop = anchorRect.top - offsetY - measuredHeight - 8
    const top = fitsBelow
      ? belowTop
      : aboveTop >= pad
        ? aboveTop
        : Math.max(pad, vh - measuredHeight - pad)
    setCoords({ top, left })
  }, [anchorRect, readyBots.length, hostRoot, portalTarget])

  const popoverNode = (
    <div
      ref={panelRef}
      className="hub-bot-popover"
      role="dialog"
      aria-label={isZh ? '派发 Bot 原位研判' : 'Dispatch Bot Synthesis'}
      onClick={(event) => event.stopPropagation()}
      style={{
        position: 'var(--aexus-overlay-pos, fixed)' as CSSProperties['position'],
        top: coords?.top ?? -9999,
        left: coords?.left ?? -9999,
        visibility: coords ? 'visible' : 'hidden',
        width: popoverWidth,
        maxWidth: 'calc(var(--aexus-vw, 100vw) - 24px)',
        borderRadius: 14,
        border: '1px solid var(--border)',
        background: 'color-mix(in srgb, var(--bg-elev) 96%, transparent)',
        color: 'var(--fg)',
        backdropFilter: 'blur(18px) saturate(1.3)',
        WebkitBackdropFilter: 'blur(18px) saturate(1.3)',
        boxShadow: '0 18px 42px rgba(2, 6, 23, 0.24), 0 2px 8px rgba(2, 6, 23, 0.08)',
        padding: 13,
        zIndex: 10050,
        boxSizing: 'border-box',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 9 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 650, color: 'var(--fg)' }}>
          <Cpu size={14} style={{ color: 'var(--accent)' }} />
          {isZh ? '原位召唤 Bot 研判' : 'In-Place Bot Co-Pilot'}
        </span>
        <button
          type="button"
          className="hub-bot-close-btn"
          aria-label={isZh ? '关闭' : 'Close'}
          onClick={onClose}
          style={{
            border: 'none',
            background: 'transparent',
            color: 'var(--muted, var(--fg-dim))',
            cursor: 'pointer',
            padding: 3,
            borderRadius: 6,
            display: 'inline-flex',
          }}
        >
          <X size={14} />
        </button>
      </div>

      {readyBots.length > 0 ? (
        <>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 5,
              marginBottom: 10,
            }}
            role="radiogroup"
            aria-label={isZh ? '选择执行 Bot' : 'Select Bot'}
          >
            {readyBots.slice(0, 6).map((bot) => {
              const active = bot.id === selectedBotId
              return (
                <button
                  key={bot.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => {
                    setSelectedBotId(bot.id)
                    rememberHubBotId(bot.id)
                  }}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '3px 9px',
                    borderRadius: 999,
                    fontSize: 11.5,
                    fontWeight: active ? 600 : 500,
                    border: active ? '1px solid var(--accent)' : '1px solid var(--border)',
                    background: active
                      ? 'color-mix(in srgb, var(--accent) 16%, var(--bg-elev))'
                      : 'var(--bg-alt)',
                    color: active ? 'var(--accent)' : 'var(--fg)',
                    cursor: 'pointer',
                  }}
                >
                  <Bot size={11} />
                  <span>{bot.title}</span>
                </button>
              )
            })}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 10 }}>
            {HUB_AGENT_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="hub-bot-preset-btn"
                disabled={submitting}
                data-hub-preset={preset.id}
                onClick={() => void runDispatch(preset.id)}
                style={{
                  textAlign: 'left',
                  padding: '7px 9px',
                  borderRadius: 9,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-alt)',
                  color: 'var(--fg)',
                  fontSize: 11.5,
                  fontWeight: 520,
                  cursor: submitting ? 'wait' : 'pointer',
                  lineHeight: 1.35,
                }}
              >
                {isZh ? preset.zh : preset.en}
              </button>
            ))}
          </div>

          <form
            onSubmit={(event) => {
              event.preventDefault()
              const trimmed = customPrompt.trim()
              if (!trimmed) return
              void runDispatch('custom', trimmed)
            }}
            style={{ display: 'flex', alignItems: 'center', gap: 6 }}
          >
            <input
              ref={inputRef}
              type="text"
              className="hub-bot-input"
              value={customPrompt}
              onChange={(event) => setCustomPrompt(event.target.value)}
              placeholder={isZh ? '输入自定义研判指令…' : 'Ask a custom question…'}
              style={{
                flex: 1,
                minWidth: 0,
                padding: '6px 9px',
                borderRadius: 8,
                border: '1px solid var(--border)',
                background: 'var(--bg)',
                color: 'var(--fg)',
                fontSize: 12,
                outline: 'none',
              }}
            />
            <button
              type="submit"
              disabled={submitting || !customPrompt.trim()}
              aria-label={isZh ? '发送研判' : 'Send synthesis'}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 30,
                height: 30,
                borderRadius: 8,
                border: 'none',
                background: 'var(--accent)',
                color: 'var(--button-ink, #fff)',
                cursor: submitting ? 'wait' : 'pointer',
                opacity: !customPrompt.trim() ? 0.45 : 1,
              }}
            >
              <Send size={13} />
            </button>
          </form>

          {onDirectChat && selectedBotId && (
            <div style={{ marginTop: 9, display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onDirectChat(selectedBotId, customPrompt.trim() || undefined)
                }}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--accent)',
                  fontSize: 11.5,
                  fontWeight: 550,
                  cursor: 'pointer',
                  padding: 0,
                }}
              >
                {isZh ? '改用完整私聊窗口打开 ↗' : 'Open in full direct chat ↗'}
              </button>
            </div>
          )}
        </>
      ) : (
        <div
          className="hub-bot-empty-state"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            padding: '10px 11px',
            borderRadius: 10,
            border: '1px solid var(--border)',
            background: 'var(--bg-alt)',
          }}
        >
          <p style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--muted, var(--fg-dim))', margin: 0 }}>
            {isZh
              ? '暂无就绪的 AI 员工。先前往 Bots 创建或启动一名员工，即可在此原位提炼要点、核查信源或翻译精解。'
              : 'No ready Bot available yet. Create or start a Bot in Bots to summarize, verify, or study posts in place.'}
          </p>
          <button
            type="button"
            className="hub-bot-empty-cta"
            onClick={() => {
              onClose()
              void openHubEntity({ kind: 'chat', conversation: 'inbox' })
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              height: 32,
              padding: '0 12px',
              borderRadius: 9,
              border: 'none',
              background: 'var(--accent)',
              color: 'var(--button-ink, #fff)',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            <PlusCircle size={14} />
            <span>{isZh ? '前往 Bots 创建员工' : 'Create / Start a Bot'}</span>
          </button>
        </div>
      )}
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(popoverNode, portalTarget) : popoverNode
})

export default HubBotPopover
