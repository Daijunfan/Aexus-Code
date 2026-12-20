import fs from 'node:fs'
import { isRetiredChatProvider, type ChatProviderId } from '../../shared/chats'
import {
  detectProviderFromConversationUrl,
  normalizeConnectorKey,
  normalizeConversationImportUrl,
} from '../../shared/chats-capabilities'
import { isAppAdministrator, requireAppAdministrator } from '../application-authority'
import { requireBot } from '../bot-workers'
import {
  ensureChatsRuntime,
  getChatsFollowSnapshot,
  resolveChatsAttachment,
  stageChatsAttachment,
} from '../chats'
import {
  assertGrantedChat,
  findChatRound,
  getChatRequest,
  projectChatRound,
  readChatAttachment,
  readGrantedChat,
  searchChat,
  submitChatRequest,
  waitForChatRequest,
} from '../chats/delegation'
import type { DomainModule } from '../core/dispatch/types'

export const chatsSessionsHandlers: DomainModule['handlers'] = {
  'chats.send': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    const skills = Array.isArray(a.skillIds) && a.skillIds.length ? rt.skills.resolveRefs(a.skillIds as string[]) : undefined
    return await rt.engine.sendToCharacters({
      characterIds: Array.isArray(a.characterIds) ? a.characterIds : [],
      prompt: typeof a.prompt === 'string' ? a.prompt : '',
      attachments: Array.isArray(a.attachments) ? a.attachments : undefined,
      ...(skills?.length ? { skills } : {}),
      newChat: Boolean(a.newChat),
      model: a.model,
      effort: a.effort,
      ...(a.providerMode !== undefined ? { providerMode: a.providerMode } : {}),
      tools: Array.isArray(a.tools) ? a.tools : undefined,
      ...(Array.isArray(a.connectors) ? { connectors: a.connectors.map(normalizeConnectorKey) } : {}),
      composerSelections: a.composerSelections,
      async: Boolean(a.async),
    })
  },
  'chats.follow': async ({ args: a }) => {
    return await getChatsFollowSnapshot({
      runId: a.runId,
      characterId: a.characterId,
    })
  },
  'chats.stop': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return rt.engine.stopRun({
      runId: a.runId,
      characterId: a.characterId,
    })
  },
  'chats.history': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    const admin = isAppAdministrator()
    assertGrantedChat(rt, a.id)
    const { sessionUrl, rounds, ...page } = rt.store.getHistory(
      a.id,
      admin ? a.limit : Math.min(a.limit ?? 30, 100),
      a.beforeRoundId,
    )
    return admin ? { ...page, sessionUrl, rounds } : { ...page, rounds: rounds.map(projectChatRound) }
  },
  'chats.round': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    const chat = readGrantedChat(rt, a.id)
    const round = findChatRound(chat, a.roundId)
    if (isAppAdministrator()) {
      return round
    }
    return projectChatRound(round)
  },
  'chats.search': async ({ args: a }) =>
    searchChat(await ensureChatsRuntime(), a.id, a.query, a.limit, a.beforeRoundId),
  'chats.attachment-read': async ({ args: a }) =>
    readChatAttachment(await ensureChatsRuntime(), {
      id: a.id,
      roundId: a.roundId,
      attachmentId: a.attachmentId,
      offset: a.offset,
      limit: a.limit,
    }),
  'chats.reply-document': async ({ args: a }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    return rt.engine.saveReplyDocument(a.id, a.roundId, a.fileId)
  },
  'chats.request': async ({ args: a }) =>
    submitChatRequest(
      await ensureChatsRuntime(),
      a.id,
      a.prompt,
      a.clientRequestId,
      Array.isArray(a.skillIds) ? (a.skillIds as string[]) : undefined,
    ),
  'chats.request-status': async ({ args: a }) =>
    waitForChatRequest(await ensureChatsRuntime(), a.id, a.clientRequestId, a.waitSeconds),
  'chats.request-cancel': async ({ args: a }) =>
    getChatRequest(await ensureChatsRuntime(), a.id, a.clientRequestId, true),
  'chats.chrome-sessions': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.getChromeSessions(
      a.providerId as ChatProviderId,
      Boolean(a.refresh),
      a.query,
      a.limit,
      a.offset,
    )
  },
  'chats.chrome-history': async ({ args: a }) => {
    const { engine } = await ensureChatsRuntime()
    const { messages, ...conversation } = await engine.readChromeConversation(a as {
      providerId: ChatProviderId
      url?: string
      title?: string
      characterId?: string
    })
    const end = Math.min(a.before ?? messages.length, messages.length)
    const start = Math.max(end - (a.limit ?? 30), 0)
    return { ...conversation, messages: messages.slice(start, end), visibleCount: messages.length, nextBefore: start || null }
  },
  'chats.chrome-open': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.openChromeConversation({
      providerId: a.providerId as ChatProviderId,
      url: a.url,
      title: a.title,
      characterId: a.characterId,
      name: a.name,
      avatar: a.avatar,
      character: a.character,
      avatarStyle: a.avatarStyle,
    })
  },
  'chats.attachment-to-bot': async ({ args, handleRequest }) => {
    requireAppAdministrator()
    requireBot(args.groupId)
    const staged = resolveChatsAttachment(args.attachmentId, { allowAbsolute: false })
    const from = { local: true, path: staged.fullPath }
    const info = await handleRequest({ cmd: 'transfer.download-info', args: { from } })
    const upload = await handleRequest({
      cmd: 'messenger.upload-begin',
      args: {
        conversation: 'group:' + args.groupId,
        name: staged.name,
        bytes: info.bytes,
      },
    })
    try {
      let offset = 0
      while (offset < info.bytes) {
        const chunk = await handleRequest({ cmd: 'transfer.download-chunk', args: { from, offset, modifiedAt: info.modifiedAt } })
        if (!chunk.bytes) throw Error('The staged attachment ended before its declared size.')
        await handleRequest({ cmd: 'transfer.upload-chunk', args: { id: upload.id, offset, data: chunk.data } })
        offset += chunk.bytes
      }
      return await handleRequest({ cmd: 'transfer.upload-commit', args: { id: upload.id } })
    } catch (cause) {
      await handleRequest({ cmd: 'transfer.upload-abort', args: { id: upload.id } }).catch(() => {})
      throw cause
    }
  },
  'chats.attachment-upload': async ({ args: a }) => {
    return await stageChatsAttachment({
      name: a.name,
      mimeType: a.mimeType,
      dataBase64: a.dataBase64,
      path: a.path,
    })
  },
  'chats.attachment-read-stored': async ({ args: a }) => {
    requireAppAdministrator()
    const staged = resolveChatsAttachment(String(a.storedName || ''), { allowAbsolute: false })
    const buf = fs.readFileSync(staged.fullPath)
    return {
      ok: true as const,
      mimeType: staged.mimeType,
      dataBase64: buf.toString('base64'),
      sizeBytes: buf.length,
    }
  },
  'chats.confirm-research': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.confirmCharacterResearch(String(a.characterId))
  },
  'chats.round-action': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.triggerRoundAction({
      characterId: String(a.characterId),
      roundId: String(a.roundId),
      actionId: String(a.actionId),
      ...(typeof a.label === 'string' && a.label.trim() ? { label: a.label.trim() } : {}),
    })
  },
  'chats.remote-sessions': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.getRemoteSessions(
      a.providerId as ChatProviderId,
      Boolean(a.refresh),
      a.query,
      a.limit,
      a.offset,
    )
  },
  'chats.remote-history': async ({ args: a }) => {
    const { engine } = await ensureChatsRuntime()
    const { messages, ...conversation } = await engine.readRemoteConversation(a as {
      providerId: ChatProviderId
      url?: string
      title?: string
      remoteId?: string
      characterId?: string
    })
    const end = Math.min(a.before ?? messages.length, messages.length)
    const start = Math.max(end - (a.limit ?? 30), 0)
    return { ...conversation, messages: messages.slice(start, end), visibleCount: messages.length, nextBefore: start || null }
  },
  'chats.remote-open': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.openRemoteConversation({
      providerId: a.providerId as ChatProviderId,
      url: a.url,
      title: a.title,
      remoteId: a.remoteId,
      characterId: a.characterId,
      name: a.name,
      avatar: a.avatar,
      character: a.character,
      avatarStyle: a.avatarStyle,
    })
  },
  'chats.remote-open-batch': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    type BatchEntry = {
      providerId?: ChatProviderId
      url?: string
      remoteId?: string
      title?: string
      name?: string
      characterId?: string
      avatar?: string
      character?: string
      avatarStyle?: string
    }
    const rawItems: BatchEntry[] = [
      ...(Array.isArray(a.items) ? (a.items as BatchEntry[]) : []),
      ...(Array.isArray(a.urls) ? (a.urls as string[]).map((url) => ({ url })) : []),
    ]
    const seen = new Set<string>()
    const imported: Array<{ providerId: ChatProviderId; character: unknown; importedMessages: number; url: string }> = []
    const alreadyLinked: Array<{ providerId: ChatProviderId; characterId: string; name: string; url: string }> = []
    const failed: Array<{ providerId?: ChatProviderId; url?: string; remoteId?: string; title?: string; error: string }> = []
    let totalMessages = 0

    for (const entry of rawItems) {
      const cleanUrl = entry.url ? normalizeConversationImportUrl(entry.url) : undefined
      const detected = cleanUrl ? detectProviderFromConversationUrl(cleanUrl) : null
      const providerId = (detected ?? entry.providerId) as ChatProviderId | undefined
      if (!providerId) {
        failed.push({
          url: cleanUrl,
          remoteId: entry.remoteId,
          title: entry.title,
          error: 'Could not determine providerId; pass providerId explicitly or use a recognized provider URL.',
        })
        continue
      }
      if (isRetiredChatProvider(providerId)) {
        failed.push({
          providerId,
          url: cleanUrl,
          remoteId: entry.remoteId,
          title: entry.title,
          error: `Provider "${providerId}" has been retired from Chats.`,
        })
        continue
      }
      const dedupeKey = `${providerId}::${cleanUrl || entry.remoteId || entry.title || ''}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)

      if (!entry.characterId && cleanUrl) {
        const existing = rt.store.list(providerId).find(
          (ch) => !ch.groupId && ch.providerId === providerId && normalizeConversationImportUrl(ch.sessionUrl) === cleanUrl,
        )
        if (existing) {
          alreadyLinked.push({ providerId, characterId: existing.id, name: existing.name, url: cleanUrl })
          continue
        }
      }
      try {
        const res = await rt.engine.openRemoteConversation({
          providerId,
          ...(cleanUrl ? { url: cleanUrl } : {}),
          ...(entry.remoteId ? { remoteId: entry.remoteId } : {}),
          ...(entry.title ? { title: entry.title } : {}),
          ...(entry.characterId ? { characterId: entry.characterId } : {}),
          ...(entry.name ? { name: entry.name } : {}),
          ...(entry.avatar ? { avatar: entry.avatar } : {}),
          ...(entry.character ? { character: entry.character } : {}),
          ...(entry.avatarStyle ? { avatarStyle: entry.avatarStyle } : {}),
        })
        imported.push({
          providerId,
          character: res.character,
          importedMessages: res.importedMessages,
          url: res.url,
        })
        totalMessages += res.importedMessages
      } catch (cause) {
        failed.push({
          providerId,
          url: cleanUrl,
          remoteId: entry.remoteId,
          title: entry.title,
          error: (cause as Error).message || String(cause),
        })
      }
    }
    if (imported.length > 0) {
      publishEvent('chats:changed', { kind: 'characters' })
    }
    return { ok: true as const, imported, alreadyLinked, failed, totalMessages }
  },
  'chats.regenerate': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.regenerateRound({
      id: String(a.id),
      roundId: a.roundId,
      async: Boolean(a.async),
    })
  },
  'chats.round-edit': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.editAndResendRound({
      id: String(a.id),
      roundId: String(a.roundId),
      prompt: String(a.prompt),
      async: Boolean(a.async),
    })
  },
}
