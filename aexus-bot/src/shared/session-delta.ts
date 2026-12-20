/**
 * Incremental session delta wire contract aligned with Session/Item types in ./types.
 * Type-only imports only (0 runtime imports).
 */
export type { Block as SessionBlock, Item as SessionItem, Session as SessionSnapshot } from './types'

export type SessionDeltaOp = 'append-text' | 'upsert-item' | 'status'

export type SessionDeltaEvent = {
  sessionId: string
  baseRevision: number
  nextRevision: number
  op: SessionDeltaOp
  itemIndex?: number
  textDelta?: string
  item?: unknown
  status?: string
  timestamp: number
}
