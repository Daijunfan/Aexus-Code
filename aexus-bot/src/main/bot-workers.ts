import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { BOT_BROWSER_HOMES, botBrowserUrl } from '../shared/bot-browser'
import type { NativeBotProfile } from '../shared/bot-management'
import { DEFAULT_DOT_AVATAR, type BotProvider } from '../shared/bot-workers'
import type { ChatGroup } from '../shared/chat-groups'
import { APP_HOME } from '../shared/core-paths'
import { isAppAdministrator, requireAppAdministrator } from './application-authority'
import { atomicJson, readJson } from './atomic-file'
import { callerEmployee } from './authorization'
import { ensureBotRuntime, ensureFreshBotWebViewAuth, readNativeClipboardImage } from './bot-bridge/bot-runtime'
import {
  botPage, isNativeBotTransportReady, readBridgeAuthRequiredMessage, remoteBots,
  remoteComposerOptions, remoteCreate, remoteStop, syncBotChromeAuth, type RemoteBot,
} from './bot-bridge/client'
import { cachedComposerChoices, saveComposerChoices } from './bot-bridge/composer-cache'
import { getNativeWebHost, validateNativeUrl } from './bot-bridge/native-host'
import { CHROME_RELAY_AUTH_REQUIRED, ChromeRelayError, isChromeRelayAuthRequiredError } from './bot-bridge/relay-protocol'
import type { BotStreamEvent } from './bot-bridge/transport'
import { manageBotRequest } from './bot-management'
import {
  botDirectRequest, botDirectTarget, botFileEndpoint, readBotFile, readBotReplyAfter, sendBotMessage,
} from './bot-workers-messaging'
import {
  botGroup, configureBotWatchHost, connect, disconnect, emitBotStream, flights,
  lastBotActivity, mutateBotGroup, onBotStream, recentlyStoppedBots, requireBot,
  saveBotMessages, scheduleBackgroundBotSync, setBotStreamEmitter, setWatchesStopped,
  stopWatchLifecycle, syncMessages, watches, withBotMessageLock,
} from './bot-workers-watches'
import {
  cancelGroupPersist, catalog, catalogReadOnly, emitChatChange, flushGroupIfNotInFlight,
  indexFile, messages, messagesReadOnly, restoreGroupFileFromDisk, reviveGroupCache, saveChatMessages,
} from './chat-group-store'
import { controlChanged } from './conversation-policy'
import { emitCoreEvent } from './core-events'
import { removeIndexedConversation } from './message-index-client'
import { getView, setView } from './presentation'
import { readStoreReadOnly } from './store'

export {
  botDirectRequest, botDirectTarget, botFileEndpoint, botGroup, emitBotStream,
  onBotStream, readBotFile, readBotReplyAfter, requireBot, sendBotMessage, setBotStreamEmitter,
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const resolveAppHome = () => process.env.AEXUS_BOT_HOME || APP_HOME
const resolveRemovedFile = () => path.join(resolveAppHome(), 'bot-removed.json')
const removedBots = () => readJson<Record<string, { group: ChatGroup; removedAt: number }>>(resolveRemovedFile(), () => ({}))
const skipNavigationLabel = (label?: string) => /^(?:skip to (?:main )?content|跳[至到](?:主要)?(?:内容|正文))$/i.test(label?.trim() ?? '')

export function followBot(botId: string, onEvent: (event: BotStreamEvent) => void, signal?: AbortSignal): () => void {
  requireBot(botId)
  void connect(botId).catch(() => {})
  const unsub = onBotStream((event) => { if (event.botId === botId) onEvent(event) })
  let onAbort: (() => void) | undefined
  const cleanup = () => {
    unsub()
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
  if (signal) {
    if (signal.aborted) { cleanup(); return cleanup }
    onAbort = () => cleanup()
    signal.addEventListener('abort', onAbort, { once: true })
  }
  return cleanup
}

function sameStringArray(a?: string[], b?: string[]): boolean {
  if (!a && !b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((v, i) => v === b[i])
}

function propagateBotRename(
  groupId: string,
  provider: BotProvider,
  nativeId: string | undefined,
  remoteId: string,
  previousName: string | undefined,
  nextName: string,
): void {
  const target = botGroup(groupId)
  if (target?.bot?.kind !== 'private') return
  const rows = messages(groupId)
  let msgUpdated = false
  for (const row of rows) {
    if (row.author.kind === 'agent' && row.authorName !== nextName) { row.authorName = nextName; msgUpdated = true }
  }
  if (msgUpdated) {
    saveChatMessages(groupId, rows, 'coalesced')
    emitChatChange(groupId, undefined, undefined, 'metadata')
  }
  if (target.lastMessage?.author?.kind === 'agent' && target.lastMessage.authorName !== nextName) {
    mutateBotGroup(groupId, (g) => { if (g.lastMessage?.author?.kind === 'agent') g.lastMessage.authorName = nextName })
  }
  const memberIds = new Set([nativeId, remoteId].filter((v): v is string => Boolean(v)))
  if (!memberIds.size) return
  for (const other of catalogReadOnly().groups) {
    if (other.id === groupId || other.bot?.provider !== provider || other.bot.kind !== 'group') continue
    const groupRows = messages(other.id)
    let otherMsgUpdated = false
    for (const row of groupRows) {
      if (row.author.kind === 'agent' && row.bot?.authorAgentId && memberIds.has(row.bot.authorAgentId) && row.authorName !== nextName) {
        row.authorName = nextName
        otherMsgUpdated = true
      }
    }
    if (otherMsgUpdated) {
      saveChatMessages(other.id, groupRows, 'coalesced')
      emitChatChange(other.id, undefined, undefined, 'metadata')
    }
    const latestRow = groupRows.at(-1)
    const lastAgentId = other.lastMessage?.authorAgentId ?? latestRow?.bot?.authorAgentId
    const lastMatches = Boolean(
      other.lastMessage?.author?.kind === 'agent' &&
      ((lastAgentId && memberIds.has(lastAgentId)) || (previousName && other.lastMessage.authorName === previousName)),
    )
    if (lastMatches && other.lastMessage!.authorName !== nextName) {
      mutateBotGroup(other.id, (g) => { if (g.lastMessage?.author?.kind === 'agent') g.lastMessage.authorName = nextName })
    }
  }
}

function importBot(remote: RemoteBot, options: { forceRemoteName?: boolean } = {}): ChatGroup {
  const current = catalog().groups.find(
    (g) => g.bot?.provider === remote.provider &&
      (g.bot.remoteId === remote.id || Boolean(remote.nativeId && g.bot.nativeId === remote.nativeId) || Boolean(remote.browserUrl && g.bot.browserUrl === remote.browserUrl)),
  )
  if (current) {
    const curBot = current.bot!
    const previousName = current.name
    const nextName = options.forceRemoteName ? remote.name : (curBot.displayName ?? remote.name)
    const nextNativeId = curBot.nativeId ?? remote.nativeId
    const nextBrowserUrl = remote.browserUrl ?? curBot.browserUrl
    const nextKind = remote.kind
    const nextParticipants = remote.participantIds !== undefined ? remote.participantIds : curBot.participantIds
    const nextShape = remote.grokShape !== undefined ? remote.grokShape : curBot.grokShape
    const nextColor = remote.grokColor !== undefined ? remote.grokColor : curBot.grokColor
    const nextAvatarUrl = remote.avatarUrl !== undefined ? remote.avatarUrl : curBot.avatarUrl
    const nextTitle = remote.title !== undefined ? remote.title : curBot.title
    const nextDesc = remote.description !== undefined ? remote.description : curBot.description
    const nextPrimary = remote.primary !== undefined ? remote.primary : curBot.primary
    const nextTransport = remote.transport ?? curBot.transport
    const clearDisplayName = Boolean(options.forceRemoteName && curBot.displayName !== undefined)
    const lastAuthorStale = Boolean(nextKind === 'private' && current.lastMessage?.author?.kind === 'agent' && current.lastMessage.authorName !== nextName)
    const changed = current.name !== nextName || clearDisplayName || lastAuthorStale ||
      curBot.nativeId !== nextNativeId || curBot.browserUrl !== nextBrowserUrl || curBot.kind !== nextKind ||
      !sameStringArray(curBot.participantIds, nextParticipants) || curBot.grokShape !== nextShape ||
      curBot.grokColor !== nextColor || curBot.avatarUrl !== nextAvatarUrl || curBot.title !== nextTitle ||
      curBot.description !== nextDesc || curBot.primary !== nextPrimary || curBot.transport !== nextTransport
    if (!changed) return current
    const updated = mutateBotGroup(current.id, (g) => {
      g.name = nextName
      const nextBot = {
        ...g.bot!,
        nativeId: nextNativeId,
        browserUrl: nextBrowserUrl,
        browserLinkConfirmed: remote.browserUrl && remote.browserUrl !== g.bot!.browserUrl ? undefined : g.bot!.browserLinkConfirmed,
        kind: nextKind,
        participantIds: nextParticipants,
        grokShape: nextShape,
        grokColor: nextColor,
        avatarUrl: nextAvatarUrl,
        title: nextTitle,
        description: nextDesc,
        primary: nextPrimary,
        transport: nextTransport,
      }
      if (clearDisplayName) delete nextBot.displayName
      g.bot = nextBot
      if (nextKind === 'private' && g.lastMessage?.author?.kind === 'agent') g.lastMessage.authorName = nextName
    })
    if (previousName !== nextName || lastAuthorStale) {
      propagateBotRename(updated.id, remote.provider, nextNativeId, updated.bot!.remoteId, previousName, nextName)
    }
    return updated
  }
  const now = Date.now()
  const group: ChatGroup = {
    id: 'cg_' + randomUUID(),
    name: remote.name,
    ownerId: null,
    adminIds: [],
    memberIds: [],
    createdAt: now,
    updatedAt: now,
    revision: 1,
    readSequence: 0,
    lastIncomingSequence: 0,
    bot: {
      provider: remote.provider, remoteId: remote.id, nativeId: remote.nativeId, browserUrl: remote.browserUrl,
      kind: remote.kind, role: 'worker', participantIds: remote.participantIds, grokShape: remote.grokShape,
      grokColor: remote.grokColor, avatarUrl: remote.avatarUrl, title: remote.title, description: remote.description,
      primary: remote.primary, transport: remote.transport,
    },
  }
  reviveGroupCache(group.id)
  const store = catalog()
  store.groups.push(group)
  atomicJson(indexFile, store, true)
  emitChatChange(group.id)
  return group
}

configureBotWatchHost({
  botGroup,
  mutate: mutateBotGroup,
  saveMessages: saveBotMessages,
  removedBots,
  importBot,
  archiveBot: (id) => botRequest('bot.delete', { id }),
})

export function listBots(includeRemoved = false) {
  if (includeRemoved) requireAppAdministrator()
  return [
    ...catalogReadOnly().groups.filter((g) => g.bot && (isAppAdministrator() || g.memberIds.includes(callerEmployee()!.id))),
    ...(includeRemoved ? Object.values(removedBots()).map((r) => ({ ...r.group, removed: true })) : []),
  ].map((g) => ({
    ...g,
    removed: 'removed' in g && g.removed === true ? true : undefined,
    bot: { ...g.bot!, localComputer: undefined },
    conversation: 'group:' + g.id,
    directEmployeeId: g.bot!.kind === 'private' ? g.id : undefined,
    workerRole: 'worker' as const,
    automaticRoles: ['secretary'],
  }))
}

function matchesNative(group: ChatGroup, profile: Pick<NativeBotProfile, 'provider' | 'nativeId' | 'messagingId'>): boolean {
  return group.bot?.provider === profile.provider && (group.bot.nativeId === profile.nativeId || group.bot.remoteId === profile.messagingId)
}

const asRemote = (profile: NativeBotProfile, messagingId = profile.messagingId): RemoteBot => ({
  id: messagingId!, nativeId: profile.nativeId, name: profile.name, provider: profile.provider,
  kind: profile.kind, browserUrl: profile.browserUrl, participantIds: profile.members,
  grokShape: profile.grokShape, grokColor: profile.grokColor, avatarUrl: profile.avatarUrl,
  title: profile.title, description: profile.description, primary: profile.primary,
})

async function connectManagedBot(profile: NativeBotProfile): Promise<ChatGroup> {
  requireAppAdministrator()
  if (!profile.messagingId) throw Error('Native messaging room is unavailable')
  const removed = removedBots()
  const record = Object.values(removed).find((entry) => matchesNative(entry.group, profile))
  if (record && !catalog().groups.some((group) => group.id === record.group.id)) {
    const restored = {
      ...record.group, memberIds: [], ownerId: null, adminIds: [], mutes: {},
      bot: { ...record.group.bot!, accessRevision: (record.group.bot!.accessRevision ?? 1) + 1 },
    }
    const store = catalog()
    store.groups.push(restored)
    atomicJson(indexFile, store, true)
    delete removed[restored.id]
    atomicJson(resolveRemovedFile(), removed, true)
    restoreGroupFileFromDisk(restored.id)
  }
  const group = importBot(asRemote(profile))
  await syncMessages(group.id)
  await connect(group.id)
  requireAppAdministrator()
  return botGroup(group.id)!
}

export function startBotWorkers(): void {
  setWatchesStopped(false)
  for (const group of catalog().groups) {
    if (!group.bot) continue
    const dot = group.bot.provider === 'dots'
    let name = group.name
    if (dot && !group.bot.displayName && skipNavigationLabel(name)) {
      name = 'Dot'
      mutateBotGroup(group.id, (saved) => {
        saved.name = name
        if (saved.bot!.browserUrl) saved.bot!.browserUrl = botBrowserUrl('dots', saved.bot!.browserUrl)
      })
    }
    if ((group.bot.liveState && group.bot.liveState !== 'idle') || group.bot.liveActivity || group.bot.activeGroupMemberId) {
      mutateBotGroup(group.id, (saved) => { saved.bot!.liveState = 'idle'; delete saved.bot!.activeGroupMemberId; delete saved.bot!.liveActivity }, false)
    }
    const all = messages(group.id)
    let changed = false
    for (const message of all) {
      if (message.bot?.delivery === 'sending') {
        message.bot.delivery = 'uncertain'
        message.bot.error = 'Core stopped before delivery confirmation; inspect the Chrome conversation before sending again'
        changed = true
      }
      if (message.bot?.generating) { delete message.bot.generating; changed = true }
      if (dot && message.author.kind === 'agent' && message.author.employeeId === group.id && skipNavigationLabel(message.authorName) && message.authorName !== name) {
        message.authorName = name
        changed = true
      }
    }
    if (dot && all.length > 1) {
      let outOfOrder = false
      for (let i = 1; i < all.length; i++) {
        if (typeof all[i].createdAt === 'number' && typeof all[i - 1].createdAt === 'number' && all[i].createdAt < all[i - 1].createdAt - 60_000) {
          outOfOrder = true
          break
        }
      }
      if (outOfOrder) {
        const indexed = all.map((m, idx) => ({ m, idx }))
        indexed.sort((a, b) => a.m.createdAt - b.m.createdAt || a.idx - b.idx)
        for (let i = 0; i < indexed.length; i++) { indexed[i].m.sequence = i + 1; all[i] = indexed[i].m }
        changed = true
        mutateBotGroup(group.id, (saved) => { saved.readSequence = Math.min(saved.readSequence, all.length); saved.lastIncomingSequence = all.length }, false)
      }
    }
    if (changed && all.length) saveBotMessages(group.id, all, all.at(-1)!)
  }
  scheduleBackgroundBotSync()
}

export async function stopBotWorkers(): Promise<void> {
  stopWatchLifecycle()
}

function bridgeAuthRequiredError(extBridge: unknown): ChromeRelayError | null {
  const msg = readBridgeAuthRequiredMessage(extBridge)
  return msg ? new ChromeRelayError(CHROME_RELAY_AUTH_REQUIRED, msg, 401) : null
}

export async function botRequest(command: string, args: Record<string, any>): Promise<any> {
  if (command === 'bot.list') return listBots(args.includeRemoved === true)
  if (command === 'bot.skill-list') {
    const rt = await ensureBotRuntime()
    return { skills: rt.skills.list({ query: typeof args.query === 'string' ? args.query : undefined, category: typeof args.category === 'string' ? args.category : undefined }) }
  }
  if (command === 'bot.skill-get') {
    const rt = await ensureBotRuntime()
    return rt.skills.get(String(args.id))
  }
  requireAppAdministrator()
  if (command === 'bot.stop') {
    const group = requireBot(args.id)
    const stopNow = Date.now()
    recentlyStoppedBots.set(group.id, stopNow)
    const res = await remoteStop(group.bot!)
    await withBotMessageLock(group.id, async () => {
      const freshGroup = botGroup(group.id)
      if (!freshGroup) return
      if ((freshGroup.bot!.liveState && freshGroup.bot!.liveState !== 'idle') || freshGroup.bot!.liveActivity || freshGroup.bot!.activeGroupMemberId) {
        mutateBotGroup(group.id, (saved) => { saved.bot!.liveState = 'idle'; delete saved.bot!.activeGroupMemberId; delete saved.bot!.liveActivity })
      }
      const all = messages(group.id)
      let msgsChanged = false
      for (const m of all) if (m.bot?.generating) { delete m.bot.generating; msgsChanged = true }
      let trailingIdx = -1
      for (let i = all.length - 1; i >= 0; i--) {
        const m = all[i]
        if ((m.author.kind === 'operator' || (m.author.kind === 'agent' && m.author.employeeId !== group.id)) && (m.bot?.delivery === 'accepted' || m.bot?.delivery === 'sending')) {
          trailingIdx = i
          break
        }
      }
      if (trailingIdx >= 0) {
        const trailing = all[trailingIdx]
        const hasReplyAfter = all.slice(trailingIdx + 1).some(
          (m) => !m.bot?.delivery && (Boolean(m.bot?.remoteId) || (m.author.kind === 'agent' && m.author.employeeId === group.id)) && Boolean(m.text?.trim() || m.attachments?.length),
        )
        if (trailing.bot && !trailing.bot.stoppedAt && !hasReplyAfter) {
          trailing.bot = { ...trailing.bot, stoppedAt: stopNow }
          msgsChanged = true
        }
      }
      if (msgsChanged && all.length) saveBotMessages(group.id, all, all.at(-1)!)
    })
    lastBotActivity.delete(group.id)
    emitBotStream({ botId: group.id, kind: 'done', timestamp: stopNow })
    return { id: group.id, stopped: res.stopped }
  }
  if (command === 'bot.follow') {
    const group = requireBot(args.id)
    void connect(group.id).catch(() => {})
    if (group.bot!.provider === 'dots' && messagesReadOnly(group.id).some((m) => m.attachments?.some((a) => a.kind === 'file' && a.bytes === 0 && (a.name === 'attachment' || a.mimeType === 'application/octet-stream')))) {
      void syncMessages(group.id).catch(() => {})
    }
    const all = messagesReadOnly(group.id)
    const latest = all.at(-1)
    return { botId: group.id, provider: group.bot!.provider, connected: watches.has(group.id) || group.bot!.connection === 'connected', latestMessageId: latest?.id ?? null, count: all.length }
  }
  if (command === 'bot.refresh') {
    const group = requireBot(args.id)
    const nativeReady = await isNativeBotTransportReady(group.bot!.provider, group.bot!)
    if (!group.bot!.browserUrl && !nativeReady) throw Error('Link the official conversation in Chrome first.')
    if (args.background === true) {
      if (!flights.has('refresh:' + group.id)) {
        void flights.run('refresh:' + group.id, async () => { await syncMessages(group.id); await connect(group.id) }).catch(() => {})
      }
      return botGroup(group.id)
    }
    await flights.run('refresh:' + group.id, async () => { await syncMessages(group.id); await connect(group.id) })
    return botGroup(group.id)
  }
  if (command === 'bot.composer-options') {
    const { id, bot } = requireBot(args.id)
    const nativeReady = await isNativeBotTransportReady(bot!.provider, bot!)
    if (!bot?.browserUrl && !nativeReady) throw Error('Link the official conversation in Chrome first.')
    const scope = JSON.stringify(['bot', id, bot!.provider, bot!.browserUrl ?? bot!.remoteId])
    const query = args.query ?? ''
    if (args.refresh !== true) {
      const cached = cachedComposerChoices(scope, args.trigger, query)
      if (cached.length > 0 || !nativeReady) return cached
    }
    const items = await remoteComposerOptions(bot!, args.trigger, query, args.refresh === true)
    return saveComposerChoices(scope, args.trigger, query, items)
  }
  if (command === 'bot.browser-link') {
    if (args.id !== undefined) {
      const group = requireBot(args.id), bot = group.bot!
      if (args.provider !== undefined || args.name !== undefined || args.kind !== undefined) throw Error('Choose an existing conversation or create a new link.')
      if (args.expectedRevision !== (bot.profileRevision ?? 1)) throw Error('Conversation settings changed. Open them again before saving.')
      const url = botBrowserUrl(bot.provider, args.url)
      if (catalogReadOnly().groups.some((other) => other.id !== group.id && other.bot?.browserUrl === url)) throw Error('This Chrome link belongs to another saved conversation.')
      await botPage(bot.provider, url, 'surface', { confirmedLink: true })
      requireAppAdministrator()
      disconnect(group.id)
      return mutateBotGroup(group.id, (saved) => {
        if (args.expectedRevision !== (saved.bot!.profileRevision ?? 1)) throw Error('Conversation settings changed. Open them again before saving.')
        saved.bot!.browserUrl = url
        saved.bot!.browserLinkConfirmed = true
        delete saved.bot!.issue
        delete saved.bot!.error
        saved.bot!.profileRevision = (saved.bot!.profileRevision ?? 1) + 1
      })
    }
    const provider = args.provider as BotProvider, kind = args.kind ?? 'private', name = String(args.name ?? '').trim()
    if ((provider !== 'dots' && provider !== 'grok') || !name || (kind === 'group' && provider !== 'grok') || args.expectedRevision !== undefined) {
      throw Error('Choose a provider, conversation type and name.')
    }
    const url = botBrowserUrl(provider, args.url)
    await botPage(provider, url, 'surface', { confirmedLink: true })
    requireAppAdministrator()
    const existing = listBots(true).find((group) => group.bot.browserUrl === url)
    if (existing) return existing.removed ? await botRequest('bot.restore', { id: existing.id }) : existing
    const now = Date.now()
    const group: ChatGroup = {
      id: 'cg_' + randomUUID(), name, ownerId: null, adminIds: [], memberIds: [],
      createdAt: now, updatedAt: now, revision: 1, readSequence: 0, lastIncomingSequence: 0,
      bot: { provider, remoteId: 'browser_' + randomUUID(), kind, role: 'worker', browserUrl: url, browserLinkConfirmed: true },
    }
    reviveGroupCache(group.id)
    const store = catalog()
    store.groups.push(group)
    atomicJson(indexFile, store, true)
    emitChatChange(group.id)
    return group
  }
  if (command === 'bot.browser-inspect') {
    const provider = args.provider as BotProvider
    return botPage(provider, args.url ?? BOT_BROWSER_HOMES[provider], 'inspect', { match: args.match })
  }
  if (command === 'bot.browser-reload') {
    const { extBridge } = await ensureBotRuntime()
    if (!extBridge.connected) {
      const authErr = bridgeAuthRequiredError(extBridge)
      if (authErr) throw authErr
      throw Error('Connect the Aexus Chrome extension first.')
    }
    return extBridge.reloadExtension()
  }
  if (command === 'bot.browser-open') {
    if (args.id !== undefined && args.provider !== undefined) throw Error('Choose a saved conversation or a provider.')
    const group = args.id === undefined ? undefined : requireBot(args.id)
    const provider: BotProvider = group?.bot!.provider ?? args.provider
    if (provider !== 'dots' && provider !== 'grok') throw Error('Choose Dot or Grok.')
    const url = botBrowserUrl(provider, group?.bot!.browserUrl ?? BOT_BROWSER_HOMES[provider])
    const { extBridge } = await ensureBotRuntime()
    if (!extBridge.connected) {
      const nativeHost = getNativeWebHost()
      if (nativeHost?.isAvailable()) {
        const nativeProvider = provider === 'grok' ? 'grokbot' : 'dots'
        const res = await nativeHost.openAuthWindow(nativeProvider, url)
        return { opened: Boolean(res.opened), url: res.url || url, transport: 'native_webview' }
      }
      const authErr = bridgeAuthRequiredError(extBridge)
      if (authErr) throw authErr
      throw Object.assign(Error('Connect the Aexus Chrome extension to open this webpage.'), { code: 'BOT_CHROME_REQUIRED', status: 503 })
    }
    try {
      await extBridge.openBotPage(provider, url)
    } catch (cause) {
      if ((cause as Error).message.includes('Unknown RPC method')) {
        throw Object.assign(Error('Reload Aexus Bot Chats Relay in chrome://extensions, then open the webpage again.'), { code: 'BOT_CHROME_UPGRADE_REQUIRED', status: 503 })
      }
      if (isChromeRelayAuthRequiredError(cause) && cause instanceof Error) Object.assign(cause, { code: CHROME_RELAY_AUTH_REQUIRED })
      throw cause
    }
    return { opened: true, url }
  }
  if (['bot.catalog', 'bot.profile', 'bot.connect', 'bot.configure', 'bot.members', 'bot.native-create', 'bot.control', 'bot.native-delete'].includes(command)) {
    return manageBotRequest(command, args, {
      connections: () => listBots(true),
      updated: (profile) => {
        const g = catalogReadOnly().groups.find((item) => matchesNative(item, profile))
        if (g) importBot(asRemote(profile, g.bot!.remoteId), { forceRemoteName: command === 'bot.configure' })
      },
      archive: async (profile) => {
        for (const g of catalogReadOnly().groups.filter((item) => matchesNative(item, profile))) await botRequest('bot.delete', { id: g.id })
      },
      connect: connectManagedBot,
    })
  }
  if (command === 'bot.update') {
    const g = requireBot(args.id)
    if (args.expectedRevision !== (g.bot!.profileRevision ?? 1)) throw Error('Bot profile changed; reload before saving')
    if (typeof args.name !== 'string' || !args.name.trim() || args.name.trim().length > 80) throw Error('Choose a bot name up to 80 characters')
    const previousName = g.name, nextName = args.name.trim()
    const updated = mutateBotGroup(g.id, (saved) => {
      saved.name = nextName
      saved.bot!.displayName = nextName
      saved.bot!.profileRevision = (saved.bot!.profileRevision ?? 1) + 1
      if (saved.bot!.kind === 'private' && saved.lastMessage?.author?.kind === 'agent') saved.lastMessage.authorName = nextName
    })
    if (previousName !== nextName) propagateBotRename(updated.id, updated.bot!.provider, updated.bot!.nativeId, updated.bot!.remoteId, previousName, nextName)
    return updated
  }
  if (command === 'bot.delete') {
    const removed = removedBots()
    if (removed[args.id]) {
      cancelGroupPersist(String(args.id))
      const cur = getView()
      if (cur.chatId === args.id) setView({ kind: 'messages', shared: cur.shared })
      return { removed: true, id: args.id }
    }
    const g = requireBot(args.id), store = catalog()
    removed[g.id] = { group: g, removedAt: Date.now() }
    atomicJson(resolveRemovedFile(), removed, true)
    disconnect(g.id)
    flushGroupIfNotInFlight(g.id)
    cancelGroupPersist(g.id)
    store.groups = store.groups.filter((item) => item.id !== g.id)
    atomicJson(indexFile, store, true)
    removeIndexedConversation('group:' + g.id)
    emitChatChange(g.id)
    controlChanged('group:' + g.id)
    const cur = getView()
    if (cur.chatId === g.id) setView({ kind: 'messages', shared: cur.shared })
    return { removed: true, id: g.id }
  }
  if (command === 'bot.restore') {
    if (botGroup(args.id)) return botGroup(args.id)
    const removed = removedBots(), record = removed[args.id]
    if (!record?.group.bot) throw Error('Unknown removed bot')
    const group = {
      ...record.group, memberIds: [], ownerId: null, adminIds: [], mutes: {},
      bot: { ...record.group.bot, accessRevision: (record.group.bot.accessRevision ?? 1) + 1 },
    }
    const store = catalog()
    store.groups.push(group)
    atomicJson(indexFile, store, true)
    delete removed[args.id]
    atomicJson(resolveRemovedFile(), removed, true)
    restoreGroupFileFromDisk(group.id)
    emitChatChange(group.id)
    controlChanged('group:' + group.id)
    return botGroup(group.id)
  }
  if (command === 'bot.sync') {
    const providers = await Promise.all((['dots', 'grok'] as BotProvider[]).map(async (provider) => {
      try {
        const remote = await remoteBots(provider, { fresh: true })
        const removed = Object.values(removedBots())
        const bots = remote.filter((b) => !removed.some((r) => r.group.bot?.provider === b.provider && (r.group.bot.remoteId === b.id || (b.nativeId && r.group.bot.nativeId === b.nativeId))))
        for (const bot of bots) {
          const saved = importBot(bot)
          if (provider === 'grok' && !watches.has(saved.id)) void connect(saved.id).catch(() => {})
        }
        return { provider, connected: true, count: bots.length }
      } catch (error) {
        const errorCode = isChromeRelayAuthRequiredError(error)
          ? CHROME_RELAY_AUTH_REQUIRED
          : typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : undefined
        return { provider, connected: false, error: (error as Error).message, ...(errorCode ? { errorCode } : {}) }
      }
    }))
    emitCoreEvent({ channel: 'bot:changed', payload: { at: Date.now() } })
    return { providers, conversations: listBots() }
  }
  if (command === 'bot.access') {
    let g = requireBot(args.id)
    const storeSnapshot = readStoreReadOnly()
    const activeEmployees = storeSnapshot.sessions.filter((c) => !c.deleting)
    const activeById = new Map(activeEmployees.map((c) => [c.id, c]))
    if (args.employeeIds !== undefined) {
      if (args.expectedRevision !== (g.bot!.accessRevision ?? 1)) throw Error('Bot access changed; reload before saving')
      if (!Array.isArray(args.employeeIds) || args.employeeIds.length > 200 || args.employeeIds.some((id: unknown) => typeof id !== 'string' || !activeById.has(id))) {
        throw Error('Choose existing employees')
      }
      const grantedIds = [...new Set<string>(args.employeeIds)].filter((id) => activeById.get(id)?.managementRole !== 'secretary')
      g = mutateBotGroup(g.id, (saved) => {
        saved.memberIds = grantedIds
        saved.bot!.accessRevision = (saved.bot!.accessRevision ?? 1) + 1
        saved.adminIds = []
        saved.ownerId = null
      })
      controlChanged('group:' + g.id)
    }
    return {
      id: g.id,
      employeeIds: g.memberIds,
      revision: g.bot!.accessRevision ?? 1,
      automaticRoles: ['secretary'],
      employees: activeEmployees.map((c) => ({ id: c.id, title: c.title, role: c.managementRole ?? 'employee', team: c.group })),
    }
  }
  if (command === 'bot.appearance') {
    const g = requireBot(args.id)
    if (args.avatar !== undefined && args.avatar !== DEFAULT_DOT_AVATAR) throw Error('Dot uses its fixed native OpenAI Codey animation; custom character overrides are unsupported.')
    if (args.avatar !== undefined && g.bot!.provider !== 'dots') throw Error('Grok uses its native appearance')
    if (args.expectedRevision !== undefined && args.expectedRevision !== (g.bot!.appearanceRevision ?? 1)) throw Error('Bot appearance changed; reload before saving')
    return { id: g.id, avatar: g.bot!.provider === 'dots' ? DEFAULT_DOT_AVATAR : undefined, revision: g.bot!.appearanceRevision ?? 1, editable: false, native: true, renderer: g.bot!.provider === 'dots' ? 'openai-codey' : 'grok-native' }
  }
  if (command === 'bot.create' || command === 'bot.group-create') {
    if (typeof args.name !== 'string' || !args.name.trim() || args.name.length > 80 || typeof args.clientRequestId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(args.clientRequestId)) {
      throw Error('Provide a name and stable UUID clientRequestId')
    }
    let members: string[] | undefined
    if (command === 'bot.group-create') {
      const rawMembers = Array.isArray(args.members) ? args.members : []
      if (!rawMembers.length || rawMembers.length > 50) throw Error('Choose 1–50 Grok bots')
      const nativeList = await remoteBots('grok').catch(() => [])
      members = rawMembers.map((id: string) => {
        const local = botGroup(id)
        if (local) {
          if (local.bot!.provider !== 'grok' || local.bot!.kind !== 'private') throw Error('Choose native Grok bots')
          return local.bot!.nativeId || local.bot!.remoteId
        }
        const remoteMatch = nativeList.find((b) => b.kind === 'private' && (b.nativeId === id || b.id === id))
        if (remoteMatch) return remoteMatch.nativeId || remoteMatch.id
        throw Error('Choose native Grok bots')
      })
    }
    const file = path.join(resolveAppHome(), 'bot-requests.json')
    const requests = readJson<Record<string, { fingerprint: string; id?: string }>>(file, () => ({}))
    const key = args.clientRequestId, fingerprint = hash([command, args.name, args.description ?? '', members ?? null]), previous = requests[key]
    if (previous && previous.fingerprint !== fingerprint) throw Error('Creation request ID already used with different arguments')
    if (previous?.id && botGroup(previous.id)) return botGroup(previous.id)
    if (previous?.id && removedBots()[previous.id]) throw Error('This bot was removed; use bot.restore to reconnect it')
    requests[key] = { fingerprint }
    atomicJson(file, requests, true)
    return flights.run('create:' + key, async () => {
      const existing = (await remoteBots('grok', { fresh: true })).find((b) => b.id === key || b.nativeId === key)
      if (existing && (existing.name !== args.name.trim() || existing.kind !== (members ? 'group' : 'private'))) {
        throw Error('This remote creation identity belongs to another native conversation')
      }
      const remote = existing ?? (await remoteCreate(args.name.trim(), args.description ?? '', key, members)), g = importBot(remote)
      const latest = readJson<typeof requests>(file, () => ({}))
      latest[key] = { fingerprint, id: g.id }
      atomicJson(file, latest, true)
      emitCoreEvent({ channel: 'bot:changed', payload: { provider: 'grok', at: Date.now() } })
      await syncMessages(g.id)
      await connect(g.id)
      return botGroup(g.id)
    })
  }
  if (command === 'bot.webview-status') {
    const host = getNativeWebHost()
    return { nativeWebViewAvailable: Boolean(host?.isAvailable()), activeWebView: host?.getActiveViewState() ?? null }
  }
  if (command === 'bot.webview-attach') {
    const host = getNativeWebHost()
    if (!host?.isAvailable()) throw Object.assign(Error('In-app web view requires the desktop app.'), { code: 'NATIVE_WEBVIEW_UNAVAILABLE', status: 503 })
    const bot = requireBot(String(args.id))
    const providerId = (args.providerId as string | undefined) ?? (bot.bot?.provider === 'grok' ? 'grokbot' : 'dots')
    const rawUrl = (args.url as string | undefined) ?? bot.bot?.browserUrl
    const allowLoopback = process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW === '1' || process.env.AEXUS_BOT_HIDDEN === '1'
    let safeUrl: string | undefined
    if (rawUrl) {
      const checked = validateNativeUrl(String(rawUrl), providerId, { allowLoopback })
      if (!checked.ok || !checked.normalized) throw Object.assign(Error(checked.reason || 'Invalid provider URL.'), { code: 'INVALID_NATIVE_URL', status: 400 })
      safeUrl = checked.normalized
    }
    await ensureFreshBotWebViewAuth(providerId).catch(() => {})
    const state = await host.attachView({ key: 'bot:' + String(args.id), target: 'bot', id: String(args.id), providerId, url: safeUrl, bounds: args.bounds })
    emitCoreEvent({ channel: 'bot:changed', payload: { kind: 'webview', activeWebView: state } })
    return state
  }
  if (command === 'bot.webview-bounds') {
    const host = getNativeWebHost()
    if (!host?.isAvailable()) return null
    return await host.setBounds({ x: args.x, y: args.y, width: args.width, height: args.height })
  }
  if (command === 'bot.webview-detach') {
    const host = getNativeWebHost()
    if (!host?.isAvailable()) return { detached: false }
    const result = await host.detachView(args.key)
    emitCoreEvent({ channel: 'bot:changed', payload: { kind: 'webview', activeWebView: host.getActiveViewState() } })
    return result
  }
  if (command === 'bot.webview-navigate') {
    const host = getNativeWebHost()
    if (!host?.isAvailable()) throw Object.assign(Error('In-app web view is unavailable.'), { code: 'NATIVE_WEBVIEW_UNAVAILABLE', status: 503 })
    const active = host.getActiveViewState()
    const key = args.key ?? active?.key
    if (!key) throw Error('No active web view to navigate; pass --key or attach a view first.')
    const providerId = active && active.key === key ? active.providerId : undefined
    const allowLoopback = process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW === '1' || process.env.AEXUS_BOT_HIDDEN === '1'
    const checked = validateNativeUrl(String(args.url), providerId, { allowLoopback })
    if (!checked.ok || !checked.normalized) throw Object.assign(Error(checked.reason || 'Invalid provider URL.'), { code: 'INVALID_NATIVE_URL', status: 400 })
    return await host.navigateView(String(key), checked.normalized)
  }
  if (command === 'bot.auth-status') {
    const host = getNativeWebHost()
    const now = new Date().toISOString()
    const requested = args.providerId as string | undefined
    const list = requested ? [requested] : ['dots', 'grokbot']
    const providers: Record<string, unknown> = {}
    for (const pid of list) {
      providers[pid] = host?.isAvailable()
        ? await host.getAuthStatus(pid)
        : { providerId: pid, authenticated: false, state: 'unavailable', checkedAt: now, detail: 'In-app browser is unavailable in headless mode.' }
    }
    return { available: Boolean(host?.isAvailable()), providers }
  }
  if (command === 'bot.auth-open') {
    const host = getNativeWebHost()
    if (!host?.isAvailable()) throw Object.assign(Error('In-app sign-in requires the desktop app.'), { code: 'NATIVE_WEBVIEW_UNAVAILABLE', status: 503 })
    const providerId = String(args.providerId)
    const allowLoopback = process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW === '1' || process.env.AEXUS_BOT_HIDDEN === '1'
    let safeUrl: string | undefined
    if (args.url) {
      const checked = validateNativeUrl(String(args.url), providerId, { allowLoopback })
      if (!checked.ok || !checked.normalized) throw Object.assign(Error(checked.reason || 'Invalid provider URL.'), { code: 'INVALID_NATIVE_URL', status: 400 })
      safeUrl = checked.normalized
    }
    return await host.openAuthWindow(providerId, safeUrl)
  }
  if (command === 'bot.sync-chrome-auth') {
    const requested = args.providerId as string | undefined
    const platforms: Array<'dots' | 'grok'> = requested === 'grok' || requested === 'grokbot' ? ['grok'] : requested === 'dots' || requested === 'chatgpt' ? ['dots'] : ['dots', 'grok']
    const results = await Promise.all(platforms.map((p) => syncBotChromeAuth(p, { force: true })))
    const host = getNativeWebHost()
    const nativeAuth: Record<string, unknown> = {}
    if (host?.isAvailable()) {
      for (const pid of ['dots', 'grokbot'] as const) nativeAuth[pid] = await host.getAuthStatus(pid).catch(() => null)
    }
    emitCoreEvent({ channel: 'bot:changed', payload: { kind: 'auth', providerId: requested, at: Date.now() } })
    return { ok: true as const, results, nativeAuth }
  }
  if (command === 'bot.clipboard-image') return { ok: true as const, image: await readNativeClipboardImage() }
  if (command === 'bot.skill-save') {
    const rt = await ensureBotRuntime()
    const saved = rt.skills.save({
      id: args.id ? String(args.id) : undefined, slug: String(args.slug), name: String(args.name),
      description: typeof args.description === 'string' ? args.description : undefined, instructions: String(args.instructions),
      icon: args.icon, accent: args.accent, category: typeof args.category === 'string' ? args.category : undefined,
      pinned: typeof args.pinned === 'boolean' ? args.pinned : undefined, expectedRevision: args.expectedRevision,
    })
    emitCoreEvent({ channel: 'bot:changed', payload: { kind: 'skills', skillId: saved.id, at: Date.now() } })
    return saved
  }
  if (command === 'bot.skill-delete') {
    const rt = await ensureBotRuntime()
    const deleted = rt.skills.delete(String(args.id))
    emitCoreEvent({ channel: 'bot:changed', payload: { kind: 'skills', skillId: deleted.id, at: Date.now() } })
    return deleted
  }
  throw Error('Unknown bot command')
}
