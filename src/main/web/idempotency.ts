import { createHash } from 'node:crypto'
import { apiReadOnly } from '../../shared/api-effects'
import type { Request } from '../../shared/protocol'

type ReplayEntry = {
  signature: string
  reply: Promise<unknown>
  at: number
}

export const IDEMPOTENCY_TTL_MS = 120_000
export const MAX_MUTATION_ENTRIES = 512
export const MAX_NATIVE_INPUT_ENTRIES = 4096
export const MAX_PENDING_READS = 512

const CORE_RECEIPT_COMMANDS = new Set([
  'session.send',
  'session.enqueue',
  'direct.send',
  'worker.send',
  'worker.command',
])

const NATIVE_INPUT_COMMANDS = new Set(['worker.input', 'terminal.input', 'terminal.resize'])

function isCoreReceiptRequest(request: Request): boolean {
  if (request.cmd === 'messenger.forward') return true
  return CORE_RECEIPT_COMMANDS.has(request.cmd) && request.args?.clientMessageId !== undefined
}

function isNativeInputRequest(request: Request): boolean {
  if (NATIVE_INPUT_COMMANDS.has(request.cmd)) return true
  if (request.cmd === 'worker.terminal') {
    const op = request.args?.operation
    return op === 'input' || op === 'resize'
  }
  return false
}

export function createRpcIdempotency() {
  const mutations = new Map<string, ReplayEntry>()
  // Interactive terminal keystrokes retain replay protection without consuming UI mutation budget.
  const nativeInputs = new Map<string, ReplayEntry>()
  let pendingReads = 0

  function prune(now = Date.now()): void {
    for (const cache of [mutations, nativeInputs]) {
      for (const [id, entry] of cache) {
        if (entry.at > 0 && now - entry.at > IDEMPOTENCY_TTL_MS) {
          cache.delete(id)
        }
      }
    }
  }

  async function execute<T>(
    scopeId: string,
    requestId: string,
    request: Request,
    run: () => Promise<T>,
  ): Promise<T> {
    prune()
    const key = `${scopeId}:${requestId}`
    const coreReceipt = isCoreReceiptRequest(request)
    const readOnly = apiReadOnly(request.cmd, request.args)
    const keepReply = !coreReceipt && !readOnly
    const nativeInput = isNativeInputRequest(request)
    const replay = nativeInput ? nativeInputs : mutations
    const capacity = nativeInput ? MAX_NATIVE_INPUT_ENTRIES : MAX_MUTATION_ENTRIES

    const signature = createHash('sha256').update(JSON.stringify(request)).digest('hex')
    const previous = mutations.get(key) ?? nativeInputs.get(key)
    if (previous && previous.signature !== signature) {
      throw Object.assign(Error('Request ID was reused for a different operation'), {
        status: 409,
        code: 'REQUEST_CONFLICT',
      })
    }
    if ((keepReply && !previous && replay.size >= capacity) || (readOnly && pendingReads >= MAX_PENDING_READS)) {
      throw Object.assign(Error('Too many pending requests'), {
        status: 429,
        code: 'RATE_LIMITED',
        retryAfter: 5,
      })
    }

    if (readOnly) pendingReads++
    const reply = ((!coreReceipt ? previous?.reply : undefined) as Promise<T> | undefined) ?? run()
    if (keepReply && !previous) {
      const entry: ReplayEntry = { signature, reply, at: 0 }
      replay.set(key, entry)
      void reply.then(
        () => {
          entry.at = Date.now()
        },
        () => {
          entry.at = Date.now()
        },
      )
    }

    try {
      return await reply
    } finally {
      if (readOnly) pendingReads--
    }
  }

  function clear(): void {
    mutations.clear()
    nativeInputs.clear()
    pendingReads = 0
  }

  return {
    execute,
    prune,
    clear,
  }
}

export type RpcIdempotency = ReturnType<typeof createRpcIdempotency>
