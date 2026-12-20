import { createHash } from 'node:crypto'
import path from 'node:path'
import type {
  ChatBoardQuotedRef,
  ChatBoardTargetResult,
  ChatBoardTurn,
  ChatBoardTurnKind,
  ChatSkillRef,
} from '../../shared/chats'
import type { PrincipalRef } from '../../shared/management'
import { atomicJson, readJson } from '../atomic-file'
import {
  isBusy,
  MAX_TURNS_PER_BOARD,
  SAFE_BOARD_ID_RE,
  sanitizeQuotedRef,
  sanitizeSkills,
  validBoardTargetStatus,
} from './board-normalization'

export type BoardHistoryFile = {
  turns: ChatBoardTurn[]
  retiredRequestKeys?: string[]
  deletedTurnIds?: string[]
  clearedAt?: number
}

export function boardRequestKey(request: { principal: PrincipalRef; clientRequestId: string }): string {
  const actor = request.principal.kind === 'agent' ? 'agent:' + request.principal.employeeId : 'operator'
  return createHash('sha256').update(actor + '\0' + request.clientRequestId).digest('hex')
}

export function resolveBoardHistoryPath(boardsDir: string, boardId: string): string {
  if (!SAFE_BOARD_ID_RE.test(boardId)) {
    throw Object.assign(Error(`Invalid board id: ${boardId}`), { code: 'INVALID_ID', status: 400 })
  }
  return path.join(boardsDir, `${boardId}.json`)
}

export function readBoardHistoryFile(boardsDir: string, boardId: string): BoardHistoryFile {
  const file = resolveBoardHistoryPath(boardsDir, boardId)
  const parsed = readJson<Partial<BoardHistoryFile>>(file, () => ({ turns: [] }), (v) => Boolean(v && typeof v === 'object'))
  const turns = Array.isArray(parsed.turns) ? parsed.turns : []
  const retiredRequestKeys = Array.isArray(parsed.retiredRequestKeys)
    ? parsed.retiredRequestKeys.filter((k): k is string => typeof k === 'string')
    : undefined
  const deletedTurnIds = Array.isArray(parsed.deletedTurnIds)
    ? parsed.deletedTurnIds.filter((k): k is string => typeof k === 'string' && k.length > 0)
    : undefined
  const clearedAt = typeof parsed.clearedAt === 'number' && Number.isFinite(parsed.clearedAt) ? parsed.clearedAt : undefined
  return {
    turns,
    ...(retiredRequestKeys?.length ? { retiredRequestKeys } : {}),
    ...(deletedTurnIds?.length ? { deletedTurnIds } : {}),
    ...(clearedAt !== undefined ? { clearedAt } : {}),
  }
}

export function writeBoardHistoryFile(boardsDir: string, boardId: string, data: BoardHistoryFile): void {
  const trimmed: BoardHistoryFile = {
    turns: data.turns.slice(-MAX_TURNS_PER_BOARD),
    ...(data.retiredRequestKeys?.length ? { retiredRequestKeys: data.retiredRequestKeys.slice(-500) } : {}),
    ...(data.deletedTurnIds?.length ? { deletedTurnIds: data.deletedTurnIds.slice(-500) } : {}),
    ...(typeof data.clearedAt === 'number' && Number.isFinite(data.clearedAt) ? { clearedAt: data.clearedAt } : {}),
  }
  atomicJson(resolveBoardHistoryPath(boardsDir, boardId), trimmed, true, 'background')
}

export function getBoardTurnStats(boardsDir: string, boardId: string): { turnCount: number; latestTurnId: string | null } {
  const { turns } = readBoardHistoryFile(boardsDir, boardId)
  return {
    turnCount: turns.length,
    latestTurnId: turns.length > 0 ? turns[turns.length - 1].id : null,
  }
}

export function getBoardHistoryPage(
  boardsDir: string,
  boardId: string,
  limit = 50,
  beforeTurnId?: string,
): {
  turns: ChatBoardTurn[]
  nextBeforeTurnId: string | null
  totalTurns: number
  clearedAt: number | null
  deletedTurnIds: string[]
} {
  const data = readBoardHistoryFile(boardsDir, boardId)
  const { turns } = data
  const end = beforeTurnId ? turns.findIndex((t) => t.id === beforeTurnId) : turns.length
  if (end < 0) {
    throw Object.assign(Error('Unknown turn cursor'), { code: 'TURN_NOT_FOUND', status: 404 })
  }
  const start = Math.max(0, end - Math.max(1, Math.min(limit, 200)))
  return {
    turns: turns.slice(start, end),
    nextBeforeTurnId: start > 0 ? turns[start].id : null,
    totalTurns: turns.length,
    clearedAt: data.clearedAt ?? null,
    deletedTurnIds: data.deletedTurnIds ?? [],
  }
}

export function getBoardTurnById(boardsDir: string, boardId: string, turnId: string): ChatBoardTurn {
  const { turns } = readBoardHistoryFile(boardsDir, boardId)
  const found = turns.find((t) => t.id === turnId)
  if (!found) {
    throw Object.assign(Error(`Turn not found in this Board: ${turnId}`), { code: 'TURN_NOT_FOUND', status: 404 })
  }
  return found
}

export function findBoardTurnByRequest(
  boardsDir: string,
  boardId: string,
  principal: PrincipalRef,
  clientRequestId: string,
): {
  turn?: ChatBoardTurn
  retired: boolean
} {
  const data = readBoardHistoryFile(boardsDir, boardId)
  const key = boardRequestKey({ principal, clientRequestId })
  if (data.retiredRequestKeys?.includes(key)) {
    return { retired: true }
  }
  const turn = data.turns.find(
    (t) =>
      t.request?.clientRequestId === clientRequestId &&
      t.request.principal.kind === principal.kind &&
      (t.request.principal.kind === 'operator' ||
        (principal.kind === 'agent' && t.request.principal.employeeId === principal.employeeId)),
  )
  return { turn, retired: false }
}

export function appendBoardTurn(boardsDir: string, boardId: string, turn: ChatBoardTurn): ChatBoardTurn {
  const data = readBoardHistoryFile(boardsDir, boardId)
  data.turns.push(turn)
  writeBoardHistoryFile(boardsDir, boardId, data)
  return turn
}

export function updateBoardTurn(
  boardsDir: string,
  boardId: string,
  turnId: string,
  updater: (turn: ChatBoardTurn) => ChatBoardTurn,
): ChatBoardTurn | null {
  const data = readBoardHistoryFile(boardsDir, boardId)
  const idx = data.turns.findIndex((t) => t.id === turnId)
  if (idx < 0) return null
  const updated = updater(data.turns[idx])
  data.turns[idx] = updated
  writeBoardHistoryFile(boardsDir, boardId, data)
  return updated
}

export function upsertBoardTurn(
  boardsDir: string,
  boardId: string,
  input: {
    turnId: string
    prompt?: string
    wirePrompt?: string
    turnKind?: ChatBoardTurnKind
    quotedRef?: ChatBoardQuotedRef | null
    winnerKey?: string | null
    appliedPrefix?: string
    skills?: ChatSkillRef[]
    targetKeys?: string[]
    results?: Record<string, ChatBoardTargetResult>
    createdAt?: number
  },
): ChatBoardTurn {
  const turnId = input.turnId.trim()
  if (!turnId) {
    throw Object.assign(Error('Invalid Board turn id.'), { code: 'INVALID_ARGS', status: 400 })
  }
  const now = Date.now()
  const data = readBoardHistoryFile(boardsDir, boardId)
  const idx = data.turns.findIndex((t) => t.id === turnId)
  const existing = idx >= 0 ? data.turns[idx] : undefined
  if (idx < 0) {
    const tombstonedById = data.deletedTurnIds?.includes(turnId) ?? false
    const tombstonedByClear =
      data.clearedAt !== undefined &&
      typeof input.createdAt === 'number' &&
      Number.isFinite(input.createdAt) &&
      input.createdAt <= data.clearedAt
    if (tombstonedById || tombstonedByClear) {
      throw Object.assign(Error(`Board turn was deleted: ${turnId}`), { code: 'TURN_DELETED', status: 409 })
    }
  }

  const mergedResults: Record<string, ChatBoardTargetResult> = { ...(existing?.results ?? {}) }
  if (input.results && typeof input.results === 'object') {
    for (const [key, rawRes] of Object.entries(input.results)) {
      if (!/^(web|bot):\S+$/.test(key) || !rawRes || typeof rawRes !== 'object') continue
      const r = rawRes as Partial<ChatBoardTargetResult>
      const incoming: ChatBoardTargetResult = {
        status: validBoardTargetStatus(r.status),
        text: typeof r.text === 'string' ? r.text : '',
        ...(typeof r.thinkingText === 'string' && r.thinkingText ? { thinkingText: r.thinkingText } : {}),
        ...(Array.isArray(r.toolCalls) && r.toolCalls.length ? { toolCalls: r.toolCalls } : {}),
        ...(Array.isArray(r.citations) && r.citations.length ? { citations: r.citations } : {}),
        ...(Array.isArray(r.interactiveActions) && r.interactiveActions.length ? { interactiveActions: r.interactiveActions } : {}),
        ...(Array.isArray(r.nativeSelections) && r.nativeSelections.length ? { nativeSelections: r.nativeSelections } : {}),
        ...(typeof r.statusText === 'string' && r.statusText ? { statusText: r.statusText } : {}),
        ...(typeof r.error === 'string' && r.error ? { error: r.error } : {}),
        ...(typeof r.roundId === 'string' && r.roundId ? { roundId: r.roundId } : {}),
        ...(typeof r.runId === 'string' && r.runId ? { runId: r.runId } : {}),
        ...(typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs) ? { latencyMs: r.latencyMs } : {}),
        ...(typeof r.sentAfterSequence === 'number' && Number.isFinite(r.sentAfterSequence) ? { sentAfterSequence: r.sentAfterSequence } : {}),
        ...(typeof r.sentMessageId === 'string' && r.sentMessageId ? { sentMessageId: r.sentMessageId } : {}),
        ...(typeof r.replyMessageId === 'string' && r.replyMessageId ? { replyMessageId: r.replyMessageId } : {}),
        ...(Array.isArray(r.replyDocuments) && r.replyDocuments.length ? { replyDocuments: r.replyDocuments } : {}),
        ...(r.researchState && typeof r.researchState === 'object' ? { researchState: r.researchState } : {}),
        ...(r.imageGen && typeof r.imageGen === 'object' ? { imageGen: r.imageGen } : {}),
        ...(typeof r.targetName === 'string' && r.targetName ? { targetName: r.targetName } : {}),
        ...(typeof r.vendorId === 'string' && r.vendorId ? { vendorId: r.vendorId } : {}),
        updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : now,
      }
      const prev = mergedResults[key]
      const prevBusy = prev ? isBusy(prev.status) : false
      const incBusy = isBusy(incoming.status)
      const shouldAdopt =
        !prev ||
        (!incBusy && prevBusy) ||
        incoming.updatedAt > prev.updatedAt ||
        (incoming.updatedAt === prev.updatedAt && incoming.text.length >= prev.text.length)
      if (shouldAdopt) {
        if (prev && !(incBusy && !prevBusy)) {
          const merged: ChatBoardTargetResult = { ...prev, ...incoming }
          if (incoming.status === 'done' || incoming.status === 'stopped' || incoming.status === 'idle') {
            if (!incoming.error) delete merged.error
            if (!incoming.statusText) delete merged.statusText
          }
          mergedResults[key] = merged
        } else {
          mergedResults[key] = {
            ...(prev?.targetName && !incoming.targetName ? { targetName: prev.targetName } : {}),
            ...(prev?.vendorId && !incoming.vendorId ? { vendorId: prev.vendorId } : {}),
            ...incoming,
          }
        }
      }
    }
  }

  const nextTargetKeys = Array.isArray(input.targetKeys) && input.targetKeys.length > 0
    ? Array.from(new Set(input.targetKeys.filter((k): k is string => typeof k === 'string' && /^(web|bot):\S+$/.test(k))))
    : existing?.targetKeys ?? Object.keys(mergedResults)

  const nextWinnerKey =
    input.winnerKey === null
      ? undefined
      : typeof input.winnerKey === 'string' && /^(web|bot):\S+$/.test(input.winnerKey)
        ? input.winnerKey
        : existing?.winnerKey

  const nextQuotedRef =
    input.quotedRef === null
      ? undefined
      : input.quotedRef !== undefined
        ? sanitizeQuotedRef(input.quotedRef)
        : existing?.quotedRef

  const nextTurnKind =
    input.turnKind === 'broadcast' || input.turnKind === 'critique' || input.turnKind === 'peer-review'
      ? input.turnKind
      : existing?.turnKind

  const nextWirePrompt =
    typeof input.wirePrompt === 'string' && input.wirePrompt.length > 0
      ? input.wirePrompt
      : existing?.wirePrompt

  const nextAppliedPrefix =
    typeof input.appliedPrefix === 'string' && input.appliedPrefix.length > 0
      ? input.appliedPrefix
      : existing?.appliedPrefix

  const nextSkills =
    input.skills !== undefined
      ? (sanitizeSkills(input.skills) ?? existing?.skills)
      : existing?.skills

  const saved: ChatBoardTurn = {
    id: turnId,
    boardId,
    prompt: typeof input.prompt === 'string' ? input.prompt : (existing?.prompt ?? ''),
    ...(nextWirePrompt ? { wirePrompt: nextWirePrompt } : {}),
    ...(nextTurnKind ? { turnKind: nextTurnKind } : {}),
    ...(nextQuotedRef ? { quotedRef: nextQuotedRef } : {}),
    ...(nextWinnerKey ? { winnerKey: nextWinnerKey } : {}),
    ...(nextAppliedPrefix ? { appliedPrefix: nextAppliedPrefix } : {}),
    ...(nextSkills?.length ? { skills: nextSkills } : {}),
    targetKeys: nextTargetKeys,
    results: mergedResults,
    ...(existing?.request ? { request: existing.request } : {}),
    ...(existing?.engineRunId ? { engineRunId: existing.engineRunId } : {}),
    createdAt:
      existing?.createdAt ??
      (typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) ? input.createdAt : now),
    updatedAt: now,
  }

  if (idx >= 0) {
    data.turns[idx] = saved
  } else {
    data.turns.push(saved)
    data.turns.sort((a, b) => a.createdAt - b.createdAt)
  }
  writeBoardHistoryFile(boardsDir, boardId, data)
  return saved
}

export function clearBoardHistory(boardsDir: string, boardId: string, turnId?: string): { cleared: number; boardId: string } {
  const data = readBoardHistoryFile(boardsDir, boardId)
  const retired = new Set(data.retiredRequestKeys ?? [])
  if (turnId) {
    const cleanTurnId = turnId.trim()
    const deleted = new Set(data.deletedTurnIds ?? [])
    if (cleanTurnId) deleted.add(cleanTurnId)
    const idx = data.turns.findIndex((t) => t.id === cleanTurnId)
    if (idx < 0) {
      if (cleanTurnId && !(data.deletedTurnIds ?? []).includes(cleanTurnId)) {
        writeBoardHistoryFile(boardsDir, boardId, {
          turns: data.turns,
          retiredRequestKeys: Array.from(retired),
          deletedTurnIds: Array.from(deleted),
          ...(data.clearedAt !== undefined ? { clearedAt: data.clearedAt } : {}),
        })
      }
      return { cleared: 0, boardId }
    }
    const [removed] = data.turns.splice(idx, 1)
    if (removed.request) retired.add(boardRequestKey(removed.request))
    writeBoardHistoryFile(boardsDir, boardId, {
      turns: data.turns,
      retiredRequestKeys: Array.from(retired),
      deletedTurnIds: Array.from(deleted),
      ...(data.clearedAt !== undefined ? { clearedAt: data.clearedAt } : {}),
    })
    return { cleared: 1, boardId }
  }
  const count = data.turns.length
  let clearedAt = Math.max(Date.now(), data.clearedAt ?? 0)
  for (const turn of data.turns) {
    if (turn.request) retired.add(boardRequestKey(turn.request))
    if (typeof turn.createdAt === 'number' && Number.isFinite(turn.createdAt)) {
      clearedAt = Math.max(clearedAt, turn.createdAt)
    }
  }
  writeBoardHistoryFile(boardsDir, boardId, {
    turns: [],
    retiredRequestKeys: Array.from(retired),
    clearedAt,
  })
  return { cleared: count, boardId }
}
