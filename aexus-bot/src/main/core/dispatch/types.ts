import type { ViewState } from '../../../shared/view'
import type { PrivateSendAttempt } from '../../private-send-receipts'

export type DispatchContext = {
  cmd: string
  args: Record<string, any>
  privateSend?: PrivateSendAttempt
  /** Coerce unknown input to string (matching legacy `s()` semantics). */
  s: (value: unknown) => string
  /** Invoke another Core command through the canonical authenticated pipeline. */
  handleRequest: (req: { cmd: string; args?: Record<string, any> }) => Promise<any>
  /** Ask the desktop renderer to perform an interactive UI action (save-file, choose-folder, ui.*). */
  askRenderer: (op: string, args?: Record<string, unknown>) => Promise<unknown>
  /** Flush pending editors before switching application views. */
  beforeViewChange: (nextKind?: ViewState['kind']) => Promise<void>
  /** Emit a Core event to connected CLI followers and desktop/web clients. */
  publishEvent: (channel: string, payload: unknown, clientId?: string) => void
}

export type CommandHandler = (ctx: DispatchContext) => unknown | Promise<unknown>

export type DomainModule = {
  readonly name: string
  readonly handlers: Readonly<Record<string, CommandHandler>>
}
