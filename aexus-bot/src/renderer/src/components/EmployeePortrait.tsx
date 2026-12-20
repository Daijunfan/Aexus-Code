import { memo } from 'react'
import '../styles/avatar-surfaces.css'
import type { AvatarKind } from '../../../shared/office'
import type { Engine } from '../../../shared/types'
import { EmployeeEngineContext, MessageListAvatar, type MessageAvatarState } from './MessageListAvatar'

export { EmployeeEngineContext }

export const EmployeePortrait = memo(function EmployeePortrait({
  avatar,
  color,
  large = false,
  employeeId,
  engine,
  state,
  className = '',
}: {
  avatar?: AvatarKind
  color?: string
  large?: boolean
  employeeId?: string
  engine?: Engine
  state?: MessageAvatarState
  className?: string
}) {
  return (
    <MessageListAvatar
      employeeId={employeeId}
      engine={engine}
      avatar={avatar}
      color={color}
      state={state ?? 'idle'}
      className={`message-avatar employee-portrait${large ? ' large' : ''}${className ? ` ${className}` : ''}`}
    />
  )
})
