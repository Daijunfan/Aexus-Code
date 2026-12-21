import { engineState } from './state'
import { openCodexDiscussion, type CodexDiscussionHandle } from './codex-discussion'
import type { EngineStart, EngineDriver, EngineHost } from './contract'
import type { Live } from '../sessions'
import { sandboxFor, codexEffort } from './session-support'
import { readStoreReadOnly, patchSession } from '../store'
import { employeeInstructions } from '../plugins/documents'
import { codexModels, allCodexModels, runCodexTurn } from '../codex'
import { withCodexSessionApi } from '../native-sessions'
import {
  nativeCodexRequest,
  hasNativeCodexSession,
  nativeCodexBusy,
  closeNativeCodexSession,
  onNativeCodexExit,
} from '../codex-native'
import { nativeSessionRefs, type Store } from '../../shared/types'
import { activeModel, fastTier } from '../../shared/engine-commands'
import { nativeRequestHandler, cancelApprovals } from '../approvals'

export async function openCodex(context: EngineStart) {
  const {
    args,
    card,
    engine,
    cardId,
    sessionId,
    cwd,
    workRoot,
    permissionRoot,
    remote,
    nativeRemote,
    permissionMode,
    host,
  } = context
  const { register, isOpen, emit, rememberMeta } = host

  const state = engineState(context, {
    nativeOrigin: card?.nativeOrigin,
    workRoot,
    permissionRoot,
    nativeRemote,
    fastMode: args.fastMode ?? false,
    remoteAdmin: args.remoteAdmin ?? false,
    effort: args.effort,
    threadId: args.threadId,
  })
  const store = readStoreReadOnly()
  const savedCard = store.sessions.find((c) => c.id === cardId)
  state.bootstrapInstructions = savedCard ? employeeInstructions(savedCard, store as Store) : ''
  state.driver = createCodexDriver(state, sessionId, host)
  register(sessionId, state)
  rememberMeta(sessionId, {
    engine,
    cwd,
    threadId: args.threadId,
    model: args.model,
    thinking: false,
    thinkingSupported: false,
    planMode: args.planMode ?? false,
    fastMode: args.fastMode ?? false,
    remoteAdmin: args.remoteAdmin ?? false,
    effort: args.effort,
    permissionMode,
    commands: [],
    models: nativeRemote ? [] : codexModels(),
    busy: false,
  })
  emit('session:meta', {
    sessionId,
    engine,
    commands: [],
    models: nativeRemote ? [] : codexModels(),
    requestedModel: args.model,
    permissionMode,
    thinking: false,
    thinkingSupported: false,
    effort: args.effort,
  })
  // Ask the installed CLI for current account/model capabilities without inference.
  void withCodexSessionApi(allCodexModels, nativeRemote ? { nativeRemote } : {})
    .then((models) => {
      if (isOpen(sessionId) && models.length) rememberMeta(sessionId, { models })
    })
    .catch(() => {}) // Offline engines keep the official local cache above.
  return { sessionId, cwd: remote?.directory ?? cwd, engine }
}

function withCombinedAbort<T>(
  primary: AbortSignal,
  secondary: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!secondary || primary.aborted) return run(primary)
  if (secondary.aborted) return run(secondary)
  const merged = new AbortController()
  const onPrimary = () => merged.abort(primary.reason)
  const onSecondary = () => merged.abort(secondary.reason)
  primary.addEventListener('abort', onPrimary, { once: true })
  secondary.addEventListener('abort', onSecondary, { once: true })
  return run(merged.signal).finally(() => {
    primary.removeEventListener('abort', onPrimary)
    secondary.removeEventListener('abort', onSecondary)
  })
}

/** Serialize user turns over the employee’s native connection. */
async function pumpCodex(
  s: Live,
  sessionId: string,
  host: EngineHost,
  discussionUrl: (turnSignal?: AbortSignal) => Promise<string>,
  isClosing: () => boolean,
  closeDiscussion: () => Promise<void>,
  markConnected: (connected?: boolean) => void,
) {
  const { isOpen, emit, rememberMeta, isPrivateTurn, dispatchQueued, sessionInfo } = host
  if (s.running) return
  s.running = true
  let unexpectedEndReason: string | undefined
  let handledUnexpectedEnd = false
  try {
    while (s.queue.length) {
      const { text, images, taskId } = s.queue.shift()!
      let failure: string | undefined
      let emittedSessionError = false
      let delivered = false
      const abort = new AbortController()
      s.abort = abort
      rememberMeta(sessionId, { busy: true })
      emit('session:turn-start', { sessionId })
      try {
        await runCodexTurn({
          employeeId: s.cardId,
          buildApiGranted: s.buildApiGrantedAtSpawn,
          prompt: text,
          images,
          connectionId: sessionId,
          acknowledging: s.acknowledging,
          initializing: s.privateInitialization,
          discussionUrl: await discussionUrl(abort.signal),
          cwd: s.cwd,
          workRoot: s.workRoot,
          permissionRoot: s.permissionRoot,
          remote: s.remote,
          nativeRemote: s.nativeRemote,
          remoteAdmin: s.remoteAdmin,
          resumeId: s.threadId,
          planMode: s.planMode,
          model: s.model,
          sandbox: s.sandbox,
          effort: codexEffort(s.effort),
          serviceTier: s.fastMode
            ? fastTier(activeModel(sessionInfo(sessionId)?.models ?? [], s.model))?.id
            : undefined,
          signal: abort.signal,
          approvalPolicy:
            s.workRoot ||
            (s.remote && !s.nativeRemote) ||
            ['dontAsk', 'bypassPermissions'].includes(s.permissionMode)
              ? 'never'
              : 'on-request',
          onRequest: async (...args) => {
            if (isPrivateTurn(sessionId)) {
              emittedSessionError = true
              emit('session:error', {
                sessionId,
                message: '初始化不能申请额外权限或等待用户回答，请检查配置后重试。',
              })
              throw Error('Interactive requests are unavailable during initialization')
            }
            return nativeRequestHandler(
              sessionId,
              () => emit('session:changed', { sessionId }),
              !s.workRoot && (!s.remote || !!s.nativeRemote) && !s.planMode,
              s.permissionMode === 'bypassPermissions' && !s.planMode,
            )(...args)
          },
          onEvent: (ev) => {
            if (hasNativeCodexSession(sessionId)) markConnected()
            if (ev.kind === 'input-receipt') {
              delivered = true
              if (taskId) emit('session:receipt', { sessionId, taskId, stage: ev.stage })
              return
            }
            if (ev.kind === 'notice' && ev.level === 'error') failure = ev.text
            if (
              ev.kind === 'notice' &&
              ev.level === 'error' &&
              s.nativeRemote &&
              hasNativeCodexSession(sessionId)
            ) {
              emittedSessionError = true
              emit('session:error', { sessionId, message: ev.text })
              return
            }
            if (ev.kind === 'child-thread') {
              const card = readStoreReadOnly().sessions.find((c) => c.id === s.cardId)
              if (card) {
                patchSession(s.cardId, {
                  nativeSessions: [
                    ...nativeSessionRefs(card),
                    { engine: 'codex', id: ev.threadId, origin: s.nativeOrigin },
                  ],
                })
              }
              return
            }
            if (ev.kind === 'background-turn') {
              if (!isOpen(sessionId)) return
              if (!ev.busy && !isClosing() && !hasNativeCodexSession(sessionId)) {
                s.running = false
                rememberMeta(sessionId, { busy: false })
                s.ended = true
                cancelApprovals(sessionId)
                void closeDiscussion()
                host.onEnded?.(sessionId, 'Codex connection ended unexpectedly')
                return
              }
              s.running = ev.busy
              rememberMeta(sessionId, { busy: ev.busy })
              emit(ev.busy ? 'session:turn-start' : 'session:turn-end', { sessionId })
              if (!ev.busy) {
                dispatchQueued(s, sessionId)
              }
              return
            }
            if (ev.kind === 'usage') {
              rememberMeta(sessionId, { usage: ev.usage })
              return
            }
            if (ev.kind === 'thread') {
              const prior = readStoreReadOnly().sessions.find((card) => card.id === s.cardId)
              s.threadId = ev.threadId
              patchSession(
                s.cardId,
                prior?.nativeOwnership === 'external' &&
                  prior.threadId &&
                  prior.threadId !== ev.threadId
                  ? {
                      nativeSessions: nativeSessionRefs(prior),
                      threadId: ev.threadId,
                      nativeOwnership: undefined,
                    }
                  : { threadId: ev.threadId },
              )
              rememberMeta(sessionId, { threadId: ev.threadId })
              emit('session:resolved', { sessionId, threadId: ev.threadId })
              return
            }
            if (!isOpen(sessionId)) return
            emit('session:codex', { sessionId, event: ev })
          },
        })
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
      }
      if (hasNativeCodexSession(sessionId)) markConnected()
      if (!isOpen(sessionId)) return
      s.abort = undefined
      const connectionDied = !isClosing() && !abort.signal.aborted && !hasNativeCodexSession(sessionId)
      if (connectionDied && !delivered && s.currentTask?.directMessageId) {
        // Keep the workspace session available. The next explicit send starts a fresh app-server.
        markConnected(false)
        failure ??= 'Codex connection ended before delivery'
        if (!emittedSessionError) emit('session:error', { sessionId, message: failure })
      } else if (connectionDied) {
        failure ??= 'Codex connection ended unexpectedly'
        unexpectedEndReason = failure
        handledUnexpectedEnd = true
        s.ended = true
        s.running = false
        s.queue.length = 0
        rememberMeta(sessionId, { busy: false })
        cancelApprovals(sessionId)
        await closeDiscussion()
        if (isOpen(sessionId)) {
          host.onEnded?.(sessionId, unexpectedEndReason)
        }
        if (!emittedSessionError) {
          emit('session:error', { sessionId, cardId: s.cardId, message: failure })
        }
        emit('session:result', { sessionId, cardId: s.cardId, success: false, error: failure })
        emit('session:turn-end', { sessionId, cardId: s.cardId })
        break
      }
      rememberMeta(sessionId, { busy: false })
      emit('session:result', { sessionId, success: !failure, error: failure })
      emit('session:turn-end', { sessionId })
    }
  } finally {
    s.running = unexpectedEndReason ? false : nativeCodexBusy(sessionId)
    rememberMeta(sessionId, { busy: s.running })
    if (!s.running) {
      cancelApprovals(sessionId)
      if (unexpectedEndReason && !handledUnexpectedEnd) {
        await closeDiscussion()
        if (isOpen(sessionId)) host.onEnded?.(sessionId, unexpectedEndReason)
      } else if (!unexpectedEndReason && isOpen(sessionId)) {
        dispatchQueued(s, sessionId)
      }
    }
  }
}

function createCodexDriver(s: Live, id: string, host: EngineHost): EngineDriver {
  let discussion: CodexDiscussionHandle | undefined
  let pendingDiscussion: Promise<CodexDiscussionHandle> | undefined
  let closing = false
  let everConnected = false
  const closeAbort = new AbortController()

  const closeDiscussion = async () => {
    const current = discussion
    discussion = undefined
    await current?.close().catch(() => {})
  }

  const unsubscribeExit = onNativeCodexExit(id, (reason) => {
    if (closing || s.ended || s.running) return
    s.ended = true
    cancelApprovals(id)
    void closeDiscussion()
    if (host.isOpen(id)) {
      host.onEnded?.(id, reason || 'Codex native process exited unexpectedly')
    }
  })

  const discussionUrl = async (turnSignal?: AbortSignal) => {
    if (closing || closeAbort.signal.aborted) {
      throw Error('Codex session connection closed; reopening required')
    }
    if (!discussion || !discussion.alive()) {
      const stale = discussion
      discussion = undefined
      await stale?.close().catch(() => {})
      if (stale && s.nativeRemote && hasNativeCodexSession(id)) {
        everConnected = false
        await closeNativeCodexSession(id).catch(() => {})
      }
      if (closing || closeAbort.signal.aborted) {
        throw Error('Codex session connection closed; reopening required')
      }
      const opening = withCombinedAbort(closeAbort.signal, turnSignal, (sig) =>
        openCodexDiscussion(s, sig),
      )
      pendingDiscussion = opening
      try {
        const created = await opening
        if (closing || closeAbort.signal.aborted) {
          await created.close().catch(() => {})
          throw Error('Codex session connection closed; reopening required')
        }
        discussion = created
      } finally {
        if (pendingDiscussion === opening) pendingDiscussion = undefined
      }
    }
    return discussion.url
  }

  return {
    isAlive() {
      return !s.ended && !closing && (!everConnected || hasNativeCodexSession(id))
    },
    send(text, images, taskId) {
      if (s.ended || closing) throw Error('Codex session connection closed; reopening required')
      if (s.running) throw Error('Codex turn is already running')
      s.queue.push({ text, images, taskId })
      s.finished = pumpCodex(
        s,
        id,
        host,
        discussionUrl,
        () => closing,
        closeDiscussion,
        (connected = true) => {
          everConnected = connected
        },
      )
    },
    async steer(text, taskId) {
      if (s.ended || closing || !s.running) throw new Error('当前没有运行中的 Codex 回合')
      await nativeCodexRequest(id, 'turn/steer', { input: [{ type: 'text', text }] }, () => {
        if (taskId) host.emit('session:receipt', { sessionId: id, taskId, stage: 'delivered' })
      })
    },
    async interrupt() {
      s.queue.length = 0
      if (s.abort) s.abort.abort()
      else if (s.running && hasNativeCodexSession(id)) {
        try {
          await nativeCodexRequest(id, 'turn/interrupt')
        } catch (error) {
          if (!String(error).includes('no active turn to interrupt')) throw error
          s.running = false
          host.rememberMeta(id, { busy: false })
        }
      }
    },
    async close() {
      closing = true
      s.ended = true
      closeAbort.abort(Error('Codex session connection closed; reopening required'))
      unsubscribeExit()
      s.queue.length = 0
      s.abort?.abort()
      const inFlightDiscussion = pendingDiscussion?.then(
        (handle) => handle.close().catch(() => {}),
        () => {},
      )
      await Promise.all([closeDiscussion(), inFlightDiscussion, closeNativeCodexSession(id)])
      await s.finished
      await closeDiscussion()
    },
    async whenIdle() {
      await s.finished
    },
    async setModel() {},
    async setFast() {},
    async setEffort() {},
    async setPlan() {
      if (readStoreReadOnly().sessions.find((card) => card.id === s.cardId)?.accessMode === 'isolated') {
        everConnected = false
        await closeNativeCodexSession(id)
      }
    },
    async setPermission(mode) {
      if (readStoreReadOnly().sessions.find((card) => card.id === s.cardId)?.accessMode === 'isolated') {
        everConnected = false
        await closeNativeCodexSession(id)
      }
      s.sandbox = sandboxFor(mode)
    },
    async setThinking() {
      throw Error('Codex 使用模型支持的思考强度；请使用 config.effort')
    },
    async background(processId, stop = false) {
      if (!hasNativeCodexSession(id)) return { data: [] }
      return nativeCodexRequest(
        id,
        stop
          ? processId
            ? 'thread/backgroundTerminals/terminate'
            : 'thread/backgroundTerminals/clean'
          : 'thread/backgroundTerminals/list',
        processId ? { processId } : {},
      )
    },
  }
}
