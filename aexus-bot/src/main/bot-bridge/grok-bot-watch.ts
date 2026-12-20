import type { BotBinding, BotFile } from '../../shared/bot-workers'
import {
  BOT_SESSION_LOGIN_REQUIRED_MESSAGE,
  ConnectFrameDecoder,
  decodeGrokBotEntryBody,
  encodeConnectEnvelope,
  extractGrokAgentId,
  extractGrokEntryFiles,
  extractReplyText,
  GROKBOT_PARTITION_PROVIDER,
  grokDigest,
  inspectJwtClaims,
  isGrokAssistantEntry,
  MAX_KNOWN_IDS,
  rememberKnownId,
  resolveGrokEntryAuthor,
  type ConnectDecodedFrame,
  type GrokBotDecodedBody,
  type GrokBotEntryRaw,
} from './grok-bot-connect'
import { getNativeWebHost } from './native-host'
import type { BotTransportMessage, BotTransportWatchOptions } from './transport'
import { createWatchLoopController, setBoundedMapEntry } from './watch-loop'

const WATCH_QUIET_MS = 3_000
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 30_000
const POLL_MS = 1_500

export interface GrokBotWatchContext {
  getRpcBase(): string
  getExplicitToken(): string | undefined
  useNativeHost(): boolean
  getFetchImpl(): typeof fetch
  resolveToken(forceRefresh?: boolean): Promise<string>
  invalidateCachedToken(): void
  resolveAgentId(binding: BotBinding): Promise<string>
  listEntries(agentId: string, limit?: number): Promise<Array<GrokBotEntryRaw & { decoded: GrokBotDecodedBody }>>
  streamHeaders(token: string): Record<string, string>
  getSentOwner(requestId: string): string | undefined
}

export async function runGrokBotWatch(
  ctx: GrokBotWatchContext,
  binding: BotBinding,
  options: BotTransportWatchOptions,
): Promise<() => void> {
  const botId = binding.nativeId || binding.remoteId
  const isGroup = binding.kind === 'group' || Boolean(binding.participantIds?.length)
  const allowedSentOwners = new Set<string>(
    [binding.nativeId, binding.remoteId, ...(binding.participantIds ?? [])].filter(
      (v): v is string => Boolean(v),
    ),
  )
  const seenTextById = new Map<string, string>()
  const seenKeyById = new Map<string, string>()
  let hasKnownBaseline = options.knownIds !== undefined
  const knownIdSet = new Set<string>()
  for (const id of options.knownIds ?? []) {
    rememberKnownId(knownIdSet, id, MAX_KNOWN_IDS)
  }
  const quietTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let cursor = 0
  let primed = false
  let needsGapCatchUp = false
  let streamFailures = 0
  let activeAbort: AbortController | null = null

  const entrySignature = (text: string, files: BotFile[], metaKey = ''): string =>
    grokDigest([text, ...files.map((f) => f.remotePath || f.id), ...(metaKey ? [metaKey] : [])])

  const rememberSeen = (id: string, text: string, sig: string) => {
    rememberKnownId(knownIdSet, id, MAX_KNOWN_IDS)
    setBoundedMapEntry(seenTextById, id, text, 800)
    setBoundedMapEntry(seenKeyById, id, sig, 800)
  }

  const clearQuietTimers = () => {
    for (const timer of quietTimers.values()) clearTimeout(timer)
    quietTimers.clear()
  }

  const pollEntriesOnce = async () => {
    try {
      const agentId = await ctx.resolveAgentId(binding)
      const entries = await ctx.listEntries(agentId, 50)
      processRows(entries, agentId)
    } catch (err) {
      if (!loop.isStopped()) options.onError?.(err as Error)
    }
  }

  const loop = createWatchLoopController({
    botId,
    backoffBaseMs: BACKOFF_BASE_MS,
    backoffMaxMs: BACKOFF_MAX_MS,
    pollIdleMs: POLL_MS,
    pollRapidMs: 450,
    signal: options.signal,
    onStream: options.onStream,
    onPoll: pollEntriesOnce,
    shouldContinuePolling: () => !activeAbort,
    onConnect: () => connect(),
    onCleanup: () => {
      clearQuietTimers()
      activeAbort?.abort()
      activeAbort = null
    },
  })

  loop.setWakeHandler(() => {
    loop.markRapid(12_000)
    loop.scheduleFallbackPoll({ forceImmediate: true })
  })

  const primeCursor = async (agentId: string, emitMissed: boolean) => {
    allowedSentOwners.add(agentId)
    const entries = await ctx.listEntries(agentId, 50)
    if (emitMissed) {
      processRows(entries, agentId)
      primed = true
      hasKnownBaseline = true
      loop.resolveReady()
      return
    }
    const unknownEntries: GrokBotEntryRaw[] = []
    let maxSeq = 0
    for (const e of entries) {
      const entryAgentId = extractGrokAgentId(e) || extractGrokAgentId(e.decoded)
      if (!isGroup && entryAgentId && entryAgentId !== agentId) continue
      const updated = Number(e.updatedSeq) || Number(e.seq) || 0
      if (updated > maxSeq) maxSeq = updated
      if (e.entryKind === 'message' && e.decoded.role === 'user') {
        const text = typeof e.decoded.content === 'string' ? e.decoded.content.trim() : ''
        const files = extractGrokEntryFiles(e.decoded)
        if (!text && files.length === 0) continue
        const id = e.entryId || `seq-${e.seq ?? 0}`
        const sig = entrySignature(text, files)
        if (
          hasKnownBaseline &&
          (!knownIdSet.has(id) || (seenKeyById.has(id) && seenKeyById.get(id) !== sig))
        ) {
          unknownEntries.push(e)
        } else {
          rememberSeen(id, text, sig)
        }
      } else if (isGrokAssistantEntry(e.entryKind, e.decoded, isGroup)) {
        const text = extractReplyText(e.decoded).trim()
        const files = extractGrokEntryFiles(e.decoded)
        if (!text && files.length === 0) continue
        const id = e.entryId || `seq-${e.seq ?? 0}`
        const meta = resolveGrokEntryAuthor(e.decoded, entryAgentId, agentId)
        const metaKey = [
          meta.authorAgentId || '',
          meta.authorName || '',
          meta.toAgent || '',
          meta.fromAgent || '',
        ].join('|')
        const sig = entrySignature(text, files, metaKey)
        if (
          hasKnownBaseline &&
          (!knownIdSet.has(id) || (seenKeyById.has(id) && seenKeyById.get(id) !== sig))
        ) {
          unknownEntries.push(e)
        } else {
          rememberSeen(id, text, sig)
        }
      }
    }
    cursor = maxSeq
    primed = true
    hasKnownBaseline = true
    if (unknownEntries.length > 0) {
      processRows(unknownEntries, agentId)
    }
    loop.resolveReady()
  }

  const processRows = (rawEntries: GrokBotEntryRaw[], expectedAgentId: string) => {
    if (loop.isStopped() || !rawEntries.length) return
    allowedSentOwners.add(expectedAgentId)
    const freshMessages: BotTransportMessage[] = []

    for (const raw of rawEntries) {
      const rawAgentId = extractGrokAgentId(raw)
      if (!isGroup && rawAgentId && rawAgentId !== expectedAgentId) continue
      const body = decodeGrokBotEntryBody(raw)
      if (!body) continue
      const bodyAgentId = extractGrokAgentId(body)
      if (!isGroup && bodyAgentId && bodyAgentId !== expectedAgentId) continue
      const entryReqId =
        typeof (body.clientNonce || body.requestId) === 'string'
          ? String(body.clientNonce || body.requestId).trim()
          : ''
      if (entryReqId) {
        const sentOwner = ctx.getSentOwner(entryReqId)
        if (sentOwner && sentOwner !== expectedAgentId && (!isGroup || !allowedSentOwners.has(sentOwner))) {
          continue
        }
      }
      const updated = Number(raw.updatedSeq) || Number(raw.seq) || 0
      if (updated > cursor) cursor = updated

      if (raw.entryKind === 'message' && body.role === 'user') {
        const text = typeof body.content === 'string' ? body.content.trim() : ''
        const files = extractGrokEntryFiles(body)
        if (!text && files.length === 0) continue
        const id = raw.entryId || `seq-${raw.seq ?? 0}`
        const sig = entrySignature(text, files)
        if (seenKeyById.get(id) === sig) {
          rememberKnownId(knownIdSet, id, MAX_KNOWN_IDS)
          continue
        }
        rememberSeen(id, text, sig)
        const createdAt = Number.isFinite(Number(body.timestampMs)) ? Number(body.timestampMs) : Date.now()
        freshMessages.push({
          id,
          revision: grokDigest([text, files.map((f) => f.remotePath).join(',')]),
          cursor: String(updated || id),
          role: 'user',
          text,
          createdAt,
          visibleTimestamp: Boolean(body.timestampMs),
          ...(body.clientNonce || body.requestId ? { requestId: body.clientNonce || body.requestId } : {}),
          files,
        })
        continue
      }

      if (!isGrokAssistantEntry(raw.entryKind, body, isGroup)) continue

      const text = extractReplyText(body).trim()
      const files = extractGrokEntryFiles(body)
      if (!text && files.length === 0) continue

      const id = raw.entryId || `seq-${raw.seq ?? 0}`
      const meta = resolveGrokEntryAuthor(body, rawAgentId || bodyAgentId, expectedAgentId)
      const metaKey = [
        meta.authorAgentId || '',
        meta.authorName || '',
        meta.toAgent || '',
        meta.fromAgent || '',
      ].join('|')
      const sig = entrySignature(text, files, metaKey)
      if (seenKeyById.get(id) === sig) {
        rememberKnownId(knownIdSet, id, MAX_KNOWN_IDS)
        continue
      }

      const previous = seenTextById.get(id)
      const delta = previous && text.startsWith(previous) ? text.slice(previous.length) : text
      rememberSeen(id, text, sig)

      const createdAt = Number.isFinite(Number(body.timestampMs)) ? Number(body.timestampMs) : Date.now()

      if (delta) {
        loop.emitStream({
          kind: 'delta',
          text: delta,
          delta,
          messageId: id,
          ...(meta.authorAgentId ? { activeAgentId: meta.authorAgentId } : {}),
          ...(meta.authorName ? { authorName: meta.authorName } : {}),
        })
      }

      const msgCursor = String(updated || id)
      const baseMsg: BotTransportMessage = {
        id,
        generating: true,
        revision: grokDigest([
          text,
          true,
          files.map((f) => f.remotePath).join(','),
          meta.authorAgentId || '',
          meta.authorName || '',
          meta.toAgent || '',
          meta.fromAgent || '',
        ]),
        cursor: msgCursor,
        role: 'assistant',
        text,
        createdAt,
        visibleTimestamp: Boolean(body.timestampMs),
        ...meta,
        ...(body.requestId ? { requestId: body.requestId } : {}),
        files,
      }
      freshMessages.push(baseMsg)

      const existingTimer = quietTimers.get(id)
      if (existingTimer) clearTimeout(existingTimer)
      const quietTimer = setTimeout(() => {
        quietTimers.delete(id)
        if (loop.isStopped()) return
        const finalText = seenTextById.get(id) ?? text
        options.onMessages?.([
          {
            ...baseMsg,
            generating: false,
            text: finalText,
            revision: grokDigest([
              finalText,
              false,
              files.map((f) => f.remotePath).join(','),
              meta.authorAgentId || '',
              meta.authorName || '',
              meta.toAgent || '',
              meta.fromAgent || '',
            ]),
          },
        ])
      }, WATCH_QUIET_MS)
      quietTimer.unref?.()
      quietTimers.set(id, quietTimer)
    }

    if (freshMessages.length) {
      options.onMessages?.(freshMessages)
    }
  }

  const connect = async () => {
    if (loop.isStopped()) return
    activeAbort?.abort()
    const controller = new AbortController()
    activeAbort = controller
    let cursorTooOld = false

    try {
      const token = await ctx.resolveToken(false)
      const agentId = await ctx.resolveAgentId(binding)
      if (!primed) {
        const emitMissed = needsGapCatchUp
        needsGapCatchUp = false
        await primeCursor(agentId, emitMissed)
      }

      const reqBody = encodeConnectEnvelope({
        cursors: [
          {
            agentId,
            generation: '0',
            afterUpdatedSeq: String(cursor),
            sessionId: '',
          },
        ],
        inlineBodyMaxBytes: 65536,
      })

      const decoder = new ConnectFrameDecoder()
      let endStreamError: string | null = null
      let decodeError: Error | null = null

      const handleChunk = (chunk: string | Uint8Array) => {
        if (loop.isStopped() || decodeError) return
        let frames: ConnectDecodedFrame[]
        try {
          frames = decoder.push(chunk)
        } catch (err) {
          decodeError = err as Error
          return
        }
        for (const frame of frames) {
          if ((frame.flag & 0x02) !== 0) {
            if (frame.json?.error) {
              endStreamError =
                `${frame.json.error.code || ''} ${frame.json.error.message || ''}`.trim() ||
                'Grok Bot watch endStream error'
            }
            return
          }
          if (frame.json.connected) {
            loop.resetBackoff()
            streamFailures = 0
            if (!loop.isRapid()) loop.stopFallbackPolling()
            loop.emitStream({ kind: 'status', status: 'connected' })
          } else if (frame.json.rows) {
            const batchAgentId = extractGrokAgentId(frame.json.rows) || extractGrokAgentId(frame.json)
            if (!isGroup && batchAgentId && batchAgentId !== agentId) continue
            const entries = Array.isArray(frame.json.rows.entries) ? frame.json.rows.entries : []
            processRows(entries, agentId)
          } else if (frame.json.cursorTooOld || frame.json.cursor_too_old) {
            const tooOldPayload = frame.json.cursorTooOld || frame.json.cursor_too_old
            const tooOldAgentId = extractGrokAgentId(tooOldPayload) || extractGrokAgentId(frame.json)
            if (!isGroup && tooOldAgentId && tooOldAgentId !== agentId) continue
            cursorTooOld = true
            cursor = 0
            primed = false
            needsGapCatchUp = true
            controller.abort()
          } else if (frame.json.turnFailed || frame.json.turn_failed) {
            const failPayload = frame.json.turnFailed || frame.json.turn_failed
            const failAgentId = extractGrokAgentId(failPayload) || extractGrokAgentId(frame.json)
            if (!isGroup && failAgentId && failAgentId !== agentId) continue
            const detail = JSON.stringify(failPayload).slice(0, 400)
            loop.emitStream({ kind: 'error', error: `Grok Bot turn failed: ${detail}` })
          }
        }
      }

      const url = `${ctx.getRpcBase()}/WatchGrokBotTranscripts`
      const headers = ctx.streamHeaders(token)

      if (ctx.useNativeHost()) {
        const host = getNativeWebHost()!
        const meta = await host.streamFetchInSession(
          GROKBOT_PARTITION_PROVIDER,
          url,
          { method: 'POST', headers, body: reqBody },
          handleChunk,
          controller.signal,
        )
        if (!meta.ok && !loop.isStopped() && !cursorTooOld) {
          if ((meta.status === 401 || meta.status === 403) && !ctx.getExplicitToken()) {
            ctx.invalidateCachedToken()
          }
          if ((meta.status === 401 || meta.status === 403) && inspectJwtClaims(token)?.type === 'web') {
            throw Object.assign(new Error(BOT_SESSION_LOGIN_REQUIRED_MESSAGE), {
              status: meta.status,
              code: 'BOT_SESSION_LOGIN_REQUIRED',
            })
          }
          throw Object.assign(new Error(`WatchGrokBotTranscripts failed (HTTP ${meta.status})`), {
            status: meta.status,
            code: meta.status === 401 || meta.status === 403 ? 'BOT_AUTH_REQUIRED' : 'GROK_BOT_RPC_ERROR',
          })
        }
        if (decodeError && !loop.isStopped() && !cursorTooOld) {
          throw decodeError
        }
      } else {
        const fetchFn = ctx.getFetchImpl()
        const response = await fetchFn(url, {
          method: 'POST',
          headers,
          body: reqBody as any,
          signal: controller.signal,
        })
        if (!response.ok) {
          if ((response.status === 401 || response.status === 403) && !ctx.getExplicitToken()) {
            ctx.invalidateCachedToken()
          }
          if ((response.status === 401 || response.status === 403) && inspectJwtClaims(token)?.type === 'web') {
            throw Object.assign(new Error(BOT_SESSION_LOGIN_REQUIRED_MESSAGE), {
              status: response.status,
              code: 'BOT_SESSION_LOGIN_REQUIRED',
            })
          }
          const detail = (await response.text().catch(() => '')).slice(0, 400)
          throw Object.assign(
            new Error(`WatchGrokBotTranscripts failed (HTTP ${response.status}): ${detail}`),
            {
              status: response.status,
              code: response.status === 401 || response.status === 403 ? 'BOT_AUTH_REQUIRED' : 'GROK_BOT_RPC_ERROR',
            },
          )
        }

        loop.resetBackoff()
        streamFailures = 0
        if (!loop.isRapid()) loop.stopFallbackPolling()
        loop.emitStream({ kind: 'status', status: 'connected' })

        if (response.body) {
          const reader = response.body.getReader()
          const onAbortCancel = () => {
            void reader.cancel().catch(() => {})
          }
          if (controller.signal.aborted) {
            onAbortCancel()
          } else {
            controller.signal.addEventListener('abort', onAbortCancel, { once: true })
          }
          try {
            while (!loop.isStopped() && !controller.signal.aborted) {
              const { done, value } = await reader.read()
              if (done || controller.signal.aborted) break
              if (value) handleChunk(value)
            }
          } finally {
            controller.signal.removeEventListener('abort', onAbortCancel)
            reader.releaseLock()
          }
        }
      }

      if (activeAbort === controller) activeAbort = null
      if (loop.isStopped()) return

      if (cursorTooOld) {
        cursor = 0
        primed = false
        needsGapCatchUp = true
        streamFailures = 0
        loop.resetBackoff()
        loop.emitStream({ kind: 'status', status: 'reconnecting' })
        loop.scheduleReconnect(250)
        return
      }

      if (endStreamError) {
        options.onError?.(new Error(endStreamError))
        loop.emitStream({ kind: 'error', error: endStreamError })
      }
      loop.emitStream({ kind: 'status', status: 'reconnecting' })
      loop.scheduleReconnect()
    } catch (err) {
      loop.resolveReady()
      if (activeAbort === controller) activeAbort = null
      if (loop.isStopped()) return
      if (cursorTooOld) {
        cursor = 0
        primed = false
        needsGapCatchUp = true
        streamFailures = 0
        loop.resetBackoff()
        loop.emitStream({ kind: 'status', status: 'reconnecting' })
        loop.scheduleReconnect(250)
        return
      }
      const isAbort = (err as Error)?.name === 'AbortError'
      if (!isAbort) {
        streamFailures += 1
        options.onError?.(err as Error)
        loop.emitStream({ kind: 'status', status: 'reconnecting', error: (err as Error).message })
        if (streamFailures >= 2) {
          loop.scheduleFallbackPoll()
        }
      }
      const authFailure =
        (err as any)?.code === 'BOT_AUTH_REQUIRED' ||
        (err as any)?.code === 'BOT_SESSION_LOGIN_REQUIRED' ||
        (err as any)?.status === 401 ||
        (err as any)?.status === 403
      if (authFailure && !ctx.getExplicitToken()) {
        ctx.invalidateCachedToken()
      }
      loop.scheduleReconnect(authFailure ? 60_000 : undefined)
    }
  }

  Object.defineProperty(loop.cleanup, 'knownIdCount', {
    get: () => knownIdSet.size,
    configurable: true,
  })

  if (!loop.isStopped()) {
    void connect()
  }
  return loop.cleanup
}
