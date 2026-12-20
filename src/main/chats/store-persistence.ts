import fs from 'node:fs'
import path from 'node:path'
import type {
  ChatCharacter,
  ChatCharacterSummary,
  ChatProviderId,
  WebAiChatGroup,
  WebAiChatGroupView,
} from '../../shared/chats'
import { atomicJson, invalidateCachedJsonFile, readJson, registerFlushHook } from '../atomic-file'
import {
  cloneSummary,
  isValidCharacterRecord,
  isValidIndexRecord,
  SAFE_CHAR_ID_RE,
  summarizeCharacter,
  writeJsonFileAsync,
  type IndexFile,
} from './store-helpers'

export class ChatStorePersistence {
  public readonly rootDir: string
  public readonly indexPath: string
  private readonly groupsPath: string
  private readonly cache = new Map<string, ChatCharacter>()
  private readonly deletedIds = new Set<string>()
  private readonly writeQueues = new Map<string, Promise<void>>()
  private readonly charWriteGen = new Map<string, number>()
  private readonly dirtyCharacters = new Set<string>()
  private indexCache: IndexFile
  private indexQueue: Promise<void> = Promise.resolve()
  private indexPendingPromise: Promise<void> | null = null
  private indexWriteGen = 0
  private indexDirty = false
  private groupsCache: WebAiChatGroup[] | null = null
  private groupsQueue: Promise<void> = Promise.resolve()
  private groupsWriteGen = 0
  private groupsDirty = false
  private unregisterFlush: (() => void) | null = null

  constructor(rootDir: string) {
    this.rootDir = rootDir
    this.indexPath = path.join(rootDir, 'index.json')
    this.groupsPath = path.join(rootDir, 'groups.json')
    this.indexCache = { version: 1, characters: [] }

    // A crash between writing a thread and publishing its index must not hide the thread.
    if (fs.existsSync(rootDir)) {
      const index = this.readIndexFromDisk()
      const known = new Set(index.characters.map((c) => c.id))
      for (const name of fs.readdirSync(rootDir)) {
        const id = name.slice(0, -5)
        if (!name.endsWith('.json') || !SAFE_CHAR_ID_RE.test(id) || known.has(id)) continue
        let chat: ChatCharacter | null = null
        try {
          chat = this.loadCharacterSync(id)
        } catch {
          chat = null
        }
        if (chat && chat.id === id) {
          index.characters.push(summarizeCharacter(chat))
        }
      }
      index.characters.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      this.indexCache = index
      if (index.characters.length > known.size) {
        void this.scheduleIndexWrite()
      }
    }
    this.unregisterFlush = registerFlushHook(() => {
      this.flushSync()
    })
  }

  characterPath(id: string): string {
    if (!SAFE_CHAR_ID_RE.test(id)) {
      throw Error(`Invalid chat character ID: ${id}`)
    }
    return path.join(this.rootDir, `${id}.json`)
  }

  readIndexFromDisk(): IndexFile {
    return readJson<IndexFile>(this.indexPath, () => ({ version: 1, characters: [] }), isValidIndexRecord)
  }

  writeIndexAtomicSync(
    summaries: ChatCharacterSummary[],
    avatarCollection?: IndexFile['avatarCollection'],
  ): void {
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 })
    atomicJson(
      this.indexPath,
      { version: 1, characters: summaries, ...(avatarCollection ? { avatarCollection } : {}) },
      true,
      true,
    )
  }

  enqueueCharacterWrite<T>(id: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.writeQueues.get(id) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    const tail = next.then(
      () => {},
      () => {},
    )
    this.writeQueues.set(id, tail)
    return next.finally(() => {
      if (this.writeQueues.get(id) === tail) {
        this.writeQueues.delete(id)
      }
    })
  }

  enqueueIndexWrite(fn: () => void | Promise<void>): Promise<void> {
    const next = this.indexQueue.catch(() => {}).then(fn)
    this.indexQueue = next
    return next
  }

  enqueueGroupsWrite(fn: () => void | Promise<void>): Promise<void> {
    const next = this.groupsQueue.catch(() => {}).then(fn)
    this.groupsQueue = next
    return next
  }

  private upsertIndexSummaryInMemory(snapshot: ChatCharacter, sortNow = true): void {
    const summary = summarizeCharacter(snapshot)
    const pos = this.indexCache.characters.findIndex((item) => item.id === snapshot.id)
    if (pos >= 0) this.indexCache.characters[pos] = summary
    else this.indexCache.characters.unshift(summary)
    if (sortNow) {
      this.indexCache.characters.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    }
  }

  stageCharacterInMemory(
    character: ChatCharacter,
    sortIndexNow = true,
  ): { snapshot: ChatCharacter; gen: number } | null {
    if (this.deletedIds.has(character.id)) return null
    const snapshot = structuredClone(character)
    this.cache.set(character.id, snapshot)
    const gen = (this.charWriteGen.get(character.id) ?? 0) + 1
    this.charWriteGen.set(character.id, gen)
    this.dirtyCharacters.add(character.id)
    this.upsertIndexSummaryInMemory(snapshot, sortIndexNow)
    return { snapshot, gen }
  }

  async persistCharacterFileAsync(id: string, snapshot: ChatCharacter, gen: number): Promise<void> {
    if (this.deletedIds.has(id)) return
    const file = this.characterPath(id)
    await writeJsonFileAsync(file, snapshot, true)
    if (this.charWriteGen.get(id) === gen) {
      this.dirtyCharacters.delete(id)
    }
  }

  /**
   * Coalesce rapid `index.json` updates (streaming chunks, concurrent character mutations, or
   * batch startup recovery) into serialized async atomic writes backed by `this.indexCache`.
   */
  scheduleIndexWrite(markDirty = true): Promise<void> {
    if (markDirty) {
      this.indexWriteGen += 1
      this.indexDirty = true
    }
    if (!this.indexDirty) {
      return Promise.resolve()
    }
    if (this.indexPendingPromise) {
      return this.indexPendingPromise
    }
    const promise = Promise.resolve().then(() => {
      this.indexPendingPromise = null
      return this.enqueueIndexWrite(async () => {
        if (!this.indexDirty) return
        const targetGen = this.indexWriteGen
        const payload: IndexFile = {
          version: 1,
          characters: this.indexCache.characters.map(cloneSummary),
          ...(this.indexCache.avatarCollection ? { avatarCollection: this.indexCache.avatarCollection } : {}),
        }
        await writeJsonFileAsync(this.indexPath, payload, true)
        if (this.indexWriteGen === targetGen) {
          this.indexDirty = false
        }
      })
    })
    this.indexPendingPromise = promise
    return promise
  }

  /**
   * Stage character + index summary mutations synchronously in memory (so `get()`, `list()`,
   * and shutdown `flushSync()` always observe the latest state immediately), then persist
   * asynchronously on the per-character write queue while coalescing superseded generations.
   */
  async stageAndEnqueueCharacterPersist(character: ChatCharacter): Promise<ChatCharacter> {
    const staged = this.stageCharacterInMemory(character, true)
    if (!staged) return structuredClone(character)
    this.indexWriteGen += 1
    this.indexDirty = true
    await this.enqueueCharacterWrite(character.id, async () => {
      if (this.charWriteGen.get(character.id) === staged.gen && this.dirtyCharacters.has(character.id)) {
        await this.persistCharacterFileAsync(character.id, staged.snapshot, staged.gen)
      }
      await this.scheduleIndexWrite(false)
    })
    return structuredClone(staged.snapshot)
  }

  unmarkDeleted(id: string): void {
    this.deletedIds.delete(id)
  }

  async deleteCharacterAsync(id: string): Promise<{ deleted: true; id: string }> {
    const file = this.characterPath(id)
    this.deletedIds.add(id)
    this.cache.delete(id)
    this.dirtyCharacters.delete(id)
    this.indexCache.characters = this.indexCache.characters.filter((c) => c.id !== id)
    this.indexWriteGen += 1
    this.indexDirty = true
    await this.enqueueCharacterWrite(id, async () => {
      invalidateCachedJsonFile(file)
      await fs.promises.rm(file, { force: true }).catch(() => {})
      await fs.promises.rm(`${file}.previous`, { force: true }).catch(() => {})
      await this.scheduleIndexWrite(false)
    })
    return { deleted: true, id }
  }

  loadCharacterSync(id: string, clone = true): ChatCharacter {
    if (this.deletedIds.has(id)) {
      throw Object.assign(Error(`Chat character not found: ${id}`), { code: 'NOT_FOUND', status: 404 })
    }
    const cached = this.cache.get(id)
    if (cached) return clone ? structuredClone(cached) : cached

    const file = this.characterPath(id)
    if (!fs.existsSync(file)) {
      throw Object.assign(Error(`Chat character not found: ${id}`), { code: 'NOT_FOUND', status: 404 })
    }
    const loaded = readJson<ChatCharacter | null>(file, () => null, isValidCharacterRecord)
    if (!loaded) {
      throw Object.assign(Error(`Chat character not found: ${id}`), { code: 'NOT_FOUND', status: 404 })
    }
    const normalized: ChatCharacter = {
      ...loaded,
      tools: Array.isArray(loaded.tools) ? loaded.tools : [],
      rounds: Array.isArray(loaded.rounds) ? loaded.rounds : [],
      sessionUrl: loaded.sessionUrl ?? null,
    }
    this.cache.set(id, structuredClone(normalized))
    return normalized
  }

  listIndividualSummaries(providerId?: ChatProviderId): ChatCharacterSummary[] {
    const rows = this.indexCache.characters.filter((c) => !c.groupId && !this.deletedIds.has(c.id))
    const filtered = providerId ? rows.filter((c) => c.providerId === providerId) : rows
    return filtered.map(cloneSummary).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  listAllIndexCharacters(): ChatCharacterSummary[] {
    return [...this.indexCache.characters]
  }

  hasAnyIndexedOrOnDiskIndex(): boolean {
    return this.indexCache.characters.length > 0 || fs.existsSync(this.indexPath)
  }

  getIndexAvatarCollection(): IndexFile['avatarCollection'] {
    return this.indexCache.avatarCollection
  }

  setIndexAvatarCollection(value: IndexFile['avatarCollection']): void {
    this.indexCache.avatarCollection = value
  }

  sortIndexCharacters(): void {
    this.indexCache.characters.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  readGroups(): WebAiChatGroup[] {
    if (this.groupsCache === null) {
      this.groupsCache = readJson<WebAiChatGroup[]>(this.groupsPath, () => [], Array.isArray)
    }
    return structuredClone(this.groupsCache)
  }

  async writeGroupsAsync(groups: WebAiChatGroup[]): Promise<void> {
    const snapshot = structuredClone(groups)
    this.groupsCache = snapshot
    this.groupsWriteGen += 1
    const targetGen = this.groupsWriteGen
    this.groupsDirty = true
    await this.enqueueGroupsWrite(async () => {
      if (!this.groupsDirty) return
      await writeJsonFileAsync(this.groupsPath, snapshot, true)
      if (this.groupsWriteGen === targetGen) {
        this.groupsDirty = false
      }
    })
  }

  listGroupViews(): WebAiChatGroupView[] {
    const sessions = new Map(
      this.indexCache.characters
        .filter((row) => row.groupId && !this.deletedIds.has(row.id))
        .map((row) => [row.id, cloneSummary(row)]),
    )
    return this.readGroups().map((group) => ({
      ...group,
      conversations: group.sessions.flatMap(({ sessionId }) => {
        const session = sessions.get(sessionId)
        return session ? [session] : []
      }),
    }))
  }

  childSessionIdsForGroup(groupId: string, group: WebAiChatGroup): Set<string> {
    const childSessionIds = new Set<string>(group.sessions.map((entry) => entry.sessionId))
    for (const row of this.indexCache.characters) {
      if (row.groupId === groupId) childSessionIds.add(row.id)
    }
    return childSessionIds
  }

  flushSync(): void {
    const hasDirty =
      this.dirtyCharacters.size > 0 || this.deletedIds.size > 0 || this.indexDirty || this.groupsDirty
    if (!hasDirty && !fs.existsSync(this.rootDir)) return
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 })

    for (const deletedId of this.deletedIds) {
      const file = this.characterPath(deletedId)
      invalidateCachedJsonFile(file)
      try {
        fs.rmSync(file, { force: true })
        fs.rmSync(`${file}.previous`, { force: true })
      } catch {
        // Ignore missing files on shutdown
      }
    }

    for (const id of [...this.dirtyCharacters]) {
      if (this.deletedIds.has(id)) {
        this.dirtyCharacters.delete(id)
        continue
      }
      const char = this.cache.get(id)
      if (char) {
        atomicJson(this.characterPath(id), char, true, true)
      }
      this.dirtyCharacters.delete(id)
    }

    for (const char of this.cache.values()) {
      if (!this.deletedIds.has(char.id)) {
        const file = this.characterPath(char.id)
        if (!fs.existsSync(file)) {
          atomicJson(file, char, true, true)
        }
      }
    }

    if (this.indexDirty) {
      this.writeIndexAtomicSync(this.indexCache.characters, this.indexCache.avatarCollection)
      this.indexDirty = false
    }

    if (this.groupsDirty && this.groupsCache !== null) {
      atomicJson(this.groupsPath, this.groupsCache, true, true)
      this.groupsDirty = false
    }
  }

  async flush(): Promise<void> {
    await Promise.resolve()
    await Promise.allSettled([
      ...this.writeQueues.values(),
      this.indexQueue,
      this.groupsQueue,
      ...(this.indexPendingPromise ? [this.indexPendingPromise] : []),
    ])
    this.flushSync()
  }

  close(): void {
    this.unregisterFlush?.()
    this.unregisterFlush = null
  }
}
