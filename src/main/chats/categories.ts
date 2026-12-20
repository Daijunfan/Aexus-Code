import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  builtinChatsCategoryPreset,
  CHATS_CATEGORY_INCLUDES,
  CHATS_CATEGORY_PRESETS,
  CHATS_CATEGORY_SCOPES,
  inChatsCategory,
  inferChatsEntryKind,
  isBuiltinChatsCategory,
  type ChatCategoryDefinition,
  type ChatsCategoryInclude,
  type ChatsCategoryListResult,
  type ChatsCategoryScope,
} from '../../shared/chats'
import { atomicJson, readJson } from '../atomic-file'

const SAFE_CATEGORY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,79}$/
const MAX_CATEGORY_NAME_LEN = 48
const MAX_CATEGORY_MEMBERS = 2000
const LEGACY_SCOPES: readonly ChatsCategoryInclude[] = ['web', 'dot-grok', 'board']

type CategoryStoreFile = {
  version: 1
  revision: number
  unifiedMigrated?: boolean
  scopes: Record<ChatsCategoryScope, ChatCategoryDefinition[]>
}

function isCategoryScope(value: unknown): value is ChatsCategoryScope {
  return typeof value === 'string' && (CHATS_CATEGORY_SCOPES as readonly string[]).includes(value)
}

function isCategoryInclude(value: unknown): value is ChatsCategoryInclude {
  return typeof value === 'string' && (CHATS_CATEGORY_INCLUDES as readonly string[]).includes(value)
}

function parseIncludeArg(value: unknown): ChatsCategoryInclude | undefined {
  if (value === null || value === undefined || value === '' || value === 'null') return undefined
  if (!isCategoryInclude(value)) {
    throw Object.assign(Error(`Invalid Chats category include rule: ${String(value)}`), {
      code: 'INVALID_ARGS',
      status: 400,
    })
  }
  return value
}

function emptyScopes(): Record<ChatsCategoryScope, ChatCategoryDefinition[]> {
  return { all: [], web: [], 'dot-grok': [], board: [] }
}

function normalizeMembers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of raw) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_CATEGORY_MEMBERS) break
  }
  return out
}

function isValidCategoryId(id: string, scope: ChatsCategoryScope): boolean {
  if (scope === 'all' && isBuiltinChatsCategory(id)) return true
  return SAFE_CATEGORY_ID_RE.test(id)
}

function normalizeCategoryRecord(raw: unknown, fallbackScope: ChatsCategoryScope): ChatCategoryDefinition | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<ChatCategoryDefinition>
  const scope = isCategoryScope(item.scope) ? item.scope : fallbackScope
  if (typeof item.id !== 'string' || !isValidCategoryId(item.id, scope)) return null
  const name = typeof item.name === 'string' ? item.name.trim().slice(0, MAX_CATEGORY_NAME_LEN) : ''
  if (!name) return null
  const now = Date.now()
  const createdAt = typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : now
  const include = isCategoryInclude(item.include) ? item.include : undefined
  const excluded = normalizeMembers(item.excluded)
  const builtin = scope === 'all' && isBuiltinChatsCategory(item.id)
  return {
    id: item.id,
    scope,
    name,
    members: normalizeMembers(item.members),
    ...(include ? { include } : {}),
    ...(excluded.length ? { excluded } : {}),
    ...(builtin ? { builtin: true } : {}),
    revision:
      typeof item.revision === 'number' && Number.isSafeInteger(item.revision) && item.revision >= 1
        ? item.revision
        : 1,
    createdAt,
    updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : createdAt,
  }
}

function normalizeStoreFile(raw: unknown): CategoryStoreFile {
  const scopes = emptyScopes()
  if (!raw || typeof raw !== 'object') {
    return { version: 1, revision: 0, scopes }
  }
  const parsed = raw as Partial<CategoryStoreFile>
  const rawScopes = parsed.scopes && typeof parsed.scopes === 'object' ? parsed.scopes : {}
  for (const scope of CHATS_CATEGORY_SCOPES) {
    const list = Array.isArray((rawScopes as Record<string, unknown>)[scope])
      ? ((rawScopes as Record<string, unknown>)[scope] as unknown[])
      : []
    const seenIds = new Set<string>()
    const seenNames = new Set<string>()
    const normalized: ChatCategoryDefinition[] = []
    for (const item of list) {
      const record = normalizeCategoryRecord(item, scope)
      if (!record) continue
      const lower = record.name.toLocaleLowerCase()
      if (seenIds.has(record.id) || seenNames.has(lower)) continue
      seenIds.add(record.id)
      seenNames.add(lower)
      normalized.push(record)
    }
    scopes[scope] = normalized
  }
  const revision =
    typeof parsed.revision === 'number' && Number.isSafeInteger(parsed.revision) && parsed.revision >= 0
      ? parsed.revision
      : 0
  return {
    version: 1,
    revision,
    ...(parsed.unifiedMigrated ? { unifiedMigrated: true } : {}),
    scopes,
  }
}

function mergeLegacyScopesToUnified(scopes: Record<ChatsCategoryScope, ChatCategoryDefinition[]>): ChatCategoryDefinition[] {
  const byLowerName = new Map<string, ChatCategoryDefinition>()
  const usedIds = new Set<string>()
  const order: string[] = []
  const presetByLowerName = new Map(
    CHATS_CATEGORY_PRESETS.map((preset) => [preset.name.toLocaleLowerCase(), preset]),
  )
  for (const sc of LEGACY_SCOPES) {
    if (sc === 'dot-grok') continue
    for (const item of scopes[sc]) {
      const key = item.name.toLocaleLowerCase()
      const existing = byLowerName.get(key)
      if (!existing) {
        const matchedPreset = presetByLowerName.get(key)
        const resolvedId = matchedPreset
          ? matchedPreset.id
          : usedIds.has(item.id)
            ? `ccat_${randomUUID()}`
            : item.id
        usedIds.add(resolvedId)
        const merged: ChatCategoryDefinition = {
          id: resolvedId,
          scope: 'all',
          name: matchedPreset ? matchedPreset.name : item.name,
          members: [...item.members],
          ...(matchedPreset ? { include: matchedPreset.include, builtin: true } : {}),
          revision: Math.max(1, item.revision),
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        }
        byLowerName.set(key, merged)
        order.push(key)
      } else {
        existing.members = normalizeMembers([...existing.members, ...item.members])
        existing.createdAt = Math.min(existing.createdAt, item.createdAt)
        existing.updatedAt = Math.max(existing.updatedAt, item.updatedAt)
      }
    }
  }
  return order.map((key) => byLowerName.get(key)!)
}

function buildUnifiedCategories(allRecords: readonly ChatCategoryDefinition[]): ChatCategoryDefinition[] {
  const savedById = new Map(allRecords.map((item) => [item.id, item]))
  const presets: ChatCategoryDefinition[] = CHATS_CATEGORY_PRESETS.map((preset) => {
    const saved = savedById.get(preset.id)
    if (saved) return { ...saved, scope: 'all', builtin: true }
    return {
      id: preset.id,
      scope: 'all',
      name: preset.name,
      members: [],
      include: preset.include,
      builtin: true,
      revision: 0,
      createdAt: 0,
      updatedAt: 0,
    }
  })
  const custom = allRecords.filter((item) => !isBuiltinChatsCategory(item.id) && item.id !== 'type:dot-grok' && item.include !== 'dot-grok')
  return [...presets, ...custom]
}

export class ChatCategoryStore {
  private readonly filePath: string

  constructor(rootDir: string) {
    this.filePath = path.join(rootDir, 'categories.json')
  }

  private readState(): CategoryStoreFile {
    const raw = readJson<unknown>(this.filePath, () => null, (v) => Boolean(v && typeof v === 'object'))
    const state = normalizeStoreFile(raw)
    const hasLegacy = LEGACY_SCOPES.some((sc) => state.scopes[sc].length > 0)
    if (!state.unifiedMigrated && state.scopes.all.length === 0 && hasLegacy) {
      state.scopes.all = mergeLegacyScopesToUnified(state.scopes)
      state.unifiedMigrated = true
      return this.writeState(state)
    }
    return state
  }

  private writeState(state: CategoryStoreFile): CategoryStoreFile {
    const next: CategoryStoreFile = {
      version: 1,
      revision: state.revision + 1,
      ...(state.unifiedMigrated ? { unifiedMigrated: true } : {}),
      scopes: state.scopes,
    }
    atomicJson(this.filePath, next, true, 'background')
    return next
  }

  private assertScope(scope: unknown): ChatsCategoryScope {
    if (scope === undefined) return 'all'
    if (!isCategoryScope(scope)) {
      throw Object.assign(Error(`Invalid Chats category scope: ${String(scope ?? '')}`), {
        code: 'INVALID_ARGS',
        status: 400,
      })
    }
    return scope
  }

  list(scope?: ChatsCategoryScope): ChatsCategoryListResult {
    const state = this.readState()
    const unified = buildUnifiedCategories(state.scopes.all)
    if (scope !== undefined) {
      const validScope = this.assertScope(scope)
      return {
        revision: state.revision,
        categories: validScope === 'all' ? unified : state.scopes[validScope],
        unified,
        scopes: state.scopes,
      }
    }
    return {
      revision: state.revision,
      categories: unified,
      unified,
      scopes: state.scopes,
    }
  }

  save(input: {
    id?: string
    scope?: ChatsCategoryScope
    name: string
    members?: string[]
    include?: ChatsCategoryInclude | 'null' | null
    excluded?: string[]
    expectedRevision?: number
  }): {
    revision: number
    category: ChatCategoryDefinition
    categories: ChatCategoryDefinition[]
    unified: ChatCategoryDefinition[]
    scopes: Record<ChatsCategoryScope, ChatCategoryDefinition[]>
  } {
    const scope = this.assertScope(input.scope)
    const name = String(input.name ?? '').trim()
    if (!name || name.length > MAX_CATEGORY_NAME_LEN) {
      throw Object.assign(Error('Enter a category name (1-48 characters).'), {
        code: 'INVALID_ARGS',
        status: 400,
      })
    }
    const state = this.readState()
    const list = state.scopes[scope]
    const now = Date.now()
    const lowerName = name.toLocaleLowerCase()

    const checkDuplicate = (ignoreId?: string) => {
      const pool = scope === 'all' ? buildUnifiedCategories(list) : list
      const dup = pool.find((item) => item.id !== ignoreId && item.name.toLocaleLowerCase() === lowerName)
      if (dup) {
        throw Object.assign(Error(`Category name already exists in ${scope}: ${name}`), {
          code: 'CONFLICT',
          status: 409,
        })
      }
    }

    if (input.id !== undefined) {
      const id = String(input.id).trim()
      const preset = scope === 'all' ? builtinChatsCategoryPreset(id) : undefined
      if (!isValidCategoryId(id, scope)) {
        throw Object.assign(Error(`Invalid category id: ${id}`), {
          code: 'INVALID_ID',
          status: 400,
        })
      }
      const existingIdx = list.findIndex((item) => item.id === id)
      checkDuplicate(id)
      const prev = existingIdx >= 0 ? list[existingIdx] : undefined
      if (input.expectedRevision !== undefined && input.expectedRevision !== (prev?.revision ?? 0)) {
        throw Object.assign(Error('Category changed. Reload before saving.'), {
          code: 'REVISION_CONFLICT',
          status: 409,
        })
      }
      const include =
        input.include !== undefined
          ? parseIncludeArg(input.include)
          : prev
            ? prev.include
            : preset?.include
      const excluded =
        input.excluded !== undefined ? normalizeMembers(input.excluded) : prev?.excluded ?? []
      const members =
        input.members !== undefined ? normalizeMembers(input.members) : prev?.members ?? []

      const updated: ChatCategoryDefinition = {
        id,
        scope,
        name,
        members,
        ...(include ? { include } : {}),
        ...(excluded.length ? { excluded } : {}),
        ...(preset ? { builtin: true } : {}),
        revision: (prev?.revision ?? 0) + 1,
        createdAt: prev?.createdAt || now,
        updatedAt: now,
      }
      state.scopes[scope] =
        existingIdx >= 0 ? list.map((item, idx) => (idx === existingIdx ? updated : item)) : [...list, updated]
      if (scope === 'all') state.unifiedMigrated = true
      const written = this.writeState(state)
      const unified = buildUnifiedCategories(written.scopes.all)
      return {
        revision: written.revision,
        category: updated,
        categories: scope === 'all' ? unified : written.scopes[scope],
        unified,
        scopes: written.scopes,
      }
    }

    checkDuplicate()
    const include = input.include !== undefined ? parseIncludeArg(input.include) : undefined
    const excluded = input.excluded !== undefined ? normalizeMembers(input.excluded) : []
    const created: ChatCategoryDefinition = {
      id: `ccat_${randomUUID()}`,
      scope,
      name,
      members: normalizeMembers(input.members),
      ...(include ? { include } : {}),
      ...(excluded.length ? { excluded } : {}),
      revision: 1,
      createdAt: now,
      updatedAt: now,
    }
    state.scopes[scope] = [...list, created]
    if (scope === 'all') state.unifiedMigrated = true
    const written = this.writeState(state)
    const unified = buildUnifiedCategories(written.scopes.all)
    return {
      revision: written.revision,
      category: created,
      categories: scope === 'all' ? unified : written.scopes[scope],
      unified,
      scopes: written.scopes,
    }
  }

  delete(input: { id: string; scope?: ChatsCategoryScope }): {
    revision: number
    deleted: true
    id: string
    scope: ChatsCategoryScope
    categories: ChatCategoryDefinition[]
    unified: ChatCategoryDefinition[]
    scopes: Record<ChatsCategoryScope, ChatCategoryDefinition[]>
  } {
    const id = String(input.id ?? '').trim()
    if (isBuiltinChatsCategory(id)) {
      throw Object.assign(Error('Built-in categories cannot be deleted.'), {
        code: 'INVALID_ARGS',
        status: 400,
      })
    }
    if (!SAFE_CATEGORY_ID_RE.test(id)) {
      throw Object.assign(Error(`Invalid category id: ${id}`), {
        code: 'INVALID_ID',
        status: 400,
      })
    }
    const state = this.readState()
    const targetScope: ChatsCategoryScope | undefined =
      input.scope !== undefined
        ? this.assertScope(input.scope)
        : CHATS_CATEGORY_SCOPES.find((sc) => state.scopes[sc].some((item) => item.id === id))
    if (!targetScope) {
      throw Object.assign(Error(`Unknown Chats category: ${id}`), {
        code: 'NOT_FOUND',
        status: 404,
      })
    }
    const list = state.scopes[targetScope]
    if (!list.some((item) => item.id === id)) {
      throw Object.assign(Error(`Unknown Chats category in ${targetScope}: ${id}`), {
        code: 'NOT_FOUND',
        status: 404,
      })
    }
    state.scopes[targetScope] = list.filter((item) => item.id !== id)
    if (targetScope === 'all') state.unifiedMigrated = true
    const written = this.writeState(state)
    const unified = buildUnifiedCategories(written.scopes.all)
    return {
      revision: written.revision,
      deleted: true,
      id,
      scope: targetScope,
      categories: targetScope === 'all' ? unified : written.scopes[targetScope],
      unified,
      scopes: written.scopes,
    }
  }

  assign(input: {
    scope?: ChatsCategoryScope
    memberId: string
    memberKind?: ChatsCategoryInclude
    categoryIds: string[]
  }): {
    revision: number
    scope: ChatsCategoryScope
    memberId: string
    categoryIds: string[]
    categories: ChatCategoryDefinition[]
    unified: ChatCategoryDefinition[]
    scopes: Record<ChatsCategoryScope, ChatCategoryDefinition[]>
  } {
    const scope = this.assertScope(input.scope)
    const memberId = String(input.memberId ?? '').trim()
    if (!memberId) {
      throw Object.assign(Error('Enter a member id to assign.'), {
        code: 'INVALID_ARGS',
        status: 400,
      })
    }
    const memberKind = isCategoryInclude(input.memberKind) ? input.memberKind : inferChatsEntryKind(memberId)
    const selectedSet = new Set(
      (Array.isArray(input.categoryIds) ? input.categoryIds : [])
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean),
    )
    const state = this.readState()
    const now = Date.now()

    if (scope === 'all') {
      const unifiedBefore = buildUnifiedCategories(state.scopes.all)
      const byId = new Map(state.scopes.all.map((item) => [item.id, item]))
      let changed = false

      for (const cat of unifiedBefore) {
        const wasIn = inChatsCategory(cat, { id: memberId, kind: memberKind })
        const wantIn = selectedSet.has(cat.id)
        if (wasIn === wantIn) continue
        changed = true
        const ruleMatches = Boolean(cat.include && cat.include === memberKind)
        let nextMembers = cat.members
        let nextExcluded = cat.excluded ?? []
        if (ruleMatches) {
          nextMembers = nextMembers.filter((m) => m !== memberId)
          nextExcluded = wantIn
            ? nextExcluded.filter((m) => m !== memberId)
            : normalizeMembers([...nextExcluded, memberId])
        } else {
          nextMembers = wantIn
            ? normalizeMembers([...nextMembers, memberId])
            : nextMembers.filter((m) => m !== memberId)
          nextExcluded = nextExcluded.filter((m) => m !== memberId)
        }
        const saved = byId.get(cat.id)
        byId.set(cat.id, {
          id: cat.id,
          scope: 'all',
          name: saved?.name ?? cat.name,
          members: nextMembers,
          ...(cat.include ? { include: cat.include } : {}),
          ...(nextExcluded.length ? { excluded: nextExcluded } : {}),
          ...(cat.builtin ? { builtin: true } : {}),
          revision: (saved?.revision ?? 0) + 1,
          createdAt: saved?.createdAt || now,
          updatedAt: now,
        })
      }

      if (!changed) {
        return {
          revision: state.revision,
          scope,
          memberId,
          categoryIds: unifiedBefore
            .filter((cat) => inChatsCategory(cat, { id: memberId, kind: memberKind }))
            .map((cat) => cat.id),
          categories: unifiedBefore,
          unified: unifiedBefore,
          scopes: state.scopes,
        }
      }

      const nextAll: ChatCategoryDefinition[] = []
      const emitted = new Set<string>()
      for (const item of state.scopes.all) {
        const updated = byId.get(item.id)
        if (updated) {
          nextAll.push(updated)
          emitted.add(item.id)
        }
      }
      for (const [id, item] of byId.entries()) {
        if (!emitted.has(id)) nextAll.push(item)
      }
      state.scopes.all = nextAll
      state.unifiedMigrated = true
      const written = this.writeState(state)
      const unified = buildUnifiedCategories(written.scopes.all)
      return {
        revision: written.revision,
        scope,
        memberId,
        categoryIds: unified
          .filter((cat) => inChatsCategory(cat, { id: memberId, kind: memberKind }))
          .map((cat) => cat.id),
        categories: unified,
        unified,
        scopes: written.scopes,
      }
    }

    let changed = false
    const nextList = state.scopes[scope].map((item) => {
      const has = item.members.includes(memberId)
      const want = selectedSet.has(item.id)
      if (has === want) return item
      changed = true
      const members = want
        ? [...item.members, memberId].slice(0, MAX_CATEGORY_MEMBERS)
        : item.members.filter((m) => m !== memberId)
      return {
        ...item,
        members,
        revision: item.revision + 1,
        updatedAt: now,
      }
    })
    const unifiedBefore = buildUnifiedCategories(state.scopes.all)
    if (!changed) {
      return {
        revision: state.revision,
        scope,
        memberId,
        categoryIds: state.scopes[scope].filter((item) => item.members.includes(memberId)).map((item) => item.id),
        categories: state.scopes[scope],
        unified: unifiedBefore,
        scopes: state.scopes,
      }
    }
    state.scopes[scope] = nextList
    const written = this.writeState(state)
    const unified = buildUnifiedCategories(written.scopes.all)
    return {
      revision: written.revision,
      scope,
      memberId,
      categoryIds: written.scopes[scope].filter((item) => item.members.includes(memberId)).map((item) => item.id),
      categories: written.scopes[scope],
      unified,
      scopes: written.scopes,
    }
  }
}
