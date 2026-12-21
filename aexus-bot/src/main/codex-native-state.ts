import type { NativeConnection, StartingTurnGate } from './codex-native-types'

type PendingSessionEntry = {
  controller: AbortController
  cancel: () => void
  settled: Promise<void>
}

export const sessions = new Map<string, NativeConnection>()
export const startingTurns = new Map<string, StartingTurnGate>()
export const exitListeners = new Map<string, (reason: string) => void>()
export const pendingSessionAborts = new Map<string, AbortController>()
const pendingSessions = new Map<string, Set<PendingSessionEntry>>()

export const hasNativeCodexSession = (id: string): boolean => sessions.get(id)?.alive() ?? false
export const nativeCodexBusy = (id: string): boolean => sessions.get(id)?.busy() ?? false
export const nativeCodexPid = (id: string): number | undefined => sessions.get(id)?.pid()

export function beginPendingSession(
  connectionId: string,
  externalSignal?: AbortSignal,
): {
  controller: AbortController
  signal: AbortSignal
  finish: () => void
  isCancelled: () => boolean
} {
  const controller = new AbortController()
  let cancelled = false
  let finished = false
  let resolveSettled!: () => void
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve
  })
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason)
  }
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason)
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const entry: PendingSessionEntry = {
    controller,
    cancel: () => {
      cancelled = true
      if (!controller.signal.aborted) {
        controller.abort(new Error('Codex session closed during startup'))
      }
    },
    settled,
  }
  pendingSessionAborts.set(connectionId, controller)
  let bucket = pendingSessions.get(connectionId)
  if (!bucket) {
    bucket = new Set()
    pendingSessions.set(connectionId, bucket)
  }
  bucket.add(entry)

  return {
    controller,
    signal: controller.signal,
    isCancelled: () => cancelled || controller.signal.aborted,
    finish: () => {
      if (finished) return
      finished = true
      externalSignal?.removeEventListener('abort', onExternalAbort)
      if (pendingSessionAborts.get(connectionId) === controller) {
        pendingSessionAborts.delete(connectionId)
      }
      const currentBucket = pendingSessions.get(connectionId)
      if (currentBucket) {
        currentBucket.delete(entry)
        if (currentBucket.size === 0) pendingSessions.delete(connectionId)
      }
      resolveSettled()
    },
  }
}

/** Register an idle-death callback notified when a native Codex child exits unexpectedly between turns. */
export function onNativeCodexExit(id: string, handler?: (reason: string) => void): () => void {
  if (!handler) {
    exitListeners.delete(id)
    return () => {}
  }
  exitListeners.set(id, handler)
  return () => {
    if (exitListeners.get(id) === handler) {
      exitListeners.delete(id)
    }
  }
}

export async function closeNativeCodexSession(id: string): Promise<void> {
  const pendingController = pendingSessionAborts.get(id)
  pendingSessionAborts.delete(id)
  if (pendingController && !pendingController.signal.aborted) {
    pendingController.abort(new Error('Codex session closed during startup'))
  }
  const bucket = pendingSessions.get(id)
  pendingSessions.delete(id)
  const pendingSettled: Promise<void>[] = []
  if (bucket) {
    for (const entry of bucket) {
      entry.cancel()
      pendingSettled.push(entry.settled)
    }
  }
  const session = sessions.get(id)
  sessions.delete(id)
  startingTurns.get(id)?.ready()
  startingTurns.delete(id)
  await Promise.all([session?.close(), ...pendingSettled])
}

export async function nativeCodexRequest(
  id: string,
  method: string,
  params: Record<string, unknown> = {},
  onSubmitted?: () => void,
): Promise<any> {
  if (method === 'turn/steer') {
    const gate = startingTurns.get(id)
    if (gate) {
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          gate.promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('等待 Codex 回合启动超时')), 15000)
            timer.unref?.()
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }
  const session = sessions.get(id)
  if (!session?.alive()) throw new Error('当前没有已连接的 Codex 会话')
  if (method === 'turn/steer' && (!session.busy() || !session.turnId())) {
    throw new Error('当前没有运行中的 Codex 回合')
  }
  if (method.startsWith('thread/') || method.startsWith('turn/')) {
    params = {
      ...params,
      threadId: session.threadId(),
      ...(method === 'turn/steer'
        ? { expectedTurnId: session.turnId() }
        : method === 'turn/interrupt'
          ? { turnId: session.turnId() }
          : {}),
    }
  }
  const response = session.call(method, params)
  onSubmitted?.()
  const result = await response
  if (method === 'turn/steer' && result?.turnId && result.turnId !== params.expectedTurnId) {
    throw Error('Codex acknowledged a different turn')
  }
  return result
}

/** Keep fork naming on the new thread; ordinary scoped requests always target the active thread. */
export async function forkNativeCodexWorker(
  id: string,
  title: string,
  cwd: string,
): Promise<{ nativeSessionId: string }> {
  const session = sessions.get(id)
  if (!session?.alive() || !session.threadId()) {
    throw Error('Send a task before forking the native context')
  }
  const result = await session.call('thread/fork', {
    threadId: session.threadId(),
    cwd,
    deferGoalContinuation: true,
    historyMode: 'legacy',
  })
  const child = result.thread?.id
  if (!child) throw Error('Native fork returned no identity')
  try {
    await session.call('thread/name/set', { threadId: child, name: title })
  } catch (error) {
    await session.call('thread/delete', { threadId: child })
    throw error
  }
  return { nativeSessionId: child }
}
