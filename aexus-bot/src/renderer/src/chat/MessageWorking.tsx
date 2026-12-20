import type { Session, StoredSession } from '../../../shared/types'
import { LivePresenceBar, resolveSessionPresence } from './LivePresenceBar'

export function MessageWorking({
  employee,
  session,
  onPeekEmployee,
  onOpenWorkbench,
}: {
  employee: StoredSession
  session?: Session
  onPeekEmployee?: (employeeId: string) => void
  onOpenWorkbench?: () => void
}) {
  const { phase, detail } = resolveSessionPresence(session)
  return (
    <LivePresenceBar
      mode="private"
      entries={[
        {
          id: employee.id,
          title: employee.title,
          employee,
          phase,
          detail,
        },
      ]}
      onPeekEmployee={onPeekEmployee}
      onOpenWorkbench={onOpenWorkbench}
    />
  )
}
