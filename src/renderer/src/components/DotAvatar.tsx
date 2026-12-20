import { EngineMark } from './EngineMark'
import type { MessageAvatarState } from './MessageListAvatar'

/** Frameless native Codex engine mark for Dot. */
export function DotAvatar({ state = 'idle' }: { state?: MessageAvatarState }) {
  return (
    <span className="dot-native-avatar" data-native-character="codex" data-native-state={state} aria-hidden="true">
      <EngineMark engine="codex" size="100%" />
    </span>
  )
}
