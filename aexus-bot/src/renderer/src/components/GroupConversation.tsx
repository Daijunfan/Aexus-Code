import { memo } from 'react'
import { GroupConversationCore, type GroupConversationProps, type GroupDraft } from './GroupConversationCore'

export type { GroupDraft }

function sameGroupSessions(prev: GroupConversationProps, next: GroupConversationProps): boolean {
  if (prev.sessions === next.sessions) return true
  if (!prev.sessions || !next.sessions) return false
  const prevMap = new Map(prev.sessions.map((s) => [s.cardId ?? s.id, s]))
  const nextMap = new Map(next.sessions.map((s) => [s.cardId ?? s.id, s]))
  for (const member of next.group.members) {
    if (prevMap.get(member.id) !== nextMap.get(member.id)) return false
  }
  return true
}

function sameOptionalStore(prev: GroupConversationProps['store'], next: GroupConversationProps['store']): boolean {
  if (prev === next) return true
  if (!prev || !next) return false
  return (
    prev.sessions === next.sessions &&
    prev.avatarCatalog === next.avatarCatalog &&
    prev.preferences?.theme === next.preferences?.theme &&
    prev.preferences?.viewAppearance?.messages?.theme === next.preferences?.viewAppearance?.messages?.theme &&
    prev.preferences?.messageWallpaper === next.preferences?.messageWallpaper
  )
}

export const GroupConversation = memo(
  function GroupConversation(props: GroupConversationProps) {
    return <GroupConversationCore {...props} />
  },
  (prev, next) =>
    prev.group === next.group &&
    prev.drafts === next.drafts &&
    prev.onBack === next.onBack &&
    prev.onPrivate === next.onPrivate &&
    sameOptionalStore(prev.store, next.store) &&
    sameGroupSessions(prev, next),
)
