import type { ChatBoardQuickSlot } from '../../shared/chats'
import { isAppAdministrator, requireAppAdministrator } from '../application-authority'
import { requestContext } from '../authorization'
import { ensureChatsRuntime } from '../chats'
import {
  assertGrantedBoard,
  boardAccess,
  buildBoardView,
  canUseBoard,
  getBoardRequest,
  projectBoardForEmployee,
  projectBoardTurnForEmployee,
  quickSendBoardTurn,
  readGrantedBoard,
  sendBoardTurn,
  stopBoardRuns,
  submitBoardRequest,
  syncBoardTurnLive,
  synthesizeBoardTurn,
  validateBoardTargetKeys,
  waitForBoardRequest,
} from '../chats/boards'
import type { DomainModule } from '../core/dispatch/types'

export const chatsBoardsHandlers: DomainModule['handlers'] = {
  'chats.board-engine-get': async ({ args: a }) => (await ensureChatsRuntime()).boardEngines.get(a.id),
  'chats.board-engine-preview': async ({ args: a }) => (await ensureChatsRuntime()).boardEngines.preview(a.id, a.spec, a.rule, a.input, a.eventId),
  'chats.board-engine-save': async ({ args: a }) => (await ensureChatsRuntime()).boardEngines.save(a.id, a.spec, a.expectedRevision),
  'chats.board-engine-enable': async ({ args: a }) => (await ensureChatsRuntime()).boardEngines.enable(a.id, a.enabled, a.expectedRevision),
  'chats.board-engine-run': async ({ args: a }) => (await ensureChatsRuntime()).boardEngines.run(a.id, a.rule, a.expectedRevision, a.requestId, a.input),
  'chats.board-engine-emit': async ({ args: a }) => (await ensureChatsRuntime()).boardEngines.emitSignal(a.id, a.event, a.eventId, a.input),
  'chats.board-engine-stop': async ({ args: a }) => (await ensureChatsRuntime()).boardEngines.stop(a.id, a.runId),
  'chats.board-engine-history': async ({ args: a }) => (await ensureChatsRuntime()).boardEngines.history(a.id, a.runId, a.limit),
  'chats.board-engine-delete': async ({ args: a }) => (await ensureChatsRuntime()).boardEngines.remove(a.id, a.expectedRevision),
  'chats.board-list': async () => {
    const rt = await ensureChatsRuntime()
    const { principal } = requestContext()
    const all = rt.boards.list()
    if (isAppAdministrator(principal)) {
      return { boards: all.map((board) => buildBoardView(rt, board)) }
    }
    return {
      boards: all
        .filter((board) => canUseBoard(board.access, principal, 'read'))
        .map((board) => projectBoardForEmployee(rt, board, principal)),
    }
  },
  'chats.board-get': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    const { principal } = requestContext()
    const board = readGrantedBoard(rt, String(a.id), 'read')
    if (isAppAdministrator(principal)) return buildBoardView(rt, board)
    return projectBoardForEmployee(rt, board, principal)
  },
  'chats.board-save': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    if (Array.isArray(a.targetKeys) && a.targetKeys.length > 0) {
      validateBoardTargetKeys(rt, a.targetKeys as string[])
    }
    const saved = rt.boards.save({
      id: a.id,
      name: String(a.name),
      description: a.description,
      icon: a.icon,
      accent: a.accent,
      targetKeys: Array.isArray(a.targetKeys) ? (a.targetKeys as string[]) : undefined,
      mutedKeys: Array.isArray(a.mutedKeys) ? (a.mutedKeys as string[]) : undefined,
      defaultSlots: Array.isArray(a.defaultSlots) ? (a.defaultSlots as ChatBoardQuickSlot[]) : undefined,
      freshPerSend: typeof a.freshPerSend === 'boolean' ? a.freshPerSend : undefined,
      columns: a.columns,
      systemPrefix: a.systemPrefix,
      pinned: typeof a.pinned === 'boolean' ? a.pinned : undefined,
      expectedRevision: a.expectedRevision,
    })
    publishEvent('chats:changed', { kind: 'boards', boardId: saved.id })
    return buildBoardView(rt, saved)
  },
  'chats.board-delete': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    const id = String(a.id)
    try {
      stopBoardRuns(rt, id)
    } catch {
      /* ignore if board missing so delete raises NOT_FOUND */
    }
    rt.boardEngines.remove(id)
    const res = rt.boards.delete(id)
    publishEvent('chats:changed', { kind: 'boards', boardId: id })
    return res
  },
  'chats.board-member-add': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    const targetKeys = Array.isArray(a.targetKeys) ? (a.targetKeys as string[]) : []
    validateBoardTargetKeys(rt, targetKeys)
    const updated = rt.boards.addMembers(String(a.id), targetKeys, a.expectedRevision)
    publishEvent('chats:changed', { kind: 'boards', boardId: updated.id })
    return buildBoardView(rt, updated)
  },
  'chats.board-member-remove': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    const targetKeys = Array.isArray(a.targetKeys) ? (a.targetKeys as string[]) : []
    const updated = rt.boards.removeMembers(String(a.id), targetKeys, a.expectedRevision)
    publishEvent('chats:changed', { kind: 'boards', boardId: updated.id })
    return buildBoardView(rt, updated)
  },
  'chats.board-access': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    const result = boardAccess(rt, String(a.id), a.grants, a.expectedRevision)
    if (a.grants !== undefined) {
      publishEvent('chats:changed', { kind: 'board-access', boardId: String(a.id) })
    }
    return result
  },
  'chats.board-send': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    const skills = Array.isArray(a.skillIds) && a.skillIds.length ? rt.skills.resolveRefs(a.skillIds as string[]) : undefined
    return await sendBoardTurn(rt, {
      boardId: String(a.id),
      prompt: typeof a.prompt === 'string' ? a.prompt : '',
      attachments: Array.isArray(a.attachments) ? (a.attachments as string[]) : undefined,
      ...(skills?.length ? { skills } : {}),
      ...(Array.isArray(a.composerSelections) && a.composerSelections.length ? { composerSelections: a.composerSelections } : {}),
      targetKeys: Array.isArray(a.targetKeys) ? (a.targetKeys as string[]) : undefined,
      spawnFresh: Boolean(a.spawnFresh),
      usePrefix: a.usePrefix !== false,
      async: Boolean(a.async),
      publishEvent,
    })
  },
  'chats.board-quick-send': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    const skills = Array.isArray(a.skillIds) && a.skillIds.length ? rt.skills.resolveRefs(a.skillIds as string[]) : undefined
    return await quickSendBoardTurn(rt, {
      boardId: a.boardId ? String(a.boardId) : undefined,
      boardName: a.boardName ? String(a.boardName) : undefined,
      slots: Array.isArray(a.slots) ? (a.slots as ChatBoardQuickSlot[]) : [],
      prompt: typeof a.prompt === 'string' ? a.prompt : '',
      attachments: Array.isArray(a.attachments) ? (a.attachments as string[]) : undefined,
      ...(skills?.length ? { skills } : {}),
      ...(Array.isArray(a.composerSelections) && a.composerSelections.length ? { composerSelections: a.composerSelections } : {}),
      replaceTargets: Boolean(a.replaceTargets),
      includeExisting: Boolean(a.includeExisting),
      usePrefix: a.usePrefix !== false,
      async: Boolean(a.async),
      publishEvent,
    })
  },
  'chats.board-stop': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    if (!a.turnId && !a.targetKey) rt.boardEngines.stop(String(a.id))
    return stopBoardRuns(rt, String(a.id), {
      turnId: a.turnId,
      targetKey: a.targetKey,
      publishEvent,
    })
  },
  'chats.board-history': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    const admin = isAppAdministrator()
    const boardId = String(a.id)
    assertGrantedBoard(rt, boardId, 'read')
    const page = rt.boards.getHistory(boardId, admin ? (a.limit ?? 50) : Math.min(a.limit ?? 30, 100), a.beforeTurnId)
    const turns = page.turns.map((turn) => syncBoardTurnLive(rt, boardId, turn))
    return {
      id: boardId,
      turns: admin ? turns : turns.map(projectBoardTurnForEmployee),
      nextBeforeTurnId: page.nextBeforeTurnId,
      totalTurns: page.totalTurns,
      ...(admin ? { clearedAt: page.clearedAt, deletedTurnIds: page.deletedTurnIds } : {}),
    }
  },
  'chats.board-turn': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    const admin = isAppAdministrator()
    const boardId = String(a.id)
    assertGrantedBoard(rt, boardId, 'read')
    const turn = syncBoardTurnLive(rt, boardId, rt.boards.getTurn(boardId, String(a.turnId)))
    return admin ? turn : projectBoardTurnForEmployee(turn)
  },
  'chats.board-turn-save': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    const boardId = String(a.id)
    const saved = rt.boards.upsertTurn(boardId, {
      turnId: String(a.turnId),
      prompt: typeof a.prompt === 'string' ? a.prompt : undefined,
      wirePrompt: typeof a.wirePrompt === 'string' ? a.wirePrompt : undefined,
      turnKind: a.turnKind,
      quotedRef: a.quotedRef === null ? null : a.quotedRef,
      winnerKey: a.winnerKey === null ? null : typeof a.winnerKey === 'string' ? a.winnerKey : undefined,
      appliedPrefix: typeof a.appliedPrefix === 'string' ? a.appliedPrefix : undefined,
      skills: Array.isArray(a.skills) ? a.skills : undefined,
      targetKeys: Array.isArray(a.targetKeys) ? (a.targetKeys as string[]) : undefined,
      results: a.results && typeof a.results === 'object' ? a.results : undefined,
      createdAt: typeof a.createdAt === 'number' ? a.createdAt : undefined,
    })
    publishEvent('chats:changed', { kind: 'board-turn', boardId, turnId: saved.id })
    return saved
  },
  'chats.board-clear-history': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    const boardId = String(a.id)
    const res = rt.boards.clearHistory(boardId, a.turnId)
    publishEvent('chats:changed', {
      kind: 'board-turn',
      boardId,
      cleared: true,
      ...(a.turnId ? { turnId: String(a.turnId) } : {}),
    })
    return res
  },
  'chats.board-synthesize': async ({ args: a }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    return await synthesizeBoardTurn(rt, {
      boardId: String(a.id),
      turnId: String(a.turnId),
      synthesizerId: String(a.synthesizerId),
      mode: a.mode,
      customPrompt: a.customPrompt,
      async: Boolean(a.async),
    })
  },
  'chats.board-request': async ({ args: a, publishEvent }) => {
    const rt = await ensureChatsRuntime()
    return await submitBoardRequest(
      rt,
      String(a.id),
      String(a.prompt),
      String(a.clientRequestId),
      Array.isArray(a.targetKeys) ? (a.targetKeys as string[]) : undefined,
      publishEvent,
      Array.isArray(a.skillIds) ? (a.skillIds as string[]) : undefined,
    )
  },
  'chats.board-request-status': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await waitForBoardRequest(rt, String(a.id), String(a.clientRequestId), a.waitSeconds)
  },
  'chats.board-request-cancel': async ({ args: a, publishEvent }) => {
    const rt = await ensureChatsRuntime()
    return getBoardRequest(rt, String(a.id), String(a.clientRequestId), true, publishEvent)
  },
}
