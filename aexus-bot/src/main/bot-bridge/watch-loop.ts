import type { BotStreamEvent } from './transport'

export function bindAbortSignal(
  signal: AbortSignal | undefined,
  onAbort: () => void,
): () => void {
  if (!signal) return () => {}
  if (signal.aborted) {
    onAbort()
    return () => {}
  }
  let active = true
  const listener = () => {
    active = false
    onAbort()
  }
  signal.addEventListener('abort', listener, { once: true })
  return () => {
    if (!active) return
    active = false
    signal.removeEventListener('abort', listener)
  }
}

export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function rememberKnownId(
  knownIdSet: Set<string>,
  id: string,
  maxEntries = 2_000,
): void {
  if (!id) return
  if (knownIdSet.has(id)) knownIdSet.delete(id)
  knownIdSet.add(id)
  while (knownIdSet.size > maxEntries) {
    const oldest = knownIdSet.values().next().value
    if (oldest === undefined) break
    knownIdSet.delete(oldest)
  }
}

export class SeenStateTracker {
  readonly seenTextById = new Map<string, string>()
  readonly seenKeyById = new Map<string, string>()
  readonly knownIdSet = new Set<string>()
  readonly quietTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly maxSeen: number
  private readonly maxKnown: number

  constructor(opts: { initialKnownIds?: Iterable<string>; maxSeen?: number; maxKnown?: number } = {}) {
    this.maxSeen = opts.maxSeen ?? 800
    this.maxKnown = opts.maxKnown ?? 2_000
    if (opts.initialKnownIds) {
      for (const id of opts.initialKnownIds) {
        rememberKnownId(this.knownIdSet, id, this.maxKnown)
      }
    }
  }

  remember(id: string, text: string, sig: string): void {
    rememberKnownId(this.knownIdSet, id, this.maxKnown)
    setBoundedMapEntry(this.seenTextById, id, text, this.maxSeen)
    setBoundedMapEntry(this.seenKeyById, id, sig, this.maxSeen)
  }

  computeDelta(id: string, nextText: string): string {
    const previous = this.seenTextById.get(id)
    if (!previous) return nextText
    if (nextText.startsWith(previous)) return nextText.slice(previous.length)
    return nextText !== previous ? nextText : ''
  }

  scheduleQuiet(id: string, delayMs: number, onQuiet: () => void): void {
    const existing = this.quietTimers.get(id)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.quietTimers.delete(id)
      onQuiet()
    }, delayMs)
    timer.unref?.()
    this.quietTimers.set(id, timer)
  }

  clearQuiet(id: string): void {
    const existing = this.quietTimers.get(id)
    if (existing) {
      clearTimeout(existing)
      this.quietTimers.delete(id)
    }
  }

  clearAllQuiet(): void {
    for (const timer of this.quietTimers.values()) clearTimeout(timer)
    this.quietTimers.clear()
  }
}

export type WatchLoopOptions = {
  botId: string
  backoffBaseMs?: number
  backoffMaxMs?: number
  pollIdleMs: number
  pollRapidMs?: number
  signal?: AbortSignal
  onStream?: (event: BotStreamEvent) => void
  onPoll: () => Promise<void>
  shouldContinuePolling: () => boolean
  onConnect: () => Promise<void>
  onCleanup?: () => void
}

export type WatchLoopController = {
  readonly ready: Promise<void>
  readonly isStopped: () => boolean
  readonly isRapid: () => boolean
  resolveReady: () => void
  emitStream: (ev: Omit<BotStreamEvent, 'botId' | 'timestamp'>) => void
  markRapid: (durationMs: number) => void
  scheduleFallbackPoll: (opts?: { forceImmediate?: boolean; delayMs?: number }) => void
  stopFallbackPolling: () => void
  scheduleReconnect: (delayOverride?: number) => void
  resetBackoff: () => void
  cleanup: (() => void) & { ready: Promise<void>; wake: (sentId?: string) => void }
  setWakeHandler: (fn: (sentId?: string) => void) => void
}

export function createWatchLoopController(opts: WatchLoopOptions): WatchLoopController {
  const backoffBaseMs = opts.backoffBaseMs ?? 1_000
  const backoffMaxMs = opts.backoffMaxMs ?? 30_000
  const pollIdleMs = opts.pollIdleMs
  const pollRapidMs = opts.pollRapidMs ?? Math.min(600, pollIdleMs)

  let stopped = false
  let attempt = 0
  let rapidUntil = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let pollInFlight = false
  let wakeHandler: (sentId?: string) => void = () => {}

  let resolveReadyFn!: () => void
  const ready = new Promise<void>((resolve) => {
    resolveReadyFn = resolve
  })

  const isRapid = () => Date.now() < rapidUntil

  const emitStream = (ev: Omit<BotStreamEvent, 'botId' | 'timestamp'>) => {
    if (stopped) return
    opts.onStream?.({
      botId: opts.botId,
      timestamp: Date.now(),
      ...ev,
    })
  }

  const stopFallbackPolling = () => {
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  const scheduleFallbackPoll = (pollOpts?: { forceImmediate?: boolean; delayMs?: number }) => {
    if (stopped) return
    if (pollTimer && !pollOpts?.forceImmediate) return
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    const delay =
      pollOpts?.delayMs ??
      (pollOpts?.forceImmediate ? Math.min(80, pollRapidMs) : isRapid() ? pollRapidMs : pollIdleMs)
    pollTimer = setTimeout(async () => {
      pollTimer = null
      if (stopped || pollInFlight) return
      pollInFlight = true
      try {
        await opts.onPoll()
      } finally {
        pollInFlight = false
      }
      if (!stopped && (isRapid() || opts.shouldContinuePolling())) {
        scheduleFallbackPoll()
      }
    }, delay)
    pollTimer.unref?.()
  }

  const clearReconnect = () => {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const scheduleReconnect = (delayOverride?: number) => {
    if (stopped || retryTimer) return
    const delay = delayOverride ?? Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.min(attempt, 5))
    attempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!stopped) void opts.onConnect()
    }, delay)
    retryTimer.unref?.()
  }

  let unbindAbort = () => {}
  const baseCleanup = () => {
    resolveReadyFn()
    if (stopped) return
    stopped = true
    unbindAbort()
    clearReconnect()
    stopFallbackPolling()
    opts.onCleanup?.()
  }

  const cleanup = Object.assign(baseCleanup, {
    ready,
    wake: (sentId?: string) => {
      if (stopped) return
      wakeHandler(sentId)
    },
  })

  unbindAbort = bindAbortSignal(opts.signal, cleanup)

  return {
    ready,
    isStopped: () => stopped,
    isRapid,
    resolveReady: resolveReadyFn,
    emitStream,
    markRapid: (durationMs: number) => {
      rapidUntil = Math.max(rapidUntil, Date.now() + durationMs)
    },
    scheduleFallbackPoll,
    stopFallbackPolling,
    scheduleReconnect,
    resetBackoff: () => {
      attempt = 0
    },
    cleanup,
    setWakeHandler: (fn) => {
      wakeHandler = fn
    },
  }
}
