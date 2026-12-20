import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type {
  ChatAccess,
  ChatBoardAccentId,
  ChatBoardDefinition,
  ChatBoardGridCols,
  ChatBoardIconId,
  ChatBoardQuickSlot,
  ChatBoardQuotedRef,
  ChatBoardSynthesisMode,
  ChatBoardTargetResult,
  ChatBoardTurn,
  ChatBoardTurnKind,
  ChatSkillRef,
} from '../../shared/chats'
import type { PrincipalRef } from '../../shared/management'
import { atomicJson, invalidateCachedJsonFile, readJson } from '../atomic-file'
import { authorize, requestContext } from '../authorization'
import {
  assertGrantedBoard,
  boardAccess,
  buildBoardView,
  canUseBoard,
  checkBoardRequestAccess,
  projectBoardForEmployee,
  projectBoardTurnForEmployee,
  readGrantedBoard,
  resolveBoardTargets,
  validateBoardTargetKeys,
} from './board-access'
import {
  boardRequestReceipt,
  quickSendBoardTurn,
  sendBoardTurn,
  stopBoardRuns,
  syncBoardTurnLive,
  validateQuickSlots,
} from './board-dispatch'
import {
  appendBoardTurn,
  boardRequestKey,
  clearBoardHistory,
  findBoardTurnByRequest,
  getBoardHistoryPage,
  getBoardTurnById,
  getBoardTurnStats,
  resolveBoardHistoryPath,
  updateBoardTurn,
  upsertBoardTurn,
} from './board-history'
import {
  EMPTY_ACCESS,
  normalizeBoardRecord,
  normalizeDefaultSlots,
  SAFE_BOARD_ID_RE,
  VALID_ACCENTS,
  VALID_COLS,
  VALID_ICONS,
} from './board-normalization'
import type { ChatsRuntime } from './index'

export {
  assertGrantedBoard,
  boardAccess,
  buildBoardView,
  canUseBoard,
  projectBoardForEmployee,
  projectBoardTurnForEmployee,
  quickSendBoardTurn,
  readGrantedBoard,
  resolveBoardTargets,
  sendBoardTurn,
  stopBoardRuns,
  syncBoardTurnLive,
  validateBoardTargetKeys,
  validateQuickSlots,
}

export class ChatBoardStore {
  private readonly boardsPath: string
  private readonly boardsDir: string

  constructor(rootDir: string) {
    this.boardsPath = path.join(rootDir, 'boards.json')
    this.boardsDir = path.join(rootDir, 'boards')
    fs.mkdirSync(this.boardsDir, { recursive: true })
  }

  private historyPath(boardId: string): string {
    return resolveBoardHistoryPath(this.boardsDir, boardId)
  }

  private readBoardsRaw(): ChatBoardDefinition[] {
    const raw = readJson<unknown[]>(this.boardsPath, () => [], Array.isArray)
    return raw.map(normalizeBoardRecord).filter((b): b is ChatBoardDefinition => Boolean(b))
  }

  private writeBoards(boards: ChatBoardDefinition[]): void {
    atomicJson(this.boardsPath, boards, true, 'background')
  }

  list(): ChatBoardDefinition[] {
    return this.readBoardsRaw()
  }

  getOptional(id: string): ChatBoardDefinition | undefined {
    if (!SAFE_BOARD_ID_RE.test(id)) return undefined
    return this.readBoardsRaw().find((b) => b.id === id)
  }

  get(id: string, expectedRevision?: number): ChatBoardDefinition {
    const board = this.getOptional(id)
    if (!board) {
      throw Object.assign(Error(`Unknown Multi-AI Board: ${id}`), { code: 'NOT_FOUND', status: 404 })
    }
    if (expectedRevision !== undefined && expectedRevision !== board.revision) {
      throw Object.assign(Error('Board definition changed. Reload the Board before editing or sending.'), {
        code: 'REVISION_CONFLICT',
        status: 409,
      })
    }
    return board
  }

  getAccess(id: string): ChatAccess | undefined | null {
    const board = this.getOptional(id)
    if (!board) return null
    return board.access ?? EMPTY_ACCESS
  }

  setAccess(id: string, grants: ChatAccess['grants'], expectedRevision: number): ChatAccess {
    const boards = this.readBoardsRaw()
    const idx = boards.findIndex((b) => b.id === id)
    if (idx < 0) {
      throw Object.assign(Error(`Unknown Multi-AI Board: ${id}`), { code: 'NOT_FOUND', status: 404 })
    }
    const existing = boards[idx]
    const current = existing.access ?? EMPTY_ACCESS
    if (current.revision !== expectedRevision) {
      throw Object.assign(Error('Board access changed. Reload grants before saving.'), {
        code: 'REVISION_CONFLICT',
        status: 409,
      })
    }
    const nextAccess: ChatAccess = { revision: current.revision + 1, grants }
    boards[idx] = { ...existing, access: nextAccess }
    this.writeBoards(boards)
    return nextAccess
  }

  save(input: {
    id?: string
    name: string
    description?: string
    icon?: ChatBoardIconId
    accent?: ChatBoardAccentId
    targetKeys?: string[]
    mutedKeys?: string[]
    defaultSlots?: ChatBoardQuickSlot[]
    freshPerSend?: boolean
    columns?: ChatBoardGridCols
    systemPrefix?: string
    pinned?: boolean
    expectedRevision?: number
  }): ChatBoardDefinition {
    const name = input.name.trim()
    if (!name) throw Object.assign(Error('Enter a Board name.'), { code: 'INVALID_ARGS', status: 400 })
    const boards = this.readBoardsRaw()
    const now = Date.now()
    const cleanSlots = input.defaultSlots !== undefined ? normalizeDefaultSlots(input.defaultSlots) ?? [] : undefined

    if (input.id) {
      if (!SAFE_BOARD_ID_RE.test(input.id)) {
        throw Object.assign(Error(`Invalid Board id: ${input.id}`), { code: 'INVALID_ID', status: 400 })
      }
      const existingIdx = boards.findIndex((b) => b.id === input.id)
      if (existingIdx >= 0) {
        const prev = boards[existingIdx]
        if (input.expectedRevision !== undefined && input.expectedRevision !== prev.revision) {
          throw Object.assign(Error('Board changed. Reload before saving.'), {
            code: 'REVISION_CONFLICT',
            status: 409,
          })
        }
        const nextTargets = input.targetKeys !== undefined
          ? Array.from(new Set(input.targetKeys))
          : prev.targetKeys
        const targetSet = new Set(nextTargets)
        const nextMuted = input.mutedKeys !== undefined
          ? Array.from(new Set(input.mutedKeys.filter((k) => targetSet.has(k))))
          : (prev.mutedKeys ?? []).filter((k) => targetSet.has(k))
        const nextSlots = cleanSlots !== undefined ? cleanSlots : prev.defaultSlots
        const nextFresh = input.freshPerSend !== undefined ? Boolean(input.freshPerSend) : prev.freshPerSend
        const updated: ChatBoardDefinition = {
          ...prev,
          name,
          description: input.description !== undefined ? input.description.trim() : prev.description ?? '',
          icon: input.icon && VALID_ICONS.has(input.icon) ? input.icon : prev.icon,
          accent: input.accent && VALID_ACCENTS.has(input.accent) ? input.accent : prev.accent,
          targetKeys: nextTargets,
          mutedKeys: nextMuted,
          ...(nextSlots !== undefined ? { defaultSlots: nextSlots } : {}),
          ...(nextFresh !== undefined ? { freshPerSend: nextFresh } : {}),
          columns: input.columns && VALID_COLS.has(input.columns) ? input.columns : prev.columns,
          systemPrefix: input.systemPrefix !== undefined ? input.systemPrefix.trim() : prev.systemPrefix ?? '',
          pinned: input.pinned !== undefined ? Boolean(input.pinned) : Boolean(prev.pinned),
          revision: prev.revision + 1,
          updatedAt: now,
        }
        boards[existingIdx] = updated
        this.writeBoards(boards)
        return updated
      }
      if (input.expectedRevision !== undefined && input.expectedRevision > 0) {
        throw Object.assign(Error(`Unknown Multi-AI Board: ${input.id}`), { code: 'NOT_FOUND', status: 404 })
      }
    }

    const id = input.id && SAFE_BOARD_ID_RE.test(input.id) ? input.id : `brd_${randomUUID()}`
    const targetKeys = Array.from(new Set(input.targetKeys ?? []))
    const targetSet = new Set(targetKeys)
    const mutedKeys = Array.from(new Set((input.mutedKeys ?? []).filter((k) => targetSet.has(k))))
    const created: ChatBoardDefinition = {
      id,
      name,
      description: (input.description ?? '').trim(),
      icon: input.icon && VALID_ICONS.has(input.icon) ? input.icon : 'broadcast',
      accent: input.accent && VALID_ACCENTS.has(input.accent) ? input.accent : 'indigo',
      targetKeys,
      mutedKeys,
      ...(cleanSlots !== undefined ? { defaultSlots: cleanSlots } : {}),
      ...(input.freshPerSend !== undefined ? { freshPerSend: Boolean(input.freshPerSend) } : {}),
      columns: input.columns && VALID_COLS.has(input.columns) ? input.columns : 'auto',
      systemPrefix: (input.systemPrefix ?? '').trim(),
      pinned: Boolean(input.pinned),
      revision: 1,
      createdAt: now,
      updatedAt: now,
    }
    boards.push(created)
    this.writeBoards(boards)
    return created
  }

  addMembers(id: string, targetKeys: string[], expectedRevision?: number): ChatBoardDefinition {
    const existing = this.get(id, expectedRevision)
    const nextTargets = Array.from(new Set([...existing.targetKeys, ...targetKeys]))
    return this.save({
      id: existing.id,
      name: existing.name,
      targetKeys: nextTargets,
      expectedRevision: existing.revision,
    })
  }

  removeMembers(id: string, targetKeys: string[], expectedRevision?: number): ChatBoardDefinition {
    const existing = this.get(id, expectedRevision)
    const drop = new Set(targetKeys)
    const nextTargets = existing.targetKeys.filter((k) => !drop.has(k))
    const nextMuted = (existing.mutedKeys ?? []).filter((k) => !drop.has(k))
    return this.save({
      id: existing.id,
      name: existing.name,
      targetKeys: nextTargets,
      mutedKeys: nextMuted,
      expectedRevision: existing.revision,
    })
  }

  delete(id: string): { deleted: true; id: string } {
    const boards = this.readBoardsRaw()
    const idx = boards.findIndex((b) => b.id === id)
    if (idx < 0) {
      throw Object.assign(Error(`Unknown Multi-AI Board: ${id}`), { code: 'NOT_FOUND', status: 404 })
    }
    boards.splice(idx, 1)
    this.writeBoards(boards)
    const file = this.historyPath(id)
    invalidateCachedJsonFile(file)
    try {
      fs.unlinkSync(file)
    } catch {
      /* ignore if never written */
    }
    return { deleted: true, id }
  }

  pruneTargetKey(targetKey: string): string[] {
    const boards = this.readBoardsRaw()
    const changedIds: string[] = []
    const now = Date.now()
    const next = boards.map((b) => {
      if (!b.targetKeys.includes(targetKey) && !(b.mutedKeys ?? []).includes(targetKey)) return b
      changedIds.push(b.id)
      return {
        ...b,
        targetKeys: b.targetKeys.filter((k) => k !== targetKey),
        mutedKeys: (b.mutedKeys ?? []).filter((k) => k !== targetKey),
        revision: b.revision + 1,
        updatedAt: now,
      }
    })
    if (changedIds.length > 0) this.writeBoards(next)
    return changedIds
  }

  turnStats(boardId: string): { turnCount: number; latestTurnId: string | null } {
    return getBoardTurnStats(this.boardsDir, boardId)
  }

  getHistory(boardId: string, limit = 50, beforeTurnId?: string) {
    this.get(boardId)
    return getBoardHistoryPage(this.boardsDir, boardId, limit, beforeTurnId)
  }

  getTurn(boardId: string, turnId: string): ChatBoardTurn {
    this.get(boardId)
    return getBoardTurnById(this.boardsDir, boardId, turnId)
  }

  findTurnByRequest(boardId: string, principal: PrincipalRef, clientRequestId: string) {
    return findBoardTurnByRequest(this.boardsDir, boardId, principal, clientRequestId)
  }

  appendTurn(boardId: string, turn: ChatBoardTurn): ChatBoardTurn {
    return appendBoardTurn(this.boardsDir, boardId, turn)
  }

  updateTurn(boardId: string, turnId: string, updater: (turn: ChatBoardTurn) => ChatBoardTurn): ChatBoardTurn | null {
    return updateBoardTurn(this.boardsDir, boardId, turnId, updater)
  }

  upsertTurn(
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
    this.get(boardId)
    return upsertBoardTurn(this.boardsDir, boardId, input)
  }

  clearHistory(boardId: string, turnId?: string): { cleared: number; boardId: string } {
    this.get(boardId)
    return clearBoardHistory(this.boardsDir, boardId, turnId)
  }
}

const inFlightBoardRequests = new Map<string, { prompt: string; result: Promise<ReturnType<typeof boardRequestReceipt>> }>()

export async function submitBoardRequest(
  rt: ChatsRuntime,
  boardId: string,
  prompt: string,
  clientRequestId: string,
  targetKeys?: string[],
  publishEvent?: (channel: string, payload: unknown) => void,
  skillIds?: string[],
) {
  const caller = requestContext()
  const board = readGrantedBoard(rt, boardId, 'send')
  const value = prompt.trim()
  const resolvedSkills = skillIds?.length ? rt.skills.resolveRefs(skillIds) : undefined
  const request = { principal: caller.principal, clientRequestId }
  const reqKey = boardRequestKey(request)
  const existing = rt.boards.findTurnByRequest(boardId, caller.principal, clientRequestId)
  if (existing.retired) {
    throw Object.assign(Error('The history for this Board request was cleared. The request has not been repeated.'), {
      code: 'REQUEST_RETIRED',
      status: 409,
    })
  }
  if (existing.turn) {
    if (existing.turn.prompt !== value) {
      throw Error('clientRequestId already used with a different prompt')
    }
    return boardRequestReceipt(boardId, syncBoardTurnLive(rt, boardId, existing.turn))
  }
  const flightKey = boardId + ':' + reqKey
  const pending = inFlightBoardRequests.get(flightKey)
  if (pending) {
    if (pending.prompt !== value) throw Error('clientRequestId already used with a different prompt')
    return await pending.result
  }
  const revision = board.access?.revision ?? 0
  const assertBoardAccess = () => checkBoardRequestAccess(rt, boardId, revision, caller)
  const result = (async () => {
    const dispatched = await sendBoardTurn(rt, {
      boardId,
      prompt: value,
      ...(resolvedSkills?.length ? { skills: resolvedSkills } : {}),
      targetKeys,
      async: true,
      request,
      assertBoardAccess,
      publishEvent,
    })
    return boardRequestReceipt(boardId, dispatched.turn)
  })()
  inFlightBoardRequests.set(flightKey, { prompt: value, result })
  try {
    return await result
  } finally {
    inFlightBoardRequests.delete(flightKey)
  }
}

export function getBoardRequest(
  rt: ChatsRuntime,
  boardId: string,
  clientRequestId: string,
  cancel = false,
  publishEvent?: (channel: string, payload: unknown) => void,
) {
  readGrantedBoard(rt, boardId, cancel ? 'send' : 'read')
  const { turn } = rt.boards.findTurnByRequest(boardId, requestContext().principal, clientRequestId)
  if (!turn) {
    throw Object.assign(Error('No Board request with this key for the current caller'), { code: 'NOT_FOUND', status: 404 })
  }
  const synced = syncBoardTurnLive(rt, boardId, turn)
  if (!cancel) return boardRequestReceipt(boardId, synced)
  const stopped = stopBoardRuns(rt, boardId, { turnId: synced.id, publishEvent })
  const after = syncBoardTurnLive(rt, boardId, rt.boards.getTurn(boardId, synced.id))
  return { ...boardRequestReceipt(boardId, after), cancellationRequested: stopped.stoppedCount > 0 }
}

export async function waitForBoardRequest(
  rt: ChatsRuntime,
  boardId: string,
  clientRequestId: string,
  waitSeconds = 0,
) {
  const caller = requestContext()
  const deadline = Date.now() + waitSeconds * 1000
  for (;;) {
    authorize('chats.board-request-status', {}, undefined, caller)
    const receipt = getBoardRequest(rt, boardId, clientRequestId)
    const remaining = deadline - Date.now()
    if ((receipt.status !== 'sending' && receipt.status !== 'streaming') || remaining <= 0) return receipt
    await sleep(Math.min(300, remaining), undefined, { signal: caller.signal })
  }
}

export async function synthesizeBoardTurn(
  rt: ChatsRuntime,
  opts: {
    boardId: string
    turnId: string
    synthesizerId: string
    mode?: ChatBoardSynthesisMode
    customPrompt?: string
    async?: boolean
  },
) {
  rt.boards.get(opts.boardId)
  const turn = syncBoardTurnLive(rt, opts.boardId, rt.boards.getTurn(opts.boardId, opts.turnId))
  const synthChar = rt.store.get(opts.synthesizerId)
  if (synthChar.groupId) {
    throw Object.assign(Error('Synthesizer must be a 1:1 Web AI character.'), { code: 'INVALID_TARGET', status: 400 })
  }
  const answers = turn.targetKeys
    .map((key) => {
      const res = turn.results[key]
      if (!res?.text?.trim()) return null
      const label = res.targetName ? `${res.targetName} (${res.vendorId || key})` : key
      return `### ${label}\n${res.text.trim()}`
    })
    .filter((item): item is string => Boolean(item))
  if (answers.length < 1) {
    throw Object.assign(Error('This Board turn has no completed answers to synthesize.'), {
      code: 'BOARD_NO_ANSWERS',
      status: 400,
    })
  }
  const mode = opts.mode ?? 'compare'
  const instruction =
    mode === 'custom' && opts.customPrompt?.trim()
      ? opts.customPrompt.trim()
      : mode === 'best'
        ? 'Synthesize the following AI responses into a single strongest, most accurate final answer, then briefly note which insights you kept and which errors or gaps you filtered out.'
        : mode === 'code_review'
          ? 'Act as a Staff Engineer reviewing the following AI answers: 1) highlight consensus best practices, 2) flag bugs, edge cases, or performance risks, and 3) recommend the strongest final engineering solution.'
          : 'Systematically compare the following AI responses to the same prompt: 1) Core consensus, 2) Key disagreements & reasoning, 3) Blind spots or inaccuracies, and 4) Overall verdict & recommendation.'
  const prompt = `${instruction}\n\n[Original Prompt]\n${turn.prompt || '(Attachment prompt)'}\n\n[AI Responses]\n\n${answers.join('\n\n---\n\n')}`
  const res = await rt.engine.sendToCharacters({
    characterIds: [synthChar.id],
    prompt,
    async: Boolean(opts.async),
  })
  return {
    ok: true as const,
    boardId: opts.boardId,
    turnId: opts.turnId,
    synthesizerId: synthChar.id,
    mode,
    runId: res.runId,
    roundId: res.roundIds?.[synthChar.id],
    results: res.results,
  }
}
