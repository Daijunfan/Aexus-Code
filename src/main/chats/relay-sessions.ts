import { createHash, randomUUID } from 'node:crypto'
import { unpackPackedSkillsPrompt } from '../../shared/bot-skills'
import {
  replyDocumentsForRound,
  type ChatAttachmentDescriptor,
  type ChatCharacter,
  type ChatProviderId,
  type ChatRound,
} from '../../shared/chats'
import { discardComposerChoices } from '../bot-bridge/composer-cache'
import { getNativeWebHost } from '../bot-bridge/native-host'
import { validateProviderUrl } from './adapters'
import { archiveReplyImages, stageAttachment, stageReplyDocument } from './attachments'
import { inspectPageWithState } from './relay-auth'
import { getModelsAndMetaImpl } from './relay-composer'
import {
  isProvisionalChatGPTUrl,
  resolveRemoteTargetUrl,
  sameThread,
  type ChromeConversationTarget,
  type ProviderHistory,
  type ProviderHistoryMessage,
  type RelayEngineContext,
} from './relay-context'
import type { PageInspectResult, ResponseSnapshotResult } from './types'

export async function getChromeSessionsImpl(
  ctx: RelayEngineContext,
  providerId: ChatProviderId,
  _refresh = false,
  query = '',
  limit?: number,
  offset = 0,
) {
  const host = getNativeWebHost()
  if (ctx._useNativeDriver(providerId) && host) {
    const driver = ctx.nativeDrivers.get(providerId)!
    const all = await driver.listConversations(host, { query, limit: 100, offset: 0 }).catch(() => [])
    const filtered = query ? all.filter((c) => c.title.toLowerCase().includes(query.toLowerCase())) : all
    const sessions = filtered.slice(offset, limit === undefined ? undefined : offset + limit)
    return {
      ok: true,
      providerId,
      currentModel: ctx.nativeMetaCache.get(providerId)?.currentModel || '',
      sessions,
      conversations: sessions,
      visibleCount: filtered.length,
      nextOffset: offset + sessions.length < filtered.length ? offset + sessions.length : null,
    }
  }
  const meta = await getModelsAndMetaImpl(ctx, { providerId })
  const all = meta.conversations.filter((c) => c.title.toLowerCase().includes(query.toLowerCase()))
  const sessions = all.slice(offset, limit === undefined ? undefined : offset + limit)
  return {
    ok: true,
    providerId,
    currentModel: meta.currentModel,
    sessions,
    conversations: sessions,
    visibleCount: all.length,
    nextOffset: offset + sessions.length < all.length ? offset + sessions.length : null,
  }
}

export async function saveReplyDocumentImpl(
  ctx: RelayEngineContext,
  id: string,
  roundId: string,
  fileId: string,
): Promise<ChatAttachmentDescriptor> {
  const request = JSON.stringify([id, roundId, fileId])
  const pending = ctx.documentExports.get(request)
  if (pending) return pending
  const task = ctx._withCharacterLock('documents:' + id, async () => {
    const chat = ctx.store.get(id)
    const round = chat.rounds.find((r) => r.id === roundId)
    if (!round) throw Error('未找到对应回复。')
    const existingDoc = round.replyDocuments?.find((doc) => doc.id === fileId)
    if (existingDoc?.attachment) return existingDoc.attachment
    const host = getNativeWebHost()
    if (existingDoc && ctx._useNativeDriver(chat.providerId, chat.transport) && host) {
      const driver = ctx.nativeDrivers.get(chat.providerId)
      if (driver?.fetchReplyDocument) {
        const downloaded = await driver.fetchReplyDocument(host, {
          url: round.sessionUrl || chat.sessionUrl || '',
          fileId: existingDoc.id,
          name: existingDoc.name,
          prompt: round.wirePrompt || round.prompt,
        })
        if (downloaded?.dataBase64) {
          const docName = downloaded.name || existingDoc.name
          const ext = docName.toLowerCase().slice(docName.lastIndexOf('.'))
          const attachment = ['.pdf', '.docx', '.xlsx', '.pptx'].includes(ext)
            ? await stageReplyDocument(docName, downloaded.dataBase64, ctx.config.attachmentsDir)
            : stageAttachment({ name: docName, dataBase64: downloaded.dataBase64 }, ctx.config.attachmentsDir)
          const latest = ctx.store.get(id).rounds.find((r) => r.id === roundId) ?? round
          const docs = new Map(latest.replyDocuments?.map((doc) => [doc.id, doc]))
          docs.set(fileId, { ...existingDoc, attachment })
          await ctx.store.updateRound(id, roundId, { replyDocuments: [...docs.values()] })
          ctx.emitEvent('chats:changed', { kind: 'character', characterId: id, roundId })
          return attachment
        }
      }
    }
    const card = replyDocumentsForRound(round).find((doc) => doc.id === fileId)
    if (
      chat.providerId !== 'grok' ||
      !card ||
      round.status !== 'done' ||
      !round.sessionUrl ||
      !/^https:\/\/grok\.com\/c\/[\w-]+\/?(?:[?#].*)?$/.test(round.sessionUrl) ||
      !/^[^/\\<>\r\n]{1,160}\.(docx|xlsx|pptx|pdf)$/i.test(card.name)
    ) {
      throw Error('未在这条回复中找到可导出的网页文件。')
    }
    const url = new URL(round.sessionUrl)
    const thread = url.origin + url.pathname
    const adapter = ctx.adapter('grok')
    const key = 'document-' + randomUUID()
    try {
      const page = await ctx.pages.open(key, adapter, thread, chat.transport)
      const info = await inspectPageWithState(ctx, page, adapter)
      if (!sameThread(thread, info.url)) throw Error('原会话未打开。')
      const result = await page<{ name: string } & ({ dataBase64: string } | { bytes: Uint8Array })>('grokReplyDocument', {
        url: thread,
        name: card.name,
        prompt: round.wirePrompt || round.prompt,
        selections: round.nativeSelections,
      })
      if (result.name !== card.name || !sameThread(thread, await page('getUrl'))) throw Error('文档或网页会话已变更。')
      const latest = ctx.store.get(id).rounds.find((r) => r.id === roundId)
      if (!latest || latest.sessionUrl !== round.sessionUrl || latest.prompt !== round.prompt) {
        throw Error('本地会话已变更。')
      }
      const attachment = await stageReplyDocument(
        result.name,
        'bytes' in result ? result.bytes : result.dataBase64,
        ctx.config.attachmentsDir,
      )
      const docs = new Map(latest.replyDocuments?.map((doc) => [doc.id, doc]))
      for (const doc of replyDocumentsForRound(latest)) docs.set(doc.id, doc)
      docs.set(fileId, { ...card, attachment })
      const replyDocuments = [...docs.values()]
      await ctx.store.updateRound(id, roundId, { replyDocuments })
      ctx.emitEvent('chats:changed', { kind: 'character', characterId: id, roundId })
      return attachment
    } finally {
      await ctx.pages.close(key)
    }
  })
  ctx.documentExports.set(request, task)
  try {
    return await task
  } finally {
    ctx.documentExports.delete(request)
  }
}

export function archiveHistoryMessages(ctx: RelayEngineContext, messages: ProviderHistoryMessage[]) {
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.text.includes('data:image/')) continue
    const saved = archiveReplyImages(message.text, ctx.config.attachmentsDir)
    message.text = saved.text
    if (saved.documents.length) message.documents = [...(message.documents ?? []), ...saved.documents]
  }
  return messages
}

export async function readChromeConversationImpl(
  ctx: RelayEngineContext,
  opts: ChromeConversationTarget,
): Promise<ProviderHistory> {
  const { providerId } = opts
  const char = opts.characterId ? ctx.store.get(opts.characterId) : undefined
  if (char && char.providerId !== providerId) throw Error('Conversation provider mismatch')
  if (ctx._isFixtureProvider(providerId)) return ctx.fixtureDriver.openConversation(providerId, opts)
  const a = ctx.adapter(providerId)
  let target = opts.url ?? char?.sessionUrl
  if (!target && opts.title) {
    target = (await getChromeSessionsImpl(ctx, providerId)).sessions.find((c) => c.title === opts.title)?.url
  }
  if (!target && !opts.remoteId && !char?.remoteConversationId) throw Error('Select a conversation to import')
  const host = getNativeWebHost()
  if (ctx._useNativeDriver(providerId, char?.transport) && host) {
    const driver = ctx.nativeDrivers.get(providerId)!
    const hist = await driver.readConversation(host, {
      url: target || undefined,
      remoteConversationId: opts.remoteId ?? char?.remoteConversationId,
      title: opts.title,
    })
    return {
      ok: true,
      providerId,
      url: hist.url || target || a.url,
      title: hist.title || opts.title || a.name,
      currentModel: hist.currentModel || '',
      remoteConversationId: hist.remoteConversationId,
      messages: archiveHistoryMessages(ctx, hist.messages),
    }
  }
  if (!target) throw Error('Select a conversation to import')
  const key = 'import-' + randomUUID()
  try {
    const page = await ctx.pages.open(key, a, target, char?.transport)
    const info = await inspectPageWithState(ctx, page, a)
    if (!sameThread(target, info.url)) throw Error('The requested conversation did not open')
    const messages = await page<ProviderHistoryMessage[]>('extractHistory')
    const state = await page<ResponseSnapshotResult>('responseSnapshot')
    if (!messages.length || state.isGenerating || info.url !== state.url) {
      throw Error('会话尚未加载完，请先查看原网页。')
    }
    return {
      ok: true,
      providerId,
      url: info.url,
      title: info.title,
      currentModel: info.currentModel || '',
      messages: archiveHistoryMessages(ctx, messages),
    }
  } finally {
    await ctx.pages.close(key)
  }
}

export async function persistHistoryImpl(
  ctx: RelayEngineContext,
  opts: ChromeConversationTarget & { name?: string; avatar?: string; character?: string; avatarStyle?: string },
  scrapeResult: ProviderHistory,
) {
  let targetChar = opts.characterId ? ctx.store.get(opts.characterId) : null
  if (targetChar?.sessionUrl && targetChar.rounds.length && !sameThread(targetChar.sessionUrl, scrapeResult.url)) {
    targetChar = null
  }
  if (targetChar?.accountId && scrapeResult.accountId && targetChar.accountId !== scrapeResult.accountId) {
    throw Error('这条工作台会话来自另一个账号，请作为独立会话导入。')
  }
  if (!scrapeResult.messages.length && targetChar?.rounds.length) {
    throw Error('No Chrome messages were available to import')
  }

  const now = new Date().toISOString()
  const importedRounds: ChatRound[] = []
  for (const msg of scrapeResult.messages) {
    const timestamp = typeof msg.created === 'number' ? new Date(msg.created * 1000).toISOString() : now
    if (msg.role === 'user') {
      const unpacked = unpackPackedSkillsPrompt(msg.text)
      const restoredSkills = unpacked.hadPackedSkills
        ? (ctx.skills ? ctx.skills.enrichRefs(unpacked.skills) : unpacked.skills)
        : undefined
      importedRounds.push({
        id: `cr_${randomUUID()}`,
        prompt: unpacked.hadPackedSkills ? unpacked.prompt : msg.text,
        ...(restoredSkills?.length ? { skills: restoredSkills, wirePrompt: msg.text } : {}),
        attachments: [],
        ...(msg.accountId ? { accountId: msg.accountId } : {}),
        assistantText: '',
        status: 'done',
        model: msg.modelId || scrapeResult.currentModel || undefined,
        sessionUrl: scrapeResult.url,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
    } else {
      const assistantText = msg.text
      const prev = importedRounds[importedRounds.length - 1]
      if (prev && !prev.assistantText) {
        prev.assistantText = assistantText
        prev.updatedAt = timestamp
        if (msg.documents?.length) prev.replyDocuments = msg.documents
        if (msg.researchState) prev.researchState = msg.researchState
        if (msg.thinkingText !== undefined) prev.thinkingText = msg.thinkingText
        if (msg.citations?.length) prev.citations = msg.citations
        if (msg.toolCalls?.length) prev.toolCalls = msg.toolCalls
        if (msg.interactiveActions?.length) prev.interactiveActions = msg.interactiveActions
        if (msg.modelId) prev.model = msg.modelId
        if (msg.error) {
          prev.error = msg.error
          prev.status = 'error'
        }
        if (msg.accountId) prev.accountId = msg.accountId
      } else {
        importedRounds.push({
          id: `cr_${randomUUID()}`,
          prompt: '',
          attachments: [],
          assistantText,
          ...(msg.documents?.length ? { replyDocuments: msg.documents } : {}),
          ...(msg.researchState ? { researchState: msg.researchState } : {}),
          ...(msg.thinkingText !== undefined ? { thinkingText: msg.thinkingText } : {}),
          ...(msg.citations?.length ? { citations: msg.citations } : {}),
          ...(msg.toolCalls?.length ? { toolCalls: msg.toolCalls } : {}),
          ...(msg.interactiveActions?.length ? { interactiveActions: msg.interactiveActions } : {}),
          status: msg.error ? 'error' : 'done',
          ...(msg.error ? { error: msg.error } : {}),
          ...(msg.accountId ? { accountId: msg.accountId } : {}),
          model: msg.modelId || scrapeResult.currentModel || undefined,
          sessionUrl: scrapeResult.url,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      }
    }
  }

  if (opts.providerId === 'grok') {
    for (const round of importedRounds) {
      const docs = replyDocumentsForRound(round)
      if (docs.length) {
        round.replyDocuments = [...(round.replyDocuments ?? []).filter((d) => d.attachment?.isImage), ...docs]
      }
    }
  }

  if (targetChar) {
    if (targetChar.sessionUrl !== scrapeResult.url) discardComposerChoices(ctx.composerScope(targetChar.id))
    targetChar = await ctx.store.replaceImportedRounds(
      targetChar.id,
      importedRounds,
      scrapeResult.url,
      scrapeResult.currentModel || undefined,
      scrapeResult.accountId,
      scrapeResult.remoteConversationId,
    )
  } else {
    targetChar = await ctx.store.create({
      name: opts.name?.trim() || scrapeResult.title,
      providerId: opts.providerId,
      accountId: scrapeResult.accountId,
      avatar: opts.avatar,
      character: opts.character,
      avatarStyle: opts.avatarStyle,
      model: scrapeResult.currentModel || undefined,
      sessionUrl: scrapeResult.url,
      remoteConversationId: scrapeResult.remoteConversationId,
      rounds: importedRounds,
    })
  }

  ctx.emitEvent('chats:changed', { kind: 'character', characterId: targetChar.id })
  return {
    ok: true as const,
    character: targetChar,
    importedMessages: scrapeResult.messages.length,
    url: scrapeResult.url,
  }
}

export async function importChromeConversationImpl(
  ctx: RelayEngineContext,
  opts: ChromeConversationTarget & { name?: string; avatar?: string; character?: string; avatarStyle?: string },
) {
  const scrapeResult = await readChromeConversationImpl(ctx, opts)
  return persistHistoryImpl(ctx, opts, scrapeResult)
}

export async function openChromeConversationImpl(
  ctx: RelayEngineContext,
  opts: ChromeConversationTarget & { name?: string; avatar?: string; character?: string; avatarStyle?: string },
): Promise<{ ok: true; character: ChatCharacter; importedMessages: number; url: string }> {
  if (opts.characterId) {
    return ctx._withCharacterLock(opts.characterId, () => importChromeConversationImpl(ctx, opts))
  }
  return importChromeConversationImpl(ctx, opts)
}

export function watchActiveViewImpl(ctx: RelayEngineContext): void {
  clearInterval(ctx.watchTimer)
  ctx.archivedSnapshot = undefined
  ctx.watchTimer = setInterval(
    () => void saveActiveViewImpl(ctx).catch((error) => ctx.logger.error?.('[Chats archive]', error)),
    2500,
  )
  ctx.watchTimer.unref()
}

export async function saveActiveViewImpl(ctx: RelayEngineContext, detach = false) {
  if (detach) clearInterval(ctx.watchTimer)
  if (ctx.saving) return ctx.saving
  const active = getNativeWebHost()?.getActiveViewState()
  if (active?.target !== 'web' || !active.visible || ctx.characterLocks.has(active.id)) return
  const char = ctx.store.getOptional(active.id)
  if (!char || char.groupId || ctx._isFixtureProvider(char.providerId)) return
  ctx.saving = (async () => {
    const adapter = ctx.adapter(char.providerId)
    const page = await ctx.pages.open(char.id, adapter, undefined, 'native_webview')
    const info = await page<PageInspectResult>('inspectPage')
    if (!info.hasInput || info.hasLoginPrompt || info.hasTurnstile || isProvisionalChatGPTUrl(info.url)) return
    const url = validateProviderUrl(adapter, info.url)
    if (ctx.states.get(adapter.id)?.status !== 'ready') {
      ctx.states.set(adapter.id, { status: 'ready', authenticated: true, currentModel: info.currentModel || '' })
      ctx.emitEvent('chats:changed', { kind: 'providers' })
    }
    if (sameThread(url, adapter.newChatUrl || adapter.url)) return
    const snap = await page<ResponseSnapshotResult>('responseSnapshot')
    if (snap.isGenerating || !snap.lastText) return
    const revision = [active.id, url, snap.count, createHash('sha256').update(snap.lastText).digest('hex')].join(':')
    if (!detach && ctx.archivedSnapshot === revision) return
    const messages = await page<ProviderHistoryMessage[]>('extractHistory')
    if (!messages.length || url !== (await page('getUrl')) || ctx.characterLocks.has(char.id)) return
    const target =
      char.sessionUrl && !sameThread(char.sessionUrl, url)
        ? ctx.store.list(char.providerId).find((c) => c.sessionUrl && sameThread(c.sessionUrl, url))?.id
        : char.id
    if (target && ctx.characterLocks.has(target)) return
    archiveHistoryMessages(ctx, messages)
    const saved = target ? ctx.store.get(target).rounds : []
    const last = saved.at(-1)
    if (
      !detach &&
      last &&
      last.assistantText === messages.at(-1)?.text &&
      last.prompt === messages.at(-2)?.text &&
      last.status === 'done' &&
      saved.length * 2 >= messages.length
    ) {
      ctx.archivedSnapshot = revision
      return
    }
    await persistHistoryImpl(
      ctx,
      { providerId: char.providerId, characterId: target },
      {
        ok: true,
        providerId: char.providerId,
        url,
        title: info.title,
        currentModel: info.currentModel || '',
        messages,
      },
    )
    ctx.archivedSnapshot = revision
  })().finally(() => {
    ctx.saving = undefined
  })
  return ctx.saving
}

export async function readRemoteConversationImpl(
  ctx: RelayEngineContext,
  opts: ChromeConversationTarget & { remoteId?: string },
) {
  return await readChromeConversationImpl(ctx, resolveRemoteTargetUrl(opts))
}

export async function openRemoteConversationImpl(
  ctx: RelayEngineContext,
  opts: ChromeConversationTarget & {
    remoteId?: string
    name?: string
    avatar?: string
    character?: string
    avatarStyle?: string
  },
) {
  return await openChromeConversationImpl(ctx, resolveRemoteTargetUrl(opts))
}
