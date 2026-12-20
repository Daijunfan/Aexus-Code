import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { storeChanges, storeValueEqual } from '../shared/store-changes'
import { hasGlobalRole, managementRelations, assertManagementKind } from '../shared/management'
import { normalizedSidebarWidth, mergePreferences, pickCorePreferences, type Preferences } from '../shared/preferences'
import { employeeSettings, type Store, type StoredSession, type TeamSettings } from '../shared/types'
import { deepFreeze } from './atomic-file'
import {
  ROOT,
  FILE,
  UI_PREFS_FILE,
  HOSTS_FILE,
  STORE_REVISION_CONFLICT_CODE,
  MAX_STORE_RETRY_ATTEMPTS,
  isRevisionConflictError,
  getCachedStoreEntry,
  setCachedStoreEntry,
  setCachedReadOnlyStore,
  invalidateStoreTickCache,
  fastClonePlain,
  cloneCachedStore,
  statKey,
  statKeyOrNull,
  statKeyEquals,
  statMatches,
  notifyStoreListeners,
} from './store-cache'
import {
  hydrateSession,
  serializeStoreForDisk,
  rawHasCloudHosts,
  loadCoreStoreRawWithFallback,
  writeCoreStoreFileSync,
  ensureUiPreferencesCached,
  combineStorePreferencesFromUi,
  readStoreReadOnly,
} from './store-io'

export const STORE_NO_WRITE = Symbol('STORE_NO_WRITE')

export function writeStore(store: Store, options?: { forcePreferenceChange?: boolean }): void {
  invalidateStoreTickCache()
  fs.mkdirSync(ROOT, { recursive: true })
  const prevCached = getCachedStoreEntry()
  let current: any
  let recoveredCurrent = false
  const existingKey = statKeyOrNull(FILE)
  if (existingKey) {
    if (statMatches(prevCached, FILE, existingKey) && prevCached?.rawObject) {
      current = prevCached.rawObject
      recoveredCurrent = Boolean(prevCached.recoveredFromPrevious)
    } else {
      const loaded = loadCoreStoreRawWithFallback()
      current = deepFreeze(loaded.raw)
      recoveredCurrent = loaded.recoveredFromPrevious
    }
  }
  if ((current?.revision ?? 0) !== (store.revision ?? 0)) {
    setCachedStoreEntry(null)
    setCachedReadOnlyStore(null)
    invalidateStoreTickCache()
    const conflict = new Error('State changed during operation; retry against the current state') as Error & {
      code?: string
    }
    conflict.code = STORE_REVISION_CONFLICT_CODE
    throw conflict
  }
  for (const card of store.sessions) {
    assertManagementKind(card, hasGlobalRole(store.access, card), employeeSettings(store, card).mode === 'cloud')
  }
  if (store.access) {
    const cards = new Map(store.sessions.map((card) => [card.id, card]))
    if (store.access.bindings)
      store.access.bindings = store.access.bindings.filter(
        (edge) => cards.has(edge.managerId) && cards.has(edge.employeeId),
      )
    store.access.relations = managementRelations(store.sessions, store.access.bindings)
    if (store.access.version === 2) {
      delete store.access.managerTeam
      store.access.globalManagerIds = []
    } else {
      store.access.globalManagerIds = store.access.globalManagerIds.filter((id) => cards.has(id) && !cards.get(id)!.deleting)
    }
    const principals = (sessionCards: StoredSession[]) =>
      sessionCards.map((card) => ({
        id: card.id,
        role: card.managementRole ?? 'employee',
        deleting: card.deleting ?? false,
      }))
    if (store.access.version === 2) {
      const globalIds = new Set(store.sessions.filter((card) => hasGlobalRole(store.access, card)).map((card) => card.id))
      store.access.globalGrants = Object.fromEntries(
        Object.entries(store.access.globalGrants ?? {}).filter(([id]) => globalIds.has(id)),
      )
      for (const id of globalIds) store.access.globalGrants[id] ??= randomUUID()
    }
    const before = { ...current?.access, revision: 0, principals: principals(current?.sessions ?? []) }
    const after = { ...store.access, revision: 0, principals: principals(store.sessions) }
    store.access.revision = (current?.access?.revision ?? 0) + (!storeValueEqual(before, after) ? 1 : 0)
  }
  if (store.employeeCreations) {
    const ids = new Set(store.sessions.map((card) => card.id))
    store.employeeCreations = Object.fromEntries(Object.entries(store.employeeCreations).filter(([id]) => ids.has(id)))
  }
  store.revision = (current?.revision ?? 0) + 1
  const { preferencesRevision: _ignoredPrefsRev, ...coreFields } = store
  const uiEntry = ensureUiPreferencesCached(coreFields.preferences, false)
  const persistedPreferences = coreFields.preferences
    ? uiEntry.exists
      ? (pickCorePreferences(coreFields.preferences) as Preferences)
      : coreFields.preferences
    : undefined

  const priorRawById = Array.isArray(current?.sessions)
    ? new Map<string, StoredSession>(current.sessions.map((c: StoredSession) => [c.id, c]))
    : undefined
  const savedSessions: StoredSession[] = store.sessions.map((card) => {
    const stripped = card.hostId ? { ...card, remote: undefined } : card
    const priorCard = priorRawById?.get(card.id)
    if (priorCard && Object.isFrozen(priorCard) && storeValueEqual(priorCard, stripped)) {
      return priorCard
    }
    return deepFreeze(fastClonePlain(stripped))
  })
  const saved: Store = {
    ...coreFields,
    ...(persistedPreferences !== undefined ? { preferences: persistedPreferences } : {}),
    sessions: savedSessions,
  }
  const changes = storeChanges(current, saved)
  const isStructuralWrite = !existingKey || recoveredCurrent || changes.fields.some((f) => f !== 'preferences')
  const knownValidExisting = Boolean(
    existingKey && !recoveredCurrent && statMatches(prevCached, FILE, existingKey) && prevCached?.rawObject,
  )
  const serialized = serializeStoreForDisk(saved)
  writeCoreStoreFileSync(serialized, isStructuralWrite, knownValidExisting)
  setCachedReadOnlyStore(null)
  invalidateStoreTickCache()
  let latestReadOnly: Readonly<Store> | undefined
  try {
    const key = statKey(FILE)
    const hasCloudHosts = rawHasCloudHosts(saved)
    const hostsKey = hasCloudHosts ? statKeyOrNull(HOSTS_FILE) : null
    const savedClone: Store = deepFreeze({
      ...fastClonePlain({ ...saved, sessions: [] as StoredSession[] }),
      sessions: savedSessions,
    })
    const canReuseHydrated =
      Boolean(prevCached) &&
      !prevCached!.hasLegacyTeams &&
      (!hasCloudHosts || statKeyEquals(prevCached!.hostsKey, hostsKey))
    const prevHydratedById =
      canReuseHydrated && prevCached
        ? new Map<string, StoredSession>(prevCached.parsed.sessions.map((c) => [c.id, c]))
        : undefined
    const rawTeamSettings: Record<string, TeamSettings> = {}
    const hydratedSessions = savedClone.sessions.map((card) => {
      if (prevHydratedById && card === priorRawById?.get(card.id)) {
        const hit = prevHydratedById.get(card.id)
        if (hit) return hit
      }
      return deepFreeze(hydrateSession(card as Record<string, any>, rawTeamSettings))
    })
    const nextParsed: Store = deepFreeze({
      revision: savedClone.revision ?? 0,
      avatarCatalog: savedClone.avatarCatalog,
      fullAccessDefaultApplied: savedClone.fullAccessDefaultApplied,
      access: savedClone.access,
      lastEmployeeTemplate: savedClone.lastEmployeeTemplate,
      employeeCreations: savedClone.employeeCreations,
      sessions: hydratedSessions,
      preferences: {
        ...mergePreferences(savedClone.preferences),
        defaultPermissionMode: savedClone.preferences?.defaultPermissionMode ?? 'bypassPermissions',
        sidebarWidth: normalizedSidebarWidth(savedClone.preferences?.sidebarWidth),
      },
    })
    setCachedStoreEntry({
      file: FILE,
      ...key,
      hasCloudHosts,
      hasLegacyTeams: false,
      hostsKey,
      rawText: serialized,
      parsed: nextParsed,
      rawObject: savedClone,
      recoveredFromPrevious: false,
    })
    const combinedPrefs = combineStorePreferencesFromUi(
      nextParsed.preferences,
      nextParsed.fullAccessDefaultApplied,
      uiEntry.preferences,
      uiEntry.revision,
    )
    const combined: Store = Object.freeze({
      ...nextParsed,
      preferencesRevision: combinedPrefs.preferencesRevision,
      preferences: deepFreeze(combinedPrefs.preferences),
    })
    setCachedReadOnlyStore({
      coreFile: FILE,
      coreExists: true,
      coreKey: key,
      hostsKey,
      uiFile: UI_PREFS_FILE,
      uiExists: uiEntry.exists,
      uiKey: uiEntry.key,
      store: combined,
    })
    latestReadOnly = combined
  } catch {
    setCachedStoreEntry(null)
    setCachedReadOnlyStore(null)
  }
  const ro = latestReadOnly ?? readStoreReadOnly()
  store.preferences = ro.preferences ? fastClonePlain(ro.preferences) : mergePreferences()
  store.preferencesRevision = ro.preferencesRevision
  if (options?.forcePreferenceChange && !changes.fields.includes('preferences')) {
    changes.fields = [...changes.fields, 'preferences']
  }
  notifyStoreListeners(ro, changes)
}

/**
 * Atomic CAS transaction wrapper with automatic reducer replay (up to 8 attempts).
 * Return `STORE_NO_WRITE` from the reducer to exit cleanly without touching disk.
 */
export function transactStore<T>(
  reducer: (store: Store) => T | typeof STORE_NO_WRITE,
  maxAttempts = MAX_STORE_RETRY_ATTEMPTS,
  options?: { forcePreferenceChange?: boolean },
): { store: Store; result: T | undefined; changed: boolean } {
  for (let attempt = 1; ; attempt++) {
    const store = cloneCachedStore(readStoreReadOnly() as Store)
    const result = reducer(store)
    if (result === STORE_NO_WRITE) {
      return { store, result: undefined, changed: false }
    }
    try {
      writeStore(store, options)
      return { store, result, changed: true }
    } catch (error) {
      if (isRevisionConflictError(error) && attempt < maxAttempts) {
        setCachedStoreEntry(null)
        setCachedReadOnlyStore(null)
        invalidateStoreTickCache()
        continue
      }
      throw error
    }
  }
}

export function updateStore(change: (store: Store) => void, options?: { forcePreferenceChange?: boolean }): Store
export function updateStore<T>(
  mutator: (draft: Store) => T,
  options?: { forcePreferenceChange?: boolean },
): T extends void ? Store : T
export function updateStore<T>(
  mutator: (draft: Store) => T,
  options?: { forcePreferenceChange?: boolean },
): Store | T {
  const tx = transactStore((store) => mutator(store), MAX_STORE_RETRY_ATTEMPTS, options)
  return tx.result === undefined ? tx.store : tx.result
}

/** Retain the legacy marker without rewriting any employee permission. */
export function migrateEmployeePermissionDefaults(): void {
  if (readStoreReadOnly().fullAccessDefaultApplied) return
  transactStore((store) => {
    if (store.fullAccessDefaultApplied) return STORE_NO_WRITE
    store.preferences = {
      ...mergePreferences(store.preferences),
      defaultPermissionMode: store.preferences?.defaultPermissionMode ?? 'bypassPermissions',
    }
    store.fullAccessDefaultApplied = true
    return true
  })
}
