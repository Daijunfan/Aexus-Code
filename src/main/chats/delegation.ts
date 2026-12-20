import fs from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ChatAccess, ChatAccessLevel, ChatCharacter, ChatCharacterSummary, ChatRound } from '../../shared/chats'
import type { PrincipalRef } from '../../shared/management'
import { isAppAdministrator } from '../application-authority'
import { authorize, requestContext } from '../authorization'
import { readStoreReadOnly } from '../store'
import { resolveStagedAttachment } from './attachments'
import { chatRequestKey } from './store'
import type { ChatsRuntime } from './index'

const emptyAccess: ChatAccess = { revision: 0, grants: [] }
type Context = ReturnType<typeof requestContext>
const inFlight = new Map<string, { prompt: string; result: Promise<ReturnType<typeof requestReceipt>> }>()

export function canUseChat(access: ChatAccess | undefined, principal: PrincipalRef, level: ChatAccessLevel) {
  if (isAppAdministrator(principal)) return true
  return principal.kind === 'agent' && access?.grants.some(grant =>
    grant.employeeId === principal.employeeId && (level === 'read' || grant.level === 'send')) === true
}

function denyChat(level: ChatAccessLevel): never {
  throw Object.assign(Error(level === 'send'
    ? 'Chat send authorization required'
    : 'Chat read authorization required'), { code: 'CHATS_ACCESS_REQUIRED', status: 403 })
}

export function assertGrantedChat(rt: ChatsRuntime, id: string, level: ChatAccessLevel = 'read') {
  const { principal } = requestContext()
  if (isAppAdministrator(principal)) return
  const access = rt.store.getAccess(id)
  if (!canUseChat(access ?? undefined, principal, level)) denyChat(level)
}

export function readGrantedChat(rt: ChatsRuntime, id: string, level: ChatAccessLevel = 'read'): ChatCharacter {
  assertGrantedChat(rt, id, level)
  return rt.store.get(id)
}

export function projectChatSummary(c: ChatCharacterSummary) {
  return {
    id: c.id, name: c.name, avatar: c.avatar, providerId: c.providerId, model: c.model,
    roundCount: c.roundCount, lastRoundStatus: c.lastRoundStatus, updatedAt: c.updatedAt,
    accessLevel: canUseChat(c.access, requestContext().principal, 'send') ? 'send' : 'read',
  }
}

export function projectChatRound(round: ChatRound) {
  const replyDocuments = round.replyDocuments?.flatMap(({id, name, attachment}) => attachment ? [{
    id, name, attachment: {
      id: attachment.id, name: attachment.name, mimeType: attachment.mimeType, size: attachment.size, isImage: attachment.isImage,
    },
  }] : [])
  return {
    id: round.id, prompt: round.prompt, assistantText: round.assistantText, status: round.status,
    model: round.model, createdAt: round.createdAt, updatedAt: round.updatedAt,
    ...(round.skills?.length ? { skills: round.skills.map(({ slug, name, icon, accent, description }) => ({ id: slug, slug, name, ...(icon ? { icon } : {}), ...(accent ? { accent } : {}), ...(description ? { description } : {}) })) } : {}),
    attachments: round.attachments.map(({ id, name, mimeType, size, isImage }) => ({ id, name, mimeType, size, isImage })),
    ...(replyDocuments?.length ? { replyDocuments } : {}),
  }
}

export function findChatRound(chat: ChatCharacter, id: string) {
  const round = chat.rounds.find(item => item.id === id)
  if (!round) throw Object.assign(Error('Round not found in this conversation'), { code: 'ROUND_NOT_FOUND', status: 404 })
  return round
}

export async function chatAccess(rt: ChatsRuntime, id: string, grants?: ChatAccess['grants'], expectedRevision?: number) {
  const current = rt.store.get(id).access ?? emptyAccess
  const employees = new Set(readStoreReadOnly().sessions.filter(card => !card.deleting).map(card => card.id))
  if (grants === undefined) {
    return { id, revision: current.revision, grants: current.grants.filter(grant => employees.has(grant.employeeId)) }
  }
  if (!Number.isSafeInteger(expectedRevision)) throw Error('expectedRevision is required when replacing chat grants')
  const selected = new Set<string>()
  for (const grant of grants) {
    if (!employees.has(grant.employeeId)) throw Error('Unknown employee: ' + grant.employeeId)
    if (selected.has(grant.employeeId)) throw Error('Choose one grant per employee')
    selected.add(grant.employeeId)
  }
  return { id, ...await rt.store.setAccess(id, grants, expectedRevision!) }
}

export function searchChat(rt: ChatsRuntime, id: string, query: string, limit = 20, beforeRoundId?: string) {
  const chat = readGrantedChat(rt, id)
  const end = beforeRoundId ? chat.rounds.findIndex(round => round.id === beforeRoundId) : chat.rounds.length
  if (end < 0) throw Object.assign(Error('Unknown round cursor'), { code: 'ROUND_NOT_FOUND', status: 404 })
  const needle = query.trim().toLowerCase()
  const matches = []
  for (let index = end - 1; index >= 0 && matches.length <= limit; index--) {
    const round = chat.rounds[index]
    const inReply = round.assistantText.toLowerCase().indexOf(needle)
    const inPrompt = round.prompt.toLowerCase().indexOf(needle)
    if (inReply < 0 && inPrompt < 0) continue
    const text = inReply >= 0 ? round.assistantText : round.prompt
    const position = inReply >= 0 ? inReply : inPrompt
    matches.push({
      roundId: round.id, status: round.status, createdAt: round.createdAt,
      field: inReply >= 0 ? 'reply' : 'prompt',
      excerpt: text.slice(Math.max(0, position - 70), position + needle.length + 90),
    })
  }
  return { id, matches: matches.slice(0, limit), nextBeforeRoundId: matches.length > limit ? matches[limit - 1].roundId : null }
}

export function readChatAttachment(rt: ChatsRuntime, args: { id: string; roundId: string; attachmentId: string; offset?: number; limit?: number }) {
  const round = findChatRound(readGrantedChat(rt, args.id), args.roundId)
  const attachment = round.attachments.find(item => item.id === args.attachmentId) ??
    round.replyDocuments?.find(item => item.attachment?.id === args.attachmentId)?.attachment
  if (!attachment) throw Object.assign(Error('Attachment not found in this round'), { code: 'NOT_FOUND', status: 404 })
  const offset = args.offset ?? 0
  const limit = args.limit ?? 131072
  let file: number | undefined
  try {
    const resolved = resolveStagedAttachment(attachment.storedName, rt.config.attachmentsDir, { allowAbsolute: false })
    if (resolved.id !== attachment.id) throw Error('Stored attachment identity changed')
    file = fs.openSync(resolved.fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    const stat = fs.fstatSync(file)
    if (!stat.isFile()) throw Error('Attachment is not a regular file')
    if (offset > stat.size) throw Object.assign(Error('Attachment offset is past the last byte'), { code: 'INVALID_OFFSET' })
    const buffer = Buffer.alloc(Math.min(limit, stat.size - offset))
    const bytes = fs.readSync(file, buffer, 0, buffer.length, offset)
    return {
      id: attachment.id, name: attachment.name, mimeType: attachment.mimeType,
      size: stat.size, offset, nextOffset: offset + bytes < stat.size ? offset + bytes : null,
      dataBase64: buffer.subarray(0, bytes).toString('base64'),
    }
  } catch (error) {
    if ((error as { code?: string }).code === 'INVALID_OFFSET') throw error
    throw Object.assign(Error('The saved attachment is unavailable'), { code: 'ATTACHMENT_UNAVAILABLE', status: 404 })
  } finally {
    if (file !== undefined) fs.closeSync(file)
  }
}

function ownedRequest(chat: ChatCharacter, principal: PrincipalRef, clientRequestId: string) {
  return chat.rounds.find(({ request }) => request?.clientRequestId === clientRequestId
    && request.principal.kind === principal.kind
    && (request.principal.kind === 'operator' || principal.kind === 'agent' && request.principal.employeeId === principal.employeeId))
}

function requestReceipt(id: string, round: ChatRound, reply = round.assistantText) {
  return {
    id, roundId: round.id, clientRequestId: round.request!.clientRequestId, status: round.status,
    reply, createdAt: round.createdAt, updatedAt: round.updatedAt,
    ...(round.status === 'error' ? { error: 'The request did not complete. Verify the conversation before submitting a new request.' } : {}),
  }
}

export async function submitChatRequest(rt: ChatsRuntime, id: string, prompt: string, clientRequestId: string, skillIds?: string[]) {
  const caller = requestContext()
  const chat = readGrantedChat(rt, id, 'send')
  const value = prompt.trim()
  const resolvedSkills = skillIds?.length ? rt.skills.resolveRefs(skillIds) : undefined
  const request = { principal: caller.principal, clientRequestId }
  const requestKey = chatRequestKey(request)
  if (chat.retiredRequestKeys?.includes(requestKey)) {
    throw Object.assign(Error('The history for this request was cleared. The request has not been repeated.'), { code: 'REQUEST_RETIRED', status: 409 })
  }
  const existing = ownedRequest(chat, caller.principal, clientRequestId)
  if (existing) {
    if (existing.prompt !== value) throw Error('clientRequestId already used with a different prompt')
    return requestReceipt(id, existing)
  }
  const key = id + ':' + requestKey
  const pending = inFlight.get(key)
  if (pending) {
    if (pending.prompt !== value) throw Error('clientRequestId already used with a different prompt')
    return await pending.result
  }
  const revision = chat.access?.revision ?? 0
  const assertRequestAccess = () => checkRequestAccess(rt, id, revision, caller)
  const result = (async () => {
    const accepted = await rt.engine.sendToCharacters({
      characterIds: [id], prompt: value, async: true,
      ...(resolvedSkills?.length ? { skills: resolvedSkills } : {}),
      request,
      assertRequestAccess,
    })
    return requestReceipt(id, findChatRound(readGrantedChat(rt, id), accepted.roundIds[id]))
  })()
  inFlight.set(key, { prompt: value, result })
  try { return await result } finally { inFlight.delete(key) }
}

function checkRequestAccess(rt: ChatsRuntime, id: string, revision: number, caller: Context) {
  authorize('chats.request', {}, undefined, caller)
  const access = rt.store.getAccess(id)
  if (access === null || (access?.revision ?? 0) !== revision || !canUseChat(access, caller.principal, 'send')) {
    denyChat('send')
  }
}

export function getChatRequest(rt: ChatsRuntime, id: string, clientRequestId: string, cancel = false) {
  const chat = readGrantedChat(rt, id, cancel ? 'send' : 'read')
  const round = ownedRequest(chat, requestContext().principal, clientRequestId)
  if (!round) throw Object.assign(Error('No request with this key for the current caller'), { code: 'NOT_FOUND', status: 404 })
  if (!cancel) {
    if (round.status !== 'streaming') return requestReceipt(id, round)
    const { events } = rt.engine.getFollowSnapshot({ runId: round.request!.runId })
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event.event === 'chunk' && event.roundId === round.id) return requestReceipt(id, round, event.fullText)
    }
    return requestReceipt(id, round)
  }
  const cancelled = round.status === 'streaming' && rt.engine.stopRun({ runId: round.request!.runId, characterId: id }).stoppedRunIds.length
  return { ...requestReceipt(id, round), cancellationRequested: Boolean(cancelled) }
}

export async function waitForChatRequest(rt: ChatsRuntime, id: string, clientRequestId: string, waitSeconds = 0) {
  const caller = requestContext()
  const deadline = Date.now() + waitSeconds * 1000
  for (;;) {
    authorize('chats.request-status', {}, undefined, caller)
    const receipt = getChatRequest(rt, id, clientRequestId)
    const remaining = deadline - Date.now()
    if (receipt.status !== 'streaming' || remaining <= 0) return receipt
    await sleep(Math.min(500, remaining), undefined, { signal: caller.signal })
  }
}
