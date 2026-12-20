import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  isRetiredChatProvider,
  type ChatBoardDefinition,
  type ChatBoardQuickSlot,
  type ChatBoardTargetResult,
  type ChatBoardTurn,
  type ChatBoardView,
  type ChatCharacter,
  type ChatComposerChoice,
  type ChatSkillRef,
} from '../../shared/chats'
import { getProviderModes, getProviderProfile, resolveProviderMode } from '../../shared/chats-capabilities'
import type { PrincipalRef } from '../../shared/management'
import { canonicalSendVendor, getVendorSendMetrics } from '../bot-bridge/provider-send'
import { botRequest, readBotReplyAfter, sendBotMessage } from '../bot-workers'
import { buildBoardView, projectBoardTurnForEmployee, resolveBoardTargets } from './board-access'
import { isBusy } from './board-normalization'
import type { ChatsRuntime } from './index'

const MAX_QUICK_SPAWN_TOTAL = 24

export function summarizeBoardTurnStatus(turn: ChatBoardTurn): 'sending' | 'streaming' | 'done' | 'error' | 'stopped' {
  const vals = Object.values(turn.results)
  if (!vals.length) return 'done'
  if (vals.some((r) => r.status === 'streaming')) return 'streaming'
  if (vals.some((r) => r.status === 'sending')) return 'sending'
  if (vals.some((r) => r.status === 'done')) return 'done'
  if (vals.some((r) => r.status === 'stopped')) return 'stopped'
  return 'error'
}

export function boardRequestReceipt(boardId: string, turn: ChatBoardTurn) {
  const projected = projectBoardTurnForEmployee(turn)
  return {
    id: boardId,
    turnId: turn.id,
    clientRequestId: turn.request!.clientRequestId,
    status: summarizeBoardTurnStatus(turn),
    targetKeys: projected.targetKeys,
    results: projected.results,
    createdAt: turn.createdAt,
    updatedAt: turn.updatedAt,
  }
}

/** Reconcile any in-flight targets on a persisted Board turn from Core's authoritative stores. */
export function syncBoardTurnLive(rt: ChatsRuntime, boardId: string, turn: ChatBoardTurn): ChatBoardTurn {
  let changed = false
  const nextResults: Record<string, ChatBoardTargetResult> = { ...turn.results }
  for (const [key, res] of Object.entries(turn.results)) {
    if (!isBusy(res.status)) continue
    if (key.startsWith('web:') && res.roundId) {
      const charId = key.slice(4)
      const ch = rt.store.getOptional(charId)
      const round = ch?.rounds.find((r) => r.id === res.roundId)
      if (round) {
        if (round.status === 'streaming') {
          let liveText = round.assistantText
          let liveThinking = round.thinkingText
          let liveStatusPhase: string | undefined
          if (res.runId) {
            const snap = rt.engine.getFollowSnapshot({ runId: res.runId })
            for (let i = snap.events.length - 1; i >= 0; i--) {
              const ev = snap.events[i]
              if (!liveStatusPhase && ev.event === 'status' && ev.roundId === round.id && ev.phase) {
                liveStatusPhase = ev.phase
              }
              if (ev.event === 'chunk' && ev.roundId === round.id) {
                liveText = ev.fullText
                if (ev.thinkingText) liveThinking = ev.thinkingText
                break
              }
            }
          }
          const nextStatusText = liveText
            ? undefined
            : liveStatusPhase === 'staggered_queue' || liveStatusPhase === 'delay_fallback_retry'
              ? liveStatusPhase
              : liveStatusPhase && res.statusText === 'staggered_queue'
                ? 'Waiting for reply…'
                : res.statusText
          if (liveText !== res.text || res.status !== 'streaming' || nextStatusText !== res.statusText) {
            changed = true
            nextResults[key] = {
              ...res,
              status: 'streaming',
              text: liveText,
              statusText: nextStatusText,
              ...(liveThinking ? { thinkingText: liveThinking } : {}),
              updatedAt: Date.now(),
            }
          }
        } else {
          changed = true
          nextResults[key] = {
            ...res,
            status: round.status === 'interrupted' ? 'stopped' : round.status,
            text: round.assistantText,
            ...(round.thinkingText ? { thinkingText: round.thinkingText } : {}),
            ...(round.toolCalls?.length ? { toolCalls: round.toolCalls } : {}),
            ...(round.citations?.length ? { citations: round.citations } : {}),
            ...(round.interactiveActions?.length ? { interactiveActions: round.interactiveActions } : {}),
            ...(round.nativeSelections?.length ? { nativeSelections: round.nativeSelections } : {}),
            ...(round.replyDocuments?.length ? { replyDocuments: round.replyDocuments } : {}),
            ...(round.researchState ? { researchState: round.researchState } : {}),
            ...(typeof round.latencyMs === 'number' ? { latencyMs: round.latencyMs } : {}),
            ...(round.error ? { error: round.error } : { error: undefined }),
            statusText: undefined,
            updatedAt: Date.now(),
          }
        }
      }
    } else if (key.startsWith('bot:') && res.sentMessageId) {
      const groupId = key.slice(4)
      const reply = readBotReplyAfter(groupId, res.sentMessageId)
      if (reply && (reply.status !== res.status || reply.text !== res.text || reply.error !== res.error)) {
        changed = true
        nextResults[key] = {
          ...res,
          status: reply.status,
          text: reply.text,
          ...(reply.replyMessageId ? { replyMessageId: reply.replyMessageId } : {}),
          ...(reply.error ? { error: reply.error } : { error: undefined }),
          statusText: undefined,
          updatedAt: Date.now(),
        }
      }
    }
  }
  if (!changed) return turn
  return (
    rt.boards.updateTurn(boardId, turn.id, (cur) => ({
      ...cur,
      results: { ...cur.results, ...nextResults },
      updatedAt: Date.now(),
    })) ?? { ...turn, results: nextResults, updatedAt: Date.now() }
  )
}

async function waitForWebRunsToSettle(
  rt: ChatsRuntime,
  boardId: string,
  turnId: string,
  runIds: string[],
  publishEvent?: (channel: string, payload: unknown) => void,
): Promise<ChatBoardTurn> {
  const idleDeadline = Date.now() + 180_000
  const maxActiveDeadline = Date.now() + 600_000
  for (;;) {
    const current = rt.boards.getTurn(boardId, turnId)
    const synced = syncBoardTurnLive(rt, boardId, current)
    const stillWebBusy = synced.targetKeys.some((k) => k.startsWith('web:') && isBusy(synced.results[k]?.status ?? 'done'))
    const anyRunActive = runIds.some((runId) => rt.engine.getFollowSnapshot({ runId }).active)
    if (!stillWebBusy && !anyRunActive) {
      publishEvent?.('chats:changed', { kind: 'board-turn', boardId, turnId })
      return synced
    }
    const now = Date.now()
    if ((!anyRunActive && now >= idleDeadline) || now >= maxActiveDeadline) {
      publishEvent?.('chats:changed', { kind: 'board-turn', boardId, turnId })
      return synced
    }
    await sleep(150)
  }
}

export async function sendBoardTurn(
  rt: ChatsRuntime,
  opts: {
    boardId: string
    prompt?: string
    attachments?: string[]
    skills?: ChatSkillRef[]
    composerSelections?: ChatComposerChoice[]
    targetKeys?: string[]
    spawnFresh?: boolean
    usePrefix?: boolean
    async?: boolean
    engineRunId?: string
    request?: { principal: PrincipalRef; clientRequestId: string }
    assertBoardAccess?: () => void
    publishEvent?: (channel: string, payload: unknown) => void
  },
): Promise<{ boardId: string; turnId: string; runIds: string[]; turn: ChatBoardTurn }> {
  opts.assertBoardAccess?.()
  const board = rt.boards.get(opts.boardId)
  const resolvedTargets = resolveBoardTargets(rt, board)
  if (
    !opts.targetKeys?.length &&
    !opts.request &&
    board.defaultSlots?.length &&
    (opts.spawnFresh || board.freshPerSend || resolvedTargets.length === 0)
  ) {
    const spawned = await quickSendBoardTurn(rt, {
      boardId: board.id,
      slots: board.defaultSlots,
      engineRunId: opts.engineRunId,
      assertBoardAccess: opts.assertBoardAccess,
      prompt: opts.prompt,
      attachments: opts.attachments,
      skills: opts.skills,
      composerSelections: opts.composerSelections,
      replaceTargets: true,
      includeExisting: false,
      usePrefix: opts.usePrefix,
      async: opts.async,
      publishEvent: opts.publishEvent,
    })
    return { boardId: spawned.boardId, turnId: spawned.turnId, runIds: spawned.runIds, turn: spawned.turn }
  }
  const muted = new Set(board.mutedKeys ?? [])
  const requestedSet = opts.targetKeys?.length ? new Set(opts.targetKeys) : null
  const targets = requestedSet
    ? resolvedTargets.filter((t) => requestedSet.has(t.key))
    : resolvedTargets.filter((t) => !muted.has(t.key))

  if (requestedSet) {
    const validKeySet = new Set(resolvedTargets.map((t) => t.key))
    for (const reqKey of requestedSet) {
      if (!validKeySet.has(reqKey)) {
        throw Object.assign(Error(`Target ${reqKey} is not a member of Board ${board.id}`), {
          code: 'INVALID_TARGET',
          status: 400,
        })
      }
    }
  }
  if (!targets.length) {
    throw Object.assign(Error('This Board has no enabled AI targets to send to.'), {
      code: 'BOARD_NO_TARGETS',
      status: 400,
    })
  }

  const promptText = (opts.prompt ?? '').trim()
  const attachments = opts.attachments?.length ? opts.attachments : undefined
  const attachedSkills = opts.skills?.length ? opts.skills : undefined
  if (!promptText && !attachments?.length && !attachedSkills?.length) {
    throw Object.assign(Error('Provide a prompt, attachment, or skill.'), { code: 'INVALID_ARGS', status: 400 })
  }

  const appliedPrefix = opts.usePrefix !== false && board.systemPrefix?.trim() ? board.systemPrefix.trim() : undefined
  const dispatchedPrompt = appliedPrefix && promptText ? `${appliedPrefix}\n\n${promptText}` : promptText
  const now = Date.now()
  const turnId = `bt_${randomUUID()}`

  const initialResults: Record<string, ChatBoardTargetResult> = {}
  const vendorSeen = new Map<string, number>()
  for (const target of targets) {
    const vendor = canonicalSendVendor(target.vendorId)
    const seqIdx = vendorSeen.get(vendor) ?? 0
    vendorSeen.set(vendor, seqIdx + 1)
    initialResults[target.key] = {
      status: 'sending',
      text: '',
      statusText: seqIdx > 0 ? 'staggered_queue' : 'Sending…',
      targetName: target.name,
      vendorId: target.vendorId,
      updatedAt: now,
    }
  }

  const turn: ChatBoardTurn = {
    id: turnId,
    boardId: board.id,
    prompt: promptText,
    ...(appliedPrefix ? { appliedPrefix } : {}),
    ...(attachedSkills ? { skills: attachedSkills } : {}),
    targetKeys: targets.map((t) => t.key),
    results: initialResults,
    ...(opts.request ? { request: opts.request } : {}),
    ...(opts.engineRunId ? { engineRunId: opts.engineRunId } : {}),
    createdAt: now,
    updatedAt: now,
  }
  rt.boards.appendTurn(board.id, turn)
  opts.publishEvent?.('chats:changed', { kind: 'board-turn', boardId: board.id, turnId })

  const webTargets = targets.filter((t) => t.kind === 'web')
  const botTargets = targets.filter((t) => t.kind === 'bot')
  const runIds: string[] = []

  if (webTargets.length > 0) {
    const characterIds = webTargets.map((t) => t.id)
    try {
      const res = await rt.engine.sendToCharacters({
        characterIds,
        prompt: dispatchedPrompt,
        attachments,
        ...(attachedSkills ? { skills: attachedSkills } : {}),
        ...(opts.composerSelections?.length ? { composerSelections: opts.composerSelections } : {}),
        async: true,
        ...(opts.assertBoardAccess ? { assertRequestAccess: opts.assertBoardAccess } : {}),
      })
      if (res.runId) runIds.push(res.runId)
      rt.boards.updateTurn(board.id, turnId, (cur) => {
        const nextResults = { ...cur.results }
        for (const t of webTargets) {
          const roundId = res.roundIds?.[t.id]
          const prev = nextResults[t.key]
          const prevSettled = Boolean(prev && !isBusy(prev.status))
          const prevStatusText = prev?.statusText
          nextResults[t.key] = {
            ...prev,
            runId: res.runId,
            ...(roundId ? { roundId } : {}),
            status: prevSettled ? prev.status : 'streaming',
            statusText: prevSettled
              ? prev.statusText
              : prevStatusText === 'staggered_queue'
                ? 'staggered_queue'
                : 'Waiting for reply…',
            updatedAt: Date.now(),
          }
        }
        return { ...cur, results: nextResults, updatedAt: Date.now() }
      })
    } catch (cause) {
      const errMsg = (cause as Error).message || String(cause)
      rt.boards.updateTurn(board.id, turnId, (cur) => {
        const nextResults = { ...cur.results }
        for (const t of webTargets) {
          nextResults[t.key] = {
            ...nextResults[t.key],
            status: 'error',
            error: errMsg,
            statusText: undefined,
            updatedAt: Date.now(),
          }
        }
        return { ...cur, results: nextResults, updatedAt: Date.now() }
      })
    }
  }

  if (botTargets.length > 0) {
    await Promise.allSettled(
      botTargets.map(async (t) => {
        try {
          const sent = await sendBotMessage(
            {
              id: t.id,
              text: dispatchedPrompt,
              ...(attachedSkills ? { skills: attachedSkills } : {}),
              clientMessageId: `${turnId}:${t.id}`,
            },
            opts.assertBoardAccess ? { assertAccess: opts.assertBoardAccess } : undefined,
          )
          const sentMessageId = sent?.message?.id ?? sent?.directMessageId
          rt.boards.updateTurn(board.id, turnId, (cur) => ({
            ...cur,
            results: {
              ...cur.results,
              [t.key]: {
                ...cur.results[t.key],
                status: 'streaming',
                ...(sentMessageId ? { sentMessageId } : {}),
                statusText: 'Waiting for bot reply…',
                updatedAt: Date.now(),
              },
            },
            updatedAt: Date.now(),
          }))
        } catch (cause) {
          const errMsg = (cause as Error).message || String(cause)
          rt.boards.updateTurn(board.id, turnId, (cur) => ({
            ...cur,
            results: {
              ...cur.results,
              [t.key]: {
                ...cur.results[t.key],
                status: 'error',
                error: errMsg,
                statusText: undefined,
                updatedAt: Date.now(),
              },
            },
            updatedAt: Date.now(),
          }))
        }
      }),
    )
  }

  opts.publishEvent?.('chats:changed', { kind: 'board-turn', boardId: board.id, turnId })

  if (opts.async) {
    if (runIds.length > 0 && !opts.engineRunId) {
      void waitForWebRunsToSettle(rt, board.id, turnId, runIds, opts.publishEvent).catch(() => {})
    }
    const latest = syncBoardTurnLive(rt, board.id, rt.boards.getTurn(board.id, turnId))
    return { boardId: board.id, turnId, runIds, turn: latest }
  }

  const settled = runIds.length > 0
    ? await waitForWebRunsToSettle(rt, board.id, turnId, runIds, opts.publishEvent)
    : syncBoardTurnLive(rt, board.id, rt.boards.getTurn(board.id, turnId))
  return { boardId: board.id, turnId, runIds, turn: settled }
}

export function stopBoardRuns(
  rt: ChatsRuntime,
  boardId: string,
  opts: { turnId?: string; targetKey?: string; publishEvent?: (channel: string, payload: unknown) => void } = {},
): { boardId: string; stoppedRunIds: string[]; stoppedCount: number } {
  rt.boards.get(boardId)
  const { turns } = rt.boards.getHistory(boardId, 200)
  const targetTurns = opts.turnId ? turns.filter((t) => t.id === opts.turnId) : turns
  const stoppedRunIds = new Set<string>()
  let stoppedCount = 0

  for (const turn of targetTurns) {
    const keys = opts.targetKey ? [opts.targetKey] : Object.keys(turn.results)
    let turnUpdated = false
    const nextResults = { ...turn.results }
    for (const key of keys) {
      const res = nextResults[key]
      if (!res || !isBusy(res.status)) continue
      if (key.startsWith('web:')) {
        const characterId = key.slice(4)
        const stopped = rt.engine.stopRun({ ...(res.runId ? { runId: res.runId } : {}), characterId })
        for (const rid of stopped.stoppedRunIds) stoppedRunIds.add(rid)
        if (stopped.stoppedRunIds.length > 0 || isBusy(res.status)) stoppedCount++
      } else if (key.startsWith('bot:')) {
        const groupId = key.slice(4)
        void botRequest('bot.stop', { id: groupId }).catch(() => {})
        stoppedCount++
      }
      nextResults[key] = { ...res, status: 'stopped', statusText: undefined, updatedAt: Date.now() }
      turnUpdated = true
    }
    if (turnUpdated) {
      rt.boards.updateTurn(boardId, turn.id, (cur) => ({
        ...cur,
        results: { ...cur.results, ...nextResults },
        updatedAt: Date.now(),
      }))
      opts.publishEvent?.('chats:changed', { kind: 'board-turn', boardId, turnId: turn.id })
    }
  }
  return { boardId, stoppedRunIds: Array.from(stoppedRunIds), stoppedCount }
}

function uniqueSessionName(baseName: string, existingNames: Set<string>, startIndex: number): string {
  let idx = Math.max(1, startIndex)
  for (;;) {
    const candidate = `${baseName} #${idx}`
    if (!existingNames.has(candidate.toLowerCase())) {
      existingNames.add(candidate.toLowerCase())
      return candidate
    }
    idx += 1
  }
}

export function validateQuickSlots(slots: ChatBoardQuickSlot[]) {
  if (!Array.isArray(slots) || slots.length === 0) {
    throw Object.assign(Error('Specify at least one provider slot to spawn.'), { code: 'INVALID_ARGS', status: 400 })
  }

  let totalSpawnCount = 0
  const validatedSlots = slots.map((slot) => {
    if (isRetiredChatProvider(String(slot.providerId))) {
      throw Object.assign(Error(`Provider ${slot.providerId} has been retired from Chats.`), {
        code: 'INVALID_PROVIDER',
        status: 400,
      })
    }
    const count = Number(slot.count)
    if (!Number.isInteger(count) || count < 1 || count > 12) {
      throw Object.assign(Error(`Slot count for ${slot.providerId} must be an integer between 1 and 12.`), {
        code: 'INVALID_ARGS',
        status: 400,
      })
    }
    totalSpawnCount += count
    const rawMode = slot.providerId === 'chatgpt' && (slot.mode === 'work' || slot.mode === 'task') ? 'chat' : slot.mode
    const modeOption = resolveProviderMode(slot.providerId, rawMode)
    if (!modeOption) {
      const supported = getProviderModes(slot.providerId).map((m) => m.id).join(', ')
      throw Object.assign(
        Error(`Unsupported mode "${slot.mode}" for ${slot.providerId}. Supported cloud-native modes: ${supported}`),
        { code: 'INVALID_MODE', status: 400 },
      )
    }
    return { slot: { ...slot, mode: modeOption.id }, count, modeOption }
  })

  if (totalSpawnCount > MAX_QUICK_SPAWN_TOTAL) {
    throw Object.assign(
      Error(`Quick Dispatch supports spawning at most ${MAX_QUICK_SPAWN_TOTAL} sessions per broadcast (requested ${totalSpawnCount}).`),
      { code: 'TOO_MANY_SLOTS', status: 400 },
    )
  }

  return validatedSlots
}

export async function quickSendBoardTurn(
  rt: ChatsRuntime,
  opts: {
    boardId?: string
    boardName?: string
    slots: ChatBoardQuickSlot[]
    onReplace?: (revision: number) => void
    engineRunId?: string
    assertBoardAccess?: () => void
    prompt?: string
    attachments?: string[]
    skills?: ChatSkillRef[]
    composerSelections?: ChatComposerChoice[]
    replaceTargets?: boolean
    includeExisting?: boolean
    usePrefix?: boolean
    async?: boolean
    publishEvent?: (channel: string, payload: unknown) => void
  },
): Promise<{
  ok: true
  board: ChatBoardView
  createdCharacters: ChatCharacter[]
  spawnedTargetKeys: string[]
  boardId: string
  turnId: string
  runIds: string[]
  turn: ChatBoardTurn
  vendorRateLimit: ReturnType<typeof getVendorSendMetrics>
}> {
  const validatedSlots = validateQuickSlots(opts.slots)
  const promptText = (opts.prompt ?? '').trim()
  const attachments = opts.attachments?.length ? opts.attachments : undefined
  if (!promptText && !attachments?.length && !opts.skills?.length) {
    throw Object.assign(Error('Provide a prompt, attachment, or skill.'), { code: 'INVALID_ARGS', status: 400 })
  }

  const existingBoard = opts.boardId ? rt.boards.get(opts.boardId) : null
  const targetBoardId = existingBoard ? existingBoard.id : `brd_${randomUUID()}`
  const existingNames = new Set(rt.store.list().map((c) => c.name.trim().toLowerCase()))
  const createdCharacters: ChatCharacter[] = []
  const spawnedTargetKeys: string[] = []

  for (const { slot, count, modeOption } of validatedSlots) {
    const profile = getProviderProfile(slot.providerId)
    const baseName =
      slot.namePrefix?.trim() ||
      (modeOption.isDefault ? `${profile.shortLabel} · Chat` : `${profile.shortLabel} · ${modeOption.shortLabel}`)
    const tools = Array.from(new Set([...(modeOption.applyTools ?? []), ...(slot.tools ?? [])]))
    const effort = slot.effort?.trim() || modeOption.applyEffort
    const providerMode = modeOption.applyProviderMode ?? undefined

    for (let i = 1; i <= count; i++) {
      opts.assertBoardAccess?.()
      const name = uniqueSessionName(baseName, existingNames, i)
      const created = await rt.store.create({
        name,
        providerId: slot.providerId,
        boardId: targetBoardId,
        ...(slot.model?.trim() ? { model: slot.model.trim() } : {}),
        ...(effort ? { effort } : {}),
        ...(providerMode ? { providerMode } : {}),
        ...(tools.length ? { tools } : {}),
      })
      createdCharacters.push(created)
      spawnedTargetKeys.push(`web:${created.id}`)
      opts.publishEvent?.('chats:changed', { kind: 'character', characterId: created.id })
    }
  }

  opts.assertBoardAccess?.()
  const normalizedSlots = validatedSlots.map((v) => v.slot)
  let boardDef: ChatBoardDefinition
  if (existingBoard) {
    const latest = rt.boards.get(existingBoard.id)
    if (opts.replaceTargets) {
      boardDef = rt.boards.save({
        id: latest.id,
        name: latest.name,
        targetKeys: spawnedTargetKeys,
        mutedKeys: [],
        defaultSlots: latest.defaultSlots?.length ? latest.defaultSlots : normalizedSlots,
        expectedRevision: latest.revision,
      })
      opts.onReplace?.(boardDef.revision)
    } else {
      boardDef = rt.boards.addMembers(latest.id, spawnedTargetKeys, latest.revision)
    }
  } else {
    const summaryLabel = validatedSlots
      .slice(0, 3)
      .map(({ slot, count, modeOption }) => {
        const label = getProviderProfile(slot.providerId).shortLabel
        return modeOption.isDefault ? `${label}×${count}` : `${label} ${modeOption.shortLabel}×${count}`
      })
      .join(' · ')
    boardDef = rt.boards.save({
      id: targetBoardId,
      name: opts.boardName?.trim() || `Quick Board (${summaryLabel})`,
      targetKeys: spawnedTargetKeys,
      defaultSlots: normalizedSlots,
      icon: 'zap',
      accent: 'violet',
    })
  }
  opts.publishEvent?.('chats:changed', { kind: 'boards', boardId: boardDef.id })

  const targetKeysForTurn = opts.includeExisting && !opts.replaceTargets
    ? undefined
    : spawnedTargetKeys

  const sent = await sendBoardTurn(rt, {
    boardId: boardDef.id,
    engineRunId: opts.engineRunId,
    assertBoardAccess: opts.assertBoardAccess,
    prompt: promptText,
    attachments,
    skills: opts.skills,
    composerSelections: opts.composerSelections,
    targetKeys: targetKeysForTurn,
    usePrefix: opts.usePrefix,
    async: opts.async,
    publishEvent: opts.publishEvent,
  })

  return {
    ok: true,
    board: buildBoardView(rt, rt.boards.get(boardDef.id)),
    createdCharacters,
    spawnedTargetKeys,
    ...sent,
    vendorRateLimit: getVendorSendMetrics(),
  }
}
