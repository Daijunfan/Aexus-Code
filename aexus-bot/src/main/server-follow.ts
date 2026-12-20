// Follow-stream socket multiplexers (`session.follow`, `chats.follow`, `bot.follow`)
// and private direct-message send orchestration (`direct.send`) extracted from `server.ts`.
import { randomUUID } from 'node:crypto'
import type { Socket } from 'node:net'
import type { ChannelPost } from '../shared/channels'
import type { ChatsStreamEvent } from '../shared/chats'
import type { RequestContext } from '../shared/management'
import { attachmentPaths } from '../shared/message-attachments'
import type { Request } from '../shared/protocol'
import { renderTranscript } from '../shared/transcript'
import type { Item } from '../shared/types'
import { validateApiArguments } from './api-contract'
import { isAppAdministrator } from './application-authority'
import { authorize, withCaller } from './authorization'
import { botRequest } from './bot-workers'
import { ensureChannelContent, loadChannelMessage, loadChannelPost } from './channel-content'
import { grantEphemeralChannelEntryAccess } from './channel-content-policy'
import { liveChannelPost, projectChannelPost } from './channel-store'
import { getChatsFollowSnapshot } from './chats'
import {
  directDelivery,
  directReply,
  directSendKey,
  dispatchDirectInput,
  prepareDirectInput,
  readDirectStateReadOnly,
} from './direct-messages'
import { employeeId } from './domains/shared-helpers'
import { assertEmployeeReady } from './initialization-state'
import { beginManagementInteraction } from './management-activity'
import { resolveConversationReply } from './messenger'
import {
  isPrivateSendInterruptedError,
  withPrivateSendReceipt,
  type PrivateSendAttempt,
} from './private-send-receipts'
import { protocolJson } from './protocol-lines'
import {
  isSessionQueueing,
  listLive,
  privateSendQueued,
  sessionInfo,
  startSession,
  steerMessage,
} from './sessions'
import { transcriptItemsReadOnly } from './transcripts'

/** Subscribers that asked to follow a session; socket -> sessionId. */
const following = new Map<Socket, string>()
const followerContexts = new Map<Socket, RequestContext>()
const followerActivity = new Map<Socket, () => void>()
const chatsFollowers = new Map<
  Socket,
  { runId?: string; activeRunId?: string; characterId?: string; context: RequestContext }
>()
const botFollowers = new Map<Socket, { botId: string; context: RequestContext }>()

/** Followers that want every engine event, not just the rendered transcript. */
const rawFollowers = new Set<Socket>()

/** The channels that make up a rendered conversation. */
const RENDERED_CHANNELS = new Set([
  'session:message',
  'session:codex',
  'session:agent',
  'session:turn-start',
  'session:turn-end',
  'session:end',
  'session:closed',
  'session:error',
])

export function dropFollowerSocket(sock: Socket): void {
  followerActivity.get(sock)?.()
  followerActivity.delete(sock)
  following.delete(sock)
  followerContexts.delete(sock)
  rawFollowers.delete(sock)
  chatsFollowers.delete(sock)
  botFollowers.delete(sock)
}

export function isFollowCommand(cmd: string): boolean {
  return cmd === 'session.follow' || cmd === 'chats.follow' || cmd === 'bot.follow'
}

/** Deliver an event exclusively to CLI `session.follow`, `chats.follow`, and `bot.follow` socket subscribers. */
export function publishFollowerEvent(channel: string, payload: unknown): void {
  if (channel === 'chats:stream' && chatsFollowers.size > 0) {
    const p = payload as ChatsStreamEvent
    for (const [sock, sub] of chatsFollowers) {
      if (!sock.writable) continue
      try {
        authorize('chats.follow', {}, undefined, sub.context)
      } catch {
        sock.end(protocolJson({ type: 'done', error: 'Access revoked' }) + '\n')
        chatsFollowers.delete(sock)
        continue
      }
      const matchRunId = sub.runId ?? sub.activeRunId
      if (matchRunId && p?.runId !== matchRunId) continue
      if (sub.characterId && p?.characterId && p.characterId !== sub.characterId && p.event !== 'complete') continue
      if (sub.characterId && !sub.runId && p?.event === 'complete') {
        sock.end(protocolJson({ type: 'done' }) + '\n')
        chatsFollowers.delete(sock)
        continue
      }
      sock.write(protocolJson({ type: 'event', channel, payload }) + '\n')
      const finishedRun = p?.event === 'complete' && (!sub.runId || p.runId === sub.runId)
      const finishedChar =
        Boolean(sub.characterId) &&
        !sub.runId &&
        p?.characterId === sub.characterId &&
        (p.event === 'done' || p.event === 'error')
      if (finishedRun || finishedChar) {
        sock.end(protocolJson({ type: 'done' }) + '\n')
        chatsFollowers.delete(sock)
      }
    }
  }
  if (channel === 'bot:stream' && botFollowers.size > 0) {
    const p = payload as { botId?: string; kind?: string }
    for (const [sock, sub] of botFollowers) {
      if (!sock.writable) continue
      try {
        authorize('bot.follow', { id: sub.botId }, undefined, sub.context)
      } catch {
        sock.end(protocolJson({ type: 'done', error: 'Access revoked' }) + '\n')
        botFollowers.delete(sock)
        continue
      }
      if (!p?.botId || p.botId !== sub.botId) continue
      sock.write(protocolJson({ type: 'event', channel, payload }) + '\n')
      if (p?.kind === 'done' || p?.kind === 'error') {
        sock.end(protocolJson({ type: 'done' }) + '\n')
        botFollowers.delete(sock)
      }
    }
  }
  if (!following.size) return
  for (const [sock, sessionId] of following) {
    if (!sock.writable) continue
    const p = payload as { sessionId?: string }
    if (p?.sessionId && p.sessionId !== sessionId) continue
    const context = followerContexts.get(sock)!
    try {
      authorize('session.follow', {}, employeeId(sessionId), context)
      assertEmployeeReady(employeeId(sessionId))
    } catch {
      sock.end(protocolJson({ type: 'done', error: 'Access revoked' }) + '\n')
      following.delete(sock)
      followerContexts.delete(sock)
      continue
    }
    if (!p?.sessionId && context.principal.kind === 'agent') continue
    if (!rawFollowers.has(sock) && !RENDERED_CHANNELS.has(channel)) continue
    sock.write(protocolJson({ type: 'event', channel, payload }) + '\n')
    if (['session:turn-end', 'session:end', 'session:error', 'session:closed'].includes(channel)) {
      sock.end(protocolJson({ type: 'done' }) + '\n')
      following.delete(sock)
      followerContexts.delete(sock)
      rawFollowers.delete(sock)
    }
  }
}

function endFollowError(sock: Socket, error: unknown): void {
  const errObj = error as { message?: string; code?: string }
  sock.end(
    protocolJson({
      ok: false,
      error: errObj?.message ?? String(error),
      ...(errObj?.code ? { code: errObj.code } : {}),
    }) + '\n',
  )
}

export async function handleFollowSocketCommand(
  sock: Socket,
  req: Request,
  caller: RequestContext,
): Promise<void> {
  if (req.cmd === 'session.follow') {
    let sessionId = String((req.args ?? {}).id ?? (req.args ?? {}).employee)
    const card = employeeId(sessionId)
    const found = listLive().find((item) => sessionInfo(item.id)?.cardId === card)
    if (found) sessionId = found.id
    try {
      authorize('session.follow', req.args, card, caller)
      assertEmployeeReady(card)
    } catch (error) {
      endFollowError(sock, error)
      return
    }
    const info = sessionInfo(sessionId)
    if (info?.busy) {
      followerActivity.get(sock)?.()
      followerActivity.set(sock, beginManagementInteraction(req.cmd, card, caller))
    }
    if (!info) {
      if (card) {
        const items = transcriptItemsReadOnly(card) as Item[]
        sock.write(protocolJson({ ok: true, data: { following: card, transcript: items, text: renderTranscript(items) } }) + '\n')
        sock.end(protocolJson({ type: 'done' }) + '\n')
      } else {
        sock.end(protocolJson({ ok: false, error: `unknown session ${sessionId}` }) + '\n')
      }
      return
    }
    following.set(sock, sessionId)
    followerContexts.set(sock, caller)
    if ((req.args ?? {}).raw) rawFollowers.add(sock)
    const liveItems = transcriptItemsReadOnly(sessionId) as Item[]
    sock.write(
      JSON.stringify({
        ok: true,
        data: { following: sessionId, transcript: liveItems, text: renderTranscript(liveItems) },
      }) + '\n',
    )
    if (!info.busy) sock.end(protocolJson({ type: 'done' }) + '\n')
    return
  }

  if (req.cmd === 'chats.follow') {
    const followArgs = { ...(req.args ?? {}) } as Record<string, any>
    try {
      authorize('chats.follow', followArgs, undefined, caller)
      validateApiArguments('chats.follow', followArgs)
    } catch (error) {
      endFollowError(sock, error)
      return
    }
    try {
      const snapshot = await getChatsFollowSnapshot({
        runId: typeof followArgs.runId === 'string' ? followArgs.runId : undefined,
        characterId: typeof followArgs.characterId === 'string' ? followArgs.characterId : undefined,
      })
      if (!sock.writable) return
      sock.write(protocolJson({ ok: true, data: snapshot }) + '\n')
      if (!snapshot.active) {
        sock.end(protocolJson({ type: 'done' }) + '\n')
        return
      }
      const explicitRunId = typeof followArgs.runId === 'string' ? followArgs.runId : undefined
      chatsFollowers.set(sock, {
        runId: explicitRunId,
        activeRunId: snapshot.following.runId,
        characterId: typeof followArgs.characterId === 'string' ? followArgs.characterId : undefined,
        context: caller,
      })
    } catch (error) {
      endFollowError(sock, error)
    }
    return
  }

  if (req.cmd === 'bot.follow') {
    const followArgs = { ...(req.args ?? {}) } as Record<string, any>
    try {
      authorize('bot.follow', followArgs, undefined, caller)
      validateApiArguments('bot.follow', followArgs)
    } catch (error) {
      endFollowError(sock, error)
      return
    }
    try {
      const snapshot = await withCaller(caller, () => botRequest('bot.follow', followArgs))
      if (!sock.writable) return
      const botId = String(snapshot?.botId ?? followArgs.id)
      sock.write(protocolJson({ ok: true, data: { ...snapshot, botId, active: true, status: 'following' } }) + '\n')
      botFollowers.set(sock, { botId, context: caller })
    } catch (error) {
      endFollowError(sock, error)
    }
  }
}

export function grantChannelReplySnapshot(
  replyConversation: string | undefined,
  replyTo: string | undefined,
  grantees: string[],
): void {
  if (!replyConversation?.startsWith('channel:') || !replyTo || !grantees.length) return
  const channelId = replyConversation.slice(8)
  let snapshot: ChannelPost | undefined
  if (replyTo.startsWith('np_')) {
    try {
      snapshot = projectChannelPost(liveChannelPost(replyTo))
    } catch {
      /* Post may be a channel discussion message or unavailable; still grant ID scope. */
    }
  }
  grantEphemeralChannelEntryAccess({ channelId, entryId: replyTo, grantees, snapshot })
}

export type AuthorizedRequestHandler = (
  req: Request,
  args: Record<string, any>,
  target: string | undefined,
  caller: RequestContext,
  privateSend?: PrivateSendAttempt,
) => Promise<any>

export async function handleDirectSend(
  a: Record<string, any>,
  target: string | undefined,
  caller: RequestContext,
  dispatchAuthorized: AuthorizedRequestHandler,
): Promise<any> {
  for (const key of Object.keys(a)) {
    if (
      ![
        'employee',
        'text',
        'images',
        'files',
        'layout',
        'mode',
        'clientMessageId',
        'replyTo',
        'replyQuote',
        'replyConversation',
        'replyTextOnly',
        'viewId',
      ].includes(key)
    ) {
      throw Error('Unknown direct.send field: ' + key)
    }
  }
  if (!isAppAdministrator()) throw Error('Only the user or Secretary may send private user input')
  if (!target) throw Error('Unknown employee conversation')
  if (caller.principal.kind === 'agent' && caller.principal.employeeId === target) {
    throw Error('Use direct.post to reply to the user; direct.send dispatches work to another employee')
  }
  const mode = a.mode ?? 'enqueue'
  if (!['send', 'enqueue', 'steer'].includes(mode)) throw Error('Unknown private delivery mode')
  if (mode === 'steer' && (attachmentPaths(a.images).length || attachmentPaths(a.files).length)) {
    throw Error('Queue attachments instead of steering them')
  }
  const args: Record<string, any> = {
    ...a,
    sourceView: 'messages',
    clientMessageId: a.clientMessageId ?? randomUUID(),
  }
  if (a.replyTo && typeof a.replyConversation === 'string' && a.replyConversation.startsWith('channel:')) {
    await ensureChannelContent()
    if (String(a.replyTo).startsWith('np_')) await loadChannelPost(a.replyTo)
    else if (String(a.replyTo).startsWith('cm_')) await loadChannelMessage(a.replyConversation.slice(8), a.replyTo)
  }
  const reply = a.replyTo
    ? a.replyConversation && a.replyConversation !== 'employee:' + target
      ? resolveConversationReply(a.replyConversation, a.replyTo, a.replyQuote, a.replyTextOnly)
      : directReply(target, a.replyTo, a.replyQuote)
    : undefined
  if (reply?.conversation?.startsWith('channel:')) {
    grantChannelReplySnapshot(reply.conversation, reply.id, [target])
  }
  const entry = await prepareDirectInput(target, {
    ...args,
    resolvedReply: reply,
    initialDeliveryState: mode === 'enqueue' && isSessionQueueing(target) ? 'queued' : 'preparing',
  })
  const readLiveDeliveryState = () =>
    readDirectStateReadOnly(target).entries.find((item) => item.id === entry.id)?.delivery?.state
  let ledgerState = readLiveDeliveryState() ?? entry.delivery?.state
  let trackedQueueId: string | undefined
  const work = async (attempt: PrivateSendAttempt) => {
    const decorated: PrivateSendAttempt = {
      directMessageId: entry.id,
      get queueId() {
        return attempt.queueId
      },
      get phase() {
        return attempt.phase
      },
      queued: (id) => {
        trackedQueueId = id
        try {
          attempt.queued(id)
        } finally {
          if (attempt.phase === 'queued') {
            ledgerState = 'queued'
            directDelivery(target, entry.id, 'queued')
          }
        }
      },
      dispatching: (id) => {
        attempt.dispatching(id)
        dispatchDirectInput(target, entry.id, id)
      },
      accepted: (id) => {
        try {
          attempt.accepted(id)
        } finally {
          if (attempt.phase === 'accepted') {
            ledgerState = 'accepted'
            directDelivery(target, entry.id, 'accepted')
          }
        }
      },
      failed: (error) => {
        try {
          attempt.failed(error)
        } finally {
          const liveNow = readLiveDeliveryState() ?? ledgerState
          if (attempt.phase !== 'accepted' && liveNow !== 'accepted') {
            const nextState =
              attempt.phase === 'interrupted' || attempt.queueId || trackedQueueId ? 'interrupted' : 'failed'
            ledgerState = nextState
            directDelivery(target, entry.id, nextState, String((error as Error)?.message ?? error))
          }
        }
      },
      interrupted: (reason) => {
        try {
          attempt.interrupted(reason)
        } finally {
          const liveNow = readLiveDeliveryState() ?? ledgerState
          if (attempt.phase === 'interrupted' && liveNow !== 'accepted') {
            ledgerState = 'interrupted'
            directDelivery(target, entry.id, 'interrupted', reason)
          }
        }
      },
    }
    return dispatchAuthorized(
      { cmd: mode === 'enqueue' ? 'session.enqueue' : 'session.send' },
      {
        ...args,
        id: undefined,
        employee: target,
        ...(reply ? { crossReply: reply } : {}),
        replyConversation: undefined,
      },
      target,
      caller,
      decorated,
    )
  }
  if (mode === 'steer') {
    if ((readLiveDeliveryState() ?? ledgerState) === 'accepted') {
      return { sent: true, directMessageId: entry.id }
    }
    try {
      if (a.images?.length || a.files?.length || entry.attachments?.length) {
        throw Error('Queue attachments instead of steering them')
      }
      const opened = await startSession({ cardId: target })
      const sent = await steerMessage(opened.sessionId, String(a.text ?? ''), 'messages', entry.id)
      ledgerState = 'accepted'
      directDelivery(target, entry.id, 'accepted')
      return { sent, directMessageId: entry.id }
    } catch (error) {
      const liveNow = readLiveDeliveryState() ?? ledgerState
      if (liveNow !== 'accepted' && liveNow !== 'interrupted') {
        ledgerState = 'failed'
        directDelivery(target, entry.id, 'failed', String((error as Error)?.message ?? error))
      }
      throw error
    }
  }
  try {
    const receipt = await withPrivateSendReceipt(
      target,
      { ...args, clientMessageId: directSendKey(args.clientMessageId) },
      work,
      privateSendQueued,
      true,
    )
    ledgerState = receipt.status
    directDelivery(target, entry.id, receipt.status)
    return { ...receipt, clientMessageId: args.clientMessageId, directMessageId: entry.id }
  } catch (error) {
    const errMsg = String((error as Error)?.message ?? error)
    const currentState = readLiveDeliveryState() ?? ledgerState
    if (currentState !== 'accepted' && currentState !== 'interrupted') {
      if (isPrivateSendInterruptedError(error)) {
        ledgerState = 'interrupted'
        directDelivery(target, entry.id, 'interrupted', errMsg)
      } else if (trackedQueueId) {
        if (!privateSendQueued(target, trackedQueueId)) {
          ledgerState = 'interrupted'
          directDelivery(target, entry.id, 'interrupted', errMsg)
        }
      } else {
        ledgerState = 'failed'
        directDelivery(target, entry.id, 'failed', errMsg)
      }
    }
    throw error
  }
}
