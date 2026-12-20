import { useCallback, useSyncExternalStore } from 'react'
import type { AvatarCatalogState } from '../../../shared/avatars'
import { DEFAULT_PREFERENCES, mergePreferences, type Preferences, type ShellTheme } from '../../../shared/preferences'
import { affectsMembers, type StoreChanges } from '../../../shared/store-changes'
import type { Engine, Store, StoredSession } from '../../../shared/types'
import { retainEqual } from '../snapshot'

export { useSessionSlice } from './sessionStore'

type Listener = () => void

export type StoreChangedEvent = {
  revision: number
  changes?: StoreChanges
  resync?: boolean
}

export type StoreRpcTransport = {
  call<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>
}

export type StoreDeltaOutcome = {
  refreshedFull: boolean
  skipped: boolean
  targeted: 'none' | 'preferences' | 'employees' | 'full'
}

const EMPTY_STORE: Store = { sessions: [] }
const EMPTY_EMPLOYEES_MAP: ReadonlyMap<string, StoredSession> = new Map()
const EMPTY_EMPLOYEE_IDS: readonly string[] = []
const EMPTY_EMPLOYEE_ENGINES: Readonly<Record<string, Engine>> = {}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Granular external application store backed by `useSyncExternalStore`.
 *
 * Decouples root `Store` updates into independent slices (preferences, employee map,
 * employee IDs, employee engines, individual employee records, avatar catalog, and
 * retained `Store` snapshot) and consumes `{ revision, changes, resync? }` deltas on
 * `store:changed` so unrelated subtrees never re-render and full `session.list` fetches
 * only run when required.
 */
export class AppExternalStore {
  private snapshot: Store = EMPTY_STORE
  private lastAppliedRevision = -1
  private preferences: Preferences = DEFAULT_PREFERENCES
  private employeesMap: ReadonlyMap<string, StoredSession> = EMPTY_EMPLOYEES_MAP
  private employeeIds: readonly string[] = EMPTY_EMPLOYEE_IDS
  private employeeEngines: Readonly<Record<string, Engine>> = EMPTY_EMPLOYEE_ENGINES
  private avatarCatalog: AvatarCatalogState | undefined = undefined
  private lastEmployeeTemplate: StoredSession | undefined = undefined

  private snapshotListeners = new Set<Listener>()
  private prefListeners = new Set<Listener>()
  private employeesMapListeners = new Set<Listener>()
  private employeeIdsListeners = new Set<Listener>()
  private employeeEnginesListeners = new Set<Listener>()
  private employeeListeners = new Map<string, Set<Listener>>()
  private avatarCatalogListeners = new Set<Listener>()
  private lastEmployeeTemplateListeners = new Set<Listener>()

  private notifySet(set: Set<Listener> | undefined): void {
    if (!set || set.size === 0) return
    for (const listener of set) listener()
  }

  /** Synchronize a fresh root `Store` snapshot into granular slices. */
  sync(store: Store): void {
    if (typeof store.revision === 'number' && Number.isFinite(store.revision)) {
      this.lastAppliedRevision = Math.max(this.lastAppliedRevision, store.revision)
    }

    // 1. Preferences slice
    const nextPrefs = retainEqual(this.preferences, mergePreferences(store.preferences))
    const prefsChanged = nextPrefs !== this.preferences
    if (prefsChanged) {
      this.preferences = nextPrefs
    }

    // 2. Avatar catalog & last employee template slices
    const nextAvatarCatalog = retainEqual(this.avatarCatalog, store.avatarCatalog)
    const avatarChanged = nextAvatarCatalog !== this.avatarCatalog
    if (avatarChanged) {
      this.avatarCatalog = nextAvatarCatalog
    }

    const nextLastEmployeeTemplate = retainEqual(
      this.lastEmployeeTemplate,
      store.lastEmployeeTemplate as StoredSession | undefined,
    )
    const lastTemplateChanged = nextLastEmployeeTemplate !== this.lastEmployeeTemplate
    if (lastTemplateChanged) {
      this.lastEmployeeTemplate = nextLastEmployeeTemplate
    }

    // 3. Employees map, employee IDs, employee engines & per-employee slices
    const prevMap = this.employeesMap
    const nextMap = new Map<string, StoredSession>()
    const nextIds: string[] = []
    const nextEnginesDraft: Record<string, Engine> = {}
    const changedEmployeeIds = new Set<string>()
    let mapChanged = false

    const rawSessions = store.sessions ?? []
    const retainedSessions: StoredSession[] = new Array(rawSessions.length)
    let sessionsArrayChanged = rawSessions.length !== (this.snapshot.sessions?.length ?? 0)

    for (let i = 0; i < rawSessions.length; i++) {
      const raw = rawSessions[i]
      const prevInSnap = this.snapshot.sessions?.[i]
      const prevCard = prevMap.get(raw.id) ?? (prevInSnap?.id === raw.id ? prevInSnap : undefined)
      const retained = retainEqual(prevCard, raw)
      retainedSessions[i] = retained
      if (retained !== prevInSnap) sessionsArrayChanged = true

      nextEnginesDraft[raw.id] = retained.engine
      if (retained.deleting) continue
      nextIds.push(retained.id)
      nextMap.set(retained.id, retained)
      if (retained !== prevMap.get(retained.id)) {
        mapChanged = true
        changedEmployeeIds.add(retained.id)
      }
    }

    if (prevMap.size !== nextMap.size) {
      mapChanged = true
    }
    for (const prevId of prevMap.keys()) {
      if (!nextMap.has(prevId)) {
        mapChanged = true
        changedEmployeeIds.add(prevId)
      }
    }

    if (mapChanged) {
      this.employeesMap = nextMap
    }

    const idsChanged = !sameStringArray(this.employeeIds, nextIds)
    if (idsChanged) {
      this.employeeIds = nextIds
    }

    const nextEngines = retainEqual(this.employeeEngines, nextEnginesDraft)
    const enginesChanged = nextEngines !== this.employeeEngines
    if (enginesChanged) {
      this.employeeEngines = nextEngines
    }

    const nextSnapshotCandidate: Store = {
      ...store,
      sessions: sessionsArrayChanged ? retainedSessions : this.snapshot.sessions,
      ...(store.preferences !== undefined ? { preferences: nextPrefs } : {}),
      ...(store.avatarCatalog !== undefined ? { avatarCatalog: nextAvatarCatalog } : {}),
      ...(store.lastEmployeeTemplate !== undefined ? { lastEmployeeTemplate: nextLastEmployeeTemplate } : {}),
    }
    const nextSnapshot = retainEqual(this.snapshot, nextSnapshotCandidate)
    const snapshotChanged = nextSnapshot !== this.snapshot
    if (snapshotChanged) {
      this.snapshot = nextSnapshot
    }

    // Emit granular notifications after all slices are consistent.
    if (prefsChanged) this.notifySet(this.prefListeners)
    if (avatarChanged) this.notifySet(this.avatarCatalogListeners)
    if (lastTemplateChanged) this.notifySet(this.lastEmployeeTemplateListeners)
    if (idsChanged) this.notifySet(this.employeeIdsListeners)
    if (enginesChanged) this.notifySet(this.employeeEnginesListeners)
    if (mapChanged) this.notifySet(this.employeesMapListeners)
    for (const id of changedEmployeeIds) {
      this.notifySet(this.employeeListeners.get(id))
    }
    if (snapshotChanged) this.notifySet(this.snapshotListeners)
  }

  /** Apply a targeted `Preferences` update without cloning or touching employee slices. */
  patchPreferences(incoming: Partial<Preferences> | undefined, revision?: number): void {
    if (typeof revision === 'number' && Number.isFinite(revision)) {
      this.lastAppliedRevision = Math.max(this.lastAppliedRevision, revision)
    }
    const merged = mergePreferences({ ...this.preferences, ...(incoming ?? {}) })
    const nextPrefs = retainEqual(this.preferences, merged)
    const prefsChanged = nextPrefs !== this.preferences
    if (prefsChanged) {
      this.preferences = nextPrefs
    }
    const nextSnapshot = retainEqual(this.snapshot, {
      ...this.snapshot,
      ...(typeof revision === 'number' ? { revision: Math.max(this.snapshot.revision ?? 0, revision) } : {}),
      preferences: nextPrefs,
    })
    const snapshotChanged = nextSnapshot !== this.snapshot
    if (snapshotChanged) {
      this.snapshot = nextSnapshot
    }
    if (prefsChanged) this.notifySet(this.prefListeners)
    if (snapshotChanged) this.notifySet(this.snapshotListeners)
  }

  /** Apply optimistic `settings.set` arguments immediately without advancing `lastAppliedRevision`. */
  applyOptimisticPreferences(args: Record<string, unknown>): void {
    const prevPrefs = this.preferences
    const prevVa = prevPrefs.viewAppearance ?? DEFAULT_PREFERENCES.viewAppearance
    const incomingVa = (
      args.viewAppearance && typeof args.viewAppearance === 'object' ? args.viewAppearance : null
    ) as Record<string, Record<string, unknown>> | null
    const nextVa = incomingVa
      ? {
          ...prevVa,
          ...(incomingVa.chats ? { chats: { ...(prevVa.chats ?? {}), ...incomingVa.chats } } : {}),
          ...(incomingVa.library ? { library: { ...(prevVa.library ?? {}), ...incomingVa.library } } : {}),
          ...(incomingVa.messages ? { messages: { ...(prevVa.messages ?? {}), ...incomingVa.messages } } : {}),
          ...(incomingVa.news ? { news: { ...(prevVa.news ?? {}), ...incomingVa.news } } : {}),
        }
      : prevVa
    this.patchPreferences({
      ...prevPrefs,
      ...(typeof args.shellTheme === 'string' ? { shellTheme: args.shellTheme as ShellTheme } : {}),
      ...(typeof args.theme === 'string' ? { theme: args.theme as Preferences['theme'] } : {}),
      ...(typeof args.themeColor === 'string' ? { themeColor: args.themeColor } : {}),
      ...(typeof args.inAppLinkColor === 'string' ? { inAppLinkColor: args.inAppLinkColor } : {}),
      ...(typeof args.externalLinkColor === 'string' ? { externalLinkColor: args.externalLinkColor } : {}),
      ...(typeof args.language === 'string' ? { language: args.language as Preferences['language'] } : {}),
      ...(typeof args.pageZoom === 'number' && Number.isFinite(args.pageZoom)
        ? { pageZoom: Math.min(1.5, Math.max(0.75, args.pageZoom)) }
        : {}),
      viewAppearance: nextVa as Preferences['viewAppearance'],
    })
  }

  /**
   * Patch targeted employee card metadata returned by `session.status` onto existing cards
   * when `!affectsMembers(payload)` (non-structural visual/reply/workspace status updates).
   */
  patchEmployeesFromStatus(
    entries: ReadonlyArray<Partial<StoredSession> & { id: string }>,
    revision?: number,
  ): boolean {
    if (!entries.length) return false
    const byId = new Map<string, Partial<StoredSession> & { id: string }>()
    for (const entry of entries) {
      if (entry && typeof entry.id === 'string') byId.set(entry.id, entry)
    }
    if (byId.size === 0) return false

    const prevSessions = this.snapshot.sessions ?? []
    let sessionsChanged = false
    const nextSessions = prevSessions.map((card) => {
      const patch = byId.get(card.id)
      if (!patch) return card
      const candidate: StoredSession = {
        ...card,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.role !== undefined ? { role: patch.role } : {}),
        ...(patch.managementRole !== undefined ? { managementRole: patch.managementRole } : {}),
        ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
        ...(patch.accessory !== undefined ? { accessory: patch.accessory } : {}),
        ...(patch.color !== undefined ? { color: patch.color } : {}),
        ...(patch.engine !== undefined ? { engine: patch.engine } : {}),
        ...('lastReply' in patch ? { lastReply: patch.lastReply } : {}),
        ...('workspaceError' in patch ? { workspaceError: patch.workspaceError } : {}),
        ...('initialization' in patch ? { initialization: patch.initialization } : {}),
        ...(patch.deleting !== undefined ? { deleting: patch.deleting } : {}),
      }
      const retained = retainEqual(card, candidate)
      if (retained !== card) sessionsChanged = true
      return retained
    })

    if (typeof revision === 'number' && Number.isFinite(revision)) {
      this.lastAppliedRevision = Math.max(this.lastAppliedRevision, revision)
    }

    if (!sessionsChanged) {
      if (typeof revision === 'number' && (this.snapshot.revision ?? -1) < revision) {
        this.snapshot = { ...this.snapshot, revision }
      }
      return true
    }

    this.sync({
      ...this.snapshot,
      ...(typeof revision === 'number' ? { revision: Math.max(this.snapshot.revision ?? 0, revision) } : {}),
      sessions: nextSessions,
    })
    return true
  }

  /**
   * Process a `store:changed` `{ revision, changes?, resync? }` delta event (`INTERFACE_CONTRACTS.md §4.3`).
   * Skips duplicate/stale revisions and avoids full `session.list` reloads whenever `changes`
   * identifies a preferences-only or targeted employee-card update.
   */
  async refreshFromEvent(
    payload: StoreChangedEvent | undefined,
    transport: StoreRpcTransport,
  ): Promise<StoreDeltaOutcome> {
    const rev = payload?.revision
    const resync = payload?.resync === true
    const changes = payload?.changes

    if (
      !resync &&
      typeof rev === 'number' &&
      Number.isFinite(rev) &&
      rev > 0 &&
      this.lastAppliedRevision >= 0 &&
      rev <= this.lastAppliedRevision
    ) {
      return { refreshedFull: false, skipped: true, targeted: 'none' }
    }

    if (
      !resync &&
      changes &&
      this.lastAppliedRevision >= 0 &&
      changes.baseRevision <= this.lastAppliedRevision &&
      !affectsMembers(payload)
    ) {
      const targetRev = Math.max(
        typeof rev === 'number' && Number.isFinite(rev) ? rev : 0,
        changes.revision ?? 0,
      )
      const hasStructuralField = changes.fields.some(
        (field) => field !== 'preferences' && field !== 'preferencesRevision' && field !== 'sessions',
      )

      if (!hasStructuralField) {
        const wantsPrefs =
          changes.fields.includes('preferences') || changes.fields.includes('preferencesRevision')
        const targetEmployees = changes.employeeIds ?? []

        if (!wantsPrefs && targetEmployees.length === 0 && !changes.fields.includes('sessions')) {
          this.lastAppliedRevision = Math.max(this.lastAppliedRevision, targetRev)
          return { refreshedFull: false, skipped: true, targeted: 'none' }
        }

        if (wantsPrefs && targetEmployees.length === 0 && !changes.fields.includes('sessions')) {
          try {
            const prefs = await transport.call<Preferences>('settings.get')
            if (prefs && typeof prefs === 'object') {
              this.patchPreferences(prefs, targetRev)
              return { refreshedFull: false, skipped: false, targeted: 'preferences' }
            }
          } catch {
            // Fall back to full session.list below.
          }
        }

        if (
          targetEmployees.length > 0 &&
          targetEmployees.length <= 8 &&
          targetEmployees.every((id) => this.employeesMap.has(id))
        ) {
          try {
            const [prefsResult, ...statusResults] = await Promise.all([
              wantsPrefs ? transport.call<Preferences>('settings.get') : Promise.resolve(null),
              ...targetEmployees.map((id) =>
                transport.call<Array<Partial<StoredSession> & { id: string }>>('session.status', {
                  employee: id,
                }),
              ),
            ])
            const patchedCards: Array<Partial<StoredSession> & { id: string }> = []
            let allFound = true
            for (let i = 0; i < targetEmployees.length; i++) {
              const list = statusResults[i]
              const found = Array.isArray(list)
                ? list.find((item) => item && item.id === targetEmployees[i])
                : undefined
              if (!found) {
                allFound = false
                break
              }
              patchedCards.push(found)
            }
            if (allFound) {
              if (prefsResult && typeof prefsResult === 'object') {
                this.patchPreferences(prefsResult, targetRev)
              }
              this.patchEmployeesFromStatus(patchedCards, targetRev)
              return { refreshedFull: false, skipped: false, targeted: 'employees' }
            }
          } catch {
            // Fall back to full session.list below.
          }
        }
      }
    }

    const full = await transport.call<Store>('session.list')
    if (resync && typeof full?.revision === 'number' && Number.isFinite(full.revision)) {
      this.lastAppliedRevision = full.revision
    }
    this.sync(full)
    return { refreshedFull: true, skipped: false, targeted: 'full' }
  }

  getLastAppliedRevision = (): number => this.lastAppliedRevision

  getStoreSnapshot = (): Store => this.snapshot

  getPreferences = (): Preferences => this.preferences

  getEmployeesMap = (): ReadonlyMap<string, StoredSession> => this.employeesMap

  getEmployeeIds = (): readonly string[] => this.employeeIds

  getEmployeeEngines = (): Readonly<Record<string, Engine>> => this.employeeEngines

  getEmployeeById = (id: string | undefined): StoredSession | undefined => {
    if (!id) return undefined
    return this.employeesMap.get(id)
  }

  getAvatarCatalog = (): AvatarCatalogState | undefined => this.avatarCatalog

  getLastEmployeeTemplate = (): StoredSession | undefined => this.lastEmployeeTemplate

  subscribeSnapshot = (listener: Listener): (() => void) => {
    this.snapshotListeners.add(listener)
    return () => {
      this.snapshotListeners.delete(listener)
    }
  }

  subscribePreferences = (listener: Listener): (() => void) => {
    this.prefListeners.add(listener)
    return () => {
      this.prefListeners.delete(listener)
    }
  }

  subscribeEmployeesMap = (listener: Listener): (() => void) => {
    this.employeesMapListeners.add(listener)
    return () => {
      this.employeesMapListeners.delete(listener)
    }
  }

  subscribeEmployeeIds = (listener: Listener): (() => void) => {
    this.employeeIdsListeners.add(listener)
    return () => {
      this.employeeIdsListeners.delete(listener)
    }
  }

  subscribeEmployeeEngines = (listener: Listener): (() => void) => {
    this.employeeEnginesListeners.add(listener)
    return () => {
      this.employeeEnginesListeners.delete(listener)
    }
  }

  subscribeEmployee = (id: string | undefined, listener: Listener): (() => void) => {
    if (!id) return () => {}
    let set = this.employeeListeners.get(id)
    if (!set) {
      set = new Set()
      this.employeeListeners.set(id, set)
    }
    set.add(listener)
    return () => {
      set!.delete(listener)
      if (set!.size === 0) this.employeeListeners.delete(id)
    }
  }

  subscribeAvatarCatalog = (listener: Listener): (() => void) => {
    this.avatarCatalogListeners.add(listener)
    return () => {
      this.avatarCatalogListeners.delete(listener)
    }
  }

  subscribeLastEmployeeTemplate = (listener: Listener): (() => void) => {
    this.lastEmployeeTemplateListeners.add(listener)
    return () => {
      this.lastEmployeeTemplateListeners.delete(listener)
    }
  }

  reset(): void {
    this.snapshot = EMPTY_STORE
    this.lastAppliedRevision = -1
    this.preferences = DEFAULT_PREFERENCES
    this.employeesMap = EMPTY_EMPLOYEES_MAP
    this.employeeIds = EMPTY_EMPLOYEE_IDS
    this.employeeEngines = EMPTY_EMPLOYEE_ENGINES
    this.avatarCatalog = undefined
    this.lastEmployeeTemplate = undefined
    this.notifySet(this.prefListeners)
    this.notifySet(this.employeesMapListeners)
    this.notifySet(this.employeeIdsListeners)
    this.notifySet(this.employeeEnginesListeners)
    this.notifySet(this.avatarCatalogListeners)
    this.notifySet(this.lastEmployeeTemplateListeners)
    for (const set of this.employeeListeners.values()) this.notifySet(set)
    this.notifySet(this.snapshotListeners)
  }
}

export const appStore = new AppExternalStore()

export function syncAppStore(store: Store): void {
  appStore.sync(store)
}

export function useStoreSnapshot(): Store {
  return useSyncExternalStore(
    appStore.subscribeSnapshot,
    appStore.getStoreSnapshot,
    appStore.getStoreSnapshot,
  )
}

export function usePreferencesSlice(): Preferences {
  return useSyncExternalStore(
    appStore.subscribePreferences,
    appStore.getPreferences,
    appStore.getPreferences,
  )
}

export function useEmployeesMap(): ReadonlyMap<string, StoredSession> {
  return useSyncExternalStore(
    appStore.subscribeEmployeesMap,
    appStore.getEmployeesMap,
    appStore.getEmployeesMap,
  )
}

export function useEmployeeIds(): readonly string[] {
  return useSyncExternalStore(
    appStore.subscribeEmployeeIds,
    appStore.getEmployeeIds,
    appStore.getEmployeeIds,
  )
}

export function useEmployeeEngines(): Readonly<Record<string, Engine>> {
  return useSyncExternalStore(
    appStore.subscribeEmployeeEngines,
    appStore.getEmployeeEngines,
    appStore.getEmployeeEngines,
  )
}

export function useEmployeeById(id: string | undefined): StoredSession | undefined {
  const subscribe = useCallback(
    (listener: () => void) => appStore.subscribeEmployee(id, listener),
    [id],
  )
  const getSnapshot = useCallback(() => appStore.getEmployeeById(id), [id])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useAvatarCatalog(): AvatarCatalogState | undefined {
  return useSyncExternalStore(
    appStore.subscribeAvatarCatalog,
    appStore.getAvatarCatalog,
    appStore.getAvatarCatalog,
  )
}

export function useLastEmployeeTemplate(): StoredSession | undefined {
  return useSyncExternalStore(
    appStore.subscribeLastEmployeeTemplate,
    appStore.getLastEmployeeTemplate,
    appStore.getLastEmployeeTemplate,
  )
}
