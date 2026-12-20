import fs from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { cloudHostTarget } from './cloud-hosts'
import { remoteTarget } from '../shared/remote'
import { storeValueEqual } from '../shared/store-changes'
import {
  normalizedSidebarWidth,
  mergePreferences,
  pickUiPreferences,
  pickCorePreferences,
  type Preferences,
  type PreferencesPatch,
  type UiPreferences,
} from '../shared/preferences'
import { type Store, type StoredSession, type TeamSettings } from '../shared/types'
import { atomicJson, deepFreeze, scheduleBackgroundSync } from './atomic-file'
import {
  ROOT,
  FILE,
  PREV_FILE,
  UI_PREFS_FILE,
  HOSTS_FILE,
  EMPTY_CORE_STORE,
  STORE_REVISION_CONFLICT_CODE,
  MAX_STORE_RETRY_ATTEMPTS,
  type FileStatKey,
  type UiPreferencesFileData,
  getCachedStoreEntry,
  setCachedStoreEntry,
  getCachedUiPrefsEntry,
  setCachedUiPrefsEntry,
  getCachedReadOnlyStore,
  setCachedReadOnlyStore,
  invalidateStoreTickCache,
  fastClonePlain,
  cloneCachedStore,
  statKey,
  statKeyOrNull,
  statKeyOrNullMemoized,
  statKeyEquals,
  statMatches,
} from './store-cache'

export function canonicalPath(value: string): string {
  return fs.existsSync(value) ? fs.realpathSync(value) : resolve(value)
}

export function hydrateSession(rawCard: Record<string, any>, rawTeamSettings: Record<string, TeamSettings>): StoredSession {
  const legacy = typeof rawCard?.group === 'string' ? rawTeamSettings[rawCard.group] : undefined
  const mode: 'local' | 'cloud' | 'work' =
    rawCard?.workspaceMode ??
    (rawCard?.hostId ||
    rawCard?.remote ||
    rawCard?.kind === 'cloud-native-worker' ||
    (legacy?.mode === 'cloud' && rawCard?.workEnvironment !== 'local')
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

const sessionJsonCache = new WeakMap<object, string>()

export function serializeStoredSession(card: StoredSession): string {
  let hit = sessionJsonCache.get(card)
  if (hit !== undefined) return hit
  hit = JSON.stringify(card)
  if (Object.isFrozen(card)) sessionJsonCache.set(card, hit)
  return hit
}

export function serializeStoreForDisk(saved: Store): string {
  const { sessions, ...rest } = saved
  const sessionsJson = sessions.length ? '[' + sessions.map(serializeStoredSession).join(',') + ']' : '[]'
  const envelope = JSON.stringify(rest)
  return envelope === '{}' ? `{"sessions":${sessionsJson}}` : `${envelope.slice(0, -1)},"sessions":${sessionsJson}}`
}

export function rawHasCloudHosts(raw: any): boolean {
  if (raw?.teamSettings && typeof raw.teamSettings === 'object' && Object.keys(raw.teamSettings).length > 0) {
    return true
  }
  const list = Array.isArray(raw?.sessions) ? raw.sessions : []
  for (let i = 0; i < list.length; i++) {
    const card = list[i]
    if (card?.hostId || card?.workspaceMode === 'cloud' || card?.remote || card?.kind === 'cloud-native-worker') {
      return true
    }
  }
  return false
}

function isValidRawCoreStore(raw: unknown): raw is Record<string, any> {
  return Boolean(
    raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      ((raw as Record<string, unknown>).sessions === undefined || Array.isArray((raw as Record<string, unknown>).sessions)),
  )
}

export function parseCoreStoreText(rawText: string): Record<string, any> {
  const parsed = JSON.parse(rawText)
  if (!isValidRawCoreStore(parsed)) {
    throw new Error('Invalid sessions.json root object')
  }
  return parsed
}

export function loadCoreStoreRawWithFallback(): {
  rawText: string
  raw: Record<string, any>
  recoveredFromPrevious: boolean
} {
  try {
    const rawText = fs.readFileSync(FILE, 'utf8')
    const raw = parseCoreStoreText(rawText)
    return { rawText, raw, recoveredFromPrevious: false }
  } catch (primaryError) {
    if (fs.existsSync(PREV_FILE)) {
      try {
        const prevText = fs.readFileSync(PREV_FILE, 'utf8')
        const prevRaw = parseCoreStoreText(prevText)
        console.warn(
          '[store] Recovered corrupt sessions.json from sessions.json.previous:',
          (primaryError as Error).message,
        )
        return { rawText: prevText, raw: prevRaw, recoveredFromPrevious: true }
      } catch {
        /* Fall through and throw primaryError when backup is also unreadable. */
      }
    }
    throw primaryError
  }
}

function atomicPublishLinkOrCopySync(sourceFile: string, targetFile: string, allowHardLink = true): void {
  const temp = `${targetFile}.${randomUUID()}.tmp`
  try {
    if (allowHardLink) {
      try {
        fs.linkSync(sourceFile, temp)
      } catch {
        fs.copyFileSync(sourceFile, temp, fs.constants.COPYFILE_EXCL)
      }
    } else {
      fs.copyFileSync(sourceFile, temp, fs.constants.COPYFILE_EXCL)
    }
    fs.renameSync(temp, targetFile)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

export function writeCoreStoreFileSync(
  serialized: string,
  preservePrevious: boolean,
  knownValidExisting: boolean,
): void {
  fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 })
  const existingStat = fs.lstatSync(FILE, { bigint: true, throwIfNoEntry: false })
  if (existingStat?.isSymbolicLink()) {
    throw new Error('Refusing to overwrite symlink: ' + FILE)
  }
  const contents = serialized.endsWith('\n') ? serialized : serialized + '\n'
  const temp = `${FILE}.${randomUUID()}.tmp`
  try {
    const fd = fs.openSync(temp, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, contents, 'utf8')
    } finally {
      fs.closeSync(fd)
    }
    if (existingStat && (preservePrevious || !fs.existsSync(PREV_FILE))) {
      let validExisting = knownValidExisting
      if (!validExisting) {
        try {
          parseCoreStoreText(fs.readFileSync(FILE, 'utf8'))
          validExisting = true
        } catch {
          validExisting = false
        }
      }
      if (validExisting) {
        atomicPublishLinkOrCopySync(FILE, PREV_FILE)
      }
    }
    fs.renameSync(temp, FILE)
    scheduleBackgroundSync(FILE)
    if (preservePrevious && !fs.existsSync(PREV_FILE)) {
      try {
        atomicPublishLinkOrCopySync(FILE, PREV_FILE, false)
      } catch {
        /* Best-effort initial .previous seed. */
      }
    }
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

export function ensureUiPreferencesCached(
  fallbackRaw?: Partial<Preferences>,
  useTickMemo = false,
): {
  exists: boolean
  key: FileStatKey | null
  revision: number
  preferences: UiPreferences
} {
  try {
    const key = useTickMemo ? statKeyOrNullMemoized(UI_PREFS_FILE) : statKeyOrNull(UI_PREFS_FILE)
    const cachedUi = getCachedUiPrefsEntry()
    if (!key) {
      if (cachedUi) {
        setCachedUiPrefsEntry(null)
        setCachedReadOnlyStore(null)
      }
      return { exists: false, key: null, revision: 0, preferences: pickUiPreferences(fallbackRaw) }
    }
    if (statMatches(cachedUi, UI_PREFS_FILE, key)) {
      return {
        exists: true,
        key,
        revision: cachedUi!.data.revision,
        preferences: cachedUi!.data.preferences,
      }
    }
    const raw = JSON.parse(fs.readFileSync(UI_PREFS_FILE, 'utf8'))
    const rawPrefs = raw && typeof raw === 'object' && raw.preferences && typeof raw.preferences === 'object' ? raw.preferences : raw
    const data: UiPreferencesFileData = deepFreeze({
      version: 1,
      revision: typeof raw?.revision === 'number' && Number.isFinite(raw.revision) ? raw.revision : 0,
      preferences: pickUiPreferences(rawPrefs),
    })
    const nextEntry = { file: UI_PREFS_FILE, ...key, data }
    setCachedUiPrefsEntry(nextEntry)
    setCachedReadOnlyStore(null)
    return { exists: true, key, revision: data.revision, preferences: nextEntry.data.preferences }
  } catch (error) {
    setCachedUiPrefsEntry(null)
    setCachedReadOnlyStore(null)
    throw new Error('UI preferences store is unreadable; operations stopped: ' + (error as Error).message)
  }
}

export function writeUiPreferencesPatch(
  patch: PreferencesPatch,
  fallbackRaw?: Partial<Preferences>,
): { revision: number; preferences: UiPreferences; changed: boolean } {
  invalidateStoreTickCache()
  fs.mkdirSync(ROOT, { recursive: true })
  for (let attempt = 1; ; attempt++) {
    const before = ensureUiPreferencesCached(fallbackRaw, false)
    const merged = mergePreferences(before.preferences, patch)
    const nextPrefs = pickUiPreferences(merged)
    const uiChanged = !before.exists || !storeValueEqual(pickUiPreferences(before.preferences), nextPrefs)
    const expectedRevision = before.revision
    // Optimistic revision check against disk before atomic swap.
    let diskRevision = 0
    const key = statKeyOrNull(UI_PREFS_FILE)
    if (key) {
      const cachedUi = getCachedUiPrefsEntry()
      if (statMatches(cachedUi, UI_PREFS_FILE, key)) {
        diskRevision = cachedUi!.data.revision
      } else {
        const currentRaw = JSON.parse(fs.readFileSync(UI_PREFS_FILE, 'utf8'))
        diskRevision = typeof currentRaw?.revision === 'number' ? currentRaw.revision : 0
      }
    }
    if (diskRevision !== expectedRevision) {
      setCachedUiPrefsEntry(null)
      setCachedReadOnlyStore(null)
      invalidateStoreTickCache()
      if (attempt < MAX_STORE_RETRY_ATTEMPTS) continue
      const conflict = new Error('UI preferences changed during operation; retry against the current state') as Error & {
        code?: string
      }
      conflict.code = STORE_REVISION_CONFLICT_CODE
      throw conflict
    }
    const nextData: UiPreferencesFileData = {
      version: 1,
      revision: expectedRevision + 1,
      preferences: nextPrefs,
    }
    atomicJson(UI_PREFS_FILE, nextData, false, 'background')
    setCachedReadOnlyStore(null)
    invalidateStoreTickCache()
    try {
      const nextKey = statKey(UI_PREFS_FILE)
      setCachedUiPrefsEntry({ file: UI_PREFS_FILE, ...nextKey, data: deepFreeze(fastClonePlain(nextData)) })
    } catch {
      setCachedUiPrefsEntry(null)
    }
    return { revision: nextData.revision, preferences: fastClonePlain(nextData.preferences), changed: uiChanged }
  }
}

export function combineStorePreferencesFromUi(
  coreRawPrefs: Partial<Preferences> | undefined,
  _fullAccessDefaultApplied: boolean | undefined,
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

export function ensureCoreStoreCached(useTickMemo = false): {
  exists: boolean
  key: FileStatKey | null
  hostsKey: FileStatKey | null
  parsed: Store
} {
  try {
    const statFn = useTickMemo ? statKeyOrNullMemoized : statKeyOrNull
    const key = statFn(FILE)
    const cachedCore = getCachedStoreEntry()
    if (!key) {
      if (cachedCore) {
        setCachedStoreEntry(null)
        setCachedReadOnlyStore(null)
      }
      return { exists: false, key: null, hostsKey: null, parsed: EMPTY_CORE_STORE }
    }
    if (statMatches(cachedCore, FILE, key)) {
      const hostsKey = cachedCore!.hasCloudHosts ? statFn(HOSTS_FILE) : null
      if (!cachedCore!.hasCloudHosts || statKeyEquals(cachedCore!.hostsKey, hostsKey)) {
        return { exists: true, key, hostsKey: cachedCore!.hostsKey, parsed: cachedCore!.parsed }
      }
    }
    const { rawText, raw, recoveredFromPrevious } = loadCoreStoreRawWithFallback()
    const hasCloudHosts = rawHasCloudHosts(raw)
    const hostsKey = hasCloudHosts ? statFn(HOSTS_FILE) : null
    const hasLegacyTeams = Boolean(raw.teamSettings && typeof raw.teamSettings === 'object' && Object.keys(raw.teamSettings).length > 0)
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
    const frozenRaw = deepFreeze(raw)
    if (Array.isArray(frozenRaw.sessions)) {
      for (let i = 0; i < frozenRaw.sessions.length; i++) serializeStoredSession(frozenRaw.sessions[i])
    }
    const nextEntry = {
      file: FILE,
      ...key,
      hasCloudHosts,
      hasLegacyTeams,
      hostsKey,
      rawText,
      parsed: frozenParsed,
      rawObject: frozenRaw,
      recoveredFromPrevious,
    }
    setCachedStoreEntry(nextEntry)
    setCachedReadOnlyStore(null)
    return { exists: true, key, hostsKey, parsed: nextEntry.parsed }
  } catch (error) {
    setCachedStoreEntry(null)
    setCachedReadOnlyStore(null)
    throw new Error('Store is unreadable; operations stopped: ' + (error as Error).message)
  }
}

/**
 * Zero-copy O(1) read-only snapshot fast path.
 * Rebuilds the combined Store only when `(coreFileStatKey, uiPrefsStatKey)` or in-memory writes change.
 * Uses a microtask-scoped stat memo (`tickStatCache`) so bursts within the same tick execute at most
 * 1 `statSync` per underlying store file while invalidating immediately on any write.
 */
export function readStoreReadOnly(): Readonly<Store> {
  const coreEntry = ensureCoreStoreCached(true)
  const uiEntry = ensureUiPreferencesCached(coreEntry.parsed.preferences, true)
  const cachedRo = getCachedReadOnlyStore()
  if (
    cachedRo &&
    cachedRo.coreFile === FILE &&
    cachedRo.coreExists === coreEntry.exists &&
    statKeyEquals(cachedRo.coreKey, coreEntry.key) &&
    statKeyEquals(cachedRo.hostsKey, coreEntry.hostsKey) &&
    cachedRo.uiFile === UI_PREFS_FILE &&
    cachedRo.uiExists === uiEntry.exists &&
    statKeyEquals(cachedRo.uiKey, uiEntry.key)
  ) {
    return cachedRo.store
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
  setCachedReadOnlyStore({
    coreFile: FILE,
    coreExists: coreEntry.exists,
    coreKey: coreEntry.key,
    hostsKey: coreEntry.hostsKey,
    uiFile: UI_PREFS_FILE,
    uiExists: uiEntry.exists,
    uiKey: uiEntry.key,
    store: combined,
  })
  return combined
}

export function readStore(): Store {
  return cloneCachedStore(readStoreReadOnly() as Store)
}

export function storePath(): string {
  return FILE
}

export function uiPreferencesPath(): string {
  return UI_PREFS_FILE
}
