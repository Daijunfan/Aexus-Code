import { useCallback, useSyncExternalStore } from 'react'
import type { Block, Item, Session } from '../../../shared/types'
import type { SessionDeltaEvent } from '../../../shared/session-delta'
import { retainEqual } from '../snapshot'

type Listener = () => void
type SnapshotFallbackFetcher = (sessionId: string) => Promise<Session | undefined>
type SessionWithDeltaRevision = Session & { deltaRevision?: number }

const HEALTHY_DELTA_WINDOW_MS = 2500

/**
 * Granular external session store backed by `useSyncExternalStore`.
 *
 * Isolates high-frequency streaming transcript (`items`) updates per sessionId/cardId
 * so that streaming output from active Agents never forces the root `App` tree or
 * unrelated panels/views to re-render on every token chunk.
 */
export class SessionExternalStore {
  private summaries: Session[] = []
  private byId = new Map<string, Session>()
  private byCardId = new Map<string, Session>()
  private fullById = new Map<string, Session>()
  private deltaRevisions = new Map<string, number>()
  private healthyDeltaUntil = new Map<string, number>()
  private inFlightGapRecovery = new Set<string>()
  private gapListeners = new Set<(sessionId: string) => void>()
  private snapshotFetcher?: SnapshotFallbackFetcher

  private summaryListeners = new Set<Listener>()
  private sessionListeners = new Map<string, Set<Listener>>()
  private cardListeners = new Map<string, Set<Listener>>()

  setSnapshotFetcher(fetcher?: SnapshotFallbackFetcher): void {
    this.snapshotFetcher = fetcher
  }

  onDeltaGap(listener: (sessionId: string) => void): () => void {
    this.gapListeners.add(listener)
    return () => {
      this.gapListeners.delete(listener)
    }
  }

  /** Returns true while this session is receiving contiguous, healthy `session:delta` frames. */
  isDeltaStreamingHealthy(sessionId: string | undefined): boolean {
    if (!sessionId) return false
    return (this.healthyDeltaUntil.get(sessionId) ?? 0) > Date.now()
  }

  getDeltaRevision(sessionId: string): number | undefined {
    return this.deltaRevisions.get(sessionId)
  }

  private triggerSnapshotFallback(sessionId: string): void {
    this.healthyDeltaUntil.delete(sessionId)
    for (const listener of this.gapListeners) {
      try {
        listener(sessionId)
      } catch {}
    }
    if (this.inFlightGapRecovery.has(sessionId)) return
    const fetcher =
      this.snapshotFetcher ??
      (attachedTransport
        ? (sid: string) => attachedTransport!.call<Session | undefined>('session.snapshot', { id: sid })
        : typeof window !== 'undefined' && typeof window.agents?.call === 'function'
          ? (sid: string) => window.agents.call<Session | undefined>('session.snapshot', { id: sid })
          : undefined)
    if (!fetcher) return
    this.inFlightGapRecovery.add(sessionId)
    void fetcher(sessionId)
      .then((snapshot) => {
        if (snapshot && snapshot.id === sessionId) {
          this.applyFullSnapshot(snapshot)
        }
      })
      .catch(() => {})
      .finally(() => {
        this.inFlightGapRecovery.delete(sessionId)
      })
  }

  /**
   * Apply an incremental `session:delta` event in-place, updating only the affected
   * turn/item reference. Automatically triggers a fallback `session.snapshot` if a
   * revision gap is detected.
   */
  applyDelta(event: SessionDeltaEvent): boolean {
    const sid = event?.sessionId
    if (!sid) return false
    const currentRev = this.deltaRevisions.get(sid)
    if (currentRev !== undefined && event.baseRevision !== currentRev) {
      this.triggerSnapshotFallback(sid)
      return false
    }
    const existing = this.fullById.get(sid) ?? this.byId.get(sid)
    if (!existing) {
      this.triggerSnapshotFallback(sid)
      return false
    }
    if (currentRev === undefined && event.baseRevision > 0) {
      const snapRev = (existing as SessionWithDeltaRevision).deltaRevision
      if (snapRev !== event.baseRevision) {
        this.triggerSnapshotFallback(sid)
        return false
      }
    }

    const cardId = existing.cardId ?? sid
    let summaryChanged = false

    if (event.op === 'append-text') {
      const chunk = event.textDelta ?? ''
      const prevItems = existing.items ?? []
      const nextItems = prevItems.slice()
      const idx =
        event.itemIndex !== undefined && event.itemIndex >= 0
          ? Math.min(event.itemIndex, nextItems.length)
          : Math.max(0, nextItems.length - 1)
      const target = nextItems[idx]
      if (target && target.role === 'assistant') {
        const blocks = target.blocks.slice()
        const lastBlock = blocks[blocks.length - 1]
        if (lastBlock && lastBlock.kind === 'text') {
          blocks[blocks.length - 1] = { ...lastBlock, text: lastBlock.text + chunk }
        } else {
          blocks.push({ kind: 'text', text: chunk } as Block)
        }
        nextItems[idx] = { ...target, blocks }
      } else {
        const created: Item = {
          role: 'assistant',
          id: `delta_${event.nextRevision}`,
          blocks: [{ kind: 'text', text: chunk }],
        }
        if (idx < nextItems.length) nextItems[idx] = created
        else nextItems.push(created)
      }
      this.fullById.set(sid, { ...existing, items: nextItems })
    } else if (event.op === 'upsert-item') {
      if (event.item !== undefined) {
        const prevItems = existing.items ?? []
        const nextItems = prevItems.slice()
        const idx =
          event.itemIndex !== undefined && event.itemIndex >= 0 ? event.itemIndex : nextItems.length
        if (idx < nextItems.length) nextItems[idx] = event.item as Item
        else nextItems.push(event.item as Item)
        this.fullById.set(sid, { ...existing, items: nextItems })
      }
    } else if (event.op === 'status') {
      const nextBusy = event.status === 'running'
      const nextFull: Session = {
        ...existing,
        busy: nextBusy,
        ...(event.status !== 'error' ? { error: undefined } : {}),
      }
      this.fullById.set(sid, nextFull)
      const prevSummary = this.byId.get(sid)
      if (prevSummary && prevSummary.busy !== nextBusy) {
        const nextSummary = { ...prevSummary, busy: nextBusy }
        this.summaries = this.summaries.map((item) => (item.id === sid ? nextSummary : item))
        this.rebuildIndexes()
        summaryChanged = true
      }
    }

    this.deltaRevisions.set(sid, event.nextRevision)
    this.healthyDeltaUntil.set(sid, Date.now() + HEALTHY_DELTA_WINDOW_MS)
    if (summaryChanged) this.notifySummary()
    this.notifySession(sid, cardId)
    return true
  }

  private notifySummary() {
    for (const listener of this.summaryListeners) listener()
  }

  private notifySession(sessionId: string, cardId?: string) {
    const set = this.sessionListeners.get(sessionId)
    if (set) for (const listener of set) listener()
    if (cardId) {
      const cset = this.cardListeners.get(cardId)
      if (cset) for (const listener of cset) listener()
    }
  }

  private stripItems(session: Session): Session {
    if (!session.items?.length) return session
    return { ...session, items: [] }
  }

  private rebuildIndexes() {
    this.byId.clear()
    this.byCardId.clear()
    for (const item of this.summaries) {
      this.byId.set(item.id, item)
      this.byCardId.set(item.cardId ?? item.id, item)
    }
  }

  /** Replace the full list of live session summaries (typically from `session.list({ live: true, summary: true })`). */
  setSummaries(incoming: Session[], viewedSessionId?: string | null, viewedSnapshot?: Session): void {
    const prevById = this.byId
    const changedKeys = new Set<string>()
    const nextSummaries = incoming.map((raw) => {
      const prev = prevById.get(raw.id)
      const summary = this.stripItems(raw)
      const retained = retainEqual(prev, summary)
      if (retained !== prev) changedKeys.add(raw.id)
      // Keep full snapshot synchronized if one is tracked for this session.
      const existingFull = this.fullById.get(raw.id)
      if (raw.id === viewedSessionId && viewedSnapshot?.id === raw.id) {
        const nextFull = retainEqual(existingFull, viewedSnapshot)
        if (nextFull !== existingFull) {
          this.fullById.set(raw.id, nextFull)
          changedKeys.add(raw.id)
        }
      } else if (existingFull) {
        const mergedFull = retainEqual(existingFull, { ...retained, items: existingFull.items })
        if (mergedFull !== existingFull) {
          this.fullById.set(raw.id, mergedFull)
          changedKeys.add(raw.id)
        }
      }
      return retained
    })

    const nextIds = new Set(nextSummaries.map((s) => s.id))
    const removedCards: Array<{ id: string; cardId: string }> = []
    for (const prev of this.summaries) {
      if (!nextIds.has(prev.id)) {
        this.fullById.delete(prev.id)
        removedCards.push({ id: prev.id, cardId: prev.cardId ?? prev.id })
      }
    }

    const retainedList = retainEqual(this.summaries, nextSummaries)
    const listChanged = retainedList !== this.summaries
    if (listChanged) {
      this.summaries = retainedList
      this.rebuildIndexes()
      this.notifySummary()
    }
    for (const id of changedKeys) {
      const item = this.byId.get(id)
      this.notifySession(id, item?.cardId ?? id)
    }
    for (const rem of removedCards) {
      this.notifySession(rem.id, rem.cardId)
    }
  }

  /** Apply an incremental summary patch from `session:patch`. */
  applySummaryPatch(payload: { sessionId?: string; cardId?: string; closed?: boolean; summary?: Session }): void {
    const sid = payload.sessionId
    if (!sid) return
    if (payload.closed) {
      const existing = this.byId.get(sid)
      if (!existing && !this.fullById.has(sid)) return
      const cardId = existing?.cardId ?? payload.cardId ?? sid
      this.fullById.delete(sid)
      this.deltaRevisions.delete(sid)
      this.healthyDeltaUntil.delete(sid)
      this.summaries = this.summaries.filter((item) => item.id !== sid)
      this.rebuildIndexes()
      this.notifySummary()
      this.notifySession(sid, cardId)
      return
    }
    if (!payload.summary) return
    const summary = this.stripItems(payload.summary)
    const prev = this.byId.get(sid)
    const retained = retainEqual(prev, summary)
    let summaryChanged = false
    if (!prev) {
      this.summaries = [...this.summaries, retained]
      this.rebuildIndexes()
      summaryChanged = true
    } else if (retained !== prev) {
      this.summaries = this.summaries.map((item) => (item.id === sid ? retained : item))
      this.rebuildIndexes()
      summaryChanged = true
    }
    let fullChanged = false
    const existingFull = this.fullById.get(sid)
    if (existingFull) {
      const mergedFull = retainEqual(existingFull, { ...retained, items: existingFull.items })
      if (mergedFull !== existingFull) {
        this.fullById.set(sid, mergedFull)
        fullChanged = true
      }
    }
    if (summaryChanged) this.notifySummary()
    if (summaryChanged || fullChanged) this.notifySession(sid, retained.cardId ?? sid)
  }

  /**
   * Apply a full session transcript snapshot (e.g. while an Agent is streaming tokens).
   * ONLY notifies subscribers of this exact sessionId / cardId unless summary metadata also changed!
   */
  applyFullSnapshot(snapshot: Session): void {
    const sid = snapshot.id
    const cardId = snapshot.cardId ?? sid
    const rev = (snapshot as SessionWithDeltaRevision).deltaRevision
    if (typeof rev === 'number' && Number.isFinite(rev)) {
      this.deltaRevisions.set(sid, rev)
    }
    const prevFull = this.fullById.get(sid)
    const nextFull = retainEqual(prevFull, snapshot)
    const fullChanged = nextFull !== prevFull
    if (fullChanged) this.fullById.set(sid, nextFull)

    const summary = this.stripItems(snapshot)
    const prevSummary = this.byId.get(sid)
    const nextSummary = retainEqual(prevSummary, summary)
    let summaryChanged = false
    if (!prevSummary) {
      this.summaries = [...this.summaries, nextSummary]
      this.rebuildIndexes()
      summaryChanged = true
    } else if (nextSummary !== prevSummary) {
      this.summaries = this.summaries.map((item) => (item.id === sid ? nextSummary : item))
      this.rebuildIndexes()
      summaryChanged = true
    }

    if (summaryChanged) this.notifySummary()
    if (fullChanged || summaryChanged) this.notifySession(sid, cardId)
  }

  /** Release retained full transcript items for sessions no longer actively viewed. */
  pruneFullSnapshotsExcept(activeSessionId: string | null): void {
    for (const sid of [...this.fullById.keys()]) {
      if (sid !== activeSessionId) this.fullById.delete(sid)
    }
  }

  getSummaryList = (): Session[] => this.summaries

  getById = (sessionId: string | undefined): Session | undefined => {
    if (!sessionId) return undefined
    return this.fullById.get(sessionId) ?? this.byId.get(sessionId)
  }

  getByCardId = (cardId: string | undefined): Session | undefined => {
    if (!cardId) return undefined
    const summary = this.byCardId.get(cardId)
    if (!summary) return undefined
    return this.fullById.get(summary.id) ?? summary
  }

  subscribeSummaries = (listener: Listener): (() => void) => {
    this.summaryListeners.add(listener)
    return () => {
      this.summaryListeners.delete(listener)
    }
  }

  subscribeSession = (sessionId: string | undefined, listener: Listener): (() => void) => {
    if (!sessionId) return () => {}
    let set = this.sessionListeners.get(sessionId)
    if (!set) {
      set = new Set()
      this.sessionListeners.set(sessionId, set)
    }
    set.add(listener)
    return () => {
      set!.delete(listener)
      if (set!.size === 0) this.sessionListeners.delete(sessionId)
    }
  }

  subscribeCard = (cardId: string | undefined, listener: Listener): (() => void) => {
    if (!cardId) return () => {}
    let set = this.cardListeners.get(cardId)
    if (!set) {
      set = new Set()
      this.cardListeners.set(cardId, set)
    }
    set.add(listener)
    return () => {
      set!.delete(listener)
      if (set!.size === 0) this.cardListeners.delete(cardId)
    }
  }

  reset(): void {
    this.summaries = []
    this.byId.clear()
    this.byCardId.clear()
    this.fullById.clear()
    this.deltaRevisions.clear()
    this.healthyDeltaUntil.clear()
    this.inFlightGapRecovery.clear()
    this.notifySummary()
  }
}

export const sessionStore = new SessionExternalStore()

type DeltaTransport = {
  call<T = unknown>(cmd: 'session.snapshot', args: { id: string }): Promise<T>
  onEvent(handler: (event: { channel: string; payload: unknown }) => void): () => void
}

let attachedTransport: DeltaTransport | null = null
let rawDetachDeltaListener: (() => void) | null = null
let isImplicitModuleBind = false
const activeAttachmentTokens = new Set<symbol>()

function handleSessionDeltaEvent(event: { channel: string; payload: unknown }): void {
  if (event?.channel === 'session:delta' && event.payload) {
    sessionStore.applyDelta(event.payload as SessionDeltaEvent)
  }
}

/**
 * Bind `sessionStore` to the normalized renderer `api` transport (StrictMode-safe & ref-counted).
 * Avoids import-order coupling on `window.agents` in Web/embedded modes while keeping
 * `sessionStore.ts` safe to bundle in plain Node tests without `window` and leaving zero
 * leaked `onEvent` listeners when `<AexusBotRoot>` unmounts.
 */
export function attachSessionDeltaTransport(transport: DeltaTransport): () => void {
  const token = Symbol('session-delta-transport')
  const needRebind =
    isImplicitModuleBind ||
    attachedTransport !== transport ||
    rawDetachDeltaListener === null

  if (needRebind) {
    rawDetachDeltaListener?.()
    isImplicitModuleBind = false
    attachedTransport = transport
    rawDetachDeltaListener = transport.onEvent(handleSessionDeltaEvent)
  }

  activeAttachmentTokens.add(token)

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    activeAttachmentTokens.delete(token)
    if (activeAttachmentTokens.size === 0) {
      rawDetachDeltaListener?.()
      rawDetachDeltaListener = null
      attachedTransport = null
      isImplicitModuleBind = false
    }
  }
}

if (
  typeof window !== 'undefined' &&
  typeof window.agents?.onEvent === 'function' &&
  typeof window.agents?.call === 'function'
) {
  isImplicitModuleBind = true
  attachedTransport = window.agents
  rawDetachDeltaListener = window.agents.onEvent(handleSessionDeltaEvent)
}

export function useSessionSummaries(): Session[] {
  return useSyncExternalStore(sessionStore.subscribeSummaries, sessionStore.getSummaryList, sessionStore.getSummaryList)
}

export function useSessionById(sessionId: string | undefined): Session | undefined {
  const subscribe = useCallback(
    (listener: () => void) => sessionStore.subscribeSession(sessionId, listener),
    [sessionId],
  )
  const getSnapshot = useCallback(() => sessionStore.getById(sessionId), [sessionId])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useSessionByCardId(cardId: string | undefined): Session | undefined {
  const subscribe = useCallback(
    (listener: () => void) => sessionStore.subscribeCard(cardId, listener),
    [cardId],
  )
  const getSnapshot = useCallback(() => sessionStore.getByCardId(cardId), [cardId])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Granular selector subscribing to a single live session by either `sessionId` or employee `cardId`.
 */
export function useSessionSlice(id: string | undefined): Session | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!id) return () => {}
      const offSession = sessionStore.subscribeSession(id, listener)
      const offCard = sessionStore.subscribeCard(id, listener)
      return () => {
        offSession()
        offCard()
      }
    },
    [id],
  )
  const getSnapshot = useCallback(
    () => sessionStore.getById(id) ?? sessionStore.getByCardId(id),
    [id],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
