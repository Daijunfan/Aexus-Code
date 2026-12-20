import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import type { Readable } from 'node:stream'

export const DEFAULT_MAX_PROTOCOL_LINE_BYTES = 16 * 1024 * 1024

export type ProtocolLinesOptions = {
  maxLineBytes?: number
}

export type ProtocolLinesEmitter = EventEmitter & {
  close(): void
}

/**
 * JSONL is LF-framed. Node's readline also splits valid JSON text at U+2028/U+2029.
 * Buffers incomplete chunks in an array without O(N^2) string concatenation and enforces maxLineBytes.
 */
export function protocolLines(
  input: Readable,
  options?: ProtocolLinesOptions | number,
): ProtocolLinesEmitter {
  const maxLineBytes =
    typeof options === 'number'
      ? options
      : (options?.maxLineBytes ?? DEFAULT_MAX_PROTOCOL_LINE_BYTES)
  const lines = new EventEmitter()
  const decoder = new StringDecoder('utf8')
  let pendingParts: string[] = []
  let pendingBytes = 0
  let closed = false

  const close = () => {
    if (closed) return
    closed = true
    input.off('data', data)
    input.off('end', finish)
    input.off('error', error)
    pendingParts = []
    pendingBytes = 0
  }

  const failOverflow = () => {
    close()
    lines.emit('error', new Error('Protocol line exceeded maximum length'))
  }

  const emitLine = (raw: string) => {
    lines.emit('line', raw.replace(/\r$/, ''))
  }

  const data = (chunk: Buffer | string) => {
    if (closed) return
    const str = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    if (!str) return

    let nl = str.indexOf('\n')
    if (nl < 0) {
      pendingBytes += Buffer.byteLength(str, 'utf8')
      if (pendingBytes > maxLineBytes) {
        failOverflow()
        return
      }
      pendingParts.push(str)
      return
    }

    const firstTail = str.slice(0, nl)
    const firstTotalBytes = pendingBytes + Buffer.byteLength(firstTail, 'utf8')
    if (firstTotalBytes > maxLineBytes) {
      failOverflow()
      return
    }
    if (pendingParts.length > 0) {
      pendingParts.push(firstTail)
      const joined = pendingParts.join('')
      pendingParts = []
      pendingBytes = 0
      emitLine(joined)
    } else {
      emitLine(firstTail)
    }
    if (closed) return

    let cursor = nl + 1
    while ((nl = str.indexOf('\n', cursor)) >= 0) {
      const segment = str.slice(cursor, nl)
      if (Buffer.byteLength(segment, 'utf8') > maxLineBytes) {
        failOverflow()
        return
      }
      emitLine(segment)
      if (closed) return
      cursor = nl + 1
    }

    if (cursor < str.length) {
      const remainder = str.slice(cursor)
      const remBytes = Buffer.byteLength(remainder, 'utf8')
      if (remBytes > maxLineBytes) {
        failOverflow()
        return
      }
      pendingParts.push(remainder)
      pendingBytes = remBytes
    }
  }

  const finish = () => {
    if (closed) return
    const tail = decoder.end()
    if (tail) {
      pendingBytes += Buffer.byteLength(tail, 'utf8')
      if (pendingBytes > maxLineBytes) {
        failOverflow()
        return
      }
      pendingParts.push(tail)
    }
    if (pendingParts.length > 0) {
      const joined = pendingParts.join('')
      pendingParts = []
      pendingBytes = 0
      if (joined) emitLine(joined)
    }
  }

  const error = (cause: Error) => {
    if (closed) return
    lines.emit('error', cause)
  }

  input.on('data', data)
  input.on('end', finish)
  input.on('error', error)

  return Object.assign(lines, { close })
}

/** Keep compatibility with native Node readers while preserving the exact decoded text. */
export function protocolJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

type WritableLike = {
  writable?: boolean
  destroyed?: boolean
  writableEnded?: boolean
  write(chunk: string): boolean
}

/** Safely write one JSONL payload without throwing synchronous EPIPE on closed child pipes. */
export function safeWriteJsonLine(
  stream: WritableLike | null | undefined,
  payload: unknown,
): boolean {
  if (!stream || stream.destroyed || stream.writableEnded || stream.writable === false) {
    return false
  }
  try {
    stream.write(protocolJson(payload) + '\n')
    return true
  } catch {
    return false
  }
}

export type JsonlPendingMap = {
  call(method: string, params: unknown, timeoutMs?: number): Promise<any>
  resolveResponse(reply: any): boolean
  failAll(error: Error): void
  clearTimers(): void
}

/** Shared JSON-RPC request/response correlation table for Codex stdio transports. */
export function createJsonlRequestMap(options: {
  stream: WritableLike | null | undefined
  isDead?: () => boolean
  closedMessage: string
  formatTimeout: (method: string) => string
  defaultTimeoutMs: number
}): JsonlPendingMap {
  let sequence = 0
  const pending = new Map<
    number,
    {
      resolve: (value: any) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  return {
    call(method: string, params: unknown, timeoutMs = options.defaultTimeoutMs): Promise<any> {
      return new Promise((resolve, reject) => {
        if (options.isDead?.()) {
          reject(new Error(options.closedMessage))
          return
        }
        const id = ++sequence
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(options.formatTimeout(method)))
        }, timeoutMs)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        if (!safeWriteJsonLine(options.stream, { id, method, params })) {
          clearTimeout(timer)
          pending.delete(id)
          reject(new Error(options.closedMessage))
        }
      })
    },
    resolveResponse(reply: any): boolean {
      if (!reply || reply.method || reply.id === undefined) return false
      const waiter = pending.get(reply.id)
      if (!waiter) return false
      pending.delete(reply.id)
      clearTimeout(waiter.timer)
      if (reply.error) {
        waiter.reject(new Error(reply.error.message || 'RPC request failed'))
      } else {
        waiter.resolve(reply.result)
      }
      return true
    },
    failAll(error: Error): void {
      for (const item of pending.values()) {
        clearTimeout(item.timer)
        item.reject(error)
      }
      pending.clear()
    },
    clearTimers(): void {
      for (const item of pending.values()) {
        clearTimeout(item.timer)
      }
      pending.clear()
    },
  }
}
