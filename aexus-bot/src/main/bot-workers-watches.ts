import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { APP_HOME } from '../shared/core-paths'
import type { ChatGroup, ChatMessage } from '../shared/chat-groups'
import { unpackPackedSkillsPrompt } from '../shared/bot-skills'
import { fileMime, type MessageAttachment } from '../shared/message-attachments'
import { isAppAdministrator } from './application-authority'
import { atomicJson, readJson } from './atomic-file'
import { callerEmployee, operatorContext, withCaller } from './authorization'
import { getBotRuntime } from './bot-bridge/bot-runtime'
import {
  isNativeBotTransportReady, remoteBots, remoteBotStatuses, remoteMessages, remoteRead, watchRemote,
  type RemoteBot, type RemoteMessage, type RemoteWatch,
} from './bot-bridge/client'
import { CHROME_RELAY_AUTH_REQUIRED, isChromeRelayAuthRequiredError } from './bot-bridge/relay-protocol'
import type { BotStreamEvent } from './bot-bridge/transport'
import {
  catalog, catalogReadOnly, emitChatChange, indexFile, messages, messagesReadOnly, saveChatMessages,
} from './chat-group-store'
import { emitCoreEvent } from './core-events'
import { imageDimensions } from './image-dimensions'
import { SingleFlight } from './single-flight'

const GROK_DIR_SYNC_INTERVAL_MS = 12_000
const GROK_STATUS_SYNC_INTERVAL_MS = 4_000
const BOT_STOP_GRACE_MS = 8_000
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export const flights = new SingleFlight<any>()
export const watches = new Map<string, RemoteWatch>()
export const watchRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
export const watchRetryAttempts = new Map<string, number>()
export const syncing = new Set<string>()
export const activeSendingEntryIds = new Set<string>()
export const recentlyStoppedBots = new Map<string, number>()
export const lastBotActivity = new Map<string, string | undefined>()

const recentOutgoingByRequestId = new Map<string, string>()
const botMessageLocks = new Map<string, Promise<unknown>>()
const missingRemoteStrikes = new Map<string, number>()

let dirSyncTimer: ReturnType<typeof setTimeout> | null = null
let statusSyncTimer: ReturnType<typeof setTimeout> | null = null
let dotRepairTimer: ReturnType<typeof setTimeout> | null = null
let quickDirRefreshTimer: ReturnType<typeof setTimeout> | null = null
let stopped = true

const streamListeners = new Set<(event: BotStreamEvent) => void>()
let botStreamEmitter: (event: BotStreamEvent) => void = (event) => {
  emitCoreEvent({ channel: 'bot:stream', payload: event })
}

export function setBotStreamEmitter(handler: (event: BotStreamEvent) => void): void {
  botStreamEmitter = handler
}

export function onBotStream(listener: (event: BotStreamEvent) => void): () => void {
  streamListeners.add(listener)
  return () => { streamListeners.delete(listener) }
}

export function emitBotStream(event: BotStreamEvent): void {
  try { botStreamEmitter(event) } catch {}
  for (const listener of streamListeners) {
    try { listener(event) } catch {}
  }
}

export function withBotMessageLock<T>(id: string, work: () => Promise<T> | T): Promise<T> {
  const prev = botMessageLocks.get(id) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(() => work())
  botMessageLocks.set(id, next)
  void next.finally(() => { if (botMessageLocks.get(id) === next) botMessageLocks.delete(id) }).catch(() => {})
  return next
}

export function rememberOutgoingBotRequest(requestId: string, groupId: string): void {
  if (!requestId || !groupId) return
  recentOutgoingByRequestId.set(requestId, groupId)
  if (recentOutgoingByRequestId.size > 500) {
    const oldest = recentOutgoingByRequestId.keys().next().value
    if (oldest) recentOutgoingByRequestId.delete(oldest)
  }
}

export const botGroup = (id: unknown): ChatGroup | undefined =>
  typeof id === 'string' ? catalogReadOnly().groups.find((g) => g.id === id && g.bot) : undefined

export function classifyBotAuthError(error: unknown): {
  isAuth: boolean
  code?: string
  message: string
} {
  const message = error instanceof Error ? error.message : String(error ?? 'Bot error')
  if (isChromeRelayAuthRequiredError(error)) {
    return { isAuth: true, code: CHROME_RELAY_AUTH_REQUIRED, message }
  }
  const rawCode = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : undefined
  const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : undefined
  if (rawCode === 'BOT_SESSION_LOGIN_REQUIRED') {
    return { isAuth: true, code: 'BOT_SESSION_LOGIN_REQUIRED', message }
  }
  if (rawCode === 'BOT_AUTH_REQUIRED' || status === 401 || status === 403) {
    return { isAuth: true, code: 'BOT_AUTH_REQUIRED', message }
  }
  return { isAuth: false, code: rawCode, message }
}

export function markProviderAuthError(provider: 'dots' | 'grok', error: unknown): void {
  const classified = classifyBotAuthError(error)
  const code = classified.code || 'BOT_AUTH_REQUIRED'
  const msg = classified.message || (provider === 'grok' ? 'Grok Bot authentication required.' : 'Dot authentication required.')
  let changed = false
  for (const g of catalogReadOnly().groups) {
    if (g.bot?.provider !== provider) continue
    if (
      g.bot.connection === 'error' &&
      g.bot.error === msg &&
      g.bot.issue?.code === code
    ) {
      continue
    }
    watchHost.mutate(g.id, (saved) => {
      saved.bot!.connection = 'error'
      saved.bot!.error = msg
      saved.bot!.issue = { code, message: msg, at: Date.now() }
    })
    changed = true
  }
  if (changed) {
    emitCoreEvent({ channel: 'bot:changed', payload: { kind: 'auth', provider, state: 'error', at: Date.now() } })
  }
}

export function requireBot(id: unknown): ChatGroup {
  const g = botGroup(id)
  if (!g) throw Error('Unknown external Worker')
  if (!isAppAdministrator() && !g.memberIds.includes(callerEmployee()!.id)) {
    throw Error('External Worker access required; ask the user or Secretary to grant it')
  }
  return g
}

export function mutateBotGroup(id: string, fn: (g: ChatGroup) => void, notify = true): ChatGroup {
  const store = catalog()
  const g = store.groups.find((item) => item.id === id)
  if (!g?.bot) throw Error('External Worker no longer exists')
  fn(g)
  g.revision++
  g.updatedAt = Date.now()
  atomicJson(indexFile, store, true, 'background')
  if (notify) emitChatChange(id)
  return g
}

export function saveBotMessages(id: string, rows: ChatMessage[], changed: ChatMessage, incoming = false, updated = false): void {
  if (!watchHost.botGroup(id)) throw Error('External Worker no longer exists')
  saveChatMessages(id, rows, 'coalesced')
  watchHost.mutate(id, (g) => {
    const latest = rows.at(-1)!
    const resolvedLastAuthor = latest.author.kind === 'operator' ? 'You' : g.bot!.kind === 'private' ? g.name : latest.authorName
    g.lastMessage = {
      id: latest.id,
      sequence: latest.sequence,
      text: (latest.text || latest.attachments?.map((f) => f.name).join(', ') || '').slice(0, 240),
      createdAt: latest.createdAt,
      author: latest.author,
      authorName: resolvedLastAuthor,
      ...(latest.bot?.authorAgentId ? { authorAgentId: latest.bot.authorAgentId } : {}),
    }
    if (incoming) g.lastIncomingSequence = Math.max(g.lastIncomingSequence, changed.sequence)
  }, !updated)
  emitChatChange(id, updated ? changed.id : undefined, incoming ? changed.id : undefined, updated ? 'metadata' : undefined)
}

function defaultRemovedBots(): Record<string, { group: ChatGroup; removedAt: number }> {
  const file = path.join(process.env.AEXUS_BOT_HOME || APP_HOME, 'bot-removed.json')
  return readJson<Record<string, { group: ChatGroup; removedAt: number }>>(file, () => ({}))
}

export type BotWatchHost = {
  botGroup: (id: unknown) => ChatGroup | undefined
  mutate: (id: string, fn: (g: ChatGroup) => void, notify?: boolean) => ChatGroup
  saveMessages: (id: string, rows: ChatMessage[], changed: ChatMessage, incoming?: boolean, updated?: boolean) => void
  removedBots: () => Record<string, { group: ChatGroup; removedAt: number }>
  importBot?: (remote: RemoteBot, options?: { forceRemoteName?: boolean }) => ChatGroup
  archiveBot?: (id: string) => Promise<unknown>
}

const watchHost: BotWatchHost = {
  botGroup,
  mutate: mutateBotGroup,
  saveMessages: saveBotMessages,
  removedBots: defaultRemovedBots,
}

export function configureBotWatchHost(overrides: Partial<BotWatchHost>): void {
  Object.assign(watchHost, overrides)
}

export function setWatchesStopped(value: boolean): void { stopped = value }
export function isWatchesStopped(): boolean { return stopped }

export function clearWatchRetry(id: string): void {
  const timer = watchRetryTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    watchRetryTimers.delete(id)
  }
  watchRetryAttempts.delete(id)
}

export function disconnect(id: string): void {
  clearWatchRetry(id)
  const existing = watches.get(id)
  if (existing) {
    watches.delete(id)
    existing.close()
  }
}

function scheduleQuickGrokDirectoryRefresh(): void {
  if (stopped || quickDirRefreshTimer || process.env.AEXUS_BOT_CHATS_FIXTURE === '1' || process.env.AEXUS_BOT_DISABLE_BOT_SYNC === '1') return
  quickDirRefreshTimer = setTimeout(() => {
    quickDirRefreshTimer = null
    if (!stopped) void syncDirectories()
  }, 700)
  quickDirRefreshTimer.unref?.()
}

function needsBotDeliveryReconcile(row: ChatMessage | undefined): boolean {
  const delivery = row?.bot?.delivery
  return delivery === 'uncertain' || (delivery === 'sending' && !activeSendingEntryIds.has(row!.id))
}

function matchIncomingBotMessage(
  all: ChatMessage[],
  message: RemoteMessage,
  hadPackedSkills: boolean,
  normalizedIncomingText: string,
): ChatMessage | undefined {
  if (message.role === 'user' && message.requestId) {
    const byReq = all.find((m) => m.bot?.requestId === message.requestId)
    if (byReq) return byReq
  }
  const byRemote = all.find((m) => m.bot?.remoteId === message.id)
  if (byRemote) return byRemote
  if (message.role === 'user' && !message.requestId && !message.files.length) {
    const candidates = all.filter((row) =>
      row.author.kind === 'operator' &&
      (row.bot?.delivery === 'sending' || row.bot?.delivery === 'uncertain') &&
      (!row.bot.remoteId || row.bot.remoteId === row.bot.requestId) &&
      !row.attachments?.length && !row.replyTo && !row.reply &&
      Math.abs(row.createdAt - message.createdAt) < 15_000 &&
      (row.text.trim() === message.text.trim() || (hadPackedSkills && row.text.trim() === normalizedIncomingText.trim())),
    )
    if (candidates.length === 1) return candidates[0]
  }
  return undefined
}

export async function onIncomingBotMessage(id: string, message: RemoteMessage, bootstrap = false): Promise<void> {
  return withBotMessageLock(id, async () => {
    const group = watchHost.botGroup(id)
    if (!group || (!message.text && !message.files.length)) return
    if (message.role === 'user' && message.requestId) {
      const ownerGroupId = recentOutgoingByRequestId.get(message.requestId)
      if (ownerGroupId && ownerGroupId !== id) return
    }
    const unpackedIncoming = message.role === 'user'
      ? unpackPackedSkillsPrompt(message.text)
      : { skills: [], prompt: message.text, hadPackedSkills: false }
    const normalizedIncomingText = unpackedIncoming.hadPackedSkills ? unpackedIncoming.prompt : message.text
    let all = messages(id)
    let matched = matchIncomingBotMessage(all, message, unpackedIncoming.hadPackedSkills, normalizedIncomingText)
    const dot = group.bot!.provider === 'dots'
    const dotReply = dot && message.role === 'assistant'
    if (dot && matched?.bot?.files) {
      const cachedPhotos = matched.bot.files.filter(
        (file) => file.id.startsWith('dot-image:') && file.bytes > 0 && !message.files.some((incoming) => incoming.id === file.id),
      )
      if (cachedPhotos.length) message.files = [...message.files, ...cachedPhotos]
    }
    const repairImported = dot && message.role === 'user' && matched?.clientMessageId === 'remote:' + message.id && matched.text !== message.text
    const hasBrokenAttachment = Boolean(
      matched?.attachments?.some((a) => a.kind === 'file' && a.bytes === 0 && (a.name === 'attachment' || a.mimeType === 'application/octet-stream')),
    )
    const needsDeliveryReconcile = needsBotDeliveryReconcile(matched)
    if (
      (matched?.bot?.revision === message.revision && !needsDeliveryReconcile && !repairImported && !hasBrokenAttachment && !(dotReply && matched.editedAt) && (!message.turnId || matched.bot.turnId === message.turnId)) ||
      (matched?.bot?.version && message.version && matched.bot.version > message.version)
    ) {
      return
    }
    if (matched && message.role === 'user' && !(dot && matched.clientMessageId === 'remote:' + message.id && message.files.length)) {
      if (repairImported) {
        matched.text = message.text
        matched.editRevision = (matched.editRevision ?? 0) + 1
      }
      const stillSending = matched.bot?.delivery === 'sending' && activeSendingEntryIds.has(matched.id)
      matched.bot = {
        ...matched.bot!,
        remoteId: message.id,
        revision: message.revision,
        version: message.version,
        turnId: message.turnId,
        delivery: stillSending ? 'sending' : 'accepted',
        error: undefined,
        ...(message.turnId && group.bot!.issue?.turnId === message.turnId ? { failure: group.bot!.issue } : {}),
      }
      watchHost.saveMessages(id, all, matched, false, repairImported)
      if (group.bot!.cursor !== message.cursor) watchHost.mutate(id, (g) => { g.bot!.cursor = message.cursor })
      return
    }
    const dimsByFileId = new Map<string, { width: number; height: number }>()
    for (const f of message.files) {
      if (f.bytes === 0 || !f.mimeType || f.mimeType === 'application/octet-stream') {
        try {
          const info = await remoteRead(group.bot!, f, 0, 65536)
          if (info.totalSize > 0) f.bytes = info.totalSize
          if (info.mimeType && info.mimeType !== 'application/octet-stream' && (!f.mimeType || f.mimeType === 'application/octet-stream')) {
            f.mimeType = info.mimeType
          }
          if (f.name === 'attachment' && info.name && info.name !== 'attachment') f.name = info.name
          const dims = imageDimensions(info.data)
          if (dims) dimsByFileId.set(f.id, dims)
        } catch {}
      }
    }
    const files = message.files.map((f) => {
      const inferred = /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(f.name) ? fileMime(f.name) : undefined
      const mimeType = f.mimeType && f.mimeType !== 'application/octet-stream' ? f.mimeType : (inferred ?? fileMime(f.name))
      return { ...f, mimeType }
    })
    const attachments: MessageAttachment[] = files.map((f) => {
      const dims = f.mimeType.startsWith('image/') ? dimsByFileId.get(f.id) : undefined
      return {
        path: '@bot/' + message.id + '/' + hash(f.id).slice(0, 24),
        name: f.name,
        bytes: f.bytes,
        mimeType: f.mimeType,
        kind: f.mimeType.startsWith('image/') ? 'image' : 'file',
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      }
    })
    all = messages(id)
    matched = matchIncomingBotMessage(all, message, unpackedIncoming.hadPackedSkills, normalizedIncomingText)
    const needsDeliveryReconcileAfterRead = needsBotDeliveryReconcile(matched)
    if (
      (matched?.bot?.revision === message.revision && !needsDeliveryReconcileAfterRead && !hasBrokenAttachment && !(dotReply && matched.editedAt)) ||
      (matched?.bot?.version && message.version && matched.bot.version > message.version)
    ) {
      return
    }
    if (message.role === 'assistant' && message.turnId) {
      for (const row of all) if (row.bot?.turnId === message.turnId && row.bot.failure) delete row.bot.failure
    }
    const resolvedAuthorName = (() => {
      if (message.role === 'user') return 'You'
      if (group.bot!.kind === 'private') return group.name
      if (message.authorAgentId) {
        const member = catalogReadOnly().groups.find(
          (g) => g.bot?.provider === group.bot!.provider && (g.bot.nativeId === message.authorAgentId || g.bot.remoteId === message.authorAgentId),
        )
        if (member?.name) return member.name
      }
      return message.authorName?.trim() || group.name
    })()
    const enrichedIncomingSkills = unpackedIncoming.hadPackedSkills
      ? (() => { try { return getBotRuntime().skills.enrichRefs(unpackedIncoming.skills) } catch { return unpackedIncoming.skills } })()
      : undefined
    const entry: ChatMessage = matched ?? {
      id: 'gm_' + randomUUID(),
      sequence: (all.at(-1)?.sequence ?? 0) + 1,
      createdAt: message.createdAt,
      author: message.role === 'user' ? { kind: 'operator' } : { kind: 'agent', employeeId: id },
      authorName: resolvedAuthorName,
      text: normalizedIncomingText,
      ...(enrichedIncomingSkills?.length ? { skills: enrichedIncomingSkills } : {}),
      kind: 'message',
      mentions: [],
      deliveries: [],
      clientMessageId: 'remote:' + message.id,
      fingerprint: message.revision,
    }
    entry.text = message.role === 'user' && matched?.skills?.length ? matched.text : normalizedIncomingText
    if (enrichedIncomingSkills?.length && !entry.skills?.length) entry.skills = enrichedIncomingSkills
    entry.authorName = resolvedAuthorName
    entry.attachments = attachments
    const stillSending = message.role === 'user' && matched?.bot?.delivery === 'sending' && activeSendingEntryIds.has(matched.id)
    entry.bot = {
      ...matched?.bot,
      generating: message.generating,
      remoteId: message.id,
      revision: message.revision,
      version: message.version,
      files,
      requestId: message.requestId ?? matched?.bot?.requestId,
      turnId: message.turnId,
      ...(message.authorAgentId ? { authorAgentId: message.authorAgentId } : {}),
      ...(message.toAgent ? { toAgent: message.toAgent } : {}),
      ...(message.fromAgent ? { fromAgent: message.fromAgent } : {}),
      ...(message.role === 'user' ? { delivery: stillSending ? ('sending' as const) : ('accepted' as const), error: undefined } : {}),
    }
    let isBackfill = false
    if (matched) {
      entry.editRevision = (entry.editRevision ?? 0) + 1
      if (dotReply) delete entry.editedAt
    } else {
      const last = all.at(-1)
      if (dot && last && typeof entry.createdAt === 'number' && typeof last.createdAt === 'number' && entry.createdAt < last.createdAt - 60_000) {
        isBackfill = true
        const insertAt = all.findIndex((row) => typeof row.createdAt === 'number' && row.createdAt > entry.createdAt)
        if (insertAt >= 0) all.splice(insertAt, 0, entry)
        else all.push(entry)
        for (let i = 0; i < all.length; i++) all[i].sequence = i + 1
      } else {
        all.push(entry)
      }
    }
    watchHost.saveMessages(id, all, entry, message.role === 'assistant' && !bootstrap && !matched && !isBackfill, Boolean(matched || isBackfill))
    if (message.role === 'assistant' && !bootstrap && !isBackfill) {
      emitBotStream({
        botId: id,
        kind: 'message',
        text: message.text,
        messageId: entry.id,
        ...(message.authorAgentId ? { activeAgentId: message.authorAgentId } : {}),
        ...(resolvedAuthorName ? { authorName: resolvedAuthorName } : {}),
        timestamp: Date.now(),
      })
      if (!message.generating) {
        emitBotStream({ botId: id, kind: 'done', messageId: entry.id, timestamp: Date.now() })
        if (group.bot!.provider === 'grok') scheduleQuickGrokDirectoryRefresh()
      }
    }
    if (bootstrap) {
      watchHost.mutate(id, (g) => {
        g.readSequence = Math.max(g.readSequence, entry.sequence)
        if (message.role === 'assistant') g.lastIncomingSequence = Math.max(g.lastIncomingSequence, entry.sequence)
      })
    }
    if (group.bot!.cursor !== message.cursor) watchHost.mutate(id, (g) => { g.bot!.cursor = message.cursor })
    if (message.role === 'assistant' && group.bot!.issue && message.createdAt >= group.bot!.issue.at) {
      watchHost.mutate(id, (g) => { delete g.bot!.issue })
    }
  })
}

export async function syncMessages(id: string): Promise<void> {
  if (syncing.has(id) || !watchHost.botGroup(id)) return
  syncing.add(id)
  try {
    const g = watchHost.botGroup(id)!
    const existing = messages(id)
    const known = new Set(existing.filter((m) => m.bot).map((m) => m.bot!.remoteId))
    const bootstrap = !g.bot!.initialized
    const repairIds = new Set(
      existing
        .filter((m) => m.bot?.remoteId && m.attachments?.some((a) => a.kind === 'file' && a.bytes === 0 && (a.name === 'attachment' || a.mimeType === 'application/octet-stream')))
        .map((m) => m.bot!.remoteId),
    )
    const nativeReady = await isNativeBotTransportReady(g.bot!.provider, g.bot!)
    if (!g.bot!.browserUrl && !nativeReady) {
      throw Object.assign(
        new Error(
          g.bot!.provider === 'grok'
            ? 'Grok Bot native session is not signed in. Sign in to resume syncing.'
            : 'OpenAI Dot native session is unavailable or expired. Sign in to resume syncing.',
        ),
        { code: 'BOT_AUTH_REQUIRED', status: 401 },
      )
    }
    for (const m of await remoteMessages(g.bot!, known, false, repairIds.size ? repairIds : undefined)) {
      await onIncomingBotMessage(id, m, bootstrap)
    }
    if (!g.bot!.initialized || g.bot!.connection !== 'connected' || g.bot!.error) {
      watchHost.mutate(id, (saved) => {
        saved.bot!.initialized = true
        saved.bot!.connection = 'connected'
        delete saved.bot!.error
        delete saved.bot!.issue
      })
    }
  } catch (error) {
    const authInfo = classifyBotAuthError(error)
    if (authInfo.isAuth && error instanceof Error && authInfo.code) {
      Object.assign(error, { code: authInfo.code })
    }
    if (watchHost.botGroup(id)) {
      watchHost.mutate(id, (saved) => {
        saved.bot!.connection = 'error'
        saved.bot!.error = authInfo.message
        if (authInfo.isAuth && authInfo.code) {
          saved.bot!.issue = { code: authInfo.code, message: authInfo.message, at: Date.now() }
        }
      })
      if (authInfo.isAuth) {
        emitCoreEvent({ channel: 'bot:changed', payload: { kind: 'auth', botId: id, state: 'error', at: Date.now() } })
      }
    }
    throw error
  } finally {
    syncing.delete(id)
  }
}

function scheduleWatchReconnect(id: string): void {
  if (stopped || watchRetryTimers.has(id) || !watchHost.botGroup(id)) return
  const attempt = watchRetryAttempts.get(id) ?? 0
  const delay = Math.min(30_000, 2_000 * 2 ** Math.min(attempt, 4))
  watchRetryAttempts.set(id, attempt + 1)
  const timer = setTimeout(() => {
    watchRetryTimers.delete(id)
    if (!stopped && watchHost.botGroup(id)) void connect(id).catch(() => {})
  }, delay)
  timer.unref?.()
  watchRetryTimers.set(id, timer)
}

export async function connect(id: string): Promise<void> {
  const g = watchHost.botGroup(id)
  if (stopped || watches.has(id) || !g?.bot) return
  const nativeReady = await isNativeBotTransportReady(g.bot.provider, g.bot)
  if (!g.bot.browserUrl && !nativeReady) return
  return flights.run('watch:' + id, async () => {
    if (stopped || watches.has(id) || !watchHost.botGroup(id)) return
    clearWatchRetry(id)
    let currentWatch: RemoteWatch | undefined
    let lostBeforeAssign = false
    try {
      const knownIds = new Set(
        messagesReadOnly(id)
          .filter(
            (m) =>
              m.bot?.remoteId &&
              !needsBotDeliveryReconcile(m) &&
              (m.bot.delivery !== 'sending' || m.bot.remoteId !== m.bot.requestId),
          )
          .map((m) => m.bot!.remoteId),
      )
      const watch = watchRemote(
        watchHost.botGroup(id)!.bot!,
        async (m) => {
          if (stopped) return
          await withCaller(operatorContext(), () => onIncomingBotMessage(id, m)).catch((e) => console.error('[Bot receive]', e.message))
        },
        () => {
          if (!currentWatch) { lostBeforeAssign = true; return }
          if (watches.get(id) !== currentWatch) return
          watches.delete(id)
          currentWatch.close()
          if (!stopped && watchHost.botGroup(id)) scheduleWatchReconnect(id)
        },
        (event) => {
          if (stopped) return
          const authInfo = event.kind === 'error'
            ? classifyBotAuthError({ code: event.status, message: event.error })
            : { isAuth: false }
          if (authInfo.isAuth && watchHost.botGroup(id)) {
            const msg = event.error || 'Bot authentication is required.'
            const code = ('code' in authInfo && authInfo.code) || 'BOT_AUTH_REQUIRED'
            watchHost.mutate(id, (saved) => {
              saved.bot!.connection = 'error'
              saved.bot!.error = msg
              saved.bot!.issue = { code, message: msg, at: Date.now() }
            })
            emitCoreEvent({ channel: 'bot:changed', payload: { kind: 'auth', botId: id, state: 'error', at: Date.now() } })
          }
          emitBotStream({ ...event, botId: id })
        },
        knownIds,
      )
      currentWatch = watch
      if (stopped || !watchHost.botGroup(id) || lostBeforeAssign) {
        watch.close()
        if (watches.get(id) === watch) watches.delete(id)
        if (lostBeforeAssign && !stopped && watchHost.botGroup(id)) scheduleWatchReconnect(id)
      } else {
        watches.set(id, watch)
        watchRetryAttempts.delete(id)
        if (watch.ready) {
          let readyTimer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              watch.ready.catch(() => {}),
              new Promise<void>((resolve) => { readyTimer = setTimeout(resolve, 2_500); readyTimer.unref?.() }),
            ])
          } finally {
            if (readyTimer) clearTimeout(readyTimer)
          }
        }
      }
    } catch {
      if (currentWatch && watches.get(id) === currentWatch) watches.delete(id)
      if (!stopped && watchHost.botGroup(id)) scheduleWatchReconnect(id)
    }
  })
}

export async function syncDirectories(): Promise<void> {
  if (stopped || !watchHost.importBot || process.env.AEXUS_BOT_CHATS_FIXTURE === '1' || process.env.AEXUS_BOT_DISABLE_BOT_SYNC === '1') return
  try {
    const ready = await isNativeBotTransportReady('grok')
    if (stopped) return
    if (!ready) {
      if (catalogReadOnly().groups.some((g) => g.bot?.provider === 'grok' && g.bot.transport !== 'chrome_extension')) {
        markProviderAuthError(
          'grok',
          Object.assign(new Error('Grok Bot native session is not signed in. Sign in to sync Grok Bot.'), {
            code: 'BOT_AUTH_REQUIRED',
            status: 401,
          }),
        )
      }
      return
    }
    const remote = await remoteBots('grok', { fresh: true })
    if (stopped || !remote.length) return
    const removed = Object.values(watchHost.removedBots())
    const remoteIds = new Set(remote.map((b) => b.nativeId || b.id))
    let dirChanged = false
    for (const bot of remote) {
      const isRemoved = removed.some(
        (r) => r.group.bot?.provider === bot.provider && (r.group.bot.remoteId === bot.id || (bot.nativeId && r.group.bot.nativeId === bot.nativeId)),
      )
      if (isRemoved) continue
      const before = catalogReadOnly().groups.find(
        (g) => g.bot?.provider === bot.provider && (g.bot.remoteId === bot.id || (bot.nativeId && g.bot.nativeId === bot.nativeId)),
      )
      const prevRev = before?.revision ?? 0
      const saved = watchHost.importBot(bot)
      if (!before || saved.revision !== prevRev) dirChanged = true
      if (saved.bot?.nativeId) missingRemoteStrikes.delete(saved.bot.nativeId)
      if (!saved.bot?.initialized || saved.bot?.connection === 'error' || !watches.has(saved.id)) {
        void syncMessages(saved.id).catch(() => {})
      }
      if (!watches.has(saved.id)) void connect(saved.id).catch(() => {})
    }
    const localGrok = catalogReadOnly().groups.filter(
      (g) => g.bot?.provider === 'grok' && g.bot.transport === 'native' && g.bot.nativeId && !g.bot.remoteId.startsWith('browser_'),
    )
    for (const g of localGrok) {
      const nid = g.bot!.nativeId!
      if (remoteIds.has(nid)) {
        missingRemoteStrikes.delete(nid)
        continue
      }
      const strikes = (missingRemoteStrikes.get(nid) ?? 0) + 1
      missingRemoteStrikes.set(nid, strikes)
      if (strikes >= 2) {
        missingRemoteStrikes.delete(nid)
        if (watchHost.archiveBot) {
          await withCaller(operatorContext(), () => watchHost.archiveBot!(g.id)).catch(() => {})
          dirChanged = true
        }
      }
    }
    if (dirChanged) emitCoreEvent({ channel: 'bot:changed', payload: { provider: 'grok', at: Date.now() } })
  } catch (error) {
    if (classifyBotAuthError(error).isAuth) {
      markProviderAuthError('grok', error)
    }
  }
}

export async function syncStatuses(): Promise<void> {
  if (stopped || process.env.AEXUS_BOT_CHATS_FIXTURE === '1' || process.env.AEXUS_BOT_DISABLE_BOT_SYNC === '1') return
  try {
    const grokGroups = catalogReadOnly().groups.filter(
      (g) => g.bot?.provider === 'grok' && g.bot.transport !== 'chrome_extension' && (g.bot.nativeId || g.bot.remoteId),
    )
    if (!grokGroups.length) return
    const ready = await isNativeBotTransportReady('grok')
    if (!ready || stopped) return
    const ids = [...new Set(grokGroups.map((g) => g.bot!.nativeId || g.bot!.remoteId).filter((id) => id && !id.startsWith('browser_')))]
    if (!ids.length) return
    const statuses = await remoteBotStatuses('grok', ids)
    if (stopped || !statuses.length) return
    const byId = new Map(statuses.map((s) => [s.agentId, s]))
    for (const g of grokGroups) {
      const key = g.bot!.nativeId || g.bot!.remoteId
      const st = byId.get(key)
      const stoppedAt = recentlyStoppedBots.get(g.id)
      const suppressAfterStop = Boolean(stoppedAt && Date.now() - stoppedAt < BOT_STOP_GRACE_MS && (!st?.updatedAtMs || st.updatedAtMs <= stoppedAt))
      const effectiveRunning = Boolean(st?.isRunning && !suppressAfterStop)
      if (!st?.isRunning && stoppedAt) recentlyStoppedBots.delete(g.id)
      const nextLive: NonNullable<ChatGroup['bot']>['liveState'] = effectiveRunning
        ? (st!.liveState ?? (st!.isComposingMessage ? 'streaming' : 'thinking'))
        : 'idle'
      const nextMember = effectiveRunning ? st!.activeGroupMemberId : undefined
      const nextActivity = effectiveRunning ? (st!.activity || undefined) : undefined
      const prevActivity = lastBotActivity.get(g.id)
      const stateChanged = g.bot!.liveState !== nextLive || g.bot!.activeGroupMemberId !== nextMember || g.bot!.liveActivity !== nextActivity
      if (stateChanged || prevActivity !== nextActivity) {
        if (nextActivity) lastBotActivity.set(g.id, nextActivity)
        else lastBotActivity.delete(g.id)
        if (stateChanged) {
          watchHost.mutate(g.id, (saved) => {
            saved.bot!.liveState = nextLive
            if (nextMember) saved.bot!.activeGroupMemberId = nextMember
            else delete saved.bot!.activeGroupMemberId
            if (nextActivity) saved.bot!.liveActivity = nextActivity
            else delete saved.bot!.liveActivity
          })
        }
        if (nextLive === 'thinking' || nextLive === 'searching' || nextLive === 'working' || nextLive === 'streaming') {
          const activeMemberGroup = nextMember
            ? catalogReadOnly().groups.find((m) => m.bot?.provider === 'grok' && (m.bot.nativeId === nextMember || m.bot.remoteId === nextMember))
            : undefined
          emitBotStream({
            botId: g.id,
            kind: 'thinking',
            status: nextLive,
            ...(nextMember ? { activeAgentId: nextMember } : {}),
            ...(activeMemberGroup?.name ? { authorName: activeMemberGroup.name } : {}),
            ...(nextActivity ? { activity: nextActivity } : {}),
            timestamp: Date.now(),
          })
        } else if (g.bot!.liveState && g.bot!.liveState !== 'idle') {
          emitBotStream({ botId: g.id, kind: 'done', timestamp: Date.now() })
        }
      }
    }
  } catch {}
}

export function scheduleBackgroundBotSync(): void {
  if (stopped || process.env.AEXUS_BOT_CHATS_FIXTURE === '1' || process.env.AEXUS_BOT_DISABLE_BOT_SYNC === '1') return
  if (!dirSyncTimer) {
    const runDir = async () => {
      dirSyncTimer = null
      if (stopped) return
      await syncDirectories()
      if (!stopped) {
        dirSyncTimer = setTimeout(() => void runDir(), GROK_DIR_SYNC_INTERVAL_MS)
        dirSyncTimer.unref?.()
      }
    }
    dirSyncTimer = setTimeout(() => void runDir(), 1_200)
    dirSyncTimer.unref?.()
  }
  if (!statusSyncTimer) {
    const runStatus = async () => {
      statusSyncTimer = null
      if (stopped) return
      await syncStatuses()
      if (!stopped) {
        statusSyncTimer = setTimeout(() => void runStatus(), GROK_STATUS_SYNC_INTERVAL_MS)
        statusSyncTimer.unref?.()
      }
    }
    statusSyncTimer = setTimeout(() => void runStatus(), 2_400)
    statusSyncTimer.unref?.()
  }
  if (!dotRepairTimer) {
    dotRepairTimer = setTimeout(() => {
      dotRepairTimer = null
      if (stopped) return
      for (const g of catalogReadOnly().groups) {
        if (g.bot?.provider !== 'dots') continue
        const hasBroken = messagesReadOnly(g.id).some(
          (m) => m.attachments?.some((a) => a.kind === 'file' && a.bytes === 0 && (a.name === 'attachment' || a.mimeType === 'application/octet-stream')),
        )
        if (hasBroken) void syncMessages(g.id).catch(() => {})
      }
    }, 2_200)
    dotRepairTimer.unref?.()
  }
}

export function stopWatchLifecycle(): void {
  stopped = true
  if (dirSyncTimer) { clearTimeout(dirSyncTimer); dirSyncTimer = null }
  if (quickDirRefreshTimer) { clearTimeout(quickDirRefreshTimer); quickDirRefreshTimer = null }
  if (statusSyncTimer) { clearTimeout(statusSyncTimer); statusSyncTimer = null }
  if (dotRepairTimer) { clearTimeout(dotRepairTimer); dotRepairTimer = null }
  missingRemoteStrikes.clear()
  lastBotActivity.clear()
  recentlyStoppedBots.clear()
  for (const timer of watchRetryTimers.values()) clearTimeout(timer)
  watchRetryTimers.clear()
  watchRetryAttempts.clear()
  const activeWatches = [...watches.values()]
  watches.clear()
  for (const watch of activeWatches) watch.close()
}
