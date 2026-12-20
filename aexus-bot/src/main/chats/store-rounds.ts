import path from 'node:path'
import type {
  ChatCharacter,
  ChatCharacterSummary,
  ChatProviderId,
  ChatRound,
  ChatTransportMode,
} from '../../shared/chats'
import { isAnimeAvatar, type AvatarKind } from '../../shared/office'
import { archiveReplyImages } from './attachments'
import { inferRemoteConversationId, retireRequests, revokedAccess } from './store-helpers'

export type ForkCreateInput = {
  name: string
  providerId: ChatProviderId
  accountId?: string
  customAvatar?: true
  avatar?: string
  character?: string
  avatarStyle?: string
  color?: string
  model?: string
  effort?: string
  providerMode?: string
  tools: string[]
  connectors?: string[]
  transport?: ChatTransportMode
  sessionUrl: null
  rounds: ChatRound[]
  forkedFromId: string
  forkedAtRoundId?: string
}

export function buildForkCharacterPayload(
  source: ChatCharacter,
  input: {
    id: string
    roundId?: string
    name?: string
    avatar?: string
    character?: string
    avatarStyle?: string
    color?: string
  },
): { createInput: ForkCreateInput; inheritedAvatar: AvatarKind } {
  let slicedRounds: ChatRound[]
  let forkedAtRoundId: string | undefined

  if (input.roundId) {
    const idx = source.rounds.findIndex((r) => r.id === input.roundId)
    if (idx < 0) {
      throw Object.assign(Error(`Round ${input.roundId} not found on character ${input.id}`), {
        code: 'ROUND_NOT_FOUND',
        status: 404,
      })
    }
    slicedRounds = structuredClone(source.rounds.slice(0, idx + 1))
    forkedAtRoundId = input.roundId
  } else {
    slicedRounds = structuredClone(source.rounds)
    forkedAtRoundId = source.rounds[source.rounds.length - 1]?.id
  }

  return {
    createInput: {
      name: input.name?.trim() || `${source.name} (Fork)`,
      providerId: source.providerId,
      accountId: source.accountId,
      customAvatar: source.customAvatar,
      avatar: input.avatar,
      character: input.character,
      avatarStyle: input.avatarStyle,
      color: input.color ?? source.color,
      model: source.model,
      effort: source.effort,
      providerMode: source.providerMode,
      tools: [...source.tools],
      connectors: source.connectors ? [...source.connectors] : undefined,
      transport: source.transport,
      // Strict 1:1 isolation: forked clone starts with sessionUrl: null
      sessionUrl: null,
      rounds: slicedRounds.map(({ request: _request, ...round }) => round),
      forkedFromId: source.id,
      ...(forkedAtRoundId ? { forkedAtRoundId } : {}),
    },
    inheritedAvatar: source.avatar,
  }
}

export function buildAppendedRoundCharacter(existing: ChatCharacter, round: ChatRound): ChatCharacter {
  return {
    ...existing,
    rounds: [...existing.rounds, structuredClone(round)],
    updatedAt: new Date().toISOString(),
  }
}

export function buildUpdatedRoundCharacter(
  existing: ChatCharacter,
  roundId: string,
  patch: Partial<ChatRound>,
  nextSessionUrl?: string | null,
): ChatCharacter {
  const now = new Date().toISOString()
  const nextRounds = existing.rounds.map((r) => {
    if (r.id !== roundId) return r
    const merged: Record<string, unknown> = { ...r, ...patch, updatedAt: now }
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete merged[k]
    }
    return merged as unknown as ChatRound
  })
  return {
    ...existing,
    ...(nextSessionUrl !== undefined ? { sessionUrl: nextSessionUrl } : {}),
    rounds: nextRounds,
    updatedAt: now,
  }
}

export function mergeImportedRoundsCharacter(
  existing: ChatCharacter,
  rootDir: string,
  rounds: ChatRound[],
  sessionUrl: string | null,
  model?: string,
  accountId?: string,
  remoteConversationId?: string | null,
): { updated: ChatCharacter; shouldPersist: boolean } {
  // The website can show only a tail of a long thread. Keep local-only turns, IDs, attachments
  // and branches. Match occurrences, so two identical user turns are still two turns.
  const merged = [...existing.rounds]
  const matches = new Map<string, number[]>()
  for (const [i, old] of existing.rounds.entries()) {
    const list = matches.get(old.prompt) ?? []
    list.push(i)
    matches.set(old.prompt, list)
  }
  let changed = false
  for (const round of rounds) {
    const candidates = matches.get(round.prompt)
    const exact =
      candidates?.findIndex((i) => {
        const previous = merged[i].assistantText
        if (previous === round.assistantText) return true
        return (
          Boolean(round.replyDocuments?.some((d) => d.attachment?.isImage)) &&
          previous.includes('data:image/') &&
          archiveReplyImages(previous, path.join(rootDir, 'attachments')).text === round.assistantText
        )
      }) ?? -1
    const partial =
      exact >= 0
        ? exact
        : candidates?.findIndex((i) => {
            const old = merged[i]
            return (
              old.status !== 'streaming' &&
              (!old.assistantText ||
                ((old.status === 'interrupted' || old.status === 'error') &&
                  round.assistantText.startsWith(old.assistantText)))
            )
          }) ?? -1
    const index = partial < 0 ? undefined : candidates?.splice(partial, 1)[0]
    if (index === undefined) {
      merged.push(round)
    } else {
      if (exact >= 0 || !round.assistantText) continue
      merged[index] = {
        ...merged[index],
        assistantText: round.assistantText,
        status: round.status,
        ...(round.replyDocuments ? { replyDocuments: round.replyDocuments } : {}),
        error: round.error,
        updatedAt: round.updatedAt,
        sessionUrl: round.sessionUrl,
      }
    }
    changed = true
  }
  if (!changed && existing.sessionUrl === sessionUrl) {
    return { updated: structuredClone(existing), shouldPersist: false }
  }
  const inferredRemoteId = inferRemoteConversationId(remoteConversationId, sessionUrl)
  const updated: ChatCharacter = {
    ...existing,
    ...(accountId ? { accountId } : {}),
    sessionUrl,
    remoteConversationId: inferredRemoteId,
    access: revokedAccess(existing),
    retiredRequestKeys: retireRequests(existing),
    ...(model ? { model } : {}),
    rounds: structuredClone(merged),
    updatedAt: new Date().toISOString(),
  }
  return { updated, shouldPersist: true }
}

export function sliceCharacterHistory(
  c: ChatCharacter,
  limit?: number,
  beforeRoundId?: string,
): {
  id: string
  name: string
  providerId: ChatProviderId
  sessionUrl: string | null
  rounds: ChatRound[]
  nextBeforeRoundId: string | null
} {
  const end = beforeRoundId ? c.rounds.findIndex((round) => round.id === beforeRoundId) : c.rounds.length
  if (end < 0) throw Object.assign(Error('Unknown round cursor'), { code: 'ROUND_NOT_FOUND', status: 404 })
  const start = limit ? Math.max(0, end - limit) : 0
  const rounds = structuredClone(c.rounds.slice(start, end))
  return {
    id: c.id,
    name: c.name,
    providerId: c.providerId,
    sessionUrl: c.sessionUrl,
    rounds,
    nextBeforeRoundId: start > 0 ? rounds[0]?.id ?? null : null,
  }
}

export function recoverCharacterStreamingRounds(
  char: ChatCharacter,
  summary: ChatCharacterSummary,
  migratePortraits: boolean,
  nextPortrait: () => AvatarKind,
  now: string,
): { updated: ChatCharacter | null; recoveredCount: number } {
  let changed = false
  let recoveredCount = 0
  const nextRounds = char.rounds.map((r) => {
    if (r.status === 'streaming') {
      changed = true
      recoveredCount++
      return {
        ...r,
        status: 'interrupted' as const,
        error: r.error || 'Interrupted by Core restart',
        updatedAt: now,
      }
    }
    return r
  })
  const retired = migratePortraits && !char.customAvatar && !isAnimeAvatar(char.avatar)
  if (changed || retired || (migratePortraits && summary.avatar !== char.avatar)) {
    const updated: ChatCharacter = {
      ...char,
      ...(retired ? { avatar: nextPortrait() } : {}),
      rounds: nextRounds,
      updatedAt: changed ? now : char.updatedAt,
    }
    return { updated, recoveredCount }
  }
  return { updated: null, recoveredCount }
}
