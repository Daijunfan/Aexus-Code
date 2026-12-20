import type { Engine, ModelInfo } from '../shared/types'

export type DispatchPoolOptions = {
  maxGlobal?: number
  maxPerEngine?: number
  minJitterMs?: number
  maxJitterMs?: number
  baseCooldownMs?: number
  maxCooldownMs?: number
  maxRateLimitRetries?: number
}

export type DispatchAcquireOptions = {
  engine: Engine
  owner: string
  signal?: AbortSignal
  priority?: 'normal' | 'high'
  skipJitter?: boolean
}

export type DispatchPoolSnapshot = {
  maxGlobal: number
  maxPerEngine: number
  activeGlobal: number
  activeByEngine: Record<string, number>
  queued: number
  cooldowns: Record<string, { until: number; remainingMs: number; consecutiveRateLimits: number }>
  stats: {
    acquired: number
    rateLimited: number
    retried: number
    fallbackSelections: number
  }
}

type Waiter = {
  engine: Engine
  owner: string
  priority: 'normal' | 'high'
  signal?: AbortSignal
  resolve: (release: () => void) => void
  reject: (error: Error) => void
  onAbort?: () => void
}

const RATE_LIMIT_RE =
  /\b(?:429|rate[ _-]?limit(?:ed)?|too many requests|quota exceeded|overloaded(?:_error)?|capacity(?:_exceeded)?|529|resource_exhausted|try again in \d+)\b/i
const RETRY_AFTER_SECONDS_RE =
  /(?:retry[- ]after[:=\s]+|try again in\s+|wait\s+)(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?)?/i

export function isRateLimitError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '')
  return RATE_LIMIT_RE.test(text)
}

export function parseRetryAfterMs(error: unknown): number | undefined {
  const obj = error as { retryAfterMs?: number; retryAfter?: number | string } | undefined
  if (typeof obj?.retryAfterMs === 'number' && Number.isFinite(obj.retryAfterMs) && obj.retryAfterMs > 0) {
    return Math.round(obj.retryAfterMs)
  }
  const text = error instanceof Error ? error.message : String(error ?? '')
  const match = text.match(RETRY_AFTER_SECONDS_RE)
  if (!match) return undefined
  const value = Number.parseFloat(match[1])
  if (!Number.isFinite(value) || value <= 0) return undefined
  const unit = (match[2] ?? 's').toLowerCase()
  if (unit.startsWith('ms') || unit.startsWith('milli')) return Math.round(value)
  if (unit.startsWith('m')) return Math.round(value * 60_000)
  return Math.round(value * 1000)
}

/**
 * Pick an alternate model WITHIN THE SAME ENGINE when the active/pinned model
 * hits 429 or transient overload. Strictly preserves AGENTS.md invariant:
 * employee engines are fixed at creation and are never silently switched.
 */
export function selectSameEngineFallbackModel(
  availableModels: ModelInfo[] | undefined,
  currentModel: string | undefined,
  triedModels: Set<string>,
): string | undefined {
  if (!availableModels?.length) return undefined
  for (const candidate of availableModels) {
    const value = candidate.value?.trim()
    if (!value) continue
    if (value === currentModel || triedModels.has(value)) continue
    return value
  }
  return undefined
}

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name])
  return Number.isInteger(raw) && raw >= min && raw <= max ? raw : fallback
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason instanceof Error ? signal!.reason : new Error(String(signal!.reason ?? 'Aborted')))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class UnifiedDispatchPool {
  private maxGlobal: number
  private maxPerEngine: number
  private minJitterMs: number
  private maxJitterMs: number
  private baseCooldownMs: number
  private maxCooldownMs: number
  private maxRateLimitRetries: number

  private activeGlobal = 0
  private activeByEngine = new Map<string, number>()
  private waiters: Waiter[] = []
  private cooldowns = new Map<string, { until: number; consecutive: number }>()
  private wakeTimer: ReturnType<typeof setTimeout> | undefined
  private stats = { acquired: 0, rateLimited: 0, retried: 0, fallbackSelections: 0 }

  constructor(options: DispatchPoolOptions = {}) {
    this.maxGlobal = options.maxGlobal ?? readIntEnv('AEXUS_BOT_MAX_CONCURRENT_DISPATCHES', 16, 1, 64)
    this.maxPerEngine = options.maxPerEngine ?? readIntEnv('AEXUS_BOT_MAX_ENGINE_CONCURRENCY', 12, 1, 32)
    this.minJitterMs = options.minJitterMs ?? 50
    this.maxJitterMs = options.maxJitterMs ?? 350
    this.baseCooldownMs = options.baseCooldownMs ?? 1500
    this.maxCooldownMs = options.maxCooldownMs ?? 60_000
    this.maxRateLimitRetries = options.maxRateLimitRetries ?? 2
  }

  configure(options: DispatchPoolOptions): void {
    if (options.maxGlobal !== undefined) this.maxGlobal = Math.max(1, options.maxGlobal)
    if (options.maxPerEngine !== undefined) this.maxPerEngine = Math.max(1, options.maxPerEngine)
    if (options.minJitterMs !== undefined) this.minJitterMs = Math.max(0, options.minJitterMs)
    if (options.maxJitterMs !== undefined) this.maxJitterMs = Math.max(this.minJitterMs, options.maxJitterMs)
    if (options.baseCooldownMs !== undefined) this.baseCooldownMs = Math.max(10, options.baseCooldownMs)
    if (options.maxCooldownMs !== undefined) this.maxCooldownMs = Math.max(this.baseCooldownMs, options.maxCooldownMs)
    if (options.maxRateLimitRetries !== undefined) this.maxRateLimitRetries = Math.max(0, options.maxRateLimitRetries)
    this.pump()
  }

  reset(): void {
    clearTimeout(this.wakeTimer)
    this.wakeTimer = undefined
    this.cooldowns.clear()
    this.stats = { acquired: 0, rateLimited: 0, retried: 0, fallbackSelections: 0 }
  }

  private engineActive(engine: string): number {
    return this.activeByEngine.get(engine) ?? 0
  }

  private cooldownRemainingMs(engine: string, now = Date.now()): number {
    const entry = this.cooldowns.get(engine)
    if (!entry) return 0
    if (entry.until <= now) return 0
    return entry.until - now
  }

  private canStart(engine: string, now = Date.now()): boolean {
    if (this.activeGlobal >= this.maxGlobal) return false
    if (this.engineActive(engine) >= this.maxPerEngine) return false
    if (this.cooldownRemainingMs(engine, now) > 0) return false
    return true
  }

  private scheduleCooldownWake(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = undefined
    }
    if (!this.waiters.length) return
    const now = Date.now()
    let soonest = Infinity
    for (const waiter of this.waiters) {
      const rem = this.cooldownRemainingMs(waiter.engine, now)
      if (rem > 0 && rem < soonest) soonest = rem
    }
    if (Number.isFinite(soonest)) {
      this.wakeTimer = setTimeout(() => {
        this.wakeTimer = undefined
        this.pump()
      }, Math.max(5, soonest + 2))
    }
  }

  private grant(engine: string): () => void {
    this.activeGlobal++
    this.activeByEngine.set(engine, this.engineActive(engine) + 1)
    this.stats.acquired++
    let released = false
    return () => {
      if (released) return
      released = true
      this.activeGlobal = Math.max(0, this.activeGlobal - 1)
      const next = Math.max(0, this.engineActive(engine) - 1)
      if (next === 0) this.activeByEngine.delete(engine)
      else this.activeByEngine.set(engine, next)
      this.pump()
    }
  }

  private pump(): void {
    const now = Date.now()
    let i = 0
    while (i < this.waiters.length) {
      const waiter = this.waiters[i]
      if (this.canStart(waiter.engine, now)) {
        this.waiters.splice(i, 1)
        if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener('abort', waiter.onAbort)
        waiter.resolve(this.grant(waiter.engine))
      } else {
        i++
      }
    }
    this.scheduleCooldownWake()
  }

  async acquire(options: DispatchAcquireOptions): Promise<() => void> {
    options.signal?.throwIfAborted()
    // Apply slight pacing jitter when multiple dispatches are already running to avoid thundering-herd 429s.
    if (!options.skipJitter && this.activeGlobal > 0 && this.maxJitterMs > 0) {
      const span = Math.max(0, this.maxJitterMs - this.minJitterMs)
      const jitter = this.minJitterMs + Math.floor(Math.random() * (span + 1))
      if (jitter > 0) await sleepAbortable(jitter, options.signal)
    }
    options.signal?.throwIfAborted()
    if (this.canStart(options.engine)) {
      return this.grant(options.engine)
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        engine: options.engine,
        owner: options.owner,
        priority: options.priority ?? 'normal',
        signal: options.signal,
        resolve,
        reject,
      }
      if (options.signal) {
        waiter.onAbort = () => {
          const idx = this.waiters.indexOf(waiter)
          if (idx >= 0) this.waiters.splice(idx, 1)
          reject(
            options.signal!.reason instanceof Error
              ? options.signal!.reason
              : new Error(String(options.signal!.reason ?? 'Dispatch aborted')),
          )
        }
        options.signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      if (waiter.priority === 'high') {
        const firstNormal = this.waiters.findIndex((w) => w.priority !== 'high')
        if (firstNormal >= 0) this.waiters.splice(firstNormal, 0, waiter)
        else this.waiters.push(waiter)
      } else {
        this.waiters.push(waiter)
      }
      this.scheduleCooldownWake()
    })
  }

  recordSuccess(engine: Engine): void {
    const entry = this.cooldowns.get(engine)
    if (entry && entry.until <= Date.now()) this.cooldowns.delete(engine)
  }

  recordRateLimit(engine: Engine, error: unknown): number {
    this.stats.rateLimited++
    const prev = this.cooldowns.get(engine)
    const consecutive = (prev?.consecutive ?? 0) + 1
    const explicitMs = parseRetryAfterMs(error)
    const backoffMs = Math.min(this.maxCooldownMs, this.baseCooldownMs * Math.pow(2, Math.min(consecutive - 1, 5)))
    const delayMs = Math.min(this.maxCooldownMs, Math.max(backoffMs, explicitMs ?? 0))
    const until = Date.now() + delayMs
    this.cooldowns.set(engine, { until: Math.max(prev?.until ?? 0, until), consecutive })
    this.scheduleCooldownWake()
    return delayMs
  }

  /**
   * Execute a dispatch task under the unified concurrency token bucket, with automatic
   * 429 cooldown + retry and optional same-engine fallback model selection.
   */
  async runWithResilience<T>(params: {
    engine: Engine
    owner: string
    signal?: AbortSignal
    priority?: 'normal' | 'high'
    initialModel?: string
    availableModels?: () => ModelInfo[] | undefined
    maxRetries?: number
    execute: (ctx: { attempt: number; modelOverride?: string }) => Promise<T>
  }): Promise<T> {
    const maxRetries = params.maxRetries ?? this.maxRateLimitRetries
    const triedModels = new Set<string>()
    if (params.initialModel) triedModels.add(params.initialModel)
    let modelOverride: string | undefined = params.initialModel

    for (let attempt = 0; ; attempt++) {
      const release = await this.acquire({
        engine: params.engine,
        owner: params.owner,
        signal: params.signal,
        priority: params.priority,
        skipJitter: attempt > 0,
      })
      try {
        const result = await params.execute({ attempt, modelOverride })
        this.recordSuccess(params.engine)
        return result
      } catch (error) {
        if (params.signal?.aborted || !isRateLimitError(error) || attempt >= maxRetries) {
          throw error
        }
        const delayMs = this.recordRateLimit(params.engine, error)
        const fallback = selectSameEngineFallbackModel(params.availableModels?.(), modelOverride, triedModels)
        if (fallback) {
          triedModels.add(fallback)
          modelOverride = fallback
          this.stats.fallbackSelections++
        }
        this.stats.retried++
        release()
        await sleepAbortable(delayMs, params.signal)
        continue
      } finally {
        release()
      }
    }
  }

  snapshot(): DispatchPoolSnapshot {
    const now = Date.now()
    const activeByEngine: Record<string, number> = {}
    for (const [k, v] of this.activeByEngine) activeByEngine[k] = v
    const cooldowns: DispatchPoolSnapshot['cooldowns'] = {}
    for (const [k, v] of this.cooldowns) {
      const remainingMs = Math.max(0, v.until - now)
      if (remainingMs > 0) cooldowns[k] = { until: v.until, remainingMs, consecutiveRateLimits: v.consecutive }
    }
    return {
      maxGlobal: this.maxGlobal,
      maxPerEngine: this.maxPerEngine,
      activeGlobal: this.activeGlobal,
      activeByEngine,
      queued: this.waiters.length,
      cooldowns,
      stats: { ...this.stats },
    }
  }
}

export const dispatchPool = new UnifiedDispatchPool()
export const dispatchPoolSnapshot = (): DispatchPoolSnapshot => dispatchPool.snapshot()
