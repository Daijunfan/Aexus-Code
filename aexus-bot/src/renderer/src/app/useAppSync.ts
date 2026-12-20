import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { Session, Store } from '../../../shared/types'
import type { ViewState } from '../../../shared/view'
import { api } from '../api'
import { readSnapshot } from '../readSnapshot'
import { createRefreshQueue } from '../snapshot'
import { appStore, type StoreChangedEvent } from '../state/appStore'
import { sessionStore } from '../state/sessionStore'
import type { ViewController } from './useAppNavigation'

export function mergeStoreChangedDelta(
  prev: StoreChangedEvent | undefined,
  delta: StoreChangedEvent,
): StoreChangedEvent {
  if (!prev) return delta
  if (delta.resync || prev.resync || !delta.changes || !prev.changes) {
    return {
      revision: Math.max(prev.revision ?? 0, delta.revision ?? 0),
      resync: true,
    }
  }
  if (delta.changes.baseRevision <= prev.changes.revision) {
    return {
      revision: Math.max(prev.revision, delta.revision),
      changes: {
        baseRevision: prev.changes.baseRevision,
        revision: Math.max(prev.changes.revision, delta.changes.revision),
        fields: [...new Set([...prev.changes.fields, ...delta.changes.fields])],
        employeeIds: [...new Set([...prev.changes.employeeIds, ...delta.changes.employeeIds])],
        authority: prev.changes.authority || delta.changes.authority,
        members: prev.changes.members || delta.changes.members,
        inbox: prev.changes.inbox || delta.changes.inbox,
      },
    }
  }
  return {
    revision: Math.max(prev.revision, delta.revision),
    resync: true,
  }
}

export function useAppSync(controller: ViewController, setError: (msg: string) => void) {
  const { showView, serverViewRevisionRef, lastConfirmedViewRef, pendingNavCallsRef } = controller
  const viewedSession = useRef<string | null>(null)
  const queuedStoreDeltaRef = useRef<StoreChangedEvent | undefined>(undefined)

  const mergeQueuedStoreDelta = useCallback((delta: StoreChangedEvent) => {
    queuedStoreDeltaRef.current = mergeStoreChangedDelta(queuedStoreDeltaRef.current, delta)
  }, [])

  const refresh = useMemo(
    () =>
      createRefreshQueue(async (configuration, detail, status) => {
        const storeDelta = queuedStoreDeltaRef.current
        queuedStoreDeltaRef.current = undefined
        const [, live] = await Promise.all([
          configuration
            ? api.call<Store>('session.list').then((saved) => {
                if (saved) appStore.sync(saved)
                return saved
              })
            : storeDelta
              ? appStore.refreshFromEvent(storeDelta, api)
              : Promise.resolve(null),
          status ? api.call<Session[]>('session.list', { live: true, summary: true }) : Promise.resolve(null),
        ])
        const requested = viewedSession.current
        const snapshot =
          detail && requested && live?.some((item) => item.id === requested)
            ? await readSnapshot<Session>('session.snapshot', { id: requested })
            : undefined
        if (live) sessionStore.setSummaries(live, viewedSession.current, snapshot)
      }),
    [],
  )

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let snapshotTimer: ReturnType<typeof setTimeout> | undefined
    let configuration = false
    let conversation = false
    let status = false
    const schedule = (full = false, detail = false, live = true, delta?: StoreChangedEvent) => {
      configuration ||= full
      conversation ||= detail
      status ||= live || detail
      if (full) {
        queuedStoreDeltaRef.current = undefined
      } else if (delta) {
        mergeQueuedStoreDelta(delta)
      }
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        const fullFlag = configuration
        const detailFlag = conversation
        const liveFlag = status
        configuration = false
        conversation = false
        status = false
        void refresh(fullFlag, detailFlag, liveFlag).catch((e) => setError((e as Error).message ?? String(e)))
      }, 65)
    }
    const scheduleViewedSnapshot = (targetSessionId: string) => {
      if (sessionStore.isDeltaStreamingHealthy(targetSessionId)) return
      if (snapshotTimer) return
      snapshotTimer = setTimeout(() => {
        snapshotTimer = undefined
        if (viewedSession.current !== targetSessionId) return
        if (sessionStore.isDeltaStreamingHealthy(targetSessionId)) return
        void readSnapshot<Session>('session.snapshot', { id: targetSessionId })
          .then((snapshot) => {
            if (!snapshot || viewedSession.current !== snapshot.id) return
            sessionStore.applyFullSnapshot(snapshot)
          })
          .catch(() => {})
      }, 120)
    }
    const applySessionPatch = (payload: {
      sessionId?: string
      cardId?: string
      closed?: boolean
      summary?: Session
    }) => {
      const sid = payload?.sessionId
      if (!sid) return
      if (payload.closed) {
        sessionStore.applySummaryPatch(payload)
        return
      }
      if (!payload.summary) {
        schedule(false, viewedSession.current === sid, true)
        return
      }
      sessionStore.applySummaryPatch(payload)
      if (viewedSession.current === sid) scheduleViewedSnapshot(sid)
    }
    const off = api.onEvent((event) => {
      if (event.channel === 'client:connected') {
        schedule(true, true)
      } else if (event.channel === 'view:changed') {
        const payload = event.payload as ViewState
        if (payload.revision > serverViewRevisionRef.current) {
          serverViewRevisionRef.current = payload.revision
          lastConfirmedViewRef.current = payload
          if (pendingNavCallsRef.current === 0) showView(payload)
        }
      } else if (event.channel === 'store:changed') {
        const payload = (event.payload ?? { revision: 0, resync: true }) as StoreChangedEvent
        const liveNeeded = Boolean(payload.resync || !payload.changes || payload.changes.authority)
        if (
          !liveNeeded &&
          !payload.resync &&
          typeof payload.revision === 'number' &&
          payload.revision > 0 &&
          appStore.getLastAppliedRevision() >= 0 &&
          payload.revision <= appStore.getLastAppliedRevision()
        ) {
          return
        }
        schedule(false, false, liveNeeded, payload)
      } else if (event.channel === 'hosts:changed' || event.channel === 'access:changed') {
        schedule(true)
      } else if (event.channel === 'session:patch') {
        applySessionPatch(event.payload as { sessionId?: string; closed?: boolean; summary?: Session })
      } else if (
        event.channel === 'session:message' ||
        event.channel === 'session:codex' ||
        event.channel === 'session:agent' ||
        event.channel === 'session:context-event'
      ) {
        if (viewedSession.current && event.payload?.sessionId === viewedSession.current) {
          scheduleViewedSnapshot(viewedSession.current)
        }
      } else if (event.channel.startsWith('session:')) {
        const sid = event.payload?.sessionId as string | undefined
        if (sid && viewedSession.current === sid) scheduleViewedSnapshot(sid)
      }
    })
    void api
      .call<ViewState>('view.get')
      .then((state) => {
        if (state.revision > serverViewRevisionRef.current) {
          serverViewRevisionRef.current = state.revision
          lastConfirmedViewRef.current = state
          if (pendingNavCallsRef.current === 0) showView(state)
        }
      })
      .catch((e) => setError((e as Error).message ?? String(e)))
    void refresh(true, false, true).catch((e) => setError((e as Error).message ?? String(e)))
    return () => {
      off()
      clearTimeout(timer)
      clearTimeout(snapshotTimer)
    }
  }, [
    refresh,
    showView,
    mergeQueuedStoreDelta,
    serverViewRevisionRef,
    lastConfirmedViewRef,
    pendingNavCallsRef,
    setError,
  ])

  return { refresh, viewedSession }
}
