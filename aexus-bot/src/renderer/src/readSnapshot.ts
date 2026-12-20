import { api, type AgentsApi } from './api'
import { SnapshotDecoder } from '../../shared/snapshot-wire'

export type SnapshotTransport = Pick<AgentsApi, 'onEvent' | 'snapshot' | 'call'>

const decoder = new SnapshotDecoder()
let generation = 0
const snapshotAttachments: Array<{
  token: symbol
  transport: SnapshotTransport
  rootEl?: HTMLElement | null
}> = []

function isSnapshotWindowHidden(rootEl?: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false
  if (document.hidden) return true
  if (rootEl) {
    if (rootEl.dataset?.windowHidden === 'true' || rootEl.dataset?.hostVisible === 'false') {
      return true
    }
    if (rootEl.dataset?.hostMode === 'embedded') {
      return false
    }
  }
  return document.documentElement?.dataset?.windowHidden === 'true'
}

export function attachSnapshotTransport(
  transport: SnapshotTransport,
  rootEl?: HTMLElement | null,
): () => void {
  const token = Symbol('aexus-snapshot-transport')
  snapshotAttachments.push({ token, transport, rootEl })
  const off = transport.onEvent((event) => {
    if (['client:connected', 'client:authentication'].includes(event.channel)) {
      generation++
      decoder.clear()
    }
  })
  const timer = setInterval(() => {
    if (isSnapshotWindowHidden(rootEl)) return
    decoder.prune()
  }, 30000)
  ;(timer as unknown as { unref?: () => void })?.unref?.()

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    off()
    clearInterval(timer)
    const idx = snapshotAttachments.findIndex((item) => item.token === token)
    if (idx !== -1) {
      snapshotAttachments.splice(idx, 1)
    }
  }
}

export function resetSnapshotDecoderForTest(): void {
  generation++
  decoder.clear()
}

/** Full results and immutable history for internal readers; public api.call stays unchanged. */
export async function readSnapshot<T>(
  command: 'worker.snapshot' | 'session.snapshot',
  args: Record<string, unknown>,
): Promise<T> {
  const activeTransport: SnapshotTransport =
    snapshotAttachments.length > 0
      ? snapshotAttachments[snapshotAttachments.length - 1]!.transport
      : api
  if (!activeTransport.snapshot) return activeTransport.call<T>(command, args)
  const key = JSON.stringify([command, args])
  const base = decoder.base(key)
  const epoch = generation
  try {
    return decoder.decode<T>(
      key,
      await activeTransport.snapshot(command, args, base?.token),
      base,
      epoch === generation,
    )
  } catch (error) {
    if ((error as { code?: string })?.code === 'SNAPSHOT_BASE_MISSING') {
      return decoder.decode<T>(
        key,
        await activeTransport.snapshot(command, args),
        undefined,
        epoch === generation,
      )
    }
    const failure = error as { message?: string; code?: string }
    if (error instanceof Error) throw error
    throw Object.assign(
      Error(failure?.message ?? String(error)),
      failure?.code ? { code: failure.code } : {},
    )
  }
}
