import { connect } from './codex-native-connection'
import { beginPendingSession, sessions, startingTurns } from './codex-native-state'
import { RemoteStartupError, type Args, type NativeConnection, type StartingTurnGate } from './codex-native-types'
import { readStoreReadOnly } from './store'

export { nativeExecutionConfig, type Args } from './codex-native-types'
export {
  closeNativeCodexSession,
  forkNativeCodexWorker,
  hasNativeCodexSession,
  nativeCodexBusy,
  nativeCodexPid,
  nativeCodexRequest,
  onNativeCodexExit,
} from './codex-native-state'

async function connectAndRegister(binary: string, args: Args): Promise<NativeConnection> {
  if (!args.connectionId) return connect(binary, args)
  const connectionId = args.connectionId
  const pending = beginPendingSession(connectionId, args.signal)
  try {
    const session = await connect(binary, { ...args, signal: pending.signal })
    if (pending.isCancelled()) {
      await session.close()
      throw new Error('Codex session closed during startup')
    }
    const previous = sessions.get(connectionId)
    sessions.set(connectionId, session)
    if (previous && previous !== session) await previous.close()
    return session
  } finally {
    pending.finish()
  }
}

/** One native connection per employee keeps tools and background terminals alive between turns. */
export async function runNativeCodexTurn(binary: string, args: Args): Promise<void> {
  if (
    args.employeeId &&
    readStoreReadOnly().sessions.find((card) => card.id === args.employeeId)?.accessMode === 'isolated'
  ) {
    // Isolated employees already run under sandbox-exec. macOS cannot nest a second Seatbelt.
    args = { ...args, workRoot: undefined, sandbox: 'danger-full-access' }
  }
  let readyTurn: (() => void) | undefined
  let gateEntry: StartingTurnGate | undefined
  if (args.connectionId && !args.acknowledging && !args.initializing) {
    let resolveReady!: () => void
    const promise = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const connectionId = args.connectionId
    gateEntry = {
      promise,
      ready: () => {
        resolveReady()
        if (startingTurns.get(connectionId) === gateEntry) startingTurns.delete(connectionId)
      },
    }
    readyTurn = gateEntry.ready
    startingTurns.set(connectionId, gateEntry)
  }
  let session = args.connectionId ? sessions.get(args.connectionId) : undefined
  try {
    if (session && !session.alive()) {
      if (args.connectionId && sessions.get(args.connectionId) === session) sessions.delete(args.connectionId)
      await session.close()
      session = undefined
    }
    if (!session) {
      session = await connectAndRegister(binary, args)
    }
    try {
      await session.run(args, readyTurn)
    } catch (error) {
      if (!(error instanceof RemoteStartupError) || args.signal.aborted) throw error
      // The remote executable may start after Codex's fixed 10-second handshake
      // limit. No turn has begun, so rebuilding the transport cannot repeat work.
      if (args.connectionId && sessions.get(args.connectionId) === session) sessions.delete(args.connectionId)
      await session.close()
      session = await connectAndRegister(binary, args)
      await session.run(args, readyTurn)
    }
  } catch (error) {
    if (!args.signal.aborted) {
      args.onEvent({
        kind: 'notice',
        level: 'error',
        text: error instanceof Error ? error.message : String(error),
      })
    }
  } finally {
    readyTurn?.()
    if (args.connectionId && startingTurns.get(args.connectionId) === gateEntry) {
      startingTurns.delete(args.connectionId)
    }
    if (session && (!args.connectionId || !session.alive())) {
      if (args.connectionId && sessions.get(args.connectionId) === session) sessions.delete(args.connectionId)
      await session.close()
    }
  }
}

/** Start the native structured protocol without dispatching a model turn. */
export async function startNativeCodexSession(binary: string, args: Args): Promise<void> {
  if (!args.connectionId) throw Error('A native connection identity is required')
  const existing = sessions.get(args.connectionId)
  if (existing?.alive()) return
  if (existing) {
    if (sessions.get(args.connectionId) === existing) sessions.delete(args.connectionId)
    await existing.close()
  }
  await connectAndRegister(binary, args)
}
