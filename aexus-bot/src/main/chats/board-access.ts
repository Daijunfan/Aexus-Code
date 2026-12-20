import type {
  ChatAccess,
  ChatAccessLevel,
  ChatBoardDefinition,
  ChatBoardTargetResult,
  ChatBoardTargetSummary,
  ChatBoardTurn,
  ChatBoardView,
} from '../../shared/chats'
import { detectCharacterModeId, getProviderProfile } from '../../shared/chats-capabilities'
import type { PrincipalRef } from '../../shared/management'
import { isAppAdministrator } from '../application-authority'
import { authorize, requestContext } from '../authorization'
import { botGroup } from '../bot-workers'
import { readStoreReadOnly } from '../store'
import { EMPTY_ACCESS } from './board-normalization'
import type { ChatsRuntime } from './index'

export type BoardCallerContext = ReturnType<typeof requestContext>

export function canUseBoard(access: ChatAccess | undefined, principal: PrincipalRef, level: ChatAccessLevel): boolean {
  if (isAppAdministrator(principal)) return true
  return (
    principal.kind === 'agent' &&
    access?.grants.some(
      (grant) => grant.employeeId === principal.employeeId && (level === 'read' || grant.level === 'send'),
    ) === true
  )
}

export function denyBoard(level: ChatAccessLevel): never {
  throw Object.assign(
    Error(level === 'send' ? 'Board send authorization required' : 'Board read authorization required'),
    { code: 'CHATS_BOARD_ACCESS_REQUIRED', status: 403 },
  )
}

export function assertGrantedBoard(rt: ChatsRuntime, id: string, level: ChatAccessLevel = 'read'): void {
  const { principal } = requestContext()
  if (isAppAdministrator(principal)) return
  const access = rt.boards.getAccess(id)
  if (access === null || !canUseBoard(access, principal, level)) denyBoard(level)
}

export function readGrantedBoard(rt: ChatsRuntime, id: string, level: ChatAccessLevel = 'read'): ChatBoardDefinition {
  assertGrantedBoard(rt, id, level)
  return rt.boards.get(id)
}

export function checkBoardRequestAccess(rt: ChatsRuntime, boardId: string, revision: number, caller: BoardCallerContext): void {
  authorize('chats.board-request', {}, undefined, caller)
  const access = rt.boards.getAccess(boardId)
  if (access === null || (access?.revision ?? 0) !== revision || !canUseBoard(access, caller.principal, 'send')) {
    denyBoard('send')
  }
}

export function boardAccess(
  rt: ChatsRuntime,
  id: string,
  grants?: ChatAccess['grants'],
  expectedRevision?: number,
) {
  const board = rt.boards.get(id)
  const current = board.access ?? EMPTY_ACCESS
  const employees = new Set(readStoreReadOnly().sessions.filter((card) => !card.deleting).map((card) => card.id))
  if (grants === undefined) {
    return { id, revision: current.revision, grants: current.grants.filter((g) => employees.has(g.employeeId)) }
  }
  if (!Number.isSafeInteger(expectedRevision)) {
    throw Error('expectedRevision is required when replacing Board grants')
  }
  const selected = new Set<string>()
  for (const grant of grants) {
    if (!employees.has(grant.employeeId)) throw Error('Unknown employee: ' + grant.employeeId)
    if (selected.has(grant.employeeId)) throw Error('Choose one grant per employee')
    selected.add(grant.employeeId)
  }
  return { id, ...rt.boards.setAccess(id, grants, expectedRevision!) }
}

export function validateBoardTargetKeys(rt: ChatsRuntime, targetKeys: string[]): void {
  for (const key of targetKeys) {
    if (key.startsWith('web:')) {
      const charId = key.slice(4)
      const ch = rt.store.getOptional(charId)
      if (!ch || ch.groupId) {
        throw Object.assign(Error(`Unknown 1:1 Web AI session target: ${key}`), { code: 'INVALID_TARGET', status: 400 })
      }
    } else if (key.startsWith('bot:')) {
      const groupId = key.slice(4)
      if (!botGroup(groupId)) {
        throw Object.assign(Error(`Unknown Cloud Bot target: ${key}`), { code: 'INVALID_TARGET', status: 400 })
      }
    } else {
      throw Object.assign(Error(`Invalid Board target key (expected web:<id> or bot:<id>): ${key}`), {
        code: 'INVALID_TARGET',
        status: 400,
      })
    }
  }
}

export function resolveBoardTargets(rt: ChatsRuntime, board: ChatBoardDefinition): ChatBoardTargetSummary[] {
  const muted = new Set(board.mutedKeys ?? [])
  const targets: ChatBoardTargetSummary[] = []
  for (const key of board.targetKeys) {
    if (key.startsWith('web:')) {
      const charId = key.slice(4)
      const ch = rt.store.getOptional(charId)
      if (!ch || ch.groupId) continue
      const profile = getProviderProfile(ch.providerId)
      const resolvedModeId = detectCharacterModeId(ch.providerId, ch.providerMode, ch.tools, ch.effort)
      targets.push({
        key,
        kind: 'web',
        id: ch.id,
        name: ch.name,
        vendorId: ch.providerId,
        vendorLabel: profile.shortLabel,
        ...(ch.model ? { model: ch.model } : {}),
        ...(resolvedModeId && resolvedModeId !== 'chat' ? { providerMode: resolvedModeId } : {}),
        ...(muted.has(key) ? { muted: true } : {}),
      })
    } else if (key.startsWith('bot:')) {
      const groupId = key.slice(4)
      const bg = botGroup(groupId)
      if (!bg?.bot) continue
      const vendorId = bg.bot.provider === 'grok' ? 'grok' : 'dots'
      targets.push({
        key,
        kind: 'bot',
        id: bg.id,
        name: bg.name,
        vendorId,
        vendorLabel: bg.bot.provider === 'grok' ? 'Grok Bot' : 'Dot',
        ...(muted.has(key) ? { muted: true } : {}),
      })
    }
  }
  return targets
}

export function buildBoardView(rt: ChatsRuntime, board: ChatBoardDefinition): ChatBoardView {
  const stats = rt.boards.turnStats(board.id)
  return {
    ...board,
    targets: resolveBoardTargets(rt, board),
    ...stats,
  }
}

export function projectBoardForEmployee(rt: ChatsRuntime, board: ChatBoardDefinition, principal: PrincipalRef) {
  const stats = rt.boards.turnStats(board.id)
  const targets = resolveBoardTargets(rt, board).map(({ key, kind, name, vendorId, vendorLabel, model, providerMode, muted }) => ({
    key,
    kind,
    name,
    vendorId,
    ...(vendorLabel ? { vendorLabel } : {}),
    ...(model ? { model } : {}),
    ...(providerMode ? { providerMode } : {}),
    ...(muted ? { muted } : {}),
  }))
  return {
    id: board.id,
    name: board.name,
    description: board.description ?? '',
    icon: board.icon,
    accent: board.accent,
    columns: board.columns,
    targetKeys: targets.map((t) => t.key),
    targets,
    memberCount: targets.length,
    turnCount: stats.turnCount,
    latestTurnId: stats.latestTurnId,
    accessLevel: canUseBoard(board.access, principal, 'send') ? ('send' as const) : ('read' as const),
    updatedAt: board.updatedAt,
  }
}

export function projectBoardTurnForEmployee(turn: ChatBoardTurn) {
  const results: Record<
    string,
    {
      status: ChatBoardTargetResult['status']
      targetName?: string
      vendorId?: string
      text: string
      thinkingText?: string
      citations?: ChatBoardTargetResult['citations']
      latencyMs?: number
      error?: string
      updatedAt: number
    }
  > = {}
  for (const [key, res] of Object.entries(turn.results)) {
    results[key] = {
      status: res.status,
      ...(res.targetName ? { targetName: res.targetName } : {}),
      ...(res.vendorId ? { vendorId: res.vendorId } : {}),
      text: res.text,
      ...(res.thinkingText ? { thinkingText: res.thinkingText } : {}),
      ...(res.citations?.length ? { citations: res.citations } : {}),
      ...(typeof res.latencyMs === 'number' ? { latencyMs: res.latencyMs } : {}),
      ...(res.error ? { error: res.error } : {}),
      updatedAt: res.updatedAt,
    }
  }
  return {
    id: turn.id,
    boardId: turn.boardId,
    prompt: turn.prompt,
    ...(turn.turnKind ? { turnKind: turn.turnKind } : {}),
    ...(turn.winnerKey ? { winnerKey: turn.winnerKey } : {}),
    ...(turn.appliedPrefix ? { appliedPrefix: turn.appliedPrefix } : {}),
    ...(turn.skills?.length
      ? {
          skills: turn.skills.map(({ slug, name, icon, accent, description }) => ({
            id: slug,
            slug,
            name,
            ...(icon ? { icon } : {}),
            ...(accent ? { accent } : {}),
            ...(description ? { description } : {}),
          })),
        }
      : {}),
    targetKeys: turn.targetKeys,
    results,
    createdAt: turn.createdAt,
    updatedAt: turn.updatedAt,
  }
}
