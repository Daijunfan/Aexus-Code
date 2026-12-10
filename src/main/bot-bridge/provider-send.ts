import { randomInt } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { BotProvider } from '../../shared/bot-workers'

export type RateLimitedProvider = BotProvider | 'grokbot' | 'chatgpt' | 'grok'

/**
 * Hard safety floor for consecutive message submissions to the SAME LLM vendor.
 * Never allow two sends to the same vendor to dispatch less than 500ms apart.
 * Centered at 510ms with ±10ms uniform cryptographic jitter -> [500ms, 520ms].
 */
export const MIN_VENDOR_SEND_GAP_MS = 500
export const VENDOR_SEND_JITTER_MS = 10
export const VENDOR_SEND_BASE_MS = MIN_VENDOR_SEND_GAP_MS + VENDOR_SEND_JITTER_MS // 510ms -> [500ms, 520ms]

const CANONICAL_VENDORS: Record<string, string> = {
  chatgpt: 'openai',
  dots: 'openai',
  grok: 'xai',
  grokbot: 'xai',
}

export function canonicalSendVendor(provider: RateLimitedProvider | string): string {
  const key = String(provider || '').trim().toLowerCase() as RateLimitedProvider
  return CANONICAL_VENDORS[key] ?? (key || 'unknown')
}

/**
 * Sample a jittered send gap: 510ms ± 10ms = [500ms, 520ms].
 * Guarantees >= MIN_VENDOR_SEND_GAP_MS (500ms) while adding ±10ms anti-fingerprint jitter.
 */
export function sampleVendorSendGapMs(): number {
  const jitter = randomInt(-VENDOR_SEND_JITTER_MS, VENDOR_SEND_JITTER_MS + 1)
  return Math.max(MIN_VENDOR_SEND_GAP_MS, VENDOR_SEND_BASE_MS + jitter)
}

const vendorQueues = new Map<string, Promise<void>>()
const vendorLastDispatchAt = new Map<string, number>()
const vendorRecentGaps = new Map<string, Array<{ at: number; gapMs: number | null; targetGapMs: number | null }>>()

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted')
  err.name = 'AbortError'
  return err
}

function recordVendorDispatch(vendor: string, at: number, gapMs: number | null, targetGapMs: number | null): void {
  vendorLastDispatchAt.set(vendor, at)
  const list = vendorRecentGaps.get(vendor) ?? []
  list.push({ at, gapMs, targetGapMs })
  if (list.length > 32) list.splice(0, list.length - 32)
  vendorRecentGaps.set(vendor, list)
}

async function waitUntilMonotonic(deadline: number, signal?: AbortSignal): Promise<void> {
  while (true) {
    if (signal?.aborted) throw abortError(signal)
    const remaining = deadline - performance.now()
    if (remaining <= 0) return
    // Use short final steps near deadline so Node/libuv timer early-wakeups never slip below 500.0ms.
    const stepMs = remaining > 12 ? Math.ceil(remaining - 4) : Math.max(1, Math.ceil(remaining))
    await sleep(stepMs, undefined, signal ? { signal } : undefined)
  }
}

/** Wait one full jittered vendor gap (500–520ms). */
export async function waitForProviderSendGap(signal?: AbortSignal): Promise<number> {
  const gapMs = sampleVendorSendGapMs()
  await waitUntilMonotonic(performance.now() + gapMs, signal)
  return gapMs
}

export type VendorSendSlotReceipt = {
  vendor: string
  dispatchedAt: number
  waitedMs: number
  actualGapMs: number | null
  targetGapMs: number | null
}

export type VendorSendSlotHandle = {
  receipt: VendorSendSlotReceipt
  /**
   * Release the exclusive dispatch phase (e.g. once HTTP response headers arrive or DOM submit finishes),
   * advancing the vendor's monotonic dispatch timestamp so the next same-vendor request waits a full
   * [500ms, 520ms] AFTER this request actually hit the wire — while streaming continues concurrently.
   */
  release: () => void
}

/**
 * Acquire an exclusive, chronologically-spaced submission slot for a canonical LLM vendor and hold
 * the per-vendor queue until `release()` is called (or `maxHoldMs` elapses).
 *
 * Holding through dispatch initiation (HTTP request headers / DOM Send click) prevents cold-start
 * latency on Request #1 from collapsing the server-observed arrival gap below 500ms when Request #2
 * reuses a warm connection, while still allowing reply bodies to stream concurrently.
 */
export function beginVendorSendSlot(
  provider: RateLimitedProvider | string,
  signal?: AbortSignal,
  opts?: { maxHoldMs?: number },
): Promise<VendorSendSlotHandle> {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal))
  }
  const vendor = canonicalSendVendor(provider)
  const enteredAt = performance.now()
  const previous = vendorQueues.get(vendor) ?? Promise.resolve()
  const maxHoldMs = Math.max(250, opts?.maxHoldMs ?? 2000)

  let releaseQueue!: () => void
  const current = new Promise<void>((resolve) => {
    releaseQueue = resolve
  })
  const tail = previous.then(() => current)
  vendorQueues.set(vendor, tail)

  let released = false
  let holdTimer: ReturnType<typeof setTimeout> | undefined
  const finishQueue = (advanceTimestamp: boolean) => {
    if (released) return
    released = true
    if (holdTimer) {
      clearTimeout(holdTimer)
      holdTimer = undefined
    }
    if (advanceTimestamp) {
      const doneAt = performance.now()
      if (doneAt > (vendorLastDispatchAt.get(vendor) ?? 0)) {
        vendorLastDispatchAt.set(vendor, doneAt)
      }
    }
    releaseQueue()
    if (vendorQueues.get(vendor) === tail) {
      vendorQueues.delete(vendor)
    }
  }

  const run = async (): Promise<VendorSendSlotHandle> => {
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) return reject(abortError(signal))
          const onAbort = () => reject(abortError(signal))
          signal.addEventListener('abort', onAbort, { once: true })
          void previous.then(() => {
            signal.removeEventListener('abort', onAbort)
            if (signal.aborted) reject(abortError(signal))
            else resolve()
          })
        })
      } else {
        await previous
      }

      if (signal?.aborted) throw abortError(signal)
      const prevAt = vendorLastDispatchAt.get(vendor)
      let targetGapMs: number | null = null
      if (prevAt !== undefined) {
        targetGapMs = sampleVendorSendGapMs()
        const deadline = prevAt + targetGapMs
        if (performance.now() < deadline) {
          await waitUntilMonotonic(deadline, signal)
        }
      }
      if (signal?.aborted) throw abortError(signal)
      const dispatchedAt = performance.now()
      const actualGapMs = prevAt !== undefined ? dispatchedAt - prevAt : null
      recordVendorDispatch(vendor, dispatchedAt, actualGapMs, targetGapMs)

      holdTimer = setTimeout(() => finishQueue(true), maxHoldMs)
      if (typeof holdTimer.unref === 'function') holdTimer.unref()

      return {
        receipt: {
          vendor,
          dispatchedAt,
          waitedMs: Math.max(0, dispatchedAt - enteredAt),
          actualGapMs,
          targetGapMs,
        },
        release: () => finishQueue(true),
      }
    } catch (err) {
      finishQueue(false)
      throw err
    }
  }

  return run()
}

/**
 * Acquire an exclusive, chronologically-spaced submission slot for a canonical LLM vendor.
 * Releases immediately upon acquisition (for callers that do not hold through dispatch).
 */
export async function acquireVendorSendSlot(
  provider: RateLimitedProvider | string,
  signal?: AbortSignal,
): Promise<VendorSendSlotReceipt> {
  const handle = await beginVendorSendSlot(provider, signal)
  handle.release()
  return handle.receipt
}

/**
 * Serialize a complete submission operation for the same canonical LLM vendor while enforcing
 * the hard >= 500ms (510ms ± 10ms) inter-send interval lock.
 * Note: `opts.skipGap` is intentionally ignored — the 500ms same-vendor safety floor cannot be bypassed.
 */
export function withProviderSend<T>(
  provider: RateLimitedProvider | string,
  submit: () => Promise<T>,
  signal?: AbortSignal,
  _opts?: { skipGap?: boolean },
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal))
  }
  const vendor = canonicalSendVendor(provider)
  const previous = vendorQueues.get(vendor) ?? Promise.resolve()

  let releaseQueue!: () => void
  const current = new Promise<void>((resolve) => {
    releaseQueue = resolve
  })
  const tail = previous.then(() => current)
  vendorQueues.set(vendor, tail)

  const run = async (): Promise<T> => {
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) return reject(abortError(signal))
          const onAbort = () => reject(abortError(signal))
          signal.addEventListener('abort', onAbort, { once: true })
          void previous.then(() => {
            signal.removeEventListener('abort', onAbort)
            if (signal.aborted) reject(abortError(signal))
            else resolve()
          })
        })
      } else {
        await previous
      }

      if (signal?.aborted) throw abortError(signal)
      const prevAt = vendorLastDispatchAt.get(vendor)
      let targetGapMs: number | null = null
      if (prevAt !== undefined) {
        targetGapMs = sampleVendorSendGapMs()
        const deadline = prevAt + targetGapMs
        if (performance.now() < deadline) {
          await waitUntilMonotonic(deadline, signal)
        }
      }
      if (signal?.aborted) throw abortError(signal)
      const dispatchedAt = performance.now()
      const actualGapMs = prevAt !== undefined ? dispatchedAt - prevAt : null
      recordVendorDispatch(vendor, dispatchedAt, actualGapMs, targetGapMs)
      try {
        return await submit()
      } finally {
        // Also advance the floor to submission completion so slow DOM clicks never let the next send crowd in.
        const doneAt = performance.now()
        if (doneAt > (vendorLastDispatchAt.get(vendor) ?? 0)) {
          vendorLastDispatchAt.set(vendor, doneAt)
        }
      }
    } finally {
      releaseQueue()
      if (vendorQueues.get(vendor) === tail) {
        vendorQueues.delete(vendor)
      }
    }
  }

  return run()
}

/** Diagnostic snapshot of per-vendor rate-limit telemetry (read-only). */
export function getVendorSendMetrics(provider?: RateLimitedProvider | string): {
  minGapMs: number
  baseGapMs: number
  jitterMs: number
  vendors: Record<string, { lastDispatchAt: number | null; recent: Array<{ at: number; gapMs: number | null; targetGapMs: number | null }> }>
} {
  const vendors: Record<string, { lastDispatchAt: number | null; recent: Array<{ at: number; gapMs: number | null; targetGapMs: number | null }> }> = {}
  if (provider) {
    const v = canonicalSendVendor(provider)
    vendors[v] = {
      lastDispatchAt: vendorLastDispatchAt.get(v) ?? null,
      recent: [...(vendorRecentGaps.get(v) ?? [])],
    }
  } else {
    for (const [v, list] of vendorRecentGaps) {
      vendors[v] = {
        lastDispatchAt: vendorLastDispatchAt.get(v) ?? null,
        recent: [...list],
      }
    }
  }
  return {
    minGapMs: MIN_VENDOR_SEND_GAP_MS,
    baseGapMs: VENDOR_SEND_BASE_MS,
    jitterMs: VENDOR_SEND_JITTER_MS,
    vendors,
  }
}

/** Test-only helper to reset in-memory dispatch history between isolated test phases. */
export function _resetVendorSendRateLimiterForTest(): void {
  vendorQueues.clear()
  vendorLastDispatchAt.clear()
  vendorRecentGaps.clear()
}
