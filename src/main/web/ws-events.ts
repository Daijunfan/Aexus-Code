import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import { onCoreEvent } from '../core-events'
import { withCaller, requestContext } from '../request-context'
import { getView } from '../presentation'
import { managementActivity } from '../management-activity'
import { pluginWindows } from '../plugins/windows'
import type { WebAuth, WebSession } from './auth'
import { httpFailure } from './http-utils'
import { coalesceKey, compactBackpressureItems, isStreamBarrier, mergeCoalescedPayload, type QueuedWsItem } from './ws-coalesce'
import type { RequestContext } from '../../shared/management'

export type WebPeer = { socket: WebSocket; session: WebSession; context: RequestContext }
type PendingUiRequest = { clientId: string; resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }

const WS_COALESCE_MS = 16, WS_RING_CAPACITY = 512
const WS_SOFT_BACKPRESSURE_BYTES = 2 * 1024 * 1024, WS_HARD_BACKPRESSURE_BYTES = 16 * 1024 * 1024
const WS_MAX_INBOUND_PER_SEC = 60

export function createWebEventsHub(deps: {
  auth: WebAuth
  getOrigin: () => string
  checkOrigin: (req: IncomingMessage, required?: boolean) => void
  projectView: (value: any, session?: WebSession) => any
}) {
  const serverEpoch = randomUUID()
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 })
  const peers = new Map<string, WebPeer>()
  const pending = new Map<string, PendingUiRequest>()
  let eventSeq = 0
  const recentEvents: Array<{ seq: number; clientId?: string; channel: string; payload: any }> = []

  const stopEventRing = onCoreEvent((event) => {
    eventSeq++
    recentEvents.push({ seq: eventSeq, clientId: event.clientId, channel: event.channel, payload: event.payload })
    if (recentEvents.length > WS_RING_CAPACITY) recentEvents.splice(0, recentEvents.length - WS_RING_CAPACITY)
  })

  const projectWsEvent = (event: { channel: string; payload: any }, id: string, session: WebSession) => {
    const payload =
      event.channel === 'store:changed'
        ? {
            ...(event.payload?.revision !== undefined ? { revision: event.payload.revision } : {}),
            ...(event.payload?.changes !== undefined ? { changes: event.payload.changes } : {}),
            ...(event.payload?.resync ? { resync: true } : {}),
          }
        : event.channel === 'plugin:windows'
          ? deps.projectView(event.payload?.filter((v: any) => (v.clientId ?? 'desktop') === id) ?? [], session)
          : ['session:message', 'session:codex', 'session:agent'].includes(event.channel)
            ? { sessionId: event.payload?.sessionId, cardId: event.payload?.cardId }
            : event.payload
    return { channel: event.channel, payload }
  }

  const ask = (op: string, args: Record<string, unknown> = {}, timeout = 12000): Promise<any> => {
    const clientId = requestContext().clientId
    const peer = clientId ? peers.get(clientId) : undefined
    if (!clientId || !peer || peer.socket.readyState !== WebSocket.OPEN) {
      throw httpFailure('No connected browser for this client', 409, 'CLIENT_UNAVAILABLE')
    }
    const id = randomUUID()
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(httpFailure(`The browser did not acknowledge ${op}`, 409, 'CLIENT_TIMEOUT'))
      }, timeout)
      pending.set(id, { clientId, resolve, reject, timer })
      peer.socket.send(JSON.stringify({ type: 'ui:request', id, op, args }))
    })
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      const origin = deps.getOrigin()
      deps.checkOrigin(req, true)
      const url = new URL(req.url ?? '/', origin)
      if (url.pathname !== '/api/events') throw httpFailure('Unknown stream', 404)
      const session = deps.auth.session(req)
      const client = String(url.searchParams.get('client') ?? '')
      if (!/^[a-zA-Z0-9_-]{8,80}$/.test(client)) throw httpFailure('Invalid client')
      const batchMode = url.searchParams.get('batch') === '1'
      const rawSince = Number(url.searchParams.get('since') ?? 0)
      const sinceSeq = Number.isSafeInteger(rawSince) && rawSince > 0 ? rawSince : 0
      const urlEpoch = url.searchParams.has('epoch') ? String(url.searchParams.get('epoch') ?? '') : undefined
      const context: RequestContext = { principal: { kind: 'operator' }, requestId: randomUUID(), clientId: `web-${client}` }

      wss.handleUpgrade(req, socket, head, (ws) => {
        const id = context.clientId!
        if (peers.get(id)?.socket.readyState === WebSocket.OPEN) {
          ws.close(4000, 'Client already connected')
          return
        }
        const peer: WebPeer = { socket: ws, session, context }
        peers.set(id, peer)

        const send = (data: unknown) => {
          if (ws.readyState !== WebSocket.OPEN) return
          if (ws.bufferedAmount > WS_HARD_BACKPRESSURE_BYTES) {
            ws.close(1013, 'Resync required')
            return
          }
          ws.send(JSON.stringify(data))
        }

        const queue: QueuedWsItem[] = []
        const keyIndex = new Map<string, number>()
        let flushTimer: ReturnType<typeof setTimeout> | undefined

        const flush = () => {
          if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined }
          if (!queue.length || ws.readyState !== WebSocket.OPEN) return
          if (!deps.auth.valid(session)) {
            ws.close(4001, 'Session expired')
            queue.length = 0
            keyIndex.clear()
            return
          }
          let items = queue.splice(0, queue.length)
          keyIndex.clear()
          if (ws.bufferedAmount > WS_SOFT_BACKPRESSURE_BYTES) items = compactBackpressureItems(items)
          if (!items.length) return
          if (batchMode && items.length > 1) send({ type: 'events', events: items, seq: items[items.length - 1].seq, epoch: serverEpoch })
          else for (const item of items) send({ type: 'event', channel: item.channel, payload: item.payload, seq: item.seq, epoch: serverEpoch })
        }

        const enqueue = (channel: string, payload: any, seq: number) => {
          const barrier = isStreamBarrier(channel, payload)
          if (barrier && queue.length > 0) flush()
          const key = coalesceKey(channel, payload)
          if (key && keyIndex.has(key)) {
            const idx = keyIndex.get(key)!
            queue[idx] = { channel, payload: mergeCoalescedPayload(channel, queue[idx].payload, payload), seq }
          } else {
            if (key) keyIndex.set(key, queue.length)
            queue.push({ channel, payload, seq })
          }
          if (barrier || (!flushTimer && ws.bufferedAmount < WS_SOFT_BACKPRESSURE_BYTES)) {
            flush()
            if (!barrier && !flushTimer) flushTimer = setTimeout(flush, WS_COALESCE_MS).unref()
          } else if (!flushTimer) {
            flushTimer = setTimeout(flush, WS_COALESCE_MS).unref()
          }
        }

        const baselineSeq = eventSeq
        send({ type: 'ready', seq: baselineSeq, epoch: serverEpoch })
        const off = onCoreEvent((event) => {
          if (event.clientId && event.clientId !== id) return
          if (!deps.auth.valid(session)) { ws.close(4001, 'Session expired'); return }
          const projected = projectWsEvent(event, id, session)
          enqueue(projected.channel, projected.payload, eventSeq)
        })

        const epochMatches = urlEpoch === undefined || urlEpoch === serverEpoch
        const canReplay =
          epochMatches && sinceSeq > 0 &&
          ((urlEpoch === serverEpoch && sinceSeq === baselineSeq) ||
            (recentEvents.length > 0 && sinceSeq >= recentEvents[0].seq - 1 && sinceSeq <= baselineSeq))
        if (canReplay) {
          const missed = recentEvents
            .filter((entry) => entry.seq > sinceSeq && entry.seq <= baselineSeq && (!entry.clientId || entry.clientId === id))
            .map((entry) => ({ ...projectWsEvent(entry, id, session), seq: entry.seq }))
          if (missed.length > 0) {
            if (batchMode && missed.length > 1) send({ type: 'events', events: missed, seq: baselineSeq, epoch: serverEpoch })
            else for (const item of missed) send({ type: 'event', channel: item.channel, payload: item.payload, seq: item.seq, epoch: serverEpoch })
          }
        } else {
          withCaller(context, () => {
            send({ type: 'event', channel: 'view:changed', payload: getView(), seq: baselineSeq, epoch: serverEpoch })
            send({ type: 'event', channel: 'management:activity', payload: managementActivity(), seq: baselineSeq, epoch: serverEpoch })
          })
          const clientWindows = deps.projectView(pluginWindows().filter((v) => v.clientId === id), session)
          send({ type: 'event', channel: 'plugin:windows', payload: clientWindows, seq: baselineSeq, epoch: serverEpoch })
          send({ type: 'event', channel: 'store:changed', payload: { resync: true }, seq: baselineSeq, epoch: serverEpoch })
        }

        let inboundWindowStart = Date.now(), inboundCount = 0
        ws.on('message', (raw) => {
          const now = Date.now()
          if (now - inboundWindowStart >= 1000) { inboundWindowStart = now; inboundCount = 0 }
          if (++inboundCount > WS_MAX_INBOUND_PER_SEC) { ws.close(1008, 'Rate limit exceeded'); return }
          try {
            const answer = JSON.parse(raw.toString())
            if (!answer || typeof answer !== 'object' || Array.isArray(answer)) { ws.close(1008, 'Invalid response'); return }
            if (answer.type !== 'ui:response' || typeof answer.id !== 'string') return
            const item = pending.get(answer.id)
            if (!item || item.clientId !== id) return
            clearTimeout(item.timer)
            pending.delete(answer.id)
            if (answer.error) item.reject(Error(String(answer.error)))
            else item.resolve(answer.data)
          } catch {
            ws.close(1008, 'Invalid response')
          }
        })

        ws.on('close', () => {
          if (flushTimer) clearTimeout(flushTimer)
          off()
          if (peers.get(id) === peer) {
            peers.delete(id)
            for (const [key, item] of pending) {
              if (item.clientId === id) {
                clearTimeout(item.timer)
                pending.delete(key)
                item.reject(Error('Browser disconnected before acknowledgement'))
              }
            }
          }
        })
        ws.on('error', () => {})
      })
    } catch {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    }
  }

  return {
    epoch: serverEpoch, peers, ask, handleUpgrade,
    hasActiveClient: (clientId: string) => {
      const peer = peers.get(clientId)
      return Boolean(peer && (peer.socket.readyState === WebSocket.OPEN || peer.socket.readyState === WebSocket.CONNECTING))
    },
    closeSessionPeers: (sessionId: string) => {
      for (const peer of peers.values()) if (peer.session.id === sessionId) peer.socket.close(4001, 'Signed out')
    },
    heartbeat: () => {
      for (const peer of peers.values()) {
        if (!deps.auth.valid(peer.session)) peer.socket.close(4001, 'Session expired')
        else peer.socket.ping()
      }
    },
    close: () => {
      stopEventRing()
      for (const peer of peers.values()) peer.socket.terminate()
      peers.clear()
      for (const item of pending.values()) {
        clearTimeout(item.timer)
        item.reject(Error('Web server closed before acknowledgement'))
      }
      pending.clear()
      wss.close()
    },
  }
}

export type WebEventsHub = ReturnType<typeof createWebEventsHub>
