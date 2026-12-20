import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ANIME_COLLECTION, randomAvatar, resolveAvatar } from '../../shared/avatars'
import {
  CHAT_PROVIDER_IDS,
  type ChatAccess,
  type ChatCharacter,
  type ChatCharacterSummary,
  type ChatProviderId,
  type ChatRequestOrigin,
  type ChatRound,
  type ChatTransportMode,
} from '../../shared/chats'
import { DEFAULT_AVATAR, type AvatarKind } from '../../shared/office'
import { invalidateCachedJsonFile } from '../atomic-file'

export type IndexFile = {
  version: number
  avatarCollection?: typeof ANIME_COLLECTION
  characters: ChatCharacterSummary[]
}

export type CreateCharacterInput = {
  name: string
  providerId: ChatProviderId
  accountId?: string
  avatar?: string
  character?: string
  avatarStyle?: string
  color?: string
  model?: string
  effort?: string
  providerMode?: string
  tools?: string[]
  connectors?: string[]
  pinned?: boolean
  transport?: ChatTransportMode
  sessionUrl?: string | null
  remoteConversationId?: string
  rounds?: ChatRound[]
  forkedFromId?: string
  forkedAtRoundId?: string
  groupId?: string
  boardId?: string
  customAvatar?: true
}

export type UpdateCharacterPatch = {
  accountId?: string
  name?: string
  avatar?: string
  character?: string
  avatarStyle?: string
  color?: string
  model?: string
  effort?: string | null
  providerMode?: string | null
  tools?: string[]
  connectors?: string[]
  pinned?: boolean
  sessionUrl?: string | null
  remoteConversationId?: string | null
  resetAccess?: boolean
  transport?: ChatTransportMode
  preserveUpdatedAt?: boolean
}

export const VALID_PROVIDER_SET = new Set<string>(CHAT_PROVIDER_IDS)
export const SAFE_CHAR_ID_RE = /^cc_[a-zA-Z0-9-]{4,80}$/

export function isValidCharacterRecord(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false
  const c = v as Record<string, unknown>
  return (
    typeof c.id === 'string' &&
    typeof c.name === 'string' &&
    typeof c.providerId === 'string' &&
    Array.isArray(c.rounds)
  )
}

export function isValidIndexRecord(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false
  const idx = v as Record<string, unknown>
  return idx.version === 1 && Array.isArray(idx.characters)
}

export function chatRequestKey(request: Pick<ChatRequestOrigin, 'principal' | 'clientRequestId'>): string {
  const owner = request.principal.kind === 'agent' ? request.principal.employeeId : null
  return createHash('sha256').update(JSON.stringify([owner, request.clientRequestId])).digest('hex')
}

export function retireRequests(chat: ChatCharacter): string[] {
  return [
    ...new Set([
      ...(chat.retiredRequestKeys ?? []),
      ...chat.rounds.flatMap((round) => (round.request ? [chatRequestKey(round.request)] : [])),
    ]),
  ]
}

export function revokedAccess(c: ChatCharacter): ChatAccess {
  return { grants: [], revision: (c.access?.revision ?? 0) + 1 }
}

export function inferRemoteConversationId(
  remoteConversationId: string | null | undefined,
  sessionUrl: string | null | undefined,
): string | undefined {
  if (remoteConversationId !== undefined) {
    return remoteConversationId || undefined
  }
  if (sessionUrl) {
    return /\/(?:c|app)\/([\w-]+)/.exec(sessionUrl)?.[1] ?? undefined
  }
  return undefined
}

export function buildCreatedCharacterRecord(
  input: CreateCharacterInput,
  availableAvatars: readonly AvatarKind[],
  inheritedAvatar?: AvatarKind,
): ChatCharacter {
  if (!VALID_PROVIDER_SET.has(input.providerId)) {
    throw Error(`Unknown Web AI provider: ${input.providerId}`)
  }
  if (input.accountId && input.providerId !== 'claude_code') {
    throw Error('Account selection is available only for the Claude portal.')
  }
  const trimmedName = String(input.name || '').trim()
  if (!trimmedName) throw Error('Character name is required')

  const resolvedAvatar =
    resolveAvatar(input, availableAvatars) ??
    inheritedAvatar ??
    (() => {
      try {
        return randomAvatar(availableAvatars)
      } catch {
        return DEFAULT_AVATAR
      }
    })()

  const now = new Date().toISOString()
  const id = `cc_${randomUUID()}`
  const inferredRemoteId = inferRemoteConversationId(input.remoteConversationId, input.sessionUrl)
  return {
    id,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.boardId ? { boardId: input.boardId } : {}),
    ...(input.transport ? { transport: input.transport } : {}),
    name: trimmedName,
    avatar: resolvedAvatar,
    ...(input.avatar || input.character || input.avatarStyle || input.customAvatar ? { customAvatar: true } : {}),
    ...(input.color ? { color: input.color } : {}),
    providerId: input.providerId,
    ...(input.accountId ? { accountId: input.accountId } : {}),
    sessionUrl: input.sessionUrl ?? null,
    ...(inferredRemoteId ? { remoteConversationId: inferredRemoteId } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.providerMode ? { providerMode: input.providerMode } : {}),
    tools: Array.isArray(input.tools) ? [...new Set(input.tools)] : [],
    ...(Array.isArray(input.connectors) && input.connectors.length
      ? { connectors: [...new Set(input.connectors)] }
      : {}),
    ...(input.pinned ? { pinned: true } : {}),
    ...(input.forkedFromId ? { forkedFromId: input.forkedFromId } : {}),
    ...(input.forkedAtRoundId ? { forkedAtRoundId: input.forkedAtRoundId } : {}),
    createdAt: now,
    updatedAt: now,
    rounds: Array.isArray(input.rounds) ? structuredClone(input.rounds) : [],
  }
}

export function buildUpdatedCharacterRecord(
  existing: ChatCharacter,
  patch: UpdateCharacterPatch,
  availableAvatars: () => readonly AvatarKind[],
): ChatCharacter {
  if (patch.transport === 'mac_ax' && (existing.providerId !== 'chatgpt' || existing.groupId)) {
    throw Error('Mac Accessibility is available for individual ChatGPT conversations.')
  }
  const nextAvatar =
    patch.avatar !== undefined || patch.character !== undefined || patch.avatarStyle !== undefined
      ? resolveAvatar(patch, availableAvatars()) ?? existing.avatar
      : existing.avatar

  if (
    patch.accountId !== undefined &&
    (existing.providerId !== 'claude_code' || (existing.accountId && existing.accountId !== patch.accountId))
  ) {
    throw Error('工作台账号绑定不能更改')
  }
  return {
    ...existing,
    ...(patch.accountId ? { accountId: patch.accountId } : {}),
    ...(patch.name !== undefined ? { name: String(patch.name).trim() || existing.name } : {}),
    avatar: nextAvatar,
    ...(patch.avatar || patch.character || patch.avatarStyle ? { customAvatar: true } : {}),
    ...(patch.color !== undefined ? { color: patch.color } : {}),
    ...(patch.model !== undefined ? { model: patch.model } : {}),
    ...(patch.effort !== undefined ? { effort: patch.effort || undefined } : {}),
    ...(patch.providerMode !== undefined ? { providerMode: patch.providerMode || undefined } : {}),
    ...(patch.transport !== undefined ? { transport: patch.transport } : {}),
    ...(patch.tools !== undefined ? { tools: [...new Set(patch.tools)] } : {}),
    ...(patch.connectors !== undefined ? { connectors: [...new Set(patch.connectors)] } : {}),
    ...(patch.pinned !== undefined ? { pinned: patch.pinned ? true : undefined } : {}),
    ...(patch.sessionUrl !== undefined ? { sessionUrl: patch.sessionUrl } : {}),
    ...(patch.remoteConversationId !== undefined
      ? { remoteConversationId: patch.remoteConversationId || undefined }
      : {}),
    ...(patch.resetAccess ? { access: revokedAccess(existing) } : {}),
    updatedAt: patch.preserveUpdatedAt ? existing.updatedAt : new Date().toISOString(),
  }
}

export function summarizeCharacter(c: ChatCharacter): ChatCharacterSummary {
  const last = c.rounds[c.rounds.length - 1]
  return {
    id: c.id,
    ...(c.groupId ? { groupId: c.groupId } : {}),
    ...(c.boardId ? { boardId: c.boardId } : {}),
    ...(c.transport ? { transport: c.transport } : {}),
    name: c.name,
    avatar: c.avatar,
    ...(c.customAvatar ? { customAvatar: true } : {}),
    ...(c.color ? { color: c.color } : {}),
    providerId: c.providerId,
    ...(c.accountId ? { accountId: c.accountId } : {}),
    sessionUrl: c.sessionUrl,
    ...(c.remoteConversationId ? { remoteConversationId: c.remoteConversationId } : {}),
    ...(c.model ? { model: c.model } : {}),
    ...(c.effort ? { effort: c.effort } : {}),
    ...(c.providerMode ? { providerMode: c.providerMode } : {}),
    tools: [...c.tools],
    ...(c.connectors?.length ? { connectors: [...c.connectors] } : {}),
    ...(c.pinned ? { pinned: true } : {}),
    ...(c.forkedFromId ? { forkedFromId: c.forkedFromId } : {}),
    ...(c.forkedAtRoundId ? { forkedAtRoundId: c.forkedAtRoundId } : {}),
    roundCount: c.rounds.length,
    ...(c.access ? { access: structuredClone(c.access) } : {}),
    ...(last
      ? {
          lastRoundStatus: last.status,
          lastPrompt: last.prompt.slice(0, 140),
          lastAssistantPreview: last.assistantText
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => alt || '🖼')
            .slice(0, 180),
        }
      : {}),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  }
}

export function cloneSummary(s: ChatCharacterSummary): ChatCharacterSummary {
  return {
    ...s,
    tools: [...s.tools],
    ...(s.connectors ? { connectors: [...s.connectors] } : {}),
    ...(s.access
      ? { access: { revision: s.access.revision, grants: s.access.grants.map((g) => ({ ...g })) } }
      : {}),
  }
}

/**
 * Non-blocking atomic JSON persistence using `fs.promises` (temp write with `0o600`, `sync()`,
 * `.previous` rotation, and atomic `rename`), keeping synchronous `atomicJson` strictly for `flushSync()`.
 * Calls `fs.promises.*` dynamically via default `fs` import so test suites instrumenting `fs.promises.rename`
 * observe exact atomic rename counts.
 */
export async function writeJsonFileAsync(file: string, value: unknown, previous = true): Promise<void> {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) throw Error('Cannot persist undefined JSON')
  const contents = serialized + '\n'

  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const existingStat = await fs.promises.lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null
    throw err
  })
  if (existingStat?.isSymbolicLink()) {
    throw Error(`Refusing a state-file symlink: ${file}`)
  }

  const temp = `${file}.${randomUUID()}.tmp`
  const prevFile = `${file}.previous`
  const prevTemp = `${prevFile}.${randomUUID()}.tmp`
  try {
    const handle = await fs.promises.open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(contents, { encoding: 'utf8' })
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (previous && existingStat) {
      try {
        await fs.promises.link(file, prevTemp)
      } catch {
        await fs.promises.copyFile(file, prevTemp, fs.constants.COPYFILE_EXCL).catch(() => {})
      }
      await fs.promises.rename(prevTemp, prevFile).catch(() => {})
    }
    await fs.promises.rename(temp, file)
    invalidateCachedJsonFile(file)
  } finally {
    await fs.promises.rm(temp, { force: true }).catch(() => {})
    await fs.promises.rm(prevTemp, { force: true }).catch(() => {})
  }
}
