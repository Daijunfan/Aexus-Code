import { resolveScopedRoot } from '../runtime/hostContext'

export type SortableListOptions = {
  keys: string[]
  identity: string
  axis: 'x' | 'y'
  disabled?: boolean
  animate?: boolean
  label: (key: string) => string
  save: (keys: string[]) => Promise<boolean>
}

export type Options = SortableListOptions

export type Slot = {
  key: string
  node: HTMLElement
  start: number
  size: number
  center: number
}

export type Gesture = {
  key: string
  node: HTMLElement
  list: HTMLElement
  pointer: number
  touch: boolean
  start: number
  cross: number
  at: number
  crossAt: number
  active: boolean
  settling: boolean
  initial: string[]
  identity: string
  save: SortableListOptions['save']
  factor: number
  box: { left: number; right: number; top: number; bottom: number }
  initialScroll: number
  maxScroll: number
  slots: Slot[]
  gap: number
  fromIndex: number
  targetIndex: number
  dragDelta: number
  stop: () => void
  cancelSettle?: () => void
}

export const DRAG_THRESHOLD_PX = 5
export const TOUCH_HOLD_MS = 280
export const DROP_TOLERANCE_PX = 32
export const EDGE_SNAP_PX = 12
export const HYSTERESIS_RATIO = 0.12
export const RUBBER_BAND_PX = 14
export const SETTLE_FALLBACK_MS = 210

export function axisCoordinate(axis: 'x' | 'y', event: { clientX: number; clientY: number }): number {
  return axis === 'x' ? event.clientX : event.clientY
}

export function crossAxisCoordinate(axis: 'x' | 'y', event: { clientX: number; clientY: number }): number {
  return axis === 'x' ? event.clientY : event.clientX
}

export function computeTargetStarts(slots: Slot[], fromIndex: number, targetIndex: number, gap: number): number[] {
  const order = slots.map((_, index) => index)
  if (fromIndex !== targetIndex) {
    const [moved] = order.splice(fromIndex, 1)
    order.splice(targetIndex, 0, moved)
  }
  const targetStarts = new Array<number>(slots.length)
  let cursor = slots[0]?.start ?? 0
  for (const originalIndex of order) {
    targetStarts[originalIndex] = cursor
    cursor += slots[originalIndex].size + gap
  }
  return targetStarts
}

export function resolveSortScopeTarget(list: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const ancestor = list?.closest<HTMLElement>('.aexus-bot-root')
  if (ancestor) return ancestor
  if (!list || !list.isConnected) {
    const scoped = resolveScopedRoot(list)
    if (scoped && scoped !== document.documentElement) return scoped
  }
  return document.body
}

export function clearSortStyles(list: HTMLElement | null, nodes: HTMLElement[]): void {
  for (const node of nodes) {
    node.style.removeProperty('transform')
    delete node.dataset.sortDragging
    delete node.dataset.sortSettling
  }
  if (list) delete list.dataset.sorting
  if (typeof document !== 'undefined') {
    const target = resolveSortScopeTarget(list)
    if (target?.dataset.messageSorting) delete target.dataset.messageSorting
    const activeRoot = resolveScopedRoot(list)
    if (activeRoot && activeRoot !== document.documentElement && activeRoot.dataset.messageSorting) {
      delete activeRoot.dataset.messageSorting
    }
    if (document.body.dataset.messageSorting && !list?.closest('.aexus-bot-root')) {
      delete document.body.dataset.messageSorting
    }
  }
}

export function softRubberBand(over: number, limit = RUBBER_BAND_PX): number {
  return limit * (1 - Math.exp(-over / limit))
}

export function formatSortTranslate(axis: 'x' | 'y', delta: number): string {
  return axis === 'x' ? `translate3d(${delta}px, 0, 0)` : `translate3d(0, ${delta}px, 0)`
}

export function isPointerInsideSortBounds(
  axis: 'x' | 'y',
  g: Pick<Gesture, 'box' | 'at' | 'crossAt'>,
  margin = DROP_TOLERANCE_PX,
): boolean {
  const b = g.box
  return axis === 'x'
    ? g.at >= b.left - margin && g.at <= b.right + margin && g.crossAt >= b.top - margin && g.crossAt <= b.bottom + margin
    : g.at >= b.top - margin && g.at <= b.bottom + margin && g.crossAt >= b.left - margin && g.crossAt <= b.right + margin
}

export function computeNextDragTarget(axis: 'x' | 'y', g: Gesture, currentScroll: number, dragDelta: number): number {
  const fromSlot = g.slots[g.fromIndex]
  const firstSlot = g.slots[0]
  const lastSlot = g.slots[g.slots.length - 1]
  const startEdge = axis === 'x' ? g.box.left : g.box.top
  const endEdge = axis === 'x' ? g.box.right : g.box.bottom
  const firstSlotEdge = startEdge + (firstSlot.start - currentScroll) * g.factor
  const lastSlotEdge = startEdge + (lastSlot.start + lastSlot.size - currentScroll) * g.factor

  let nextTarget = g.targetIndex
  if (g.at <= Math.max(startEdge, firstSlotEdge) + EDGE_SNAP_PX) return 0
  if (g.at >= Math.min(endEdge, lastSlotEdge) - EDGE_SNAP_PX) return g.slots.length - 1

  const dragCenter = fromSlot.center + dragDelta
  const others: Slot[] = []
  for (let i = 0; i < g.slots.length; i++) {
    if (i !== g.fromIndex) others.push(g.slots[i])
  }
  while (nextTarget < others.length && dragCenter > others[nextTarget].center + others[nextTarget].size * HYSTERESIS_RATIO) {
    nextTarget++
  }
  while (nextTarget > 0 && dragCenter < others[nextTarget - 1].center - others[nextTarget - 1].size * HYSTERESIS_RATIO) {
    nextTarget--
  }
  return nextTarget
}
