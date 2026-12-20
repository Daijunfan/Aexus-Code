import { memo, type CSSProperties } from 'react'
import type { BotBinding, BotProvider } from '../../../shared/bot-workers'
import type { Engine } from '../../../shared/types'
import type { GrokAvatarState } from '../assets/bots/grok-native'
import type { MessageAvatarState } from './MessageListAvatar'
import { GrokAvatar } from './GrokAvatar'
import { DotAvatar } from './DotAvatar'
import '../styles/group-avatar.css'

export function botProviderLabel(provider: BotProvider) {
  return provider === 'grok' ? 'Grok' : 'Dot'
}

export function botConversationSubtitle(bot: BotBinding) {
  const label = `${botProviderLabel(bot.provider)} · Worker`
  if (bot.kind !== 'group') return label
  return `${label} · Group`
}

export type BotAvatarStatus = 'idle' | 'thinking' | 'tool' | 'approval'

export type BotAvatarProps = {
  /** Legacy native bot provider mode (`grok` | `dots`). */
  provider?: BotProvider
  bot?: BotBinding
  state?: MessageAvatarState
  grokState?: GrokAvatarState
  fill?: number
  isFollowingPointer?: boolean
  interactive?: boolean
  spinSignal?: number
  /** Geometric engine emblem mode. */
  engine?: Engine | string
  name?: string
  color?: string
  status?: BotAvatarStatus | 'working' | 'responding' | 'attention'
  size?: 'xs' | 'sm' | 'md' | 'lg' | number
  className?: string
  title?: string
}

const SIZE_MAP: Record<'xs' | 'sm' | 'md' | 'lg', number> = {
  xs: 22,
  sm: 28,
  md: 36,
  lg: 48,
}

const ENGINE_ACCENTS: Record<string, string> = {
  claude: '#d97757',
  codex: '#10a37f',
  cline: '#4f7cff',
  pi: '#8b5cf6',
  opencode: '#0ea5e9',
  kilo: '#f59e0b',
  deepseek: '#3b82f6',
  antigravity: '#6366f1',
}

function normalizeStatus(status?: BotAvatarProps['status']): BotAvatarStatus {
  if (!status || status === 'idle') return 'idle'
  if (status === 'approval' || status === 'attention') return 'approval'
  if (status === 'tool') return 'tool'
  return 'thinking'
}

function EngineEmblem({ engine }: { engine?: string }) {
  switch (engine) {
    case 'claude':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="bot-avatar-emblem">
          <path
            d="M12 3.5v4.2M12 16.3v4.2M3.5 12h4.2M16.3 12h4.2M6 6l3 3M15 15l3 3M18 6l-3 3M9 15l-3 3"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
          <circle cx="12" cy="12" r="2.2" fill="currentColor" />
        </svg>
      )
    case 'codex':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="bot-avatar-emblem">
          <polygon
            points="12,3.5 19.4,7.75 19.4,16.25 12,20.5 4.6,16.25 4.6,7.75"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="3" fill="currentColor" />
        </svg>
      )
    case 'deepseek':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="bot-avatar-emblem">
          <path
            d="M12 4L20 12L12 20L4 12Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <path d="M8.5 12L12 8.5L15.5 12L12 15.5Z" fill="currentColor" />
        </svg>
      )
    case 'cline':
    case 'opencode':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="bot-avatar-emblem">
          <path
            d="M6.5 8.5L11 12L6.5 15.5M12.5 15.5H17.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )
    case 'pi':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="bot-avatar-emblem">
          <path
            d="M5.5 7.5H18.5M9.5 7.5V17.5M14.5 7.5V15.5C14.5 16.8 15.4 17.5 16.8 17.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )
    case 'kilo':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="bot-avatar-emblem">
          <path
            d="M8 5.5V18.5M16.5 6L9.5 12L16.5 18"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )
    case 'antigravity':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="bot-avatar-emblem">
          <path
            d="M12 4.5L19 18.5H5L12 4.5Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="14" r="2" fill="currentColor" />
        </svg>
      )
    default:
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="bot-avatar-emblem">
          <rect
            x="5"
            y="5"
            width="14"
            height="14"
            rx="4"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          />
          <circle cx="9.5" cy="12" r="1.5" fill="currentColor" />
          <circle cx="14.5" cy="12" r="1.5" fill="currentColor" />
        </svg>
      )
  }
}

/**
 * Unified BotAvatar supporting both native worker providers (`grok` | `dots`)
 * and geometric engine emblems with GPU-composited status breathing rings.
 */
export const BotAvatar = memo(function BotAvatar({
  provider,
  bot,
  state = 'idle',
  grokState,
  fill,
  isFollowingPointer = false,
  interactive = false,
  spinSignal = 0,
  engine,
  name,
  color,
  status,
  size,
  className = '',
  title,
}: BotAvatarProps) {
  if (provider) {
    const px = typeof size === 'number' ? size : size ? SIZE_MAP[size] : undefined
    // Respect explicit `state="idle"` (e.g. historical/completed message bubbles & pickers):
    // NEVER leak `bot.liveState` onto idle rows — only active `working` / `responding` surfaces morph.
    const effectiveGrokState: GrokAvatarState =
      grokState ??
      (state === 'working'
        ? bot?.liveState && bot.liveState !== 'idle'
          ? bot.liveState
          : 'thinking'
        : state === 'responding'
          ? 'streaming'
          : 'idle')
    return (
      <span
        className={`bot-avatar${className ? ` ${className}` : ''}`}
        data-provider={provider}
        data-live-state={effectiveGrokState}
        style={px ? { width: px, height: px } : undefined}
        aria-hidden="true"
      >
        {provider === 'grok' ? (
          <GrokAvatar
            shape={bot?.grokShape}
            color={bot?.grokColor}
            avatarUrl={bot?.avatarUrl}
            seed={bot?.nativeId || bot?.remoteId}
            state={effectiveGrokState}
            fill={fill}
            isPlaying
            isFollowingPointer={isFollowingPointer}
            interactive={interactive}
            spinSignal={spinSignal}
          />
        ) : (
          <DotAvatar state={state} />
        )}
      </span>
    )
  }

  const px = typeof size === 'number' ? size : SIZE_MAP[size ?? 'md']
  const resolvedStatus = normalizeStatus(status ?? state)
  const accent = color || (engine ? ENGINE_ACCENTS[engine] : undefined) || 'var(--accent)'

  return (
    <span
      className={`bot-avatar${className ? ` ${className}` : ''}`}
      data-engine={engine ?? 'generic'}
      data-status={resolvedStatus}
      title={title ?? name}
      aria-hidden={title || name ? undefined : true}
      aria-label={title ?? name}
      style={
        {
          '--bot-avatar-size': `${px}px`,
          '--bot-avatar-accent': accent,
        } as CSSProperties
      }
    >
      <span className="bot-avatar-ring" aria-hidden="true" />
      <span className="bot-avatar-core" aria-hidden="true">
        <EngineEmblem engine={engine} />
      </span>
    </span>
  )
})
