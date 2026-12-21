import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { packPromptWithSkills, type ChatComposerChoice, type ChatSkillRef } from '../shared/bot-skills'
import type { ChatGroup, ChatMessage } from '../shared/chat-groups'
import { APP_HOME } from '../shared/core-paths'
import { attachmentInfo, attachmentPaths, type MessageAttachment } from '../shared/message-attachments'
import { quoteShape, validateQuote } from '../shared/message-quotes'
import { isAppAdministrator, requireAppAdministrator } from './application-authority'
import { callerEmployee, requestContext, withCaller } from './authorization'
import { getBotRuntime } from './bot-bridge/bot-runtime'
import {
  isNativeBotTransportReady, prepareRemote, remoteRead, remoteSend, remoteUpload,
} from './bot-bridge/client'
import {
  activeSendingEntryIds, botGroup, classifyBotAuthError, connect, emitBotStream, flights, mutateBotGroup,
  recentlyStoppedBots, rememberOutgoingBotRequest, requireBot, saveBotMessages,
  syncMessages, watches, withBotMessageLock,
} from './bot-workers-watches'
import { emitCoreEvent } from './core-events'
import { advanceGroupRead, messages, messagesReadOnly } from './chat-group-store'
import { conversationFileEndpoint } from './conversation-workspaces'
import { workspaceFiles } from './files'
import type { FileEndpoint } from './transfers'
import { remoteFiles } from './tunnel'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const resolveAppHome = () => process.env.AEXUS_BOT_HOME || APP_HOME

export function botDirectTarget(command: string, args: Record<string, any>): ChatGroup | undefined {
  return ['direct.send', 'direct.history', 'direct.send-status', 'direct.acknowledge'].includes(command)
    ? botGroup(args.employee)
    : undefined
}

export function botDirectRequest(command: string, args: Record<string, any>): any {
  const g = requireBot(args.employee)
  if (g.bot!.kind !== 'private') throw Error('Use chat.* for native Grok groups')
  if (command === 'direct.send') return sendBotMessage({ ...args, id: g.id })
  const all = messagesReadOnly(g.id)
  const incoming = [...all].reverse().find((m) => m.author.kind === 'agent' && m.author.employeeId === g.id)
  if (command === 'direct.send-status') {
    const principal = requestContext().principal
    const entry = all.find((m) => m.clientMessageId === args.clientMessageId && JSON.stringify(m.author) === JSON.stringify(principal))
    if (!entry) throw Error('Unknown bot send receipt for this caller')
    return {
      status: entry.bot?.delivery,
      directMessageId: entry.id,
      clientMessageId: entry.clientMessageId,
      error: entry.bot?.error,
      executionFailure: entry.bot?.failure,
    }
  }
  if (command === 'direct.acknowledge') {
    requireAppAdministrator()
    const entry = all.find((m) => m.id === args.messageId)
    if (!entry) throw Error('Unknown private bot message')
    advanceGroupRead(g.id, entry.sequence)
    return { acknowledged: true, messageId: entry.id }
  }
  if (command === 'direct.history') {
    const limit = args.limit ?? 200
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw Error('limit must be 1..500')
    let page = all.filter((m) => args.before === undefined || m.sequence < args.before)
    if (args.around) {
      const i = page.findIndex((m) => m.id === args.around)
      if (i < 0) throw Error('Unknown bot message')
      page = page.slice(Math.max(0, i - Math.floor(limit / 2)), i + Math.ceil(limit / 2))
    } else page = page.slice(-limit)
    const items = page.map((m) => {
      const sent = m.author.kind === 'operator' || m.bot?.delivery !== undefined
      const media = {
        images: m.attachments?.filter((a) => a.kind === 'image').map((a) => a.path),
        files: m.attachments?.filter((a) => a.kind === 'file'),
      }
      return {
        role: sent ? 'user' : 'assistant',
        id: m.id,
        directSequence: m.sequence,
        createdAt: m.createdAt,
        author: m.author,
        ...media,
        ...(sent ? { text: m.text } : { blocks: m.text ? [{ kind: 'text', text: m.text }] : [] }),
      }
    })
    return {
      items,
      revision: g.revision,
      readSequence: g.readSequence,
      latestIncoming: incoming ? { messageId: incoming.id, sequence: incoming.sequence } : undefined,
      nextBefore: page.length && all[0]?.sequence < page[0].sequence ? page[0].sequence : null,
    }
  }
  throw Error('Unknown external private command')
}

function sourceFor(group: ChatGroup, value: string): FileEndpoint {
  if (value.startsWith('@workspace/')) return conversationFileEndpoint('group:' + group.id, value)
  if (!isAppAdministrator()) throw Error('Upload own files with conversation.upload, then send their @workspace path')
  return { root: path.join(resolveAppHome(), 'chats', 'media', group.id), path: value }
}

async function endpointRead(source: FileEndpoint, operation: string, args: Record<string, unknown>) {
  await source.validate?.(operation, args)
  return source.read
    ? source.read(operation, args)
    : source.remote
      ? remoteFiles('bot-upload', source.remote, operation, args)
      : workspaceFiles(source.root, operation, args)
}

export async function sendBotMessage(args: Record<string, any>, internalOpts?: { assertAccess?: () => void }): Promise<any> {
  const id = String(args.id ?? args.employee)
  const checkBot = () => {
    const g = botGroup(id)
    if (!g) throw Error('Unknown external Worker')
    if (internalOpts?.assertAccess) internalOpts.assertAccess()
    else requireBot(id)
    return g
  }
  const g = checkBot()
  const principal = requestContext().principal
  const text = args.text ?? '', images = attachmentPaths(args.images), files = attachmentPaths(args.files), key = args.clientMessageId ?? requestContext().requestId
  const selections: ChatComposerChoice[] | undefined = args.composerSelections?.length ? args.composerSelections : undefined
  if (selections) requireAppAdministrator()
  const attachedSkills: ChatSkillRef[] | undefined = Array.isArray(args.skills) && args.skills.length
    ? args.skills
    : Array.isArray(args.skillIds) && args.skillIds.length ? getBotRuntime().skills.resolveRefs(args.skillIds) : undefined
  if (typeof text !== 'string' || text.length > 64_000 || (!text.trim() && !images.length && !files.length) || images.length + files.length > 16) {
    throw Error('Provide text, images or files (at most 16)')
  }
  if (typeof key !== 'string' || !key.trim() || key.length > 160) throw Error('Provide a stable clientMessageId')
  if (args.mode && args.mode !== 'enqueue' && args.mode !== 'send') throw Error('Native bot delivery supports send or enqueue, not steer')
  const quote = args.replyQuote === undefined ? undefined : quoteShape(args.replyQuote)
  const original = args.replyTo && !args.crossReply ? messages(id).find((m) => m.id === args.replyTo) : undefined
  if (args.replyTo && !args.crossReply && !original) throw Error('Unknown bot reply target')
  if (quote && !args.crossReply) {
    if (!original) throw Error('A selected quote requires a reply target')
    validateQuote(original.text, quote)
  }
  const quoted = args.crossReply?.text ?? quote?.text
  const baseRemoteText = quoted ? quoted.split('\n').map((s: string) => '> ' + s).join('\n') + '\n\n' + text : text
  const remoteText = attachedSkills?.length ? packPromptWithSkills(baseRemoteText, attachedSkills) : baseRemoteText
  const fingerprint = hash([text, images, files, args.replyTo ?? null, quote ?? null, args.crossReply ?? null, ...(selections ? [selections] : []), ...(attachedSkills ? [attachedSkills.map((s) => s.slug)] : [])])
  const same = (m: ChatMessage) => m.clientMessageId === key && JSON.stringify(m.author) === JSON.stringify(principal)
  const previous = messages(id).find(same)
  if (previous) {
    if (previous.fingerprint !== fingerprint) throw Error('Client message ID already used with different content')
    return { message: previous, sent: previous.bot?.delivery === 'accepted', status: previous.bot?.delivery, directMessageId: previous.id, clientMessageId: key }
  }
  const flightKey = 'send:' + id + ':' + hash([principal, key])
  if (flights.has(flightKey)) {
    await flights.get(flightKey)
    return sendBotMessage(args, internalOpts)
  }
  return flights.run(flightKey, async () => {
    checkBot()
    recentlyStoppedBots.delete(id)
    const nativeReady = await isNativeBotTransportReady(g.bot!.provider, g.bot!)
    if (nativeReady) {
      if (!watches.has(id)) {
        const watchPromise = connect(id).catch(() => {})
        let fastTimer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([watchPromise, new Promise<void>((resolve) => { fastTimer = setTimeout(resolve, 350); fastTimer.unref?.() })])
        } finally {
          if (fastTimer) clearTimeout(fastTimer)
        }
      }
    } else if (g.bot!.browserUrl && g.bot!.transport === 'chrome_extension') {
      await prepareRemote(g.bot!)
      await connect(id)
    } else {
      const authErr = Object.assign(
        Error(
          g.bot!.provider === 'grok'
            ? 'Grok Bot native session is not signed in. Sign in to send messages.'
            : 'OpenAI Dot native session is unavailable or expired. Sign in via Codex or https://chatgpt.com.',
        ),
        { code: 'BOT_AUTH_REQUIRED', status: 401 },
      )
      mutateBotGroup(id, (grp) => {
        grp.bot!.connection = 'error'
        grp.bot!.error = authErr.message
        grp.bot!.issue = { code: 'BOT_AUTH_REQUIRED', message: authErr.message, at: Date.now() }
      })
      emitCoreEvent({ channel: 'bot:changed', payload: { kind: 'auth', botId: id, provider: g.bot!.provider, state: 'error', at: Date.now() } })
      emitBotStream({ botId: id, kind: 'error', status: 'BOT_AUTH_REQUIRED', error: authErr.message, timestamp: Date.now() })
      throw authErr
    }
    const requestId = randomUUID()
    const attachmentSources = [...images.map((p) => ({ p, kind: 'image' as const })), ...files.map((p) => ({ p, kind: 'file' as const }))]
    const prepared: Array<{ descriptor: MessageAttachment; source: FileEndpoint; stat: any }> = []
    rememberOutgoingBotRequest(requestId, id)
    for (const { p, kind } of attachmentSources) {
      const source = sourceFor(g, p), info = await endpointRead(source, 'copy-info', { path: source.path })
      prepared.push({ source, stat: info, descriptor: attachmentInfo(p, info, kind) })
    }
    const entryId = 'gm_' + randomUUID()
    activeSendingEntryIds.add(entryId)
    const entry = await withBotMessageLock(id, () => {
      const all = messages(id)
      const created: ChatMessage = {
        id: entryId, sequence: (all.at(-1)?.sequence ?? 0) + 1, createdAt: Date.now(),
        author: principal, authorName: callerEmployee()?.title ?? 'You', text,
        ...(attachedSkills?.length ? { skills: attachedSkills } : {}),
        kind: 'message', mentions: [], deliveries: [], clientMessageId: key, fingerprint,
        attachments: prepared.map((p) => p.descriptor), replyTo: args.crossReply ? undefined : args.replyTo,
        ...(quote ? { replyQuote: quote } : {}), ...(args.crossReply ? { reply: args.crossReply } : {}),
        bot: { remoteId: requestId, revision: fingerprint, requestId, delivery: 'sending' },
      }
      all.push(created)
      saveBotMessages(id, all, created)
      return created
    })
    try {
      const uploads: Array<{ path: string; name: string }> = []
      for (const { descriptor, source, stat } of prepared) {
        checkBot()
        const remotePath = await remoteUpload(g.bot!, {
          ...descriptor,
          read: async (offset, length) => {
            checkBot()
            const result = await endpointRead(source, 'copy-read', { path: source.path, offset, length })
            return Buffer.from(result.data, 'base64')
          },
        })
        const after = await endpointRead(source, 'copy-info', { path: source.path })
        if (after.bytes !== stat.bytes || after.modifiedAt !== stat.modifiedAt) {
          throw Error('Attachment changed while uploading; the bot message was not sent')
        }
        uploads.push({ path: remotePath, name: descriptor.name })
      }
      checkBot()
      const receipt = await remoteSend(g.bot!, remoteText, requestId, uploads, original?.bot?.remoteId, selections)
      activeSendingEntryIds.delete(entry.id)
      const saved = await withBotMessageLock(id, () => {
        const current = messages(id), found = current.find((m) => m.id === entry.id)!
        found.bot = { ...found.bot!, remoteId: found.bot!.remoteId === requestId ? receipt.id : found.bot!.remoteId, delivery: 'accepted' }
        saveBotMessages(id, current, found)
        return found
      })
      emitBotStream({ botId: id, kind: 'thinking', status: 'thinking', timestamp: Date.now() })
      if (nativeReady) {
        void connect(id).catch(() => {})
        watches.get(id)?.wake(receipt.id)
      } else {
        void syncMessages(id).catch(() => {})
        await connect(id)
        watches.get(id)?.wake(receipt.id)
      }
      return { message: saved, sent: true, status: 'accepted', directMessageId: saved.id, clientMessageId: key }
    } catch (error) {
      activeSendingEntryIds.delete(entry.id)
      const authInfo = classifyBotAuthError(error)
      if (authInfo.isAuth && error instanceof Error && authInfo.code) {
        Object.assign(error, { code: authInfo.code })
      }
      if (botGroup(id)) {
        await withBotMessageLock(id, () => {
          if (!botGroup(id)) return
          const current = messages(id), saved = current.find((m) => m.id === entry.id)
          if (saved) {
            saved.bot = { ...saved.bot!, delivery: 'uncertain', error: authInfo.message }
            saveBotMessages(id, current, saved)
          }
          if (authInfo.isAuth && authInfo.code) {
            mutateBotGroup(id, (grp) => {
              grp.bot!.connection = 'error'
              grp.bot!.error = authInfo.message
              grp.bot!.issue = { code: authInfo.code!, message: authInfo.message, at: Date.now() }
            })
          }
        })
        if (authInfo.isAuth) {
          emitCoreEvent({ channel: 'bot:changed', payload: { kind: 'auth', botId: id, state: 'error', at: Date.now() } })
        }
      }
      emitBotStream({ botId: id, kind: 'error', ...(authInfo.isAuth && authInfo.code ? { status: authInfo.code } : {}), error: authInfo.message, timestamp: Date.now() })
      throw error
    } finally {
      activeSendingEntryIds.delete(entry.id)
    }
  })
}

export function readBotReplyAfter(
  groupId: string,
  sentMessageId: string,
): { status: 'streaming' | 'done' | 'error' | 'stopped'; text: string; replyMessageId?: string; error?: string } | null {
  const g = botGroup(groupId)
  if (!g) return null
  const all = messagesReadOnly(groupId), idx = all.findIndex((m) => m.id === sentMessageId)
  if (idx < 0) return null
  const sent = all[idx]
  const isReply = (m: ChatMessage) => !m.bot?.delivery && (Boolean(m.bot?.remoteId) || (m.author.kind === 'agent' && m.author.employeeId === groupId))
  const after = all.slice(idx + 1)
  const nextUserIdx = after.findIndex((m) => !isReply(m))
  const replies = (nextUserIdx >= 0 ? after.slice(0, nextUserIdx) : after).filter(isReply)
  const combinedText = replies.map((m) => m.text).filter(Boolean).join('\n\n')
  if (sent.bot?.stoppedAt && !replies.length) return { status: 'stopped', text: '' }
  if (sent.bot?.error && !replies.length) return { status: 'error', text: '', error: sent.bot.error }
  if (!replies.length) return { status: 'streaming', text: '' }
  if (sent.bot?.stoppedAt) return { status: 'stopped', text: combinedText, replyMessageId: replies[replies.length - 1].id }
  const streaming = replies.some((m) => Boolean(m.bot?.generating)) || g.bot?.liveState === 'streaming' || g.bot?.liveState === 'thinking'
  return { status: streaming ? 'streaming' : 'done', text: combinedText, replyMessageId: replies[replies.length - 1].id }
}

export function botFileEndpoint(id: string, value: string): FileEndpoint {
  const g = requireBot(id)
  const entry = messagesReadOnly(id).find((m) => m.attachments?.some((a) => a.path === value))
  const index = entry?.attachments?.findIndex((a) => a.path === value) ?? -1
  const file = entry?.bot?.files?.[index]
  if (!file) throw Error('Unknown published bot attachment')
  const context = requestContext()
  let metadata: ReturnType<typeof remoteRead> | undefined
  const info = () => (metadata ??= remoteRead(g.bot!, file, 0, 1).then((res) => {
    if (!Number.isSafeInteger(res.totalSize) || res.totalSize < 0) throw Error('Invalid bot attachment size')
    return res
  }))
  return {
    root: 'bot:' + id,
    path: value,
    name: file.name,
    read: (operation, args) => withCaller(context, async () => {
      requireBot(id)
      const meta = await info()
      if (operation === 'copy-info') return { exists: true, regular: true, directory: false, symlink: false, bytes: meta.totalSize, modifiedAt: entry!.createdAt, mode: 0o444 }
      const data = await remoteRead(g.bot!, file, Number(args.offset ?? 0), Number(args.length ?? 262144))
      if (data.totalSize !== meta.totalSize) throw Error('Bot attachment changed while reading')
      return { data: data.data.toString('base64'), bytes: data.data.length, mimeType: data.mimeType ?? file.mimeType, totalBytes: data.totalSize }
    }),
  }
}

export async function readBotFile(args: Record<string, any>) {
  const endpoint = botFileEndpoint(args.id, args.path), operation = args.operation ?? 'info'
  if (operation === 'info') return endpoint.read!('copy-info', {})
  if (operation === 'chunk') return endpoint.read!('copy-read', { offset: args.offset ?? 0, length: 262144 })
  if (!['image', 'read'].includes(operation)) throw Error('Unsupported bot attachment read')
  const info = await endpoint.read!('copy-info', {})
  if (info.bytes > 10 * 1024 * 1024) throw Error('Download this attachment with conversation.download')
  const chunks: Buffer[] = []
  let chunkMime: string | undefined
  for (let offset = 0; offset < info.bytes; ) {
    const c = await endpoint.read!('copy-read', { offset, length: Math.min(262144, info.bytes - offset) })
    if (!c.bytes) throw Error('Attachment read was interrupted')
    if (c.mimeType && c.mimeType !== 'application/octet-stream') chunkMime = c.mimeType
    chunks.push(Buffer.from(c.data, 'base64'))
    offset += c.bytes
  }
  const bytes = Buffer.concat(chunks)
  const file = messagesReadOnly(args.id).flatMap((m) => m.attachments ?? []).find((f) => f.path === args.path)!
  const resolvedMime = (file.mimeType && file.mimeType !== 'application/octet-stream' ? file.mimeType : chunkMime) || file.mimeType
  return operation === 'image' ? { data: bytes.toString('base64'), mimeType: resolvedMime, bytes: bytes.length } : { content: bytes.toString('utf8'), bytes: bytes.length }
}
