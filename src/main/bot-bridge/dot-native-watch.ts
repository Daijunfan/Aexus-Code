import WebSocket from 'ws'
import type { BotBinding } from '../../shared/bot-workers'
import { normalizeDotMessage, type DotSession, type DotWsFrame } from './dot-native-codec'
import { getNativeWebHost, type NativeWebSocketHandle } from './native-host'
import type { BotTransportMessage, BotTransportWatchOptions } from './transport'
import { createWatchLoopController, setBoundedMapEntry } from './watch-loop'

const POLL_RAPID_MS = 600
const POLL_IDLE_MS = 3_000
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 30_000
const WS_CONNECT_TIMEOUT_MS = 15_000
const noopWsError = (): void => {}

export interface DotNativeWatchContext {
  getOrigin(): string
  useNativeHost(): boolean
  resolveRoomId(binding?: BotBinding): Promise<string>
  fetchWsEndpoint(): Promise<{ wsUrl?: string; session: DotSession }>
  history(binding: BotBinding): Promise<BotTransportMessage[]>
}

export async function runDotNativeWatch(
  ctx: DotNativeWatchContext,
  binding: BotBinding,
  options: BotTransportWatchOptions,
): Promise<() => void> {
  const botId = binding.nativeId || binding.remoteId
  const seenRevisions = new Map<string, string>()
  if (options.knownIds) {
    for (const id of options.knownIds) {
      setBoundedMapEntry(seenRevisions, id, '__known__', 1_000)
    }
  }

  let wsHandle: NativeWebSocketHandle | null = null
  let nodeWs: WebSocket | null = null
  let settleNodeWsClose: ((err: Error) => void) | null = null
  let wsFailures = 0
  let ensuredViewKey: string | null = null
  let wsThinking = false

  const closeSocket = () => {
    if (wsHandle) {
      const handle = wsHandle
      wsHandle = null
      void handle.close().catch(() => {})
    }
    const settlePending = settleNodeWsClose
    settleNodeWsClose = null
    if (nodeWs) {
      const sock = nodeWs
      nodeWs = null
      try {
        sock.removeAllListeners('open')
        sock.removeAllListeners('message')
        sock.removeAllListeners('close')
        sock.removeAllListeners('error')
        sock.on('error', noopWsError)
        if (sock.readyState === WebSocket.CONNECTING || sock.readyState === WebSocket.OPEN) {
          sock.close()
        }
      } catch {
        // Ignore close race.
      }
    }
    if (settlePending) {
      settlePending(new Error('Dots WebSocket closed'))
    }
  }

  const deliverMessages = (messages: BotTransportMessage[]) => {
    if (loop.isStopped() || !messages.length) return
    const fresh: BotTransportMessage[] = []
    for (const msg of messages) {
      if (seenRevisions.get(msg.id) === msg.revision) continue
      setBoundedMapEntry(seenRevisions, msg.id, msg.revision, 1_000)
      fresh.push(msg)
    }
    if (fresh.length) {
      options.onMessages?.(fresh)
    }
  }

  const catchUp = async () => {
    if (loop.isStopped()) return
    try {
      const rows = await ctx.history(binding)
      deliverMessages(rows)
    } catch (err) {
      if (!loop.isStopped()) options.onError?.(err as Error)
    }
  }

  const loop = createWatchLoopController({
    botId,
    backoffBaseMs: BACKOFF_BASE_MS,
    backoffMaxMs: BACKOFF_MAX_MS,
    pollIdleMs: POLL_IDLE_MS,
    pollRapidMs: POLL_RAPID_MS,
    signal: options.signal,
    onStream: options.onStream,
    onPoll: catchUp,
    shouldContinuePolling: () => !wsHandle && !nodeWs,
    onConnect: () => connect(),
    onCleanup: () => {
      closeSocket()
    },
  })

  loop.setWakeHandler(() => {
    loop.markRapid(90_000)
    if (!wsHandle && !nodeWs) {
      loop.scheduleFallbackPoll({ forceImmediate: true })
    }
  })

  const handleRawFrame = (raw: string, roomId: string, userId?: string) => {
    if (loop.isStopped()) return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    const frames: DotWsFrame[] = Array.isArray(parsed) ? parsed : [parsed as DotWsFrame]
    for (const frame of frames) {
      if (!frame || typeof frame !== 'object' || frame.type !== 'message' || !frame.payload) continue
      const event = frame.payload
      const payload = event.payload || {}

      if (event.type === 'calpico-is-responding-heartbeat') {
        if (payload.room_id === roomId && payload.typing) {
          wsThinking = true
          loop.markRapid(60_000)
          loop.emitStream({ kind: 'thinking', status: 'thinking' })
        } else if (payload.room_id === roomId && payload.typing === false && wsThinking) {
          wsThinking = false
          loop.emitStream({ kind: 'done' })
        }
        continue
      }

      if (event.type === 'calpico-room-live') {
        const threads = Array.isArray(payload.threads) ? payload.threads : []
        const active = threads.find((t) => t.is_active) || threads[0]
        if (payload.room_id === roomId && active?.turn_status === 'in_progress') {
          wsThinking = true
          loop.markRapid(60_000)
          loop.emitStream({ kind: 'thinking', status: 'thinking' })
        } else if (
          payload.room_id === roomId &&
          wsThinking &&
          active?.turn_status &&
          active.turn_status !== 'in_progress'
        ) {
          wsThinking = false
          loop.emitStream({ kind: 'done' })
        }
        continue
      }

      if (event.type === 'calpico-message-add') {
        if (payload.room_id !== roomId || !payload.message) continue
        const normalized = normalizeDotMessage(payload.message, userId)
        if (!normalized) continue
        if (normalized.role === 'assistant') wsThinking = false
        deliverMessages([normalized])
      }
    }
  }

  const sendSubscriptions = async (
    roomId: string,
    sendText: (data: string) => Promise<void> | void,
  ) => {
    await sendText(
      JSON.stringify([
        { command: { type: 'connect', presence: { type: 'presence', state: 'foreground' } }, id: 1 },
      ]),
    )
    await sendText(
      JSON.stringify([
        { command: { type: 'subscribe', topic_id: 'calpico-chatgpt-messaging' }, id: 2 },
      ]),
    )
    await sendText(
      JSON.stringify([
        { command: { type: 'subscribe', topic_id: `calpico-room-live:${roomId}` }, id: 3 },
      ]),
    )
  }

  const connect = async () => {
    if (loop.isStopped()) return
    closeSocket()
    try {
      const roomId = await ctx.resolveRoomId(binding)
      if (loop.isStopped()) return
      const { wsUrl, session } = await ctx.fetchWsEndpoint()
      if (loop.isStopped()) return
      if (!wsUrl) throw new Error('Dots /celsius/ws/user did not return websocket_url.')

      const origin = ctx.getOrigin()
      if (ctx.useNativeHost()) {
        const host = getNativeWebHost()!
        const viewKey = `bot:dots:${binding.nativeId || binding.remoteId || roomId}`
        if (ensuredViewKey !== viewKey) {
          await host.ensureView(viewKey, 'chatgpt', `${origin}/robots.txt`)
          if (loop.isStopped()) return
          ensuredViewKey = viewKey
        }
        let opened = false
        let subscribed = false
        let localHandle: NativeWebSocketHandle | null = null

        const ensureSubscribed = () => {
          if (loop.isStopped() || !opened || subscribed || !localHandle) return
          subscribed = true
          loop.resetBackoff()
          wsFailures = 0
          loop.stopFallbackPolling()
          loop.emitStream({ kind: 'status', status: 'connected' })
          const target = localHandle
          void sendSubscriptions(roomId, (data) => target.send(data)).catch((err) => {
            if (!loop.isStopped()) {
              options.onError?.(err instanceof Error ? err : new Error(String(err)))
            }
          })
          loop.resolveReady()
          void catchUp()
        }

        localHandle = await host.openWebSocketInView(
          viewKey,
          wsUrl,
          { headers: { origin } },
          {
            onOpen: () => {
              if (loop.isStopped()) return
              opened = true
              ensureSubscribed()
            },
            onMessage: (data) => handleRawFrame(data, roomId, session.userId),
            onError: (errMsg) => {
              if (!loop.isStopped()) options.onError?.(new Error(errMsg))
            },
            onClose: () => {
              if (wsHandle === localHandle) wsHandle = null
              localHandle = null
              if (loop.isStopped()) return
              if (!opened) {
                wsFailures += 1
                if (wsFailures >= 2) loop.scheduleFallbackPoll()
              }
              loop.emitStream({ kind: 'status', status: 'reconnecting' })
              loop.scheduleReconnect()
            },
          },
        )
        if (loop.isStopped()) {
          void localHandle.close().catch(() => {})
          return
        }
        wsHandle = localHandle
        if (opened) ensureSubscribed()
        return
      }

      await new Promise<void>((resolve, reject) => {
        const sock = new WebSocket(wsUrl, {
          headers: { origin },
          handshakeTimeout: WS_CONNECT_TIMEOUT_MS,
        })
        nodeWs = sock
        let settled = false
        let opened = false
        const onFail = (err: Error) => {
          if (settled) return
          settled = true
          if (settleNodeWsClose === onFail) {
            settleNodeWsClose = null
          }
          reject(err)
        }
        settleNodeWsClose = onFail
        sock.once('open', () => {
          if (loop.isStopped()) {
            try {
              sock.close()
            } catch {
              // Ignore close race.
            }
            onFail(new Error('Watch closed'))
            return
          }
          opened = true
          settled = true
          if (settleNodeWsClose === onFail) {
            settleNodeWsClose = null
          }
          loop.resetBackoff()
          wsFailures = 0
          loop.stopFallbackPolling()
          loop.emitStream({ kind: 'status', status: 'connected' })
          void sendSubscriptions(roomId, (data) => sock.send(data)).catch((err) => {
            if (!loop.isStopped()) {
              options.onError?.(err instanceof Error ? err : new Error(String(err)))
            }
          })
          loop.resolveReady()
          void catchUp()
          resolve()
        })
        sock.on('message', (data) => {
          handleRawFrame(typeof data === 'string' ? data : data.toString('utf8'), roomId, session.userId)
        })
        sock.on('error', (err) => {
          if (!settled) {
            onFail(err)
          } else if (!loop.isStopped()) {
            options.onError?.(err)
          }
        })
        sock.once('close', () => {
          if (nodeWs === sock) nodeWs = null
          if (!opened) {
            onFail(new Error('Dots WebSocket closed before open'))
            return
          }
          if (loop.isStopped()) return
          loop.emitStream({ kind: 'status', status: 'reconnecting' })
          loop.scheduleReconnect()
        })
      })
    } catch (err) {
      loop.resolveReady()
      if (loop.isStopped()) return
      wsFailures += 1
      options.onError?.(err as Error)
      loop.emitStream({ kind: 'status', status: 'reconnecting', error: (err as Error).message })
      if (wsFailures >= 2) {
        loop.scheduleFallbackPoll()
      }
      const authFailure = (err as any)?.code === 'BOT_AUTH_REQUIRED' || (err as any)?.status === 401
      loop.scheduleReconnect(authFailure ? 60_000 : undefined)
    }
  }

  if (!loop.isStopped()) {
    void connect()
  }
  return loop.cleanup
}
