import '../styles/bots-command-craft.css'
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import type { ChatGroupView } from '../../../shared/chat-groups'
import type { Session, StoredSession } from '../../../shared/types'
import { BotAvatar, botProviderLabel } from '../components/BotAvatar'
import { Icon } from '../components/Icon'
import { MessageListAvatar } from '../components/MessageListAvatar'
import { hasVisibleModalDialog, isSurfaceNodeActive, useIsMessageSurfaceVisible } from './useMessageSurfaceVisible'
import { translate as uiText, useI18n } from '../i18n'

export type PresencePhase = 'reading' | 'thinking' | 'tool' | 'replying' | 'waiting'

export type LivePresenceEntry = {
  id: string
  title: string
  employee?: StoredSession
  bot?: ChatGroupView['bot']
  phase: PresencePhase
  detail?: string
}

const TOOL_LABELS: Array<[RegExp, string]> = [
  [/^(?:mcp[_.:/\s-]+)?aexus[_.:/\s-]+bot(?=$|[_.:/\s-])/i, 'Using Aexus Bot'],
  [/^(bash|shell|exec|terminal|run_command|command)$/i, 'Running command'],
  [/^(read|read_file|view_file|cat|open)$/i, 'Reading files'],
  [/^(write|edit|patch|replace|write_file|edit_file|apply_patch|file_change)$/i, 'Editing files'],
  [/^(search|grep|glob|find|ripgrep|list|ls)$/i, 'Searching workspace'],
  [/^(web|fetch|browse|browser|http|curl)/i, 'Browsing web'],
  [/^(chat|discussion|message|direct|send)/i, 'Coordinating reply'],
  [/^(library|document)/i, 'Inspecting Library'],
]

function friendlyToolName(raw?: string): string | undefined {
  const name = raw?.trim()
  if (!name) return undefined
  for (const [pattern, label] of TOOL_LABELS) {
    if (pattern.test(name)) return uiText(label)
  }
  return undefined
}

export function resolveSessionPresence(session?: Session): { phase: PresencePhase; detail?: string } {
  if (!session) return { phase: 'thinking' }
  if (session.acknowledging && !session.busy) return { phase: 'reading' }
  const preview = session.activityPreview
  if (preview?.kind === 'speech') return { phase: 'replying' }
  if (preview?.kind === 'tool' && !/^task$/i.test(preview.tool?.trim() ?? '')) {
    return { phase: 'tool', detail: friendlyToolName(preview.tool) }
  }
  const detail = friendlyToolName(session.activity)
  if (detail) return { phase: 'tool', detail }
  return { phase: 'thinking' }
}

export function presencePhaseLabel(phase: PresencePhase): string {
  switch (phase) {
    case 'reading':
      return uiText('Reading message')
    case 'replying':
      return uiText('Writing reply')
    case 'tool':
      return uiText('Using tool')
    case 'waiting':
      return uiText('Waiting for reply')
    default:
      return uiText('Thinking now')
  }
}

function summaryText(entries: LivePresenceEntry[], mode: 'private' | 'group' | 'bot'): string {
  const count = entries.length
  if (!count) return ''
  const first = entries[0]
  if (count === 1) {
    if (mode === 'bot' || first.phase === 'waiting') return uiText('{0} is thinking', [first.title])
    if (first.phase === 'replying') return uiText('{0} is replying', [first.title])
    if (first.phase === 'reading') return uiText('{0} is reading', [first.title])
    if (first.phase === 'tool') return uiText('{0} is working', [first.title])
    return uiText('{0} is thinking', [first.title])
  }
  if (count === 2) {
    const allWorking = entries.every((entry) => entry.phase === 'tool')
    return allWorking
      ? uiText('{0} and {1} are working', [entries[0].title, entries[1].title])
      : uiText('{0} and {1} are thinking', [entries[0].title, entries[1].title])
  }
  return uiText('{0}, {1} · {2} thinking', [entries[0].title, entries[1].title, count])
}

/** Pinned Group Top Live Situation Bar: clickable Agent capsules slide open the right-side Live Tool Peek drawer. */
export function GroupLiveSituationBar({
  entries,
  peekEmployeeId,
  onPeekEmployee,
  onInterruptAll,
}: {
  entries: LivePresenceEntry[]
  peekEmployeeId?: string | null
  onPeekEmployee: (employeeId: string) => void
  onInterruptAll?: () => void
}) {
  useI18n()
  if (!entries.length) return null

  return (
      <div
        className="group-live-situation-bar"
        data-group-situation-bar="true"
        role="region"
        aria-label={uiText('Group live status')}
      >
        <span className="situation-bar-lead">
          <span className="situation-live-dot" aria-hidden="true" />
          <span>{uiText('{0} active', [entries.length])}</span>
        </span>
        <div className="situation-capsules">
          {entries.map((entry) => {
            const active = peekEmployeeId === entry.id
            const phaseText = entry.detail || presencePhaseLabel(entry.phase)
            return (
              <button
                key={entry.id}
                type="button"
                className={`situation-agent-capsule${active ? ' is-active' : ''}`}
                data-situation-agent={entry.id}
                data-phase={entry.phase}
                aria-pressed={active}
                title={`${entry.title} · ${phaseText} · ${uiText('Click to peek live tools')}`}
                style={
                  entry.employee?.color
                    ? ({ '--capsule-accent': entry.employee.color } as CSSProperties)
                    : undefined
                }
                onClick={() => onPeekEmployee(entry.id)}
              >
                <span className="situation-agent-avatar" aria-hidden="true">
                  {entry.employee ? (
                    <MessageListAvatar
                      employeeId={entry.employee.id}
                      engine={entry.employee.engine}
                      avatar={entry.employee.avatar}
                      color={entry.employee.color}
                      state="working"
                    />
                  ) : null}
                </span>
                <span className="situation-agent-name">{entry.title}</span>
                <span className="situation-agent-phase">{phaseText}</span>
              </button>
            )
          })}
        </div>
        {onInterruptAll && entries.length > 0 && (
          <button
            type="button"
            className="situation-stop-all"
            data-situation-stop-all="true"
            title={uiText('Interrupt active turns')}
            onClick={onInterruptAll}
          >
            <Icon name="primitive-square" />
            <span>{uiText('Stop all')}</span>
          </button>
        )}
      </div>
  )
}

export function LivePresenceBar({
  mode,
  entries,
  onOpenEmployee,
  onPeekEmployee,
  onOpenWorkbench,
}: {
  mode: 'private' | 'group' | 'bot'
  entries: LivePresenceEntry[]
  onOpenEmployee?: (employeeId: string) => void
  onPeekEmployee?: (employeeId: string) => void
  onOpenWorkbench?: () => void
}) {
  useI18n()
  const [expanded, setExpanded] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const surfaceVisible = useIsMessageSurfaceVisible(wrapRef)
  const popoverId = useId()
  const count = entries.length

  useEffect(() => {
    if (!count || !surfaceVisible) setExpanded(false)
  }, [count, surfaceVisible])

  useEffect(() => {
    const onOverlayOpen = () => setExpanded(false)
    window.addEventListener('shell:overlay-open', onOverlayOpen)
    return () => window.removeEventListener('shell:overlay-open', onOverlayOpen)
  }, [])

  useEffect(() => {
    if (!expanded || !surfaceVisible) return
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setExpanded(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        isSurfaceNodeActive(wrapRef.current) &&
        !hasVisibleModalDialog(wrapRef.current)
      ) {
        event.preventDefault()
        event.stopPropagation()
        setExpanded(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [expanded, surfaceVisible])

  if (!count) return null

  const primary = entries[0]
  const rawSingleDetail = count === 1 ? primary.detail?.trim() : undefined
  const isGenericBotDetail =
    mode === 'bot' &&
    !!rawSingleDetail &&
    /^(?:thinking|working|streaming|searching|正在思考[….]?)$/i.test(rawSingleDetail)
  const singleDetail = isGenericBotDetail ? undefined : rawSingleDetail
  const botHasInlineClause = mode === 'bot' && Boolean(singleDetail)
  const detailStartsWithVerb = Boolean(singleDetail && /^(?:is|are)\s+/i.test(singleDetail))
  const label = botHasInlineClause ? primary.title : summaryText(entries, mode)
  const visibleAvatars = entries.slice(0, 4)
  const overflowCount = Math.max(0, count - visibleAvatars.length)
  const interactive = mode !== 'bot'

  const togglePopover = () => {
    if (!interactive) return
    if (!expanded) window.dispatchEvent(new Event('shell:overlay-open'))
    setExpanded((open) => !open)
  }

  const containerClass =
    mode === 'private'
      ? 'live-presence-wrap private-working'
      : 'live-presence-wrap group-thinking-members'

  return (
      <div
        ref={wrapRef}
        className={containerClass}
        data-presence-mode={mode}
        data-typing-employee={mode === 'private' ? primary.id : undefined}
        role="status"
        aria-live="polite"
        aria-label={mode === 'bot' ? uiText('Waiting for bot reply') : label}
      >
        {interactive && expanded && (
          <div
            id={popoverId}
            className="live-presence-popover"
            role="dialog"
            aria-label={uiText('Live activity')}
          >
            <header className="live-presence-popover-head">
              <span className="live-presence-popover-dot" aria-hidden="true" />
              <strong>{uiText('Live activity')}</strong>
              <small>{count}</small>
            </header>
            <ul className="live-presence-popover-list">
              {entries.map((entry) => {
                const showPeek = Boolean(onPeekEmployee && entry.employee)
                const showOpenEmployee = Boolean(mode === 'group' && onOpenEmployee && entry.employee)
                const showWorkbench = Boolean(mode === 'private' && onOpenWorkbench)
                const hasActions = showPeek || showOpenEmployee || showWorkbench
                return (
                  <li key={entry.id} className="live-presence-popover-row">
                    <div className="live-presence-popover-main">
                      <span className="live-presence-popover-avatar" aria-hidden="true">
                        {entry.employee ? (
                          <MessageListAvatar
                            employeeId={entry.employee.id}
                            engine={entry.employee.engine}
                            avatar={entry.employee.avatar}
                            color={entry.employee.color}
                            state="working"
                          />
                        ) : entry.bot ? (
                          <BotAvatar provider={entry.bot.provider} bot={entry.bot} state="working" />
                        ) : null}
                      </span>
                      <span className="live-presence-popover-meta">
                        <span className="live-presence-popover-title">
                          <strong>{entry.title}</strong>
                          <em className={`live-presence-phase is-${entry.phase}`}>
                            {presencePhaseLabel(entry.phase)}
                          </em>
                        </span>
                        {entry.detail && <small>{entry.detail}</small>}
                      </span>
                      {showOpenEmployee && !showPeek && !showWorkbench && (
                        <button
                          type="button"
                          className="live-presence-popover-action"
                          title={uiText('Open private chat')}
                          aria-label={uiText('Open private chat')}
                          onClick={() => {
                            setExpanded(false)
                            onOpenEmployee!(entry.id)
                          }}
                        >
                          <Icon name="arrow-right" />
                        </button>
                      )}
                    </div>
                    {hasActions && (showPeek || showWorkbench) && (
                      <div className="live-presence-popover-actions">
                        {showPeek && (
                          <button
                            type="button"
                            className="live-presence-popover-action is-labeled"
                            data-presence-peek={entry.id}
                            title={uiText('Peek live tools')}
                            onClick={() => {
                              setExpanded(false)
                              onPeekEmployee!(entry.id)
                            }}
                          >
                            <Icon name="tools" />
                            <span>{uiText('Live tools')}</span>
                          </button>
                        )}
                        {showWorkbench && (
                          <button
                            type="button"
                            className="live-presence-popover-action is-labeled"
                            onClick={() => {
                              setExpanded(false)
                              onOpenWorkbench!()
                            }}
                          >
                            <Icon name="terminal" />
                            <span>{uiText('Open workbench')}</span>
                          </button>
                        )}
                        {showOpenEmployee && (
                          <button
                            type="button"
                            className="live-presence-popover-action is-labeled"
                            title={uiText('Open private chat')}
                            onClick={() => {
                              setExpanded(false)
                              onOpenEmployee!(entry.id)
                            }}
                          >
                            <Icon name="arrow-right" />
                            <span>{uiText('Open private chat')}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}

        <button
          type="button"
          className={`live-presence-pill${expanded ? ' is-open' : ''}${mode === 'bot' ? ' is-static' : ''}`}
          data-phase={primary.phase}
          data-presence-bot={mode === 'bot' ? primary.bot?.provider : undefined}
          data-has-detail={singleDetail ? 'true' : undefined}
          aria-expanded={interactive ? expanded : undefined}
          aria-controls={interactive ? popoverId : undefined}
          title={interactive ? uiText('Inspect live details') : undefined}
          onClick={togglePopover}
        >
          <span className="live-presence-avatars" aria-hidden="true">
            {visibleAvatars.map((entry) => (
              <span
                key={entry.id}
                className="live-presence-avatar"
                data-typing-employee={mode === 'group' ? entry.id : undefined}
              >
                {entry.employee ? (
                  <MessageListAvatar
                    employeeId={entry.employee.id}
                    engine={entry.employee.engine}
                    avatar={entry.employee.avatar}
                    color={entry.employee.color}
                    state="working"
                  />
                ) : entry.bot ? (
                  <BotAvatar
                    provider={entry.bot.provider}
                    bot={entry.bot}
                    state="working"
                    fill={entry.bot.provider === 'grok' ? 0.72 : undefined}
                  />
                ) : null}
              </span>
            ))}
            {overflowCount > 0 && <span className="live-presence-overflow">+{overflowCount}</span>}
          </span>
          <span className="live-presence-copy">
            <span className="live-presence-label">{label}</span>
            {singleDetail && (
              <span className="live-presence-detail">
                {detailStartsWithVerb ? singleDetail : `· ${singleDetail}`}
              </span>
            )}
          </span>
          <span className="group-typing-dots live-presence-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {interactive && (
            <span className="live-presence-chevron" aria-hidden="true">
              <Icon name="chevron-up" />
            </span>
          )}
        </button>
      </div>
  )
}

export function botPresenceEntry(
  bot: NonNullable<ChatGroupView['bot']>,
  opts?: { title?: string; detail?: string },
): LivePresenceEntry {
  return {
    id: `bot:${bot.provider}:${bot.nativeId || bot.remoteId}`,
    title: opts?.title?.trim() || uiText(botProviderLabel(bot.provider) + ' Bot'),
    detail: opts?.detail,
    bot,
    phase: 'waiting',
  }
}
