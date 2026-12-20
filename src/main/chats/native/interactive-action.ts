import type {
  ChatInteractiveAction,
  ChatProtocolMetrics,
} from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import { withProviderSend } from '../../bot-bridge/provider-send'
import { computeDelta } from '../adapters/base'
import { assertSafeEvalScript, safeJsInt } from './js-eval'
import {
  createMetricsTracker,
  type NativeProviderId,
  type NativeSendCallbacks,
  type NativeSendResult,
} from './types'
import {
  clickInteractiveButtonInNativeView,
  clickStopInNativeView,
  detectInteractiveButtonsInNativeView,
  snapshotNativeViewResponse,
  type NativeDomSnapshot,
} from './webview-helper'

/**
 * Abort-aware sleep helper: wakes in 0ms as soon as `signal` aborts and cleans up listeners/timers.
 * Resolves to `true` if aborted, `false` if the full `ms` elapsed normally.
 */
export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (aborted: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(aborted)
    }
    const onAbort = () => finish(true)
    const timer = setTimeout(() => finish(Boolean(signal?.aborted)), ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export type NativeDriverStreamState = {
  incrementActiveStreams: () => void
  decrementActiveStreams: () => void
  activeStops: Map<string, () => Promise<void>>
  onMetrics: (metrics: ChatProtocolMetrics) => void
  onStop?: () => Promise<void>
}

export type NativeInteractiveActionSnapshot = {
  text: string
  generating: boolean
  url: string
  count?: number
}

export type NativeInteractiveActionContext = {
  host: NativeWebHost
  viewKey: string
  providerId: NativeProviderId
  providerLabel: string
  protocolName?: string
  streamEndpoint: string
  defaultUrl: string
  opts: {
    characterId: string
    sessionUrl?: string | null
    action: ChatInteractiveAction
    signal: AbortSignal
  }
  callbacks: NativeSendCallbacks
  extractConvId?: (url?: string | null) => string | undefined
  reuseWarmViewIfSameConv?: boolean
  turnSelectors: readonly string[]
  extraContainerSelectors?: readonly string[]
  buttonLabels?: readonly string[]
  /**
   * Custom inline JS expression evaluated via `host.executeInView` returning
   * `{ text: string; generating: boolean; url: string }`.
   * When omitted, `snapshotNativeViewResponse` is used with `responseSelectors`/`streamingSelectors`/`stopSelectors`
   * and compared against a pre-click baseline snapshot (`beforeSnap`).
   */
  responseEvalScript?: string
  responseSelectors?: readonly string[]
  streamingSelectors?: readonly string[]
  stopSelectors?: readonly string[]
  detectNextActions?: boolean
  timeoutMs?: number
  pollIntervalMs?: number
  driverState: NativeDriverStreamState
}

export type NativeInteractiveActionResult = {
  triggered: boolean
  aborted?: boolean
  result?: NativeSendResult
  error?: string
}

/**
 * Shared, cancellation-safe interactive button execution loop across all native WebView drivers.
 *
 * Guarantees (`CAT6-01`):
 * 1. `activeStreams` increments in `try` and decrements in `finally`, recording `lastMetrics`.
 * 2. `activeStops` registers a per-character stop handler so `driver.stop()` cancels in-flight actions.
 * 3. `sleepWithSignal` responds to `AbortSignal` / `driver.stop()` immediately without timer lag.
 * 4. Aborted or cancelled runs return `{ triggered: false, aborted: true, error: 'Aborted' }`
 *    and NEVER report `triggered: true` or `researchState: { stage: 'completed' }`.
 * 5. Transient null `executeInView` snapshots (`nullCount < 5`) are tracked separately from quiet completion.
 */
export async function runNativeInteractiveAction(
  ctx: NativeInteractiveActionContext,
): Promise<NativeInteractiveActionResult> {
  const { host, viewKey, providerId, opts, callbacks, driverState } = ctx
  if (opts.signal.aborted) {
    return { triggered: false, aborted: true, error: 'Aborted' }
  }

  const stopCtrl = new AbortController()
  const onExternalAbort = () => stopCtrl.abort()
  opts.signal.addEventListener('abort', onExternalAbort, { once: true })
  const isAborted = () => opts.signal.aborted || stopCtrl.signal.aborted

  const stopFn = async () => {
    stopCtrl.abort()
    if (driverState.onStop) {
      await driverState.onStop().catch(() => {})
    } else if (ctx.stopSelectors?.length) {
      await clickStopInNativeView(host, viewKey, ctx.stopSelectors).catch(() => {})
    }
  }

  const tracker = createMetricsTracker(ctx.protocolName || `${providerId}-action`, ctx.streamEndpoint)
  driverState.incrementActiveStreams()
  driverState.activeStops.set(opts.characterId, stopFn)

  try {
    const validatedResponseEvalScript = ctx.responseEvalScript
      ? assertSafeEvalScript(ctx.responseEvalScript)
      : undefined
    const targetUrl = opts.sessionUrl || ctx.defaultUrl
    if (ctx.reuseWarmViewIfSameConv && ctx.extractConvId) {
      let currentHref = ''
      try {
        currentHref = (await host.executeInView<string>(viewKey, 'location.href')) || ''
      } catch {
        currentHref = ''
      }
      const targetConvId = ctx.extractConvId(targetUrl)
      if (!currentHref || (targetConvId && ctx.extractConvId(currentHref) !== targetConvId)) {
        await host.ensureView(viewKey, providerId, targetUrl)
      }
    } else {
      await host.ensureView(viewKey, providerId, targetUrl)
    }

    if (isAborted()) {
      tracker.setError('ABORTED')
      return { triggered: false, aborted: true, error: 'Aborted' }
    }

    let beforeSnap: NativeDomSnapshot | null = null
    if (!ctx.responseEvalScript && ctx.responseSelectors?.length) {
      beforeSnap = await snapshotNativeViewResponse(host, viewKey, {
        responseSelectors: ctx.responseSelectors,
        streamingSelectors: ctx.streamingSelectors ?? [],
        stopSelectors: ctx.stopSelectors ?? [],
      })
    }

    const candidates = ctx.buttonLabels?.length
      ? ctx.buttonLabels
      : opts.action.kind === 'confirm_research'
        ? [opts.action.nativeLabel || opts.action.label, '开始研究', 'Start research', 'Start', '开始']
        : [opts.action.nativeLabel || opts.action.label]

    let clicked = false
    try {
      clicked = await withProviderSend(
        providerId,
        async () => {
          for (const label of candidates) {
            if (!label) continue
            if (isAborted()) return false
            const hit = await clickInteractiveButtonInNativeView(host, viewKey, label, {
              turnSelectors: ctx.turnSelectors,
              extraContainerSelectors: ctx.extraContainerSelectors,
            })
            if (hit) return true
          }
          return false
        },
        stopCtrl.signal,
      )
    } catch (err) {
      if (isAborted()) {
        tracker.setError('ABORTED')
        return { triggered: false, aborted: true, error: 'Aborted' }
      }
      throw err
    }

    if (isAborted()) {
      tracker.setError('ABORTED')
      return { triggered: false, aborted: true, error: 'Aborted' }
    }

    if (!clicked) {
      tracker.setError('BUTTON_NOT_FOUND')
      return {
        triggered: false,
        error: `Button "${opts.action.label}" not found on the ${ctx.providerLabel} page.`,
      }
    }

    const isConfirmResearch = opts.action.kind === 'confirm_research'
    const timeoutMs = safeJsInt(ctx.timeoutMs, isConfirmResearch ? 900_000 : 180_000, 100, 3_600_000)
    const pollIntervalMs = safeJsInt(ctx.pollIntervalMs, 300, 10, 60_000)
    const deadline = Date.now() + timeoutMs

    let fullText = ''
    let activeUrl = targetUrl
    let quietTicks = 0
    let nullCount = 0

    while (!isAborted() && Date.now() < deadline) {
      const abortedInSleep = await sleepWithSignal(pollIntervalMs, stopCtrl.signal)
      if (abortedInSleep || isAborted()) break

      let snap: NativeInteractiveActionSnapshot | null = null
      if (validatedResponseEvalScript) {
        snap = await host
          .executeInView<NativeInteractiveActionSnapshot>(viewKey, validatedResponseEvalScript)
          .catch(() => null)
      } else if (ctx.responseSelectors?.length) {
        const domSnap = await snapshotNativeViewResponse(host, viewKey, {
          responseSelectors: ctx.responseSelectors,
          streamingSelectors: ctx.streamingSelectors ?? [],
          stopSelectors: ctx.stopSelectors ?? [],
        })
        snap = {
          text: domSnap.text,
          generating: domSnap.streaming,
          url: domSnap.url,
          count: domSnap.count,
        }
      }

      if (isAborted()) break

      if (!snap || typeof snap !== 'object') {
        nullCount += 1
        if (nullCount >= 5) break
        continue
      }
      nullCount = 0

      if (snap.url) activeUrl = snap.url
      const isFresh = beforeSnap
        ? (snap.count ?? 0) > beforeSnap.count || Boolean(snap.text && snap.text !== beforeSnap.text)
        : true

      if (isFresh && snap.text && snap.text !== fullText) {
        tracker.markChunk()
        const delta = computeDelta(fullText, snap.text)
        fullText = snap.text
        quietTicks = 0
        callbacks.onChunk(
          delta,
          fullText,
          isConfirmResearch ? { researchState: { stage: 'researching', canConfirm: false } } : undefined,
        )
      } else if (fullText && !snap.generating) {
        quietTicks += 1
        if (quietTicks >= 4) break
      }
    }

    if (isAborted()) {
      tracker.setError('ABORTED')
      return { triggered: false, aborted: true, error: 'Aborted' }
    }

    if (nullCount >= 5 && !fullText) {
      tracker.setError('VIEW_UNAVAILABLE')
      return {
        triggered: false,
        error: `Lost connection to ${ctx.providerLabel} view while waiting for interactive action response.`,
      }
    }

    const nextActions =
      ctx.detectNextActions !== false
        ? await detectInteractiveButtonsInNativeView(host, viewKey, {
            turnSelectors: ctx.turnSelectors,
            extraContainerSelectors: ctx.extraContainerSelectors,
          }).catch(() => [])
        : []

    const convId = ctx.extractConvId?.(activeUrl)
    return {
      triggered: true,
      result: {
        fullText,
        currentUrl: activeUrl,
        ...(convId ? { remoteConversationId: convId } : {}),
        ...(isConfirmResearch ? { researchState: { stage: 'completed', canConfirm: false } } : {}),
        ...(nextActions.length ? { interactiveActions: nextActions } : {}),
        protocolMetrics: tracker.finish(),
      },
    }
  } finally {
    opts.signal.removeEventListener('abort', onExternalAbort)
    driverState.decrementActiveStreams()
    if (driverState.activeStops.get(opts.characterId) === stopFn) {
      driverState.activeStops.delete(opts.characterId)
    }
    driverState.onMetrics(tracker.finish())
  }
}
