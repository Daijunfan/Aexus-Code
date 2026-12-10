import { isEngine } from '../shared/engines'
import { storeChanges, type StoreChanges } from '../shared/store-changes'
import { hasGlobalRole, managementRelations, assertManagementKind } from '../shared/management'
import { cloudHostTarget } from './cloud-hosts'
import { remoteTarget } from '../shared/remote'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, resolve, isAbsolute } from 'node:path'
import { validateMessageWallpaper } from '../shared/message-wallpaper'
import {
  DEFAULT_PREFERENCES,
  THEMES,
  LANGUAGES,
  SIDEBAR_MIN,
  SIDEBAR_MAX,
  normalizedSidebarWidth,
  mergePreferences,
  PRESENTATION_VIEWS,
  splitPreferencesPatch,
  pickUiPreferences,
  pickCorePreferences,
  type Preferences,
  type PreferencesPatch,
  type UiPreferences,
} from '../shared/preferences'
import { randomUUID } from 'node:crypto'
import { employeeSettings, nativeSessionRefs, type Store, type StoredSession, type TeamSettings } from '../shared/types'
import { AVATARS, ACCESSORIES } from '../shared/office'
import { APP_HOME } from '../shared/core-paths'
import { atomicJson, atomicWrite, deepFreeze } from './atomic-file'
import { applicationRoot } from './resources'
import { inside } from './workspaces'

// The app's own record of which sessions it created and their centralized workspaces.
// Kept separate from anything the engines persist, so sessions started in an editor
// never show up here. High-frequency UI layout & appearance preferences live in a
// dedicated `ui-preferences.json` file so dragging panels or switching themes never
// contends with employee state writes (`sessions.json`).

const ROOT = APP_HOME
const FILE = join(ROOT, 'sessions.json')
const UI_PREFS_FILE = join(ROOT, 'ui-preferences.json')
const HOSTS_FILE = join(ROOT, 'cloud-hosts', 'hosts.json')

export type { Engine, StoredSession, Store } from '../shared/types'

export const STORE_NO_WRITE = Symbol('STORE_NO_WRITE')

function canonicalPath(value: string): string {
  return existsSync(value) ? realpathSync(value) : resolve(value)
}

function hydrateSession(rawCard: Record<string, any>, rawTeamSettings: Record<string, TeamSettings>): StoredSession {
  const legacy = typeof rawCard?.group === 'string' ? rawTeamSettings[rawCard.group] : undefined
  const mode: 'local' | 'cloud' | 'work' =
    rawCard?.workspaceMode ??
    (rawCard?.hostId || rawCard?.remote || rawCard?.kind === 'cloud-native-worker' || (legacy?.mode === 'cloud' && rawCard?.workEnvironment !== 'local')
      ? 'cloud'
      : legacy?.mode === 'work'
        ? 'work'
        : 'local')
  const hostId: string | undefined = rawCard?.hostId ?? (mode === 'cloud' ? legacy?.hostId : undefined)
  const remoteRoot: string | undefined =
    rawCard?.remoteRoot ??
    (mode === 'cloud' ? (rawCard?.remote?.directory ?? legacy?.directory ?? legacy?.remote?.directory ?? rawCard?.cwd) : undefined)
  const pluginId: string | undefined = rawCard?.pluginId ?? (mode === 'work' ? legacy?.pluginId : undefined)
  let remote = rawCard?.remote
  if (mode === 'cloud') {
    if (hostId) {
      try {
        remote = cloudHostTarget(hostId, remoteRoot ?? rawCard?.cwd)
      } catch {
        remote = undefined
      }
    } else if (remote) {
      try {
        remote = remoteTarget(remote)
      } catch {
        remote = undefined
      }
    }
  } else {
    remote = undefined
  }
  const {
    group: _group,
    workEnvironment: _workEnvironment,
    localWorkspaceRoot: _localWorkspaceRoot,
    seat: _seat,
    seatNumber: _seatNumber,
    position: _position,
    orderIndex: _orderIndex,
    ...rest
  } = rawCard
  return {
    ...(rest as StoredSession),
    workspaceMode: mode,
    ...(hostId ? { hostId } : {}),
    ...(remoteRoot ? { remoteRoot } : {}),
    ...(pluginId ? { pluginId } : {}),
    ...(remote ? { remote } : { remote: undefined }),
  }
}

type FileStatKey = { ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }

let cachedStoreEntry: ({
  file: string
  hostsKey: FileStatKey | null
  rawText: string
  parsed: Store
  rawObject: any
} & FileStatKey) | null = null

type UiPreferencesFileData = {
  version: 1
  revision: number
  preferences: UiPreferences
}

let cachedUiPrefsEntry: ({
  file: string
  data: UiPreferencesFileData
} & FileStatKey) | null = null

let cachedReadOnlyStore: {
  coreFile: string
  coreExists: boolean
  coreKey: FileStatKey | null
  hostsKey: FileStatKey | null
  uiFile: string
  uiExists: boolean
  uiKey: FileStatKey | null
  store: Readonly<Store>
} | null = null

const EMPTY_CORE_STORE: Store = Object.freeze({ sessions: Object.freeze([]) as unknown as StoredSession[] })

const STORE_REVISION_CONFLICT_CODE = 'STORE_REVISION_CONFLICT'
const MAX_STORE_RETRY_ATTEMPTS = 8

function isRevisionConflictError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === STORE_REVISION_CONFLICT_CODE)
}

/**
 * Fast specialized plain-data deep clone for Store slices.
 * Avoids V8 structuredClone ValueSerializer/ValueDeserializer buffer overhead
 * while preserving 100% immutability isolation for callers.
 */
function fastClonePlain<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const len = value.length
    const out = new Array(len)
    for (let i = 0; i < len; i++) {
      const item = value[i]
      out[i] = item !== null && typeof item === 'object' ? fastClonePlain(item) : item
    }
    return out as unknown as T
  }
  const src = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  const keys = Object.keys(src)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    const v = src[k]
    out[k] = v !== null && typeof v === 'object' ? fastClonePlain(v) : v
  }
  return out as T
}

function cloneCachedStore(src: Readonly<Store>): Store {
  return fastClonePlain(src as Store)
}

function statKey(filePath: string): FileStatKey {
  const st = statSync(filePath, { bigint: true })
  return { ino: st.ino, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size }
}

function statKeyOrNull(filePath: string): FileStatKey | null {
  try {
    return statKey(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function statKeyEquals(a: FileStatKey | null, b: FileStatKey | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size
}

function statMatches(entry: ({ file: string } & FileStatKey) | null, filePath: string, key: FileStatKey): boolean {
  return Boolean(
    entry &&
      entry.file === filePath &&
      entry.ino === key.ino &&
      entry.mtimeNs === key.mtimeNs &&
      entry.ctimeNs === key.ctimeNs &&
      entry.size === key.size,
  )
}

function ensureUiPreferencesCached(fallbackRaw?: Partial<Preferences>): {
  exists: boolean
  key: FileStatKey | null
  revision: number
  preferences: UiPreferences
} {
  try {
    const key = statKeyOrNull(UI_PREFS_FILE)
    if (!key) {
      if (cachedUiPrefsEntry) {
        cachedUiPrefsEntry = null
        cachedReadOnlyStore = null
      }
      return { exists: false, key: null, revision: 0, preferences: pickUiPreferences(fallbackRaw) }
    }
    if (statMatches(cachedUiPrefsEntry, UI_PREFS_FILE, key)) {
      return {
        exists: true,
        key,
        revision: cachedUiPrefsEntry!.data.revision,
        preferences: cachedUiPrefsEntry!.data.preferences,
      }
    }
    const raw = JSON.parse(readFileSync(UI_PREFS_FILE, 'utf8'))
    const rawPrefs = raw && typeof raw === 'object' && raw.preferences && typeof raw.preferences === 'object' ? raw.preferences : raw
    const data: UiPreferencesFileData = deepFreeze({
      version: 1,
      revision: typeof raw?.revision === 'number' && Number.isFinite(raw.revision) ? raw.revision : 0,
      preferences: pickUiPreferences(rawPrefs),
    })
    cachedUiPrefsEntry = { file: UI_PREFS_FILE, ...key, data }
    cachedReadOnlyStore = null
    return { exists: true, key, revision: data.revision, preferences: cachedUiPrefsEntry.data.preferences }
  } catch (error) {
    cachedUiPrefsEntry = null
    cachedReadOnlyStore = null
    throw new Error('UI preferences store is unreadable; operations stopped: ' + (error as Error).message)
  }
}

function readUiPreferencesRecord(fallbackRaw?: Partial<Preferences>): { exists: boolean; revision: number; preferences: UiPreferences } {
  const entry = ensureUiPreferencesCached(fallbackRaw)
  return {
    exists: entry.exists,
    revision: entry.revision,
    preferences: entry.exists ? fastClonePlain(entry.preferences) : entry.preferences,
  }
}

function writeUiPreferencesPatch(
  patch: PreferencesPatch,
  fallbackRaw?: Partial<Preferences>,
): { revision: number; preferences: UiPreferences; changed: boolean } {
  mkdirSync(ROOT, { recursive: true })
  for (let attempt = 1; ; attempt++) {
    const before = readUiPreferencesRecord(fallbackRaw)
    const merged = mergePreferences(before.preferences, patch)
    const nextPrefs = pickUiPreferences(merged)
    const uiChanged = !before.exists || JSON.stringify(pickUiPreferences(before.preferences)) !== JSON.stringify(nextPrefs)
    const expectedRevision = before.revision
    // Optimistic revision check against disk before atomic swap.
    let diskRevision = 0
    if (existsSync(UI_PREFS_FILE)) {
      const key = statKey(UI_PREFS_FILE)
      if (statMatches(cachedUiPrefsEntry, UI_PREFS_FILE, key)) {
        diskRevision = cachedUiPrefsEntry!.data.revision
      } else {
        const currentRaw = JSON.parse(readFileSync(UI_PREFS_FILE, 'utf8'))
        diskRevision = typeof currentRaw?.revision === 'number' ? currentRaw.revision : 0
      }
    }
    if (diskRevision !== expectedRevision) {
      cachedUiPrefsEntry = null
      cachedReadOnlyStore = null
      if (attempt < MAX_STORE_RETRY_ATTEMPTS) continue
      const conflict = new Error('UI preferences changed during operation; retry against the current state') as Error & { code?: string }
      conflict.code = STORE_REVISION_CONFLICT_CODE
      throw conflict
    }
    const nextData: UiPreferencesFileData = {
      version: 1,
      revision: expectedRevision + 1,
      preferences: nextPrefs,
    }
    atomicJson(UI_PREFS_FILE, nextData, false, 'background')
    cachedReadOnlyStore = null
    try {
      const key = statKey(UI_PREFS_FILE)
      cachedUiPrefsEntry = { file: UI_PREFS_FILE, ...key, data: deepFreeze(fastClonePlain(nextData)) }
    } catch {
      cachedUiPrefsEntry = null
    }
    return { revision: nextData.revision, preferences: fastClonePlain(nextData.preferences), changed: uiChanged }
  }
}

function combineStorePreferencesFromUi(
  coreRawPrefs: Partial<Preferences> | undefined,
  fullAccessDefaultApplied: boolean | undefined,
  uiPrefs: UiPreferences,
  uiRevision: number,
): { preferences: Preferences; preferencesRevision: number } {
  const corePrefs = pickCorePreferences({
    ...coreRawPrefs,
    defaultPermissionMode: coreRawPrefs?.defaultPermissionMode ?? 'bypassPermissions',
  })
  const merged = mergePreferences({ ...corePrefs, ...uiPrefs })
  merged.defaultPermissionMode = corePrefs.defaultPermissionMode
  merged.sidebarWidth = normalizedSidebarWidth(merged.sidebarWidth)
  return { preferences: merged, preferencesRevision: uiRevision }
}

function combineStorePreferences(coreRawPrefs: Partial<Preferences> | undefined, fullAccessDefaultApplied?: boolean): { preferences: Preferences; preferencesRevision: number } {
  const uiEntry = ensureUiPreferencesCached(coreRawPrefs)
  return combineStorePreferencesFromUi(coreRawPrefs, fullAccessDefaultApplied, uiEntry.preferences, uiEntry.revision)
}

function ensureCoreStoreCached(): { exists: boolean; key: FileStatKey | null; hostsKey: FileStatKey | null; parsed: Store } {
  try {
    const key = statKeyOrNull(FILE)
    const hostsKey = statKeyOrNull(HOSTS_FILE)
    if (!key) {
      if (cachedStoreEntry) {
        cachedStoreEntry = null
        cachedReadOnlyStore = null
      }
      return { exists: false, key: null, hostsKey, parsed: EMPTY_CORE_STORE }
    }
    if (statMatches(cachedStoreEntry, FILE, key) && statKeyEquals(cachedStoreEntry!.hostsKey, hostsKey)) {
      return { exists: true, key, hostsKey, parsed: cachedStoreEntry!.parsed }
    }
    const rawText = readFileSync(FILE, 'utf8')
    const raw = JSON.parse(rawText)
    const rawTeamSettings =
      raw.teamSettings && typeof raw.teamSettings === 'object' ? (raw.teamSettings as Record<string, TeamSettings>) : {}
    const sessions = (Array.isArray(raw.sessions) ? raw.sessions : []).map((card: Record<string, any>) =>
      hydrateSession(card, rawTeamSettings),
    )
    const rawTemplate =
      raw.lastEmployeeTemplate && typeof raw.lastEmployeeTemplate === 'object'
        ? (() => {
            const { group: _g, workEnvironment: _w, ...templateRest } = raw.lastEmployeeTemplate
            return templateRest as Partial<StoredSession>
          })()
        : undefined
    const parsed: Store = {
      revision: raw.revision ?? 0,
      avatarCatalog: raw.avatarCatalog,
      fullAccessDefaultApplied: raw.fullAccessDefaultApplied,
      access: raw.access,
      lastEmployeeTemplate: rawTemplate,
      employeeCreations: raw.employeeCreations,
      sessions,
      preferences: {
        ...mergePreferences(raw.preferences),
        defaultPermissionMode: raw.preferences?.defaultPermissionMode ?? 'bypassPermissions',
        sidebarWidth: normalizedSidebarWidth(raw.preferences?.sidebarWidth),
      },
    }
    const frozenParsed = deepFreeze(parsed)
    cachedStoreEntry = { file: FILE, ...key, hostsKey, rawText, parsed: frozenParsed, rawObject: raw }
    cachedReadOnlyStore = null
    return { exists: true, key, hostsKey, parsed: cachedStoreEntry.parsed }
  } catch (error) {
    cachedStoreEntry = null
    cachedReadOnlyStore = null
    throw new Error('Store is unreadable; operations stopped: ' + (error as Error).message)
  }
}

function readCoreStore(): Store {
  const entry = ensureCoreStoreCached()
  return entry.exists ? cloneCachedStore(entry.parsed) : { sessions: [] }
}

/**
 * Zero-copy O(1) read-only snapshot fast path.
 * Rebuilds the combined Store only when `(coreFileStatKey, uiPrefsStatKey)` or in-memory writes change.
 * Never performs a full-store structuredClone because `coreEntry.parsed` is already deeply frozen.
 */
export function readStoreReadOnly(): Readonly<Store> {
  const coreEntry = ensureCoreStoreCached()
  const uiEntry = ensureUiPreferencesCached(coreEntry.parsed.preferences)
  if (
    cachedReadOnlyStore &&
    cachedReadOnlyStore.coreFile === FILE &&
    cachedReadOnlyStore.coreExists === coreEntry.exists &&
    statKeyEquals(cachedReadOnlyStore.coreKey, coreEntry.key) &&
    statKeyEquals(cachedReadOnlyStore.hostsKey, coreEntry.hostsKey) &&
    cachedReadOnlyStore.uiFile === UI_PREFS_FILE &&
    cachedReadOnlyStore.uiExists === uiEntry.exists &&
    statKeyEquals(cachedReadOnlyStore.uiKey, uiEntry.key)
  ) {
    return cachedReadOnlyStore.store
  }
  const coreBase = coreEntry.exists ? coreEntry.parsed : EMPTY_CORE_STORE
  const { preferences, preferencesRevision } = combineStorePreferencesFromUi(
    coreBase.preferences,
    coreBase.fullAccessDefaultApplied,
    uiEntry.preferences,
    uiEntry.revision,
  )
  const combined: Store = Object.freeze({
    ...coreBase,
    preferencesRevision,
    preferences: deepFreeze(preferences),
  })
  cachedReadOnlyStore = {
    coreFile: FILE,
    coreExists: coreEntry.exists,
    coreKey: coreEntry.key,
    hostsKey: coreEntry.hostsKey,
    uiFile: UI_PREFS_FILE,
    uiExists: uiEntry.exists,
    uiKey: uiEntry.key,
    store: combined,
  }
  return combined
}

export function readStore(): Store {
  return cloneCachedStore(readStoreReadOnly() as Store)
}

/**
 * Observers are told whenever the store changes. The GUI relies on this: a
 * session created by the CLI must appear without a reload.
 */
type StoreListener = (store: Store, changes: StoreChanges) => void
const listeners = new Set<StoreListener>()

export function onStoreChange(fn: StoreListener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function notifyStoreListeners(store: Store, changes: StoreChanges): void {
  for (const listener of listeners) {
    try {
      listener(cloneCachedStore(store), changes)
    } catch (error) {
      console.error('Store listener:', error)
    }
  }
}

/** Main-process single-writer serial queue for async multi-step store writers. */
let storeWriteTail: Promise<unknown> = Promise.resolve()

export function enqueueStoreWrite<T>(task: () => Promise<T> | T): Promise<T> {
  const run = storeWriteTail.then(
    () => task(),
    () => task(),
  )
  storeWriteTail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

export function writeStore(store: Store, options?: { forcePreferenceChange?: boolean }): void {
  mkdirSync(ROOT, { recursive: true })
  let current: any
  if (existsSync(FILE)) {
    const key = statKey(FILE)
    if (statMatches(cachedStoreEntry, FILE, key) && cachedStoreEntry?.rawObject) {
      current = cachedStoreEntry.rawObject
    } else {
      current = JSON.parse(readFileSync(FILE, 'utf8'))
    }
  }
  if ((current?.revision ?? 0) !== (store.revision ?? 0)) {
    cachedStoreEntry = null
    cachedReadOnlyStore = null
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
    } else store.access.globalManagerIds = store.access.globalManagerIds.filter((id) => cards.has(id) && !cards.get(id)!.deleting)
    const principals = (cards: StoredSession[]) =>
      cards.map((card) => ({ id: card.id, role: card.managementRole ?? 'employee', deleting: card.deleting ?? false }))
    if (store.access.version === 2) {
      const globalIds = new Set(store.sessions.filter((card) => hasGlobalRole(store.access, card)).map((card) => card.id))
      store.access.globalGrants = Object.fromEntries(
        Object.entries(store.access.globalGrants ?? {}).filter(([id]) => globalIds.has(id)),
      )
      for (const id of globalIds) store.access.globalGrants[id] ??= randomUUID()
    }
    const before = { ...current?.access, revision: 0, principals: principals(current?.sessions ?? []) }
    const after = { ...store.access, revision: 0, principals: principals(store.sessions) }
    store.access.revision = (current?.access?.revision ?? 0) + (JSON.stringify(before) !== JSON.stringify(after) ? 1 : 0)
  }
  if (store.employeeCreations) {
    const ids = new Set(store.sessions.map((card) => card.id))
    store.employeeCreations = Object.fromEntries(Object.entries(store.employeeCreations).filter(([id]) => ids.has(id)))
  }
  store.revision = (current?.revision ?? 0) + 1
  const { preferencesRevision: _ignoredPrefsRev, ...coreFields } = store
  const uiDecoupled = existsSync(UI_PREFS_FILE)
  const persistedPreferences = coreFields.preferences
    ? uiDecoupled
      ? (pickCorePreferences(coreFields.preferences) as Preferences)
      : coreFields.preferences
    : undefined
  const saved: Store = {
    ...coreFields,
    ...(persistedPreferences !== undefined ? { preferences: persistedPreferences } : {}),
    sessions: store.sessions.map((card) => (card.hostId ? { ...card, remote: undefined } : card)),
  }
  const serialized = JSON.stringify(saved)
  atomicWrite(FILE, serialized, { mode: 0o600, fsync: 'background' })
  cachedReadOnlyStore = null
  try {
    const key = statKey(FILE)
    const hostsKey = statKeyOrNull(HOSTS_FILE)
    const savedClone = fastClonePlain(saved)
    const rawTeamSettings: Record<string, TeamSettings> = {}
    const hydratedSessions = savedClone.sessions.map((card) => hydrateSession(card as Record<string, any>, rawTeamSettings))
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
    cachedStoreEntry = { file: FILE, ...key, hostsKey, rawText: serialized, parsed: nextParsed, rawObject: savedClone }
  } catch {
    cachedStoreEntry = null
  }
  const { preferences, preferencesRevision } = combineStorePreferences(store.preferences, store.fullAccessDefaultApplied)
  store.preferences = preferences
  store.preferencesRevision = preferencesRevision
  const changes = storeChanges(current, saved)
  if (options?.forcePreferenceChange && !changes.fields.includes('preferences')) {
    changes.fields = [...changes.fields, 'preferences']
  }
  notifyStoreListeners(store, changes)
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
    const store = readStore()
    const result = reducer(store)
    if (result === STORE_NO_WRITE) {
      return { store, result: undefined, changed: false }
    }
    try {
      writeStore(store, options)
      return { store, result, changed: true }
    } catch (error) {
      if (isRevisionConflictError(error) && attempt < maxAttempts) {
        cachedStoreEntry = null
        cachedReadOnlyStore = null
        continue
      }
      throw error
    }
  }
}

export function updateStore(change: (store: Store) => void): Store {
  return transactStore((store) => {
    change(store)
  }).store
}

/** Retain the legacy marker without rewriting any employee permission. */
export function migrateEmployeePermissionDefaults() {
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

export function storePath(): string {
  return FILE
}

export function uiPreferencesPath(): string {
  return UI_PREFS_FILE
}

export function patchSession(
  id: string,
  patch: Partial<StoredSession>,
  creation?: NonNullable<Store['employeeCreations']>[string],
): Store {
  return transactStore((store) => {
    const at = store.sessions.findIndex((s) => s.id === id)
    if (at < 0) {
      const card = { ...(patch as StoredSession), id }
      store.sessions.push(card)
      store.lastEmployeeTemplate = {
        engine: card.engine,
        kind: card.kind,
        workspaceMode: card.workspaceMode,
        hostId: card.hostId,
        remoteRoot: card.remoteRoot,
        folderName: card.folderName,
        directoryMode: card.directoryMode,
        avatar: card.avatar,
        accessory: card.accessory,
        color: card.color,
        role: card.role,
        model: card.model,
        effort: card.effort,
        permissionMode: card.permissionMode,
        thinking: card.thinking,
        planMode: card.planMode,
        fastMode: card.fastMode,
        managementRole: card.managementRole,
      }
    } else {
      const previous = store.sessions[at]
      employeeFields(patch, previous)
      const next = {
        ...previous,
        ...patch,
        managementRole: previous.managementRole,
        createdBy: previous.createdBy,
        accessMode: previous.accessMode,
        deleting: previous.deleting,
      }
      const computedNativeRefs = nativeSessionRefs({
        ...next,
        nativeSessions: [...nativeSessionRefs(previous), ...(patch.nativeSessions ?? [])],
      })
      if (computedNativeRefs.length > 0 || previous.nativeSessions !== undefined || patch.nativeSessions !== undefined) {
        next.nativeSessions = computedNativeRefs
      } else {
        delete next.nativeSessions
      }
      store.sessions[at] = next
    }
    if (creation) store.employeeCreations = { ...store.employeeCreations, [id]: creation }
  }).store
}

export function removeSession(id: string | string[]): Store {
  const ids = new Set(Array.isArray(id) ? id : [id])
  return transactStore((store) => {
    store.sessions = store.sessions.filter((s) => !ids.has(s.id))
  }).store
}

export function employeeFields(patch: Partial<StoredSession>, employee?: StoredSession): Partial<StoredSession> {
  if (patch.engine !== undefined && !isEngine(patch.engine)) throw new Error('Unknown engine')
  if (employee && patch.engine !== undefined && patch.engine !== employee.engine)
    throw new Error('员工引擎创建后固定；如需使用其他引擎，请删除员工后重新添加')
  if (patch.avatar !== undefined && !AVATARS.includes(patch.avatar)) throw new Error('Unknown avatar')
  if (patch.accessory !== undefined && !ACCESSORIES.includes(patch.accessory)) throw new Error('Unknown accessory')
  if (patch.color !== undefined && !/^#[\da-f]{6}$/i.test(patch.color)) throw new Error('Color must be a hex color')
  if (patch.title !== undefined && !String(patch.title).trim()) throw new Error('会话名称不能为空')
  const fields: Partial<StoredSession> = {}
  for (const key of ['title', 'role', 'avatar', 'accessory', 'color'] as const) {
    if (patch[key] !== undefined) Object.assign(fields, { [key]: patch[key] })
  }
  if (fields.title !== undefined) fields.title = String(fields.title).trim()
  return fields
}

export function updateEmployee(id: string, patch: Partial<StoredSession>): Store {
  const employee = readStoreReadOnly().sessions.find((c) => c.id === id)
  if (!employee) throw new Error(`no such card ${id}`)
  if (patch.cwd !== undefined && patch.cwd !== employee.cwd) throw new Error('员工工作目录创建后不能更换')
  if (patch.hostId !== undefined && patch.hostId !== employee.hostId) throw new Error('员工宿主创建后不能更换')
  if (patch.folderName !== undefined && patch.folderName !== employee.folderName)
    throw new Error('员工工作目录名创建后不能更换')
  const fields = employeeFields(patch, employee)
  return patchSession(id, fields)
}

export function getPreferences(): Preferences {
  const prefs = readStoreReadOnly().preferences
  return prefs ? fastClonePlain(prefs) : mergePreferences()
}

export function setPreferences(patch: PreferencesPatch): Preferences {
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(DEFAULT_PREFERENCES, key)) throw Error('Unknown preference: ' + key)
  }
  if (patch.messageWallpaper !== undefined) validateMessageWallpaper(patch.messageWallpaper)
  if (patch.libraryItemOrder !== undefined) {
    const order = patch.libraryItemOrder
    if (!order || typeof order !== 'object' || Array.isArray(order))
      throw Error('libraryItemOrder must be an object')
    for (const [sec, items] of Object.entries(order)) {
      if (sec !== 'workspaces' && sec !== 'messages')
        throw Error('libraryItemOrder accepts workspaces and messages')
      if (!Array.isArray(items) || items.length > (sec === 'messages' ? 5000 : 2000))
        throw Error(`libraryItemOrder.${sec} must be a bounded string array`)
      const seen = new Set<string>()
      for (const item of items) {
        if (typeof item !== 'string' || !item.trim() || item.length > 200)
          throw Error(`libraryItemOrder.${sec} items must be non-empty IDs`)
        if (seen.has(item)) throw Error(`Duplicate ID in libraryItemOrder.${sec}: ${item}`)
        seen.add(item)
      }
    }
  }
  if (patch.libraryCategories !== undefined) {
    const cats = patch.libraryCategories
    if (!Array.isArray(cats) || cats.length > 60)
      throw Error('libraryCategories must be an array of at most 60 categories')
    const seenCat = new Set<string>()
    for (const cat of cats) {
      if (!cat || typeof cat !== 'object' || Array.isArray(cat))
        throw Error('Each library category must be an object')
      if (typeof cat.id !== 'string' || !cat.id.trim() || cat.id.length > 80)
        throw Error('Library category requires a valid id')
      if (typeof cat.name !== 'string' || !cat.name.trim() || cat.name.length > 80)
        throw Error('Library category requires a name')
      if (seenCat.has(cat.id)) throw Error(`Duplicate library category id: ${cat.id}`)
      seenCat.add(cat.id)
      if (!Array.isArray(cat.itemIds) || cat.itemIds.length > 1000)
        throw Error('Library category itemIds must be a bounded string array')
      const seenItem = new Set<string>()
      for (const itemId of cat.itemIds) {
        if (typeof itemId !== 'string' || !itemId.trim() || itemId.length > 200)
          throw Error('Library category itemIds must contain non-empty IDs')
        if (seenItem.has(itemId)) throw Error(`Duplicate item in library category ${cat.id}: ${itemId}`)
        seenItem.add(itemId)
      }
    }
  }
  const appearance = patch.viewAppearance
  if (appearance !== undefined) {
    if (
      !appearance ||
      typeof appearance !== 'object' ||
      Array.isArray(appearance) ||
      Object.keys(appearance).some((view) => !PRESENTATION_VIEWS.includes(view as any))
    )
      throw Error('Choose Library, Bots or Channels appearance')
    for (const change of Object.values(appearance)) {
      if (
        !change ||
        typeof change !== 'object' ||
        Array.isArray(change) ||
        Object.keys(change).some((key) => !['theme', 'themeColor'].includes(key))
      )
        throw Error('View appearance accepts theme and themeColor')
    }
  }
  const value = mergePreferences(getPreferences(), patch)
  if (!['default', 'acceptEdits', 'bypassPermissions'].includes(value.defaultPermissionMode))
    throw Error('Invalid default engine permission')
  if (typeof value.employeeWorkspacesRoot !== 'string')
    throw new Error('Unified workspaces root must be a path string')
  value.employeeWorkspacesRoot = value.employeeWorkspacesRoot.trim()
  if (value.employeeWorkspacesRoot) {
    if (!isAbsolute(value.employeeWorkspacesRoot))
      throw new Error('统一工作空间根目录必须是绝对路径')
    const candidate = canonicalPath(value.employeeWorkspacesRoot)
    const appHome = canonicalPath(APP_HOME)
    const sourceRoot = canonicalPath(applicationRoot())
    if (candidate === appHome || inside(appHome, candidate))
      throw new Error('统一工作空间根目录不能设在系统数据目录中')
    if (candidate === sourceRoot || inside(sourceRoot, candidate))
      throw new Error('统一工作空间根目录不能设在程序安装目录中')
  }
  if (!LANGUAGES.includes(value.language)) throw new Error('Interface language must be en or zh-CN')
  for (const chosen of [patch, ...Object.values(appearance ?? {}), ...Object.values(value.viewAppearance)]) {
    if (chosen.theme !== undefined && !THEMES.includes(chosen.theme)) throw Error('Unknown theme')
    if (
      chosen.themeColor !== undefined &&
      (typeof chosen.themeColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(chosen.themeColor))
    )
      throw Error('Theme color must be a six-digit hex color')
  }
  for (const key of ['inAppLinkColor', 'externalLinkColor'] as const) {
    if (typeof value[key] !== 'string' || !/^#[0-9a-f]{6}$/i.test(value[key]))
      throw Error(`${key} must be a six-digit hex color`)
  }
  if (!Number.isFinite(value.sidebarWidth) || value.sidebarWidth < SIDEBAR_MIN || value.sidebarWidth > SIDEBAR_MAX)
    throw new Error('Icon sidebar width must be between 56 and 96')
  if (!Number.isFinite(value.pageZoom) || value.pageZoom < 0.75 || value.pageZoom > 1.5)
    throw new Error('Page zoom must be between 0.75 and 1.5')
  if (!Number.isFinite(value.explorerWidth) || value.explorerWidth < 140 || value.explorerWidth > 520)
    throw new Error('Explorer width must be between 140 and 520')
  if (!Number.isFinite(value.assetDrawerWidth) || value.assetDrawerWidth < 260 || value.assetDrawerWidth > 600)
    throw new Error('Files drawer width must be between 260 and 600')
  if (!Number.isFinite(value.terminalHeight) || value.terminalHeight < 120 || value.terminalHeight > 600)
    throw new Error('Terminal height must be between 120 and 600')
  for (const key of ['explorerCollapsed', 'explorerTreeCollapsed', 'keepBackgroundTasksRunning'] as const) {
    if (typeof value[key] !== 'boolean') throw new Error(key + ' must be boolean')
  }
  for (const key of ['defaultCodexModel', 'defaultClaudeModel', 'defaultClineModel', 'defaultPiModel'] as const) {
    if (typeof value[key] !== 'string') throw new Error(key + ' must be a model ID')
    value[key] = value[key].trim()
  }

  const { ui: uiPatch, core: corePatch, hasUi, hasCore } = splitPreferencesPatch(patch)
  if (!hasUi && !hasCore) {
    return getPreferences()
  }

  // Persist high-frequency UI layout & appearance fields in ui-preferences.json,
  // completely decoupled from core employee records in sessions.json.
  let uiChanged = false
  if (hasUi) {
    const coreEntry = ensureCoreStoreCached()
    const uiResult = writeUiPreferencesPatch(uiPatch, coreEntry.parsed.preferences)
    uiChanged = uiResult.changed
  }

  if (hasCore) {
    const { store } = transactStore(
      (store) => {
        const merged = mergePreferences(store.preferences ?? mergePreferences(), corePatch)
        merged.employeeWorkspacesRoot = merged.employeeWorkspacesRoot.trim()
        for (const key of ['defaultCodexModel', 'defaultClaudeModel', 'defaultClineModel', 'defaultPiModel'] as const) {
          merged[key] = merged[key].trim()
        }
        store.preferences = merged
        return merged
      },
      MAX_STORE_RETRY_ATTEMPTS,
      { forcePreferenceChange: uiChanged },
    )
    return store.preferences ?? getPreferences()
  }

  // UI-only preference update: never touched sessions.json or bumped its revision.
  // Broadcast a lightweight non-authority preference change so desktop zoom and UI clients stay live-synced.
  const latestReadOnly = readStoreReadOnly()
  const rev = latestReadOnly.revision ?? 0
  if (listeners.size > 0) {
    notifyStoreListeners(latestReadOnly as Store, {
      baseRevision: rev,
      revision: rev,
      fields: ['preferences'],
      employeeIds: [],
      authority: false,
      members: false,
      inbox: false,
    })
  }
  return latestReadOnly.preferences ? fastClonePlain(latestReadOnly.preferences) : mergePreferences()
}
