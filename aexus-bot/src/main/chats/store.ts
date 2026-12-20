import { randomUUID } from 'node:crypto'
import { ANIME_COLLECTION, distributePortraits } from '../../shared/avatars'
import type {
  ChatAccess,
  ChatCharacter,
  ChatCharacterSummary,
  ChatProviderId,
  ChatRound,
  WebAiChatGroupView,
} from '../../shared/chats'
import type { AvatarKind } from '../../shared/office'
import { activeAvatarIds } from '../avatar-catalog'
import { readStoreReadOnly } from '../store'
import {
  buildCreatedCharacterRecord,
  buildUpdatedCharacterRecord,
  chatRequestKey,
  retireRequests,
  revokedAccess,
  SAFE_CHAR_ID_RE,
  type CreateCharacterInput,
  type UpdateCharacterPatch,
} from './store-helpers'
import { ChatStorePersistence } from './store-persistence'
import {
  buildAppendedRoundCharacter,
  buildForkCharacterPayload,
  buildUpdatedRoundCharacter,
  mergeImportedRoundsCharacter,
  recoverCharacterStreamingRounds,
  sliceCharacterHistory,
} from './store-rounds'

export { chatRequestKey }

export class ChatCharacterStore {
  public readonly rootDir: string
  private readonly persistence: ChatStorePersistence

  constructor(rootDir: string) {
    this.rootDir = rootDir
    this.persistence = new ChatStorePersistence(rootDir)
  }

  list(providerId?: ChatProviderId): ChatCharacterSummary[] {
    return this.persistence.listIndividualSummaries(providerId)
  }

  listGroups(): WebAiChatGroupView[] {
    return this.persistence.listGroupViews()
  }

  getGroup(id: string, expectedRevision?: number) {
    const group = this.persistence.readGroups().find((entry) => entry.id === id)
    if (!group) throw Error('Unknown Chats group.')
    if (expectedRevision !== undefined && expectedRevision !== group.revision) {
      throw Error('Group membership changed. Review the members before sending or editing.')
    }
    return group
  }

  async saveGroup(input: {
    id?: string
    name: string
    memberIds: string[]
    expectedRevision?: number
  }): Promise<WebAiChatGroupView> {
    const name = input.name.trim()
    if (!name) throw Error('Enter a group name.')
    if (Boolean(input.id) !== (input.expectedRevision !== undefined)) {
      throw Error('Editing requires a group ID and its revision.')
    }
    const previous = input.id ? this.getGroup(input.id, input.expectedRevision) : undefined
    const id = previous?.id ?? `wcg_${randomUUID()}`
    const sessions = [...(previous?.sessions ?? [])]
    const sources = input.memberIds
      .filter((characterId) => !sessions.some((entry) => entry.characterId === characterId))
      .map((characterId) => this.get(characterId))
    if (sources.some((source) => source.groupId)) throw Error('Choose individual Chats characters as members.')
    const created: string[] = []
    try {
      for (const source of sources) {
        const session = await this.create(
          {
            name: source.name,
            providerId: source.providerId,
            accountId: source.accountId,
            color: source.color,
            customAvatar: source.customAvatar,
            ...(source.transport && source.transport !== 'mac_ax' ? { transport: source.transport } : {}),
            model: source.model,
            effort: source.effort,
            providerMode: source.providerMode,
            tools: source.tools,
            connectors: source.connectors,
            groupId: id,
          },
          source.avatar,
        )
        created.push(session.id)
        sessions.push({ characterId: source.id, sessionId: session.id })
      }
      if (previous) this.getGroup(id, previous.revision)
      const group = { id, name, revision: (previous?.revision ?? 0) + 1, memberIds: input.memberIds, sessions }
      const groups = this.persistence.readGroups()
      await this.persistence.writeGroupsAsync(
        previous ? groups.map((entry) => (entry.id === id ? group : entry)) : [...groups, group],
      )
    } catch (error) {
      await Promise.allSettled(created.map((session) => this.delete(session)))
      throw error
    }
    return this.listGroups().find((group) => group.id === id)!
  }

  async deleteGroup(id: string): Promise<{ ok: true; id: string }> {
    const groups = this.persistence.readGroups()
    const existing = groups.find((entry) => entry.id === id)
    if (!existing) {
      throw Object.assign(Error(`Unknown Chats group: ${id}`), { code: 'NOT_FOUND', status: 404 })
    }
    const remaining = groups.filter((entry) => entry.id !== id)
    await this.persistence.writeGroupsAsync(remaining)
    const childSessionIds = this.persistence.childSessionIdsForGroup(id, existing)
    await Promise.allSettled([...childSessionIds].map((sessionId) => this.delete(sessionId)))
    return { ok: true, id }
  }

  get(id: string): ChatCharacter {
    return this.persistence.loadCharacterSync(id)
  }

  getAccess(id: string): ChatAccess | undefined | null {
    if (!SAFE_CHAR_ID_RE.test(id)) return null
    try {
      return structuredClone(this.persistence.loadCharacterSync(id, false).access)
    } catch (error) {
      if ((error as { code?: string }).code === 'NOT_FOUND') return null
      throw error
    }
  }

  getOptional(id: string): ChatCharacter | null {
    try {
      return this.persistence.loadCharacterSync(id)
    } catch {
      return null
    }
  }

  async create(input: CreateCharacterInput, inheritedAvatar?: AvatarKind): Promise<ChatCharacter> {
    const record = buildCreatedCharacterRecord(input, activeAvatarIds(), inheritedAvatar)
    this.persistence.unmarkDeleted(record.id)
    return await this.persistence.stageAndEnqueueCharacterPersist(record)
  }

  async update(id: string, patch: UpdateCharacterPatch): Promise<ChatCharacter> {
    const existing = this.persistence.loadCharacterSync(id)
    const updated = buildUpdatedCharacterRecord(existing, patch, activeAvatarIds)
    return await this.persistence.stageAndEnqueueCharacterPersist(updated)
  }

  async setAccess(id: string, grants: ChatAccess['grants'], expectedRevision: number): Promise<ChatAccess> {
    const current = this.persistence.loadCharacterSync(id)
    const revision = current.access?.revision ?? 0
    if (revision !== expectedRevision) {
      throw Object.assign(Error('Chat access changed; read the current revision before saving'), {
        code: 'REVISION_CONFLICT',
        status: 409,
      })
    }
    const access = { revision: revision + 1, grants }
    await this.persistence.stageAndEnqueueCharacterPersist({ ...current, access })
    return structuredClone(access)
  }

  async delete(id: string): Promise<{ deleted: true; id: string }> {
    return await this.persistence.deleteCharacterAsync(id)
  }

  async newChat(id: string, keepHistory = false): Promise<ChatCharacter> {
    const existing = this.persistence.loadCharacterSync(id)
    const updated: ChatCharacter = {
      ...existing,
      sessionUrl: null,
      remoteConversationId: undefined,
      access: revokedAccess(existing),
      rounds: keepHistory ? existing.rounds : [],
      ...(!keepHistory ? { retiredRequestKeys: retireRequests(existing) } : {}),
      updatedAt: new Date().toISOString(),
    }
    return await this.persistence.stageAndEnqueueCharacterPersist(updated)
  }

  async fork(input: {
    id: string
    roundId?: string
    name?: string
    avatar?: string
    character?: string
    avatarStyle?: string
    color?: string
  }): Promise<ChatCharacter> {
    const source = this.persistence.loadCharacterSync(input.id)
    const { createInput, inheritedAvatar } = buildForkCharacterPayload(source, input)
    return await this.create(createInput, inheritedAvatar)
  }

  async appendRound(characterId: string, round: ChatRound): Promise<ChatCharacter> {
    const existing = this.persistence.loadCharacterSync(characterId)
    return await this.persistence.stageAndEnqueueCharacterPersist(buildAppendedRoundCharacter(existing, round))
  }

  async updateRound(
    characterId: string,
    roundId: string,
    patch: Partial<ChatRound>,
    nextSessionUrl?: string | null,
  ): Promise<ChatCharacter> {
    const existing = this.persistence.loadCharacterSync(characterId)
    const updated = buildUpdatedRoundCharacter(existing, roundId, patch, nextSessionUrl)
    return await this.persistence.stageAndEnqueueCharacterPersist(updated)
  }

  async replaceImportedRounds(
    characterId: string,
    rounds: ChatRound[],
    sessionUrl: string | null,
    model?: string,
    accountId?: string,
    remoteConversationId?: string | null,
  ): Promise<ChatCharacter> {
    const existing = this.persistence.loadCharacterSync(characterId)
    const { updated, shouldPersist } = mergeImportedRoundsCharacter(
      existing,
      this.rootDir,
      rounds,
      sessionUrl,
      model,
      accountId,
      remoteConversationId,
    )
    if (!shouldPersist) return updated
    return await this.persistence.stageAndEnqueueCharacterPersist(updated)
  }

  getHistory(
    id: string,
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
    const c = this.persistence.loadCharacterSync(id, false)
    return sliceCharacterHistory(c, limit, beforeRoundId)
  }

  recoverInterruptedRounds(): number {
    if (!this.persistence.hasAnyIndexedOrOnDiskIndex()) return 0
    const indexCharacters = this.persistence.listAllIndexCharacters()
    const migratePortraits = this.persistence.getIndexAvatarCollection() !== ANIME_COLLECTION
    const nextPortrait = distributePortraits(activeAvatarIds(), [
      ...readStoreReadOnly()
        .sessions.filter((employee) => !employee.deleting)
        .map((employee) => employee.avatar),
      ...indexCharacters.map((character) => character.avatar),
    ])
    let recovered = 0
    let anyIndexChanged = false
    const now = new Date().toISOString()

    for (const summary of indexCharacters) {
      let char: ChatCharacter
      try {
        char = this.persistence.loadCharacterSync(summary.id)
      } catch {
        continue
      }
      const { updated, recoveredCount } = recoverCharacterStreamingRounds(
        char,
        summary,
        migratePortraits,
        nextPortrait,
        now,
      )
      recovered += recoveredCount
      if (updated) {
        const staged = this.persistence.stageCharacterInMemory(updated, false)
        if (staged) {
          anyIndexChanged = true
          void this.persistence.enqueueCharacterWrite(updated.id, () =>
            this.persistence.persistCharacterFileAsync(updated.id, staged.snapshot, staged.gen),
          )
        }
      }
    }

    if (migratePortraits) {
      this.persistence.setIndexAvatarCollection(ANIME_COLLECTION)
      anyIndexChanged = true
    }

    if (anyIndexChanged) {
      this.persistence.sortIndexCharacters()
      void this.persistence.scheduleIndexWrite()
    }
    return recovered
  }

  flushSync(): void {
    this.persistence.flushSync()
  }

  async flush(): Promise<void> {
    await this.persistence.flush()
  }

  close(): void {
    this.persistence.close()
  }
}
