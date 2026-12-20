import { createContext, memo, useContext } from 'react'
import type { AvatarKind } from '../../../shared/office'
import type { Engine } from '../../../shared/types'
import { EngineMark } from './EngineMark'

export type MessageAvatarState = 'idle' | 'working' | 'responding' | 'attention'

/** Maps active employee IDs to their native Coding Agent engine for frameless icon rendering. */
export const EmployeeEngineContext = createContext<Record<string, Engine>>({})

export function resolveAvatarEngine(
  engine: Engine | undefined,
  employeeId: string | undefined,
  avatar: AvatarKind | undefined,
  engines: Record<string, Engine>,
): Engine {
  if (engine) return engine
  if (employeeId && engines[employeeId]) return engines[employeeId]
  return avatar === 'robot' ? 'codex' : 'claude'
}

export const MessageListAvatar = memo(function MessageListAvatar({
  employeeId,
  engine,
  avatar,
  state = 'idle',
  className = '',
}: {
  employeeId?: string
  engine?: Engine
  avatar?: AvatarKind
  color?: string
  state?: MessageAvatarState
  continuous?: boolean
  className?: string
}) {
  const engines = useContext(EmployeeEngineContext)
  const resolved = resolveAvatarEngine(engine, employeeId, avatar, engines)
  return (
    <span
      className={`message-list-avatar ${className}`.trim()}
      data-avatar-state={state}
      data-engine={resolved}
      aria-hidden="true"
    >
      <EngineMark engine={resolved} size="100%" />
    </span>
  )
})
