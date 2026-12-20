import '../styles/bots-command-craft.css'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Block, Item, Session, StoredSession } from '../../../shared/types'
import { formatHostLabel, resolveEmployeeHost } from '../../../shared/employee-host'
import { ENGINE_DEFINITIONS, engineDefinition } from '../../../shared/engines'
import { api } from '../api'
import { Icon } from '../components/Icon'
import { MessageListAvatar } from '../components/MessageListAvatar'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { useEmployeesMap } from '../state/appStore'
import { useSessionSummaries } from '../state/sessionStore'
import { isImeComposing } from '../utils/clientPlatform'
import { isEmbeddedKeyInScope } from '../office/useDialogFocus'
import {
  resolveScopedPortalContainer,
  resolveScopedRoot,
  useHostRuntime,
} from '../runtime/hostContext'
import { BlockView } from './Chat'
import {
  hasVisibleFloatingMenu,
  hasVisibleModalDialog,
  isSurfaceNodeActive,
  useIsMessageSurfaceVisible,
} from './useMessageSurfaceVisible'
import { resolveSessionPresence } from './LivePresenceBar'
import { emitAmbientFeedback } from './ambientFeedback'
import { playMessageMotion } from './surfaceMotion'

type Props = {
  employeeId: string
  employees?: StoredSession[]
  sessions?: Session[]
  groupMembers?: string[]
  onSelectEmployee?: (id: string) => void
  onOpenPrivate?: (id: string) => void
  onOpenWorkbench?: (id: string) => void
  onClose: () => void
}

export function AgentLivePeekDrawer({
  employeeId,
  employees: propEmployees,
  sessions: propSessions,
  groupMembers,
  onSelectEmployee,
  onOpenPrivate,
  onOpenWorkbench,
  onClose,
}: Props) {
  useI18n()
  const host = useHostRuntime()
  const employeesMap = useEmployeesMap()
  const liveSessions = useSessionSummaries()
  const employees = useMemo(
    () => propEmployees ?? Array.from(employeesMap.values()),
    [propEmployees, employeesMap],
  )
  const sessions = propSessions ?? liveSessions
  const [tab, setTab] = useState<'tools' | 'stream'>('tools')
  const [items, setItems] = useState<Item[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [steerText, setSteerText] = useState('')
  const [steering, setSteering] = useState(false)
  const [interrupting, setInterrupting] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const drawerRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const closingRef = useRef(false)
  const closeCb = useRef(onClose)
  closeCb.current = onClose

  const surfaceVisible = useIsMessageSurfaceVisible(rootRef)

  // Immediate teardown when leaving Messages view (preserves 0 background polls & instant keep-alive hide)
  useEffect(() => {
    if (!surfaceVisible) onClose()
  }, [surfaceVisible, onClose])

  useLayoutEffect(() => {
    const panelEl = drawerRef.current
    if (!panelEl) return
    const motion = playMessageMotion(
      panelEl,
      [
        { opacity: 0, transform: 'translate3d(24px, 0, 0)' },
        { opacity: 1, transform: 'none' },
      ],
      180,
    )
    return () => {
      motion?.cancel()
    }
  }, [])

  const requestClose = useCallback(() => {
    if (closingRef.current) return
    closingRef.current = true
    closeCb.current()
  }, [])

  const employee = useMemo(
    () => employees.find((c) => c.id === employeeId && !c.deleting),
    [employees, employeeId],
  )
  const liveSession = useMemo(
    () => sessions.find((s) => (s.cardId ?? s.id) === employeeId),
    [sessions, employeeId],
  )
  const presence = useMemo(() => resolveSessionPresence(liveSession), [liveSession])

  const switchableMembers = useMemo(() => {
    if (!groupMembers?.length) return []
    const busySet = new Set(
      sessions.filter((s) => s.busy || s.acknowledging).map((s) => s.cardId ?? s.id),
    )
    return groupMembers
      .map((id) => employees.find((c) => c.id === id && !c.deleting))
      .filter((c): c is StoredSession => Boolean(c))
      .sort((a, b) => {
        const aBusy = busySet.has(a.id) ? 0 : 1
        const bBusy = busySet.has(b.id) ? 0 : 1
        if (aBusy !== bBusy) return aBusy - bBusy
        return (a.title || a.id).localeCompare(b.title || b.id)
      })
  }, [groupMembers, employees, sessions])

  const refreshTranscript = useCallback(async () => {
    try {
      const res = await api.call<{ items?: Item[] }>('session.transcript', {
        id: employeeId,
        limit: 24,
        thinking: true,
      })
      setItems(Array.isArray(res?.items) ? res.items : [])
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [employeeId])

  useEffect(() => {
    stickToBottomRef.current = true
    setLoading(true)
    setItems([])
    void refreshTranscript()
  }, [refreshTranscript])

  useEffect(() => {
    if (!surfaceVisible) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let pendingWhileHidden = false
    const schedule = () => {
      if (!isSurfaceNodeActive(rootRef.current)) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        pendingWhileHidden = true
        return
      }
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        if (isSurfaceNodeActive(rootRef.current) && document.visibilityState !== 'hidden') {
          void refreshTranscript()
        } else if (document.visibilityState === 'hidden') {
          pendingWhileHidden = true
        }
      }, 120)
    }
    const onVisibilityChange = () => {
      if (
        pendingWhileHidden &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        isSurfaceNodeActive(rootRef.current)
      ) {
        pendingWhileHidden = false
        void refreshTranscript()
      }
    }
    const off = api.onEvent((event) => {
      if (!isSurfaceNodeActive(rootRef.current)) return
      if (!event.channel.startsWith('session:')) return
      const payload = event.payload as { sessionId?: string; cardId?: string } | undefined
      if (
        payload?.cardId === employeeId ||
        (liveSession?.id && payload?.sessionId === liveSession.id) ||
        event.channel === 'session:turn-start' ||
        event.channel === 'session:turn-end'
      ) {
        schedule()
      }
    })
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      off()
    }
  }, [surfaceVisible, employeeId, liveSession?.id, refreshTranscript])

  useEffect(() => {
    if (!surfaceVisible) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      if (host.visible === false) return
      const scopeAnchor = drawerRef.current ?? rootRef.current
      if (!isSurfaceNodeActive(rootRef.current)) return
      const scopedRoot = host.rootElement ?? resolveScopedRoot(scopeAnchor)
      const scopedPortal =
        host.portalContainer ?? resolveScopedPortalContainer(scopeAnchor ?? scopedRoot)
      if (!isEmbeddedKeyInScope(event, scopedRoot, scopedPortal, Boolean(scopeAnchor?.isConnected))) {
        return
      }
      if (
        !hasVisibleModalDialog(rootRef.current, scopeAnchor) &&
        !hasVisibleFloatingMenu(scopeAnchor)
      ) {
        event.preventDefault()
        event.stopPropagation()
        requestClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [
    surfaceVisible,
    requestClose,
    host.visible,
    host.rootElement,
    host.portalContainer,
  ])

  useEffect(() => {
    stickToBottomRef.current = true
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [tab, employeeId])

  useEffect(() => {
    const el = bodyRef.current
    if (!el || !stickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [items])

  const assistantBlocks = useMemo(() => {
    const collected: Array<{ key: string; itemId: string; block: Block }> = []
    for (const item of items) {
      if (item.role !== 'assistant') continue
      item.blocks.forEach((block, idx) => {
        collected.push({ key: `${item.id}:${idx}`, itemId: item.id, block })
      })
    }
    return collected
  }, [items])

  const toolBlocks = useMemo(
    () => assistantBlocks.filter(({ block }) => block.kind === 'tool'),
    [assistantBlocks],
  )
  const runningToolBlocks = useMemo(
    () => toolBlocks.filter(({ block }) => block.kind === 'tool' && block.running),
    [toolBlocks],
  )
  const visibleBlocks = tab === 'tools' ? toolBlocks : assistantBlocks

  const handleInterrupt = async () => {
    if (interrupting || !liveSession?.busy) return
    setInterrupting(true)
    try {
      await api.call('session.interrupt', { id: employeeId })
      emitAmbientFeedback({
        icon: 'primitive-square',
        tone: 'info',
        label: uiText('Interrupted {0} active turn(s)', [1]),
      })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setInterrupting(false)
    }
  }

  const handleSteer = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = steerText.trim()
    if (!trimmed || steering) return
    setSteering(true)
    setError('')
    try {
      const canDirectSteer = Boolean(
        liveSession?.busy &&
        !liveSession.acknowledging &&
        !liveSession.currentTask?.runId &&
        ENGINE_DEFINITIONS[liveSession.engine]?.capabilities.steer,
      )
      let deliveredMode: 'steered' | 'queued' | 'sent' = liveSession?.busy ? 'queued' : 'sent'
      if (canDirectSteer) {
        try {
          await api.call('session.steer', {
            id: liveSession!.id,
            text: trimmed,
            sourceView: 'messages',
          })
          deliveredMode = 'steered'
        } catch {
          await api.call('session.enqueue', {
            employee: employeeId,
            text: trimmed,
          })
          deliveredMode = 'queued'
        }
      } else {
        await api.call(liveSession?.busy ? 'session.enqueue' : 'session.send', {
          employee: employeeId,
          text: trimmed,
        })
      }
      setSteerText('')
      stickToBottomRef.current = true
      emitAmbientFeedback({
        icon: deliveredMode === 'steered' ? 'arrow-up-right' : 'send',
        tone: 'success',
        label: uiText(
          deliveredMode === 'steered'
            ? 'Steer sent to {0}'
            : deliveredMode === 'queued'
              ? 'Queued for {0}'
              : 'Sent to {0}',
          [employee?.title || employeeId],
        ),
      })
      void refreshTranscript()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSteering(false)
    }
  }

  return (
    <div
      ref={rootRef}
      className="agent-peek-overlay"
      data-agent-peek-drawer={employeeId}
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose()
      }}
    >
      <aside
        ref={drawerRef}
        className="agent-peek-drawer"
        role="complementary"
        aria-label={uiText('Live tool activity')}
      >
        {switchableMembers.length > 1 && onSelectEmployee && (
          <div className="agent-peek-switch-strip" role="tablist" aria-label={uiText('Group live status')}>
            {switchableMembers.map((member) => {
              const memberBusy = sessions.some((s) => (s.cardId ?? s.id) === member.id && (s.busy || s.acknowledging))
              return (
                <button
                  key={member.id}
                  type="button"
                  role="tab"
                  aria-selected={member.id === employeeId}
                  data-peek-switch={member.id}
                  className={`agent-peek-member-chip${member.id === employeeId ? ' is-selected' : ''}`}
                  onClick={() => onSelectEmployee(member.id)}
                >
                  {memberBusy && <span className="agent-peek-member-dot" aria-hidden="true" />}
                  <span>{member.title}</span>
                </button>
              )
            })}
          </div>
        )}

        <header className="agent-peek-head">
          <div className="agent-peek-identity">
            {employee && (
              <span className="agent-peek-avatar" aria-hidden="true">
                <MessageListAvatar
                  avatar={employee.avatar}
                  color={employee.color}
                  state={liveSession?.busy ? 'working' : 'idle'}
                  continuous
                />
              </span>
            )}
            <div className="agent-peek-title">
              <strong>
                <span>{employee?.title || employeeId}</span>
              </strong>
              <small>
                {liveSession?.busy ? presence.detail || uiText('Thinking now') : uiText('Idle')}
                {employee?.engine ? ` · ${engineDefinition(employee.engine).label}` : ''}
                {employee
                  ? ` · ${formatHostLabel(resolveEmployeeHost(employee), { isZh: interfaceLanguage() === 'zh-CN', includeCloudPrefix: true })}`
                  : ''}
              </small>
            </div>
          </div>

          <div className="agent-peek-head-actions">
            {liveSession?.busy && (
              <button
                type="button"
                className="agent-peek-icon-btn is-danger"
                data-peek-interrupt="true"
                disabled={interrupting}
                title={uiText('Stop turn')}
                aria-label={uiText('Stop turn')}
                onClick={() => void handleInterrupt()}
              >
                <Icon name="primitive-square" />
              </button>
            )}
            {onOpenPrivate && (
              <button
                type="button"
                className="agent-peek-icon-btn"
                data-peek-open-private="true"
                title={uiText('Open private chat')}
                aria-label={uiText('Open private chat')}
                onClick={() => {
                  onClose()
                  onOpenPrivate(employeeId)
                }}
              >
                <Icon name="comment-discussion" />
              </button>
            )}
            <button
              type="button"
              className="agent-peek-icon-btn"
              data-peek-open-workbench="true"
              title={uiText('Open workbench')}
              aria-label={uiText('Open workbench')}
              onClick={() => {
                onClose()
                if (onOpenWorkbench) onOpenWorkbench(employeeId)
                else void api.call('view.open', { kind: 'conversation', employee: employeeId })
              }}
            >
              <Icon name="terminal" />
            </button>
            <button
              type="button"
              className="agent-peek-icon-btn"
              data-peek-close="true"
              title={uiText('Close live peek')}
              aria-label={uiText('Close live peek')}
              onClick={requestClose}
            >
              <Icon name="close" />
            </button>
          </div>
        </header>

        <div className="agent-peek-toolbar">
          <div className="agent-peek-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'tools'}
              data-peek-tab="tools"
              className={tab === 'tools' ? 'is-active' : ''}
              onClick={() => setTab('tools')}
            >
              {uiText('Live tools')} ({toolBlocks.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'stream'}
              data-peek-tab="stream"
              className={tab === 'stream' ? 'is-active' : ''}
              onClick={() => setTab('stream')}
            >
              {uiText('Full stream')}
            </button>
          </div>
          <div className="agent-peek-stats">
            <span>{uiText('{0} tool calls', [toolBlocks.length])}</span>
            {runningToolBlocks.length > 0 && (
              <span className="agent-peek-running-pill">{uiText('{0} running', [runningToolBlocks.length])}</span>
            )}
          </div>
        </div>

        {liveSession?.activityPreview?.kind === 'tool' && liveSession.activityPreview.tool && (
          <div className="agent-peek-spotlight" data-peek-running-tool="true">
            <Icon name="loading" />
            <strong>{uiText('Currently running')}</strong>
            <span>{liveSession.activityPreview.tool}</span>
          </div>
        )}

        <div
          className="agent-peek-body"
          ref={bodyRef}
          onScroll={(event) => {
            const el = event.currentTarget
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64
          }}
        >
          {error && (
            <p className="group-card-error" role="alert">
              {error}
            </p>
          )}
          {loading && visibleBlocks.length === 0 ? (
            <div className="agent-peek-empty">
              <Icon name="loading" />
              <span>{uiText('Loading…')}</span>
            </div>
          ) : visibleBlocks.length === 0 ? (
            <div className="agent-peek-empty" data-peek-empty="true">
              <Icon name="tools" />
              <span>
                {tab === 'tools' ? uiText('No tool calls in recent turns yet.') : uiText('No recent live activity yet.')}
              </span>
            </div>
          ) : (
            <div className="agent-peek-turn-group">
              {visibleBlocks.slice(-40).map(({ key, block }) => (
                <BlockView key={key} block={block} stateKey={`peek:${key}`} />
              ))}
            </div>
          )}
        </div>

        <form className="agent-peek-steer" onSubmit={(e) => void handleSteer(e)}>
          <input
            type="text"
            data-peek-steer-input="true"
            value={steerText}
            onChange={(e) => setSteerText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && isImeComposing(e)) {
                e.preventDefault()
                e.stopPropagation()
              }
            }}
            placeholder={uiText('Send quick steer or follow-up…')}
            aria-label={uiText('Send quick steer or follow-up…')}
            disabled={steering}
          />
          <button type="submit" data-peek-steer-submit="true" disabled={steering || !steerText.trim()}>
            <Icon name="send" />
            <span>{uiText('Steer')}</span>
          </button>
        </form>
      </aside>
    </div>
  )
}
