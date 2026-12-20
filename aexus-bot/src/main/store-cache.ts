import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { APP_HOME } from '../shared/core-paths'
import { type StoreChanges } from '../shared/store-changes'
import { type UiPreferences } from '../shared/preferences'
import { type Store, type StoredSession } from '../shared/types'
import { deepFreeze, registerJsonInvalidationHook } from './atomic-file'

export const ROOT = APP_HOME
export const FILE = join(ROOT, 'sessions.json')
export const PREV_FILE = join(ROOT, 'sessions.json.previous')
export const UI_PREFS_FILE = join(ROOT, 'ui-preferences.json')
export const HOSTS_FILE = join(ROOT, 'cloud-hosts', 'hosts.json')

export const EMPTY_CORE_STORE: Store = Object.freeze({ sessions: Object.freeze([]) as unknown as StoredSession[] })

export const STORE_REVISION_CONFLICT_CODE = 'STORE_REVISION_CONFLICT'
export const MAX_STORE_RETRY_ATTEMPTS = 8

export function isRevisionConflictError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === STORE_REVISION_CONFLICT_CODE)
}

export type FileStatKey = { ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }

export type CoreStoreCacheEntry = {
  file: string
  hasCloudHosts: boolean
  hasLegacyTeams: boolean
  hostsKey: FileStatKey | null
  rawText: string
  parsed: Store
  rawObject: any
  recoveredFromPrevious?: boolean
} & FileStatKey

export type UiPreferencesFileData = {
  version: 1
  revision: number
  preferences: UiPreferences
}

export type UiPrefsCacheEntry = {
  file: string
  data: UiPreferencesFileData
} & FileStatKey

export type ReadOnlyStoreCacheEntry = {
  coreFile: string
  coreExists: boolean
  coreKey: FileStatKey | null
  hostsKey: FileStatKey | null
  uiFile: string
  uiExists: boolean
  uiKey: FileStatKey | null
  store: Readonly<Store>
}

export type StoreListener = (store: Store, changes: StoreChanges) => void

let cachedStoreEntry: CoreStoreCacheEntry | null = null
let cachedUiPrefsEntry: UiPrefsCacheEntry | null = null
let cachedReadOnlyStore: ReadOnlyStoreCacheEntry | null = null

let tickStatCache: Map<string, FileStatKey | null> | null = null
let tickClearScheduled = false

export function getCachedStoreEntry(): CoreStoreCacheEntry | null {
  return cachedStoreEntry
}

export function setCachedStoreEntry(entry: CoreStoreCacheEntry | null): void {
  cachedStoreEntry = entry
}

export function getCachedUiPrefsEntry(): UiPrefsCacheEntry | null {
  return cachedUiPrefsEntry
}

export function setCachedUiPrefsEntry(entry: UiPrefsCacheEntry | null): void {
  cachedUiPrefsEntry = entry
}

export function getCachedReadOnlyStore(): ReadOnlyStoreCacheEntry | null {
  return cachedReadOnlyStore
}

export function setCachedReadOnlyStore(entry: ReadOnlyStoreCacheEntry | null): void {
  cachedReadOnlyStore = entry
}

export function resetStoreCaches(): void {
  cachedStoreEntry = null
  cachedUiPrefsEntry = null
  cachedReadOnlyStore = null
  tickStatCache = null
}

export function invalidateStoreTickCache(): void {
  tickStatCache = null
}

registerJsonInvalidationHook((invalidatedPath) => {
  invalidateStoreTickCache()
  const resolved = resolve(invalidatedPath)
  if (resolved === resolve(FILE) || resolved === resolve(PREV_FILE)) {
    cachedStoreEntry = null
    cachedReadOnlyStore = null
  } else if (resolved === resolve(UI_PREFS_FILE)) {
    cachedUiPrefsEntry = null
    cachedReadOnlyStore = null
  } else if (resolved === resolve(HOSTS_FILE)) {
    cachedStoreEntry = null
    cachedReadOnlyStore = null
  }
})

// Clear tick-scoped stat memo immediately on any synchronous filesystem write/rename/delete
// in the same V8 isolate so synchronous external file replacements in the same microtask stay 100% linearizable.
const FS_TICK_HOOK_MARKER = Symbol.for('aexus.store.tickFsHookInstalled')
if (!(fs as unknown as Record<symbol, boolean>)[FS_TICK_HOOK_MARKER]) {
  try {
    ;(fs as unknown as Record<symbol, boolean>)[FS_TICK_HOOK_MARKER] = true
    const mutatingSyncMethods = [
      'writeFileSync',
      'renameSync',
      'unlinkSync',
      'rmSync',
      'truncateSync',
      'copyFileSync',
      'writeSync',
    ] as const
    for (const method of mutatingSyncMethods) {
      const orig = fs[method] as (...args: any[]) => any
      if (typeof orig !== 'function') continue
      ;(fs as any)[method] = function (...args: any[]) {
        if (tickStatCache !== null) tickStatCache = null
        return orig.apply(this, args)
      }
    }
  } catch {
    /* Ignore if fs namespace is non-configurable in restricted environments. */
  }
}

/**
 * Fast specialized plain-data deep clone for Store slices.
 * Avoids V8 structuredClone ValueSerializer/ValueDeserializer buffer overhead
 * while preserving 100% immutability isolation for callers.
 */
export function fastClonePlain<T>(value: T): T {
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

export function cloneCachedStore(src: Readonly<Store>): Store {
  return fastClonePlain(src as Store)
}

export function statKey(filePath: string): FileStatKey {
  const st = fs.statSync(filePath, { bigint: true })
  return { ino: st.ino, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size }
}

export function statKeyOrNull(filePath: string): FileStatKey | null {
  const st = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false })
  return st ? { ino: st.ino, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size } : null
}

export function statKeyOrNullMemoized(filePath: string): FileStatKey | null {
  let cache = tickStatCache
  if (!cache) {
    cache = new Map()
    tickStatCache = cache
    if (!tickClearScheduled) {
      tickClearScheduled = true
      queueMicrotask(() => {
        tickClearScheduled = false
        tickStatCache = null
      })
    }
  }
  if (cache.has(filePath)) return cache.get(filePath)!
  const val = statKeyOrNull(filePath)
  cache.set(filePath, val)
  return val
}

export function statKeyEquals(a: FileStatKey | null, b: FileStatKey | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size
}

export function statMatches(entry: ({ file: string } & FileStatKey) | null, filePath: string, key: FileStatKey): boolean {
  return Boolean(
    entry &&
      entry.file === filePath &&
      entry.ino === key.ino &&
      entry.mtimeNs === key.mtimeNs &&
      entry.ctimeNs === key.ctimeNs &&
      entry.size === key.size,
  )
}

/**
 * Observers are told whenever the store changes. The GUI relies on this: a
 * session created by the CLI must appear without a reload.
 * Listeners receive the deeply frozen read-only Store snapshot directly (zero full-store clone).
 */
const listeners = new Set<StoreListener>()

export function onStoreChange(fn: StoreListener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function hasStoreListeners(): boolean {
  return listeners.size > 0
}

export function notifyStoreListeners(store: Readonly<Store>, changes: StoreChanges): void {
  const snapshot = Object.isFrozen(store) ? (store as Store) : deepFreeze(cloneCachedStore(store))
  for (const listener of listeners) {
    try {
      listener(snapshot, changes)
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
