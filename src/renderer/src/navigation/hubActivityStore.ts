import { useSyncExternalStore } from 'react'
import {
  hubEntityDomain,
  hubEntityKey,
  type HubEntityRef,
  type HubNavigationIntent,
  type HubSplitState,
  type HubViewDomain,
} from '../../../shared/hub-entity'

/**
 * Leaf cross-view reactive bus (0 view imports -> 0 circular dependencies):
 * 1. Cross-view live Bot/Schedule activity pulse (`GlobalActivityPill` & `TeamViews` badges)
 * 2. Dynamic view-scoped `⌘K` context actions (`GlobalCommandPalette`)
 * 3. Deterministic `HubNavigationStore` route intents & `<HubSplitStage />` co-reading split state
 * 4. Fine-grained history reporting
 */

export type HubLiveActivity = {
  id: string
  domain: HubViewDomain
  title: string
  subtitle?: string
  status: 'running' | 'attention' | 'completed'
  updatedAt: number
  target?: HubEntityRef
}

export type HubContextAction = {
  id: string
  title: string
  subtitle?: string
  keywords?: string
  icon?: string
  shortcut?: string
  badge?: string
  run: () => void | Promise<unknown>
}

export type HubNavigationOrigin = {
  label: string
  onReturn?: () => void
}

export type HubQuickPeekRequest = {
  ref: HubEntityRef
  origin?: HubNavigationOrigin
}

export type OpenHubSplitOptions = {
  pinned?: boolean
  widthRatio?: number
  sourceDomain?: HubViewDomain
  origin?: HubNavigationOrigin
}

// --- Cross-View Live Activities ---

const activityBuckets = new Map<string, HubLiveActivity[]>()
let cachedActivities: HubLiveActivity[] = []
const activityListeners = new Set<() => void>()

function rebuildActivities(): void {
  const merged: HubLiveActivity[] = []
  for (const list of activityBuckets.values()) {
    for (const item of list) merged.push(item)
  }
  merged.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  cachedActivities = merged
  for (const listener of activityListeners) listener()
}

export function reportHubActivities(sourceKey: string, items: HubLiveActivity[]): void {
  const prev = activityBuckets.get(sourceKey)
  if ((!prev || prev.length === 0) && items.length === 0) return
  if (
    prev &&
    prev.length === items.length &&
    prev.every(
      (p, i) =>
        p.id === items[i].id &&
        p.domain === items[i].domain &&
        p.status === items[i].status &&
        p.title === items[i].title &&
        p.subtitle === items[i].subtitle &&
        p.updatedAt === items[i].updatedAt &&
        (p.target ? hubEntityKey(p.target) : '') === (items[i].target ? hubEntityKey(items[i].target!) : ''),
    )
  ) {
    return
  }
  if (items.length === 0) activityBuckets.delete(sourceKey)
  else activityBuckets.set(sourceKey, items)
  rebuildActivities()
}

export function clearHubActivities(sourceKey: string): void {
  if (!activityBuckets.has(sourceKey)) return
  activityBuckets.delete(sourceKey)
  rebuildActivities()
}

export function getHubActivities(): HubLiveActivity[] {
  return cachedActivities
}

function subscribeActivities(listener: () => void): () => void {
  activityListeners.add(listener)
  return () => {
    activityListeners.delete(listener)
  }
}

export function useHubActivities(): HubLiveActivity[] {
  return useSyncExternalStore(subscribeActivities, getHubActivities, getHubActivities)
}

// --- Dynamic `⌘K` Context Actions ---

const contextActionBuckets = new Map<string, HubContextAction[]>()
let cachedContextActions: HubContextAction[] = []
const contextActionListeners = new Set<() => void>()

function rebuildContextActions(): void {
  const merged: HubContextAction[] = []
  for (const list of contextActionBuckets.values()) {
    for (const action of list) merged.push(action)
  }
  cachedContextActions = merged
  for (const listener of contextActionListeners) listener()
}

export function registerHubContextActions(sourceKey: string, actions: HubContextAction[]): () => void {
  contextActionBuckets.set(sourceKey, actions)
  rebuildContextActions()
  return () => {
    if (contextActionBuckets.delete(sourceKey)) {
      rebuildContextActions()
    }
  }
}

export function getHubContextActions(): HubContextAction[] {
  return cachedContextActions
}

function subscribeContextActions(listener: () => void): () => void {
  contextActionListeners.add(listener)
  return () => {
    contextActionListeners.delete(listener)
  }
}

export function useHubContextActions(): HubContextAction[] {
  return useSyncExternalStore(subscribeContextActions, getHubContextActions, getHubContextActions)
}

// --- Deterministic Reactive HubNavigationStore (Route Intents + Split Stage) ---

const DEFAULT_SPLIT_WIDTH_RATIO = 0.42
const MIN_SPLIT_WIDTH_RATIO = 0.25
const MAX_SPLIT_WIDTH_RATIO = 0.72

function clampSplitWidthRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_WIDTH_RATIO
  return Math.max(MIN_SPLIT_WIDTH_RATIO, Math.min(MAX_SPLIT_WIDTH_RATIO, Math.round(ratio * 1000) / 1000))
}

let nextIntentId = 0

const routeTargets: Record<HubViewDomain, HubNavigationIntent | null> = {
  bots: null,
  news: null,
  library: null,
}
const routeListeners = new Set<() => void>()

function notifyRouteListeners(): void {
  for (const listener of routeListeners) listener()
}

export function dispatchHubRouteIntent(
  entityRef: HubEntityRef,
  options?: {
    domain?: HubViewDomain
    highlightQuote?: string
    openSplit?: boolean
  },
): HubNavigationIntent {
  const domain = options?.domain ?? hubEntityDomain(entityRef)
  const highlightQuote =
    options?.highlightQuote ?? ('quote' in entityRef && typeof entityRef.quote === 'string' ? entityRef.quote : undefined)
  const intent: HubNavigationIntent = {
    intentId: ++nextIntentId,
    domain,
    entityRef,
    ...(highlightQuote ? { highlightQuote } : {}),
    ...(options?.openSplit !== undefined ? { openSplit: options.openSplit } : {}),
    timestamp: Date.now(),
  }
  routeTargets[domain] = intent
  notifyRouteListeners()
  return intent
}

export function getHubRouteTarget(domain: HubViewDomain): HubNavigationIntent | null {
  return routeTargets[domain]
}

export function consumeHubRouteTarget(domain: HubViewDomain, intentId: number): void {
  const current = routeTargets[domain]
  if (!current || current.intentId !== intentId) return
  routeTargets[domain] = null
  notifyRouteListeners()
}

export function subscribeHubRouteTargets(listener: () => void): () => void {
  routeListeners.add(listener)
  return () => {
    routeListeners.delete(listener)
  }
}

export function useHubRouteTarget(domain: HubViewDomain): HubNavigationIntent | null {
  return useSyncExternalStore(
    subscribeHubRouteTargets,
    () => routeTargets[domain],
    () => routeTargets[domain],
  )
}

// --- Co-Reading Split Stage State (supersedes Quick Peek overlay) ---

let splitState: HubSplitState = {
  open: false,
  pinned: false,
  widthRatio: DEFAULT_SPLIT_WIDTH_RATIO,
  ref: null,
  sourceDomain: undefined,
}
let splitOrigin: HubNavigationOrigin | undefined
let cachedQuickPeek: HubQuickPeekRequest | null = null
const splitListeners = new Set<() => void>()

function syncQuickPeekProjection(): void {
  if (splitState.open && splitState.ref) {
    cachedQuickPeek = splitOrigin ? { ref: splitState.ref, origin: splitOrigin } : { ref: splitState.ref }
  } else {
    cachedQuickPeek = null
  }
}

function notifySplitListeners(): void {
  syncQuickPeekProjection()
  for (const listener of splitListeners) listener()
}

export function openHubSplit(ref: HubEntityRef, opts?: OpenHubSplitOptions): void {
  const nextPinned = opts?.pinned ?? splitState.pinned
  const nextWidthRatio = opts?.widthRatio !== undefined ? clampSplitWidthRatio(opts.widthRatio) : splitState.widthRatio
  const nextSourceDomain = opts?.sourceDomain ?? splitState.sourceDomain
  splitOrigin = opts?.origin
  splitState = {
    open: true,
    pinned: nextPinned,
    widthRatio: nextWidthRatio,
    ref,
    ...(nextSourceDomain ? { sourceDomain: nextSourceDomain } : {}),
  }
  notifySplitListeners()
}

export function pinHubSplit(pinned: boolean): void {
  if (splitState.pinned === pinned) return
  splitState = {
    ...splitState,
    pinned,
    ...(pinned && splitState.widthRatio < 0.3 ? { widthRatio: DEFAULT_SPLIT_WIDTH_RATIO } : {}),
  }
  notifySplitListeners()
}

export function closeHubSplit(): void {
  if (!splitState.open && splitState.ref === null) return
  splitOrigin = undefined
  splitState = {
    open: false,
    pinned: false,
    widthRatio: splitState.widthRatio,
    ref: null,
    sourceDomain: undefined,
  }
  notifySplitListeners()
}

export function setHubSplitWidth(ratio: number): void {
  const clamped = clampSplitWidthRatio(ratio)
  if (clamped === splitState.widthRatio) return
  splitState = {
    ...splitState,
    widthRatio: clamped,
  }
  notifySplitListeners()
}

export function getHubSplitState(): HubSplitState {
  return splitState
}

export function getHubSplitOrigin(): HubNavigationOrigin | undefined {
  return splitOrigin
}

export function subscribeHubSplitState(listener: () => void): () => void {
  splitListeners.add(listener)
  return () => {
    splitListeners.delete(listener)
  }
}

export function useHubSplitState(): HubSplitState {
  return useSyncExternalStore(subscribeHubSplitState, getHubSplitState, getHubSplitState)
}

export const HubNavigationStore = {
  dispatch: dispatchHubRouteIntent,
  getRouteTarget: getHubRouteTarget,
  consume: consumeHubRouteTarget,
  subscribeRoutes: subscribeHubRouteTargets,
  getSplitState: getHubSplitState,
  getSplitOrigin: getHubSplitOrigin,
  openSplit: openHubSplit,
  pinSplit: pinHubSplit,
  closeSplit: closeHubSplit,
  setSplitWidth: setHubSplitWidth,
  subscribeSplit: subscribeHubSplitState,
} as const

// --- Legacy Quick Peek wrappers (backed by HubSplitState) ---

export function openHubQuickPeek(request: HubQuickPeekRequest): void {
  openHubSplit(request.ref, { origin: request.origin })
}

export function closeHubQuickPeek(): void {
  closeHubSplit()
}

export function getHubQuickPeek(): HubQuickPeekRequest | null {
  return cachedQuickPeek
}

export function useHubQuickPeek(): HubQuickPeekRequest | null {
  return useSyncExternalStore(subscribeHubSplitState, getHubQuickPeek, getHubQuickPeek)
}

// --- Fine-grained Cross-View History Reporting ---

export const HUB_HISTORY_RECORD_EVENT = 'aexus:hub-history-record'

export type HubHistoryRecordDetail = HubEntityRef & { __crossJump?: boolean }

export function recordHubHistoryLocation(ref: HubEntityRef, options?: { crossJump?: boolean }): void {
  if (typeof window === 'undefined') return
  const detail: HubHistoryRecordDetail = options?.crossJump ? { ...ref, __crossJump: true } : ref
  window.dispatchEvent(new CustomEvent<HubHistoryRecordDetail>(HUB_HISTORY_RECORD_EVENT, { detail }))
}
