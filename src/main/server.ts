// Core Unix-socket / IPC / Web request facade & security pipeline.
// All business command handlers live in modular domain routers under `src/main/domains/`.
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { VIEW_MUTATIONS } from '../shared/app-views'
import { CONVERSATION_CONTROL_APIS } from '../shared/conversation-control-schema'
import type { RequestContext } from '../shared/management'
import { MESSAGE_COLLABORATION_APIS } from '../shared/message-collaboration'
import { messageSourceView } from '../shared/message-source'
import { MESSAGE_STICKER_APIS } from '../shared/message-stickers'
import { SOCKET_PATH, type Request, type Response } from '../shared/protocol'
import type { StoredSession } from '../shared/types'
import type { ViewState } from '../shared/view'
import { WORKER_CONTROL_APIS } from '../shared/worker-controls'
import { authenticate, initializeAccessChannel } from './agent-access'
import { validateApiArguments } from './api-contract'
import { isAppAdministrator } from './application-authority'
import { authorize, callerEmployee, canReadEmployee, delegationFor, isGlobal, publicEmployee, requestContext, visibleEmployees, withCaller } from './authorization'
import { botDirectRequest, botDirectTarget, botRequest } from './bot-workers'
import { beforeChannelRequest, flushChannelContent, loadChannelMessage, loadChannelPost, saveChannelContent } from './channel-content'
import { channelOperation } from './channels'
import { getChatGroup, readChatMessages } from './chat-groups'
import { assertQuestionGate, questionRequest } from './chat-questions'
import { chatRequest } from './commands/chat'
import { engineRequest } from './commands/engine'
import { listConversationFiles, restoreConversationFiles, sharedPdf, trashConversationFiles } from './conversation-files'
import { conversationControlRequest } from './conversation-notices'
import { conversationWorkspaceRequest } from './conversation-workspaces'
import { emitCoreEvent, onCoreEvent } from './core-events'
import { setRequestDispatcher } from './core/dispatch/port'
import { dispatchRegistered } from './core/dispatch/registry'
import { acknowledgeDirect, directClear, directFiles, directHistory, directSearch, directSendKey, directStorage, postDirectMessage } from './direct-messages'
import { registerAllDomains } from './domains'
import { employeeId, fileEndpoint } from './domains/shared-helpers'
import { requireGroupExport } from './group-history'
import { assertInitializationRequest } from './initialization-state'
import { beginManagementInteraction } from './management-activity'
import { messageCollaborationRequest } from './message-collaboration'
import { stickerRequest } from './message-stickers'
import { resolveConversationReply } from './messenger'
import { workerControlRequest } from './native-workers'
import { getView, setView } from './presentation'
import { lookupPrivateSendReceipt, withPrivateSendReceipt, type PrivateSendAttempt } from './private-send-receipts'
import { protocolJson, protocolLines } from './protocol-lines'
import { monitorRequest } from './script-monitors'
import { dropFollowerSocket, grantChannelReplySnapshot, handleDirectSend, handleFollowSocketCommand, isFollowCommand, publishFollowerEvent } from './server-follow'
import { listLive, privateSendQueued, sessionInfo, startSession } from './sessions'
import { listTerminals } from './terminals'
import { resolveMessageReply } from './transcripts'

export { publishFollowerEvent }

registerAllDomains()

let beforeViewChange: (nextKind?: ViewState['kind']) => Promise<void> = async () => {}
export function setViewGuard(guard: typeof beforeViewChange) { beforeViewChange = guard }

let server: Server | null = null
let ownsSocket = false
let askRenderer: (op: string, args?: Record<string, unknown>) => Promise<unknown> = async () => { throw new Error('no window is open') }
export function setUiHandler(handler: typeof askRenderer): void { askRenderer = handler }

/** Every connected client, so events can be fanned out. */
const clients = new Set<Socket>()

let desktopEvent: (channel: string, payload: unknown) => void = () => {}
export function setDesktopEvent(handler: typeof desktopEvent) { desktopEvent = handler }
onCoreEvent((event) => {
  if (!event.clientId || event.clientId === 'desktop') desktopEvent(event.channel, event.payload)
  if (event.channel === 'bot:stream') publishFollowerEvent('bot:stream', event.payload)
})

/** Emit a coalesced UI/Core event without re-sending to raw CLI `session.follow` sockets. */
export function publishCoreOnlyEvent(channel: string, payload: unknown, clientId?: string): void {
  emitCoreEvent({ channel, payload, clientId })
}

/** Fan an event out to Core/GUI listeners and CLI clients. Wired from main's broadcast. */
export function publishEvent(channel: string, payload: unknown, clientId?: string): void {
  emitCoreEvent({ channel, payload, clientId })
  if (clientId && clientId !== 'desktop') return
  publishFollowerEvent(channel, payload)
}

/** Strips internal `delegation.credentialHash` & `delegation.globalGrantId` before `currentTask` leaves Core (`R2-SEC-03`). */
export function sanitizePublicCurrentTask<T>(task: T): T {
  if (!task || typeof task !== 'object') return task
  const raw = task as Record<string, any>
  const delegation = raw.delegation
  if (!delegation || typeof delegation !== 'object') return task
  const { credentialHash: _credentialHash, globalGrantId: _globalGrantId, ...safeDelegation } = delegation
  return { ...raw, delegation: safeDelegation } as T
}

function sanitizeSessionResultTasks(cmd: string, result: any): any {
  if (!cmd.startsWith('session.') || !result) return result
  if (Array.isArray(result)) {
    let changed = false
    const next = result.map((item) => {
      if (item && typeof item === 'object' && 'currentTask' in item && item.currentTask) {
        const clean = sanitizePublicCurrentTask(item.currentTask)
        if (clean !== item.currentTask) { changed = true; return { ...item, currentTask: clean } }
      }
      return item
    })
    return changed ? next : result
  }
  if (typeof result === 'object' && 'currentTask' in result && result.currentTask) {
    const clean = sanitizePublicCurrentTask(result.currentTask)
    return clean !== result.currentTask ? { ...result, currentTask: clean } : result
  }
  return result
}

const navigationRequests = new Map<string, Promise<unknown>>()
export async function handleRequest(req: Request, context?: RequestContext & { signal?: AbortSignal }): Promise<any> {
  if (context) return withCaller(context, () => handleRequest(req))
  if (!VIEW_MUTATIONS.has(req.cmd)) return handleCurrentRequest(req)
  const caller = requestContext()
  const key = caller.clientId ?? 'desktop'
  const previous = navigationRequests.get(key) ?? Promise.resolve()
  const result = previous.catch(() => {}).then(() => {
    if (caller.signal?.aborted) throw Error('Request cancelled before navigation')
    return withCaller(caller, () => handleCurrentRequest(req))
  })
  navigationRequests.set(key, result)
  try { return await result } finally { if (navigationRequests.get(key) === result) navigationRequests.delete(key) }
}
setRequestDispatcher(handleRequest)

const VALIDATED_PREFIXES = ['worker.', 'question.', 'capture.', 'visual.', 'notion.', 'storage.', 'team.', 'governance.', 'chats.'] as const
const VALIDATED_EXACT = new Set(['workspace.health', 'channel.archive-media', 'bot.follow'])

async function handleCurrentRequest(req: Request): Promise<any> {
  const caller = requestContext()
  const a = { ...(req.args ?? {}) } as Record<string, any>
  for (const field of ['crossReply', 'chat', 'createdBy', 'requestedBy', 'approvedBy', 'delegation', 'access', 'managerTeam', 'globalManagerIds', 'globalGrants', 'deleting', 'initialization', 'lastReply']) {
    if (field in a || (a.patch && field in a.patch) || (a.spec && field in a.spec)) throw Error('Internal field cannot be supplied: ' + field)
  }
  if ((a.patch && 'managementRole' in a.patch) || (a.managementRole !== undefined && req.cmd !== 'card.create')) throw Error('Use card.management-role to assign roles')
  if (['direct.files', 'direct.search', 'direct.storage'].includes(req.cmd) && a.employee === undefined && caller.principal.kind === 'agent') {
    a.employee = callerEmployee(caller.principal)!.id
  }
  // Conversation members are not employee-control targets.
  let target = CONVERSATION_CONTROL_APIS.has(req.cmd) || MESSAGE_COLLABORATION_APIS.has(req.cmd) ? undefined : employeeId(a.employee ?? a.cardId ?? a.id)
  if (['card.', 'session.', 'config.'].some((prefix) => req.cmd.startsWith(prefix)) && new Set([a.employee, a.cardId, a.id].filter((v) => v !== undefined).map(employeeId).filter(Boolean)).size > 1) {
    throw Error('Forbidden: conflicting employee identifiers')
  }
  if (req.cmd.startsWith('card.')) target = req.cmd === 'card.migrate-status' ? undefined : employeeId(req.cmd === 'card.rename' ? a.cardId : a.id)
  if (req.cmd.startsWith('config.') || req.cmd.startsWith('commands.') || req.cmd.startsWith('approval.') || ['engine.inspect', 'engine.skill'].includes(req.cmd)) target = employeeId(a.id)
  if (req.cmd.startsWith('worker.') || req.cmd.startsWith('chats.') || req.cmd.startsWith('bot.')) target = undefined
  if (req.cmd.startsWith('terminal.') && a.id) {
    const terminal = listTerminals().find((t) => t.id === a.id)
    if (terminal?.worker) throw Error('Native Worker terminals require worker.* ownership checks')
    target = terminal?.employee
  }
  if (['view.tools', 'view.details'].includes(req.cmd)) target = getView().employee
  if (req.cmd === 'session.open') target = employeeId(a.cardId ?? a.employee ?? a.id)
  if (req.cmd === 'card.remove') {
    const single = 'id', many = 'ids'
    if (a[many] !== undefined && a[single] !== undefined) throw Error(`Provide ${single} or ${many}, not both`)
    const values = a[many] ?? [a[single]]
    if (!Array.isArray(values) || !values.length || values.some((v) => typeof v !== 'string' || !v.trim())) throw Error('Choose at least one valid deletion target')
    a[many] = [...new Set(values)]
    if (a.deleteWorkspace !== undefined && typeof a.deleteWorkspace !== 'boolean') throw Error('deleteWorkspace must be boolean')
    for (const value of a[many]) authorize(req.cmd, { ...a, [single]: value }, value, caller)
    if (a.deleteWorkspace && !isGlobal(caller.principal)) throw Error('删除工作文件夹需要用户或全局管理授权；管理关系只允许移除员工')
  } else {
    authorize(req.cmd, a, target, caller)
  }
  assertInitializationRequest(req.cmd, target)
  if (VALIDATED_EXACT.has(req.cmd) || VALIDATED_PREFIXES.some((prefix) => req.cmd.startsWith(prefix))) validateApiArguments(req.cmd, a)
  assertQuestionGate(req.cmd, caller)

  if (req.cmd.startsWith('question.')) return questionRequest(req.cmd.slice(9), a)
  if (req.cmd.startsWith('monitor.')) return monitorRequest(req.cmd, a)
  if (req.cmd.startsWith('bot.')) return botRequest(req.cmd, a)
  if (botDirectTarget(req.cmd, a)) {
    if (req.cmd === 'direct.send' && a.replyTo && a.replyConversation !== undefined) {
      if (['employee:' + a.employee, 'group:' + a.employee].includes(a.replyConversation)) { delete a.replyConversation; delete a.replyTextOnly }
      else a.crossReply = resolveConversationReply(a.replyConversation, a.replyTo, a.replyQuote, a.replyTextOnly)
    }
    return botDirectRequest(req.cmd, a)
  }
  if (req.cmd === 'direct.send') return handleDirectSend(a, target, caller, handleAuthorizedRequest)
  if (['session.send', 'session.enqueue', 'session.steer'].includes(req.cmd)) a.sourceView = messageSourceView(a.sourceView)
  if ((req.cmd === 'session.send' || req.cmd === 'session.enqueue') && a.clientMessageId !== undefined) {
    if (!target) throw Error('Unknown employee conversation')
    return withPrivateSendReceipt(target, a, (attempt) => handleAuthorizedRequest(req, a, target, caller, attempt), privateSendQueued)
  }
  return handleAuthorizedRequest(req, a, target, caller)
}

async function handleAuthorizedRequest(req: Request, a: Record<string, any>, target: string | undefined, caller: RequestContext, privateSend?: PrivateSendAttempt) {
  if (req.cmd === 'direct.send-status') {
    if (!isAppAdministrator()) throw Error('Only the user or Secretary may inspect native private input')
    if (typeof a.employee !== 'string' || typeof a.clientMessageId !== 'string') throw Error('Provide employee and clientMessageId')
    return lookupPrivateSendReceipt(a.employee, directSendKey(a.clientMessageId), privateSendQueued)
  }
  if (req.cmd === 'direct.post') return postDirectMessage(a)
  if (req.cmd === 'direct.history') return directHistory(a as any)
  if (req.cmd === 'direct.acknowledge') return acknowledgeDirect(a as any)
  if (req.cmd === 'direct.files') return directFiles(a)
  if (req.cmd === 'direct.search') return directSearch(a)
  if (req.cmd === 'direct.storage') return directStorage(a)
  if (req.cmd === 'direct.clear') return directClear(a)

  if (['session.send', 'session.enqueue', 'chat.send', 'chat.post'].includes(req.cmd) && a.replyConversation !== undefined) {
    const destination = req.cmd.startsWith('session.') ? 'employee:' + target : 'group:' + a.id
    if (a.replyConversation !== destination) {
      if (!isAppAdministrator(caller.principal)) throw Error('Only the user or Secretary may quote another conversation')
      if (a.replyConversation.startsWith('channel:')) {
        if (String(a.replyTo).startsWith('np_')) await loadChannelPost(a.replyTo)
        else if (String(a.replyTo).startsWith('cm_')) await loadChannelMessage(a.replyConversation.slice(8), a.replyTo)
      }
      const previous = req.cmd.startsWith('chat.') && typeof a.clientMessageId === 'string'
        ? readChatMessages(a.id).find((m) => m.author.kind === 'operator' && m.clientMessageId === a.clientMessageId)
        : undefined
      const savedReply = previous?.reply
      a.crossReply = savedReply && savedReply.conversation === a.replyConversation && savedReply.id === a.replyTo
        ? savedReply
        : resolveConversationReply(a.replyConversation, a.replyTo, a.replyQuote, a.replyTextOnly)
      if (a.crossReply?.conversation?.startsWith('channel:')) {
        const grantees = req.cmd.startsWith('session.') ? (target ? [target] : []) : (getChatGroup(a.id).memberIds ?? [])
        grantChannelReplySnapshot(a.crossReply.conversation, a.crossReply.id, grantees)
      }
    } else {
      delete a.replyConversation
      delete a.replyTextOnly
    }
  }
  if ((req.cmd === 'session.send' || req.cmd === 'session.enqueue') && (a.replyTo !== undefined || a.replyQuote !== undefined)) {
    if (!target) throw Error('Unknown reply conversation')
    if (!a.crossReply) resolveMessageReply(target, a.replyTo, a.replyQuote)
    if (typeof a.text === 'string' && a.text.startsWith('/')) throw Error('Replies require a regular message, not a slash command')
  }
  const finishInteraction = beginManagementInteraction(req.cmd, target, caller)
  try {
    if (a.employee && req.cmd.startsWith('session.')) {
      if (req.cmd === 'session.open') a.cardId = a.employee
      const live = listLive().find((item) => sessionInfo(item.id)?.cardId === a.employee)
      a.id = live?.id ?? a.employee
      if (['session.send', 'session.enqueue', 'session.steer', 'session.open'].includes(req.cmd) && !live) {
        const opened = await startSession({ cardId: a.employee, delegation: delegationFor(a.employee, caller) })
        authorize(req.cmd, a, target, caller)
        a.id = opened.sessionId
      }
    }
    if (req.cmd === 'session.send' || req.cmd === 'session.enqueue') a.delegation = delegationFor(target ?? employeeId(a.id)!, caller)
    let result = await dispatchRequest({ ...req, args: a }, privateSend)
    result = sanitizeSessionResultTasks(req.cmd, result)
    if (result?.sessions) { const { employeeCreations: _ec, ...value } = result; result = value }
    if (caller.principal.kind === 'operator') return result
    if (req.cmd === 'session.search') {
      const filtered = result.filter((card: StoredSession) => canReadEmployee(caller.principal, card.id))
      return isAppAdministrator(caller.principal) ? filtered : filtered.map(publicEmployee)
    }
    if (isAppAdministrator(caller.principal)) {
      if (req.cmd === 'session.list') {
        const ids = new Set(visibleEmployees(caller.principal).map((card) => card.id))
        if (a.live) return result.filter((item: any) => ids.has(item.cardId))
        const { access: _access, ...clean } = result ?? {}
        return { ...clean, sessions: (result?.sessions ?? []).filter((item: StoredSession) => ids.has(item.id)) }
      }
      if (result?.sessions) {
        const { access: _access, ...clean } = result
        return { ...clean, sessions: result.sessions.filter((card: StoredSession) => canReadEmployee(caller.principal, card.id)) }
      }
      return result
    }
    if (req.cmd === 'session.list') {
      const cards = visibleEmployees(caller.principal)
      if (!a.live) {
        const statusById = new Map<string, { workspaceExists?: boolean; workspaceError?: string }>(
          Array.isArray(result?.sessions)
            ? result.sessions.map((item: any) => [
                item.id,
                {
                  ...(item.workspaceExists !== undefined ? { workspaceExists: item.workspaceExists } : {}),
                  ...(item.workspaceError !== undefined ? { workspaceError: item.workspaceError } : {}),
                },
              ])
            : [],
        )
        return { sessions: cards.map((card) => ({ ...publicEmployee(card), ...statusById.get(card.id) })) }
      }
      const ids = new Set(cards.map((card) => card.id))
      return result
        .filter((item: any) => ids.has(item.cardId))
        .map((item: any) => ({
          id: item.id,
          cardId: item.cardId,
          title: item.title,
          busy: item.busy,
          currentTask: sanitizePublicCurrentTask(item.currentTask),
          initialization: item.initialization,
        }))
    }
    if (result?.sessions) return { sessions: visibleEmployees(caller.principal).map(publicEmployee) }
    return result
  } finally {
    finishInteraction()
  }
}

async function dispatchRequest(req: Request, privateSend?: PrivateSendAttempt): Promise<any> {
  const a = (req.args ?? {}) as Record<string, any>
  if (WORKER_CONTROL_APIS.has(req.cmd) && req.cmd !== 'worker.upload-begin') return workerControlRequest(req.cmd, a)
  if (MESSAGE_STICKER_APIS.has(req.cmd)) return stickerRequest(req.cmd, a)
  if (['transfer.download-info', 'transfer.download-save', 'transfer.download-chunk', 'transfer.start'].includes(req.cmd)) {
    const ref = a.from
    if (ref?.group) requireGroupExport('group:' + ref.group)
    else if (ref?.conversation) requireGroupExport(ref.conversation)
  }
  if (MESSAGE_COLLABORATION_APIS.has(req.cmd)) {
    if (typeof a.conversation === 'string' && a.conversation.startsWith('channel:')) {
      const entry = String(a.id ?? a.entryId)
      if (entry.startsWith('np_')) await loadChannelPost(entry)
      else if (entry.startsWith('cm_')) await loadChannelMessage(a.conversation.slice(8), entry)
    }
    return messageCollaborationRequest(req.cmd, a, fileEndpoint)
  }
  if (req.cmd.startsWith('channel.') && ['channel.image', 'channel.export', 'channel.download'].includes(req.cmd)) await beforeChannelRequest(req.cmd, a)
  if (req.cmd.startsWith('channel.') && !['channel.settings', 'channel.image', 'channel.export', 'channel.download', 'channel.archive-media'].includes(req.cmd)) {
    const result = await channelOperation(req.cmd, a)
    if (['channel.save', 'channel.delete'].includes(req.cmd)) await saveChannelContent(String(a.id))
    if (['channel.publish', 'channel.media-put', 'channel.source-avatar-put', 'channel.message-send', 'channel.message-post'].includes(req.cmd)) await flushChannelContent()
    return result
  }
  if (CONVERSATION_CONTROL_APIS.has(req.cmd)) return conversationControlRequest(req.cmd, a)
  if (req.cmd === 'conversation.files') return listConversationFiles(a)
  if (req.cmd === 'conversation.file-open') {
    const { document, returnTo } = await sharedPdf(a, (id) => handleRequest({ cmd: 'assets.preview', args: { id } }))
    await beforeViewChange('settings')
    authorize(req.cmd, a)
    setView({ kind: 'settings', settings: 'library', librarySection: 'files', libraryDocument: document, returnTo })
    return { document }
  }
  if (req.cmd === 'conversation.file-trash') return trashConversationFiles(a)
  if (req.cmd === 'conversation.file-restore') return restoreConversationFiles(a)
  if (req.cmd.startsWith('conversation.')) return conversationWorkspaceRequest(req.cmd, a, fileEndpoint)
  if (req.cmd.startsWith('engine.')) return engineRequest(req.cmd, a)
  if (req.cmd.startsWith('chat.')) return chatRequest(req.cmd, a)

  return dispatchRegistered({
    cmd: req.cmd,
    args: a,
    privateSend,
    s: (v: unknown) => String(v),
    handleRequest,
    askRenderer,
    beforeViewChange,
    publishEvent,
  })
}

export function startServer(onListening: () => void = () => {}): void {
  initializeAccessChannel()
  if (process.platform !== 'win32') mkdirSync(dirname(SOCKET_PATH), { recursive: true })

  server = createServer((sock) => {
    const cancellation = new AbortController()
    clients.add(sock)
    const drop = () => {
      cancellation.abort()
      clients.delete(sock)
      dropFollowerSocket(sock)
    }
    sock.on('close', drop)
    sock.on('error', drop)

    const rl = protocolLines(sock)
    rl.on('error', drop)
    rl.on('line', async (line) => {
      let req: Request
      try { req = JSON.parse(line) } catch { sock.write(protocolJson({ ok: false, error: 'malformed request' }) + '\n'); return }

      let caller: RequestContext
      try {
        caller = authenticate(req.auth)
      } catch (error) {
        sock.end(protocolJson({ ok: false, error: (error as Error).message, ...((error as { code?: string }).code ? { code: (error as { code: string }).code } : {}) }) + '\n')
        return
      }
      if (isFollowCommand(req.cmd)) {
        await handleFollowSocketCommand(sock, req, caller)
        return
      }

      let res: Response
      try {
        res = { ok: true, data: await handleRequest(req, { ...caller, signal: cancellation.signal }) }
      } catch (err) {
        res = { ok: false, error: err instanceof Error ? err.message : String(err), ...((err as { code?: string })?.code ? { code: (err as { code: string }).code } : {}) }
      }
      if (sock.writable) sock.write(protocolJson(res) + '\n')
    })
  })

  const listen = () => server!.listen(SOCKET_PATH, () => { if (process.platform !== 'win32') chmodSync(SOCKET_PATH, 0o600); ownsSocket = true; onListening() })
  server.on('error', (err) => { console.error('[socket]', err.message); process.exitCode = 1 })
  if (process.platform === 'win32' || !existsSync(SOCKET_PATH)) { listen(); return }
  const probe = connect(SOCKET_PATH)
  probe.once('connect', () => {
    probe.destroy()
    console.error(`Aexus Bot is already running at ${SOCKET_PATH}`)
    process.exit(1)
  })
  probe.once('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'ECONNREFUSED' && err.code !== 'ENOENT') {
      console.error(err.message)
      process.exit(1)
    }
    if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH)
    listen()
  })
}

export function stopServer(): void {
  try {
    server?.close()
    for (const client of clients) client.destroy()
    if (process.platform !== 'win32' && ownsSocket && existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH)
  } catch {
    // shutting down anyway
  }
  server = null
  ownsSocket = false
}
