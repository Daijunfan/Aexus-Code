import { sameOrder } from '../../../shared/messenger-order'
import { translate as uiText } from '../i18n'
import { motionAllowed } from './surfaceMotion'
import {
  axisCoordinate,
  clearSortStyles,
  computeNextDragTarget,
  computeTargetStarts,
  crossAxisCoordinate,
  DRAG_THRESHOLD_PX,
  DROP_TOLERANCE_PX,
  formatSortTranslate,
  isPointerInsideSortBounds,
  resolveSortScopeTarget,
  SETTLE_FALLBACK_MS,
  softRubberBand,
  TOUCH_HOLD_MS,
  type Gesture,
  type Slot,
  type SortableListOptions,
} from './sortableListGeometry'

export type StartSortablePointerGestureParams = {
  axis: 'x' | 'y'
  key: string
  node: HTMLElement
  list: HTMLElement
  pointerId: number
  touch: boolean
  startCoord: number
  crossCoord: number
  initialKeys: string[]
  identity: string
  commitSave: SortableListOptions['save']
  gestureRef: { current: Gesture | null }
  isDisabled: () => boolean
  getLabel: (key: string) => string
  isMounted: () => boolean
  onSuppressClick: () => void
  onDragBegin: (announcement: string) => void
  onCommitChanged: (args: {
    key: string
    finalOrder: string[]
    identity: string
    save: SortableListOptions['save']
    list: HTMLElement
    nodes: HTMLElement[]
  }) => void
  onFinishUnchanged: (args: { list: HTMLElement; nodes: HTMLElement[]; cancelled: boolean }) => void
}

export function startSortablePointerGesture(params: StartSortablePointerGestureParams): void {
  const {
    axis, key, node, list, pointerId, touch, startCoord, crossCoord, initialKeys, identity,
    commitSave, gestureRef, isDisabled, getLabel, isMounted, onSuppressClick, onDragBegin,
    onCommitChanged, onFinishUnchanged,
  } = params

  const g: Gesture = {
    key, node, list, pointer: pointerId, touch, start: startCoord, cross: crossCoord,
    at: startCoord, crossAt: crossCoord, active: false, settling: false, initial: [...initialKeys],
    identity, save: commitSave, factor: 1, box: { left: 0, right: 0, top: 0, bottom: 0 },
    initialScroll: 0, maxScroll: 0, slots: [], gap: 0, fromIndex: -1, targetIndex: -1,
    dragDelta: 0, stop: () => {},
  }
  gestureRef.current = g

  let timer: ReturnType<typeof setTimeout> | undefined
  let frame = 0
  let last = 0

  const applySiblingShifts = (targetIndex: number) => {
    const targetStarts = computeTargetStarts(g.slots, g.fromIndex, targetIndex, g.gap)
    for (let i = 0; i < g.slots.length; i++) {
      if (i === g.fromIndex) continue
      g.slots[i].node.style.transform = formatSortTranslate(axis, targetStarts[i] - g.slots[i].start)
    }
  }

  const applyFrame = (elapsed: number) => {
    if (!g.active || gestureRef.current !== g || !g.node.isConnected) return
    const isInside = isPointerInsideSortBounds(axis, g, DROP_TOLERANCE_PX)

    if (elapsed > 0 && g.maxScroll > 0 && isInside) {
      const startEdge = axis === 'x' ? g.box.left : g.box.top
      const endEdge = axis === 'x' ? g.box.right : g.box.bottom
      const edge = Math.min(48, (endEdge - startEdge) / 4)
      if (edge > 0) {
        let ratio = 0
        if (g.at < startEdge + edge) ratio = -Math.min(1, (startEdge + edge - g.at) / edge)
        else if (g.at > endEdge - edge) ratio = Math.min(1, (g.at - (endEdge - edge)) / edge)
        if (ratio !== 0) {
          const speed = Math.sign(ratio) * ratio * ratio * elapsed * 0.85
          if (axis === 'x') list.scrollLeft = Math.max(0, Math.min(g.maxScroll, list.scrollLeft + speed))
          else list.scrollTop = Math.max(0, Math.min(g.maxScroll, list.scrollTop + speed))
        }
      }
    }

    const currentScroll = axis === 'x' ? list.scrollLeft : list.scrollTop
    const fromSlot = g.slots[g.fromIndex]
    const firstSlot = g.slots[0]
    const lastSlot = g.slots[g.slots.length - 1]
    const rawDelta = (g.at - g.start) / g.factor + (currentScroll - g.initialScroll)
    const minDelta = firstSlot.start - fromSlot.start
    const maxDelta = lastSlot.start + lastSlot.size - fromSlot.size - fromSlot.start

    let dragDelta = rawDelta
    if (axis === 'x') dragDelta = Math.max(minDelta, Math.min(maxDelta, rawDelta))
    else if (rawDelta < minDelta) dragDelta = minDelta - softRubberBand(minDelta - rawDelta)
    else if (rawDelta > maxDelta) dragDelta = maxDelta + softRubberBand(rawDelta - maxDelta)

    g.dragDelta = dragDelta
    g.node.style.transform = formatSortTranslate(axis, dragDelta)
    if (!isInside) return

    const nextTarget = computeNextDragTarget(axis, g, currentScroll, dragDelta)
    if (nextTarget !== g.targetIndex) {
      g.targetIndex = nextTarget
      applySiblingShifts(nextTarget)
    }
  }

  const tick = (time: number) => {
    if (!g.active || gestureRef.current !== g) return
    const elapsed = last ? Math.min(32, time - last) : 16
    last = time
    applyFrame(elapsed)
    frame = requestAnimationFrame(tick)
  }

  const finish = (commit: boolean, immediate = false) => {
    if (gestureRef.current !== g) return
    g.stop()
    if (!g.active) {
      gestureRef.current = null
      return
    }
    g.active = false
    try {
      if (g.node.hasPointerCapture(g.pointer)) g.node.releasePointerCapture(g.pointer)
    } catch {}

    onSuppressClick()
    const shouldCommit = commit && isPointerInsideSortBounds(axis, g, DROP_TOLERANCE_PX)
    const finalTarget = shouldCommit ? g.targetIndex : g.fromIndex
    const finalOrder = [...g.initial]
    if (finalTarget !== g.fromIndex) {
      const [moved] = finalOrder.splice(g.fromIndex, 1)
      finalOrder.splice(finalTarget, 0, moved)
    }
    const changed = shouldCommit && !sameOrder(g.initial, finalOrder)

    if (!shouldCommit) {
      for (let i = 0; i < g.slots.length; i++) {
        if (i !== g.fromIndex) g.slots[i].node.style.transform = 'translate3d(0, 0, 0)'
      }
    }

    const targetStarts = computeTargetStarts(g.slots, g.fromIndex, finalTarget, g.gap)
    const settleDelta = targetStarts[g.fromIndex] - g.slots[g.fromIndex].start
    const nodes = g.slots.map((s) => s.node)

    const finalizeCommit = () => {
      g.settling = false
      g.cancelSettle = undefined
      if (gestureRef.current === g) gestureRef.current = null
      if (!isMounted()) {
        clearSortStyles(g.list, nodes)
        return
      }
      if (changed) onCommitChanged({ key: g.key, finalOrder, identity: g.identity, save: g.save, list: g.list, nodes })
      else onFinishUnchanged({ list: g.list, nodes, cancelled: !shouldCommit })
    }

    if (!immediate && motionAllowed() && g.node.isConnected && Math.abs(g.dragDelta - settleDelta) > 0.5) {
      g.settling = true
      let settled = false
      let settleTimer: ReturnType<typeof setTimeout> | undefined
      const cleanupListeners = () => {
        if (settleTimer !== undefined) {
          clearTimeout(settleTimer)
          settleTimer = undefined
        }
        g.node.removeEventListener('transitionend', onTransitionEnd)
      }
      const completeSettle = () => {
        if (settled) return
        settled = true
        cleanupListeners()
        finalizeCommit()
      }
      const onTransitionEnd = (ev: TransitionEvent) => {
        if (ev.target === g.node && ev.propertyName === 'transform') completeSettle()
      }
      g.cancelSettle = () => {
        if (settled) return
        settled = true
        cleanupListeners()
        g.settling = false
        g.cancelSettle = undefined
      }
      g.node.addEventListener('transitionend', onTransitionEnd)
      settleTimer = setTimeout(completeSettle, SETTLE_FALLBACK_MS)
      g.node.dataset.sortSettling = 'true'
      g.node.style.transform = formatSortTranslate(axis, settleDelta)
    } else {
      finalizeCommit()
    }
  }

  const begin = () => {
    if (gestureRef.current !== g || !node.isConnected || isDisabled()) return
    const childNodes = [...list.children].filter(
      (item): item is HTMLElement => item instanceof HTMLElement && Boolean(item.dataset.sortKey),
    )
    if (childNodes.length < 2) {
      finish(false, true)
      return
    }
    for (const child of childNodes) {
      child.getAnimations().forEach((animation) => animation.cancel())
      child.style.removeProperty('transform')
      delete child.dataset.sortSettling
    }

    const listRect = list.getBoundingClientRect()
    const factor = list.offsetWidth > 0 ? listRect.width / list.offsetWidth : 1
    const initialScroll = axis === 'x' ? list.scrollLeft : list.scrollTop
    const maxScroll = Math.max(0, axis === 'x' ? list.scrollWidth - list.clientWidth : list.scrollHeight - list.clientHeight)

    const slots: Slot[] = childNodes.map((child) => {
      const rect = child.getBoundingClientRect()
      const start = (axis === 'x' ? rect.left - listRect.left : rect.top - listRect.top) / factor + initialScroll
      const size = (axis === 'x' ? rect.width : rect.height) / factor
      return { key: child.dataset.sortKey!, node: child, start, size, center: start + size / 2 }
    })

    const fromIndex = slots.findIndex((slot) => slot.key === g.key)
    if (fromIndex < 0) {
      finish(false, true)
      return
    }

    g.factor = factor
    g.box = { left: listRect.left, right: listRect.right, top: listRect.top, bottom: listRect.bottom }
    g.initialScroll = initialScroll
    g.maxScroll = maxScroll
    g.slots = slots
    g.gap = Math.max(0, slots[1].start - (slots[0].start + slots[0].size))
    g.initial = slots.map((slot) => slot.key)
    g.fromIndex = fromIndex
    g.targetIndex = fromIndex
    g.dragDelta = 0
    g.active = true

    list.dataset.sorting = axis
    node.dataset.sortDragging = 'true'
    const sortScope = resolveSortScopeTarget(list)
    if (sortScope) sortScope.dataset.messageSorting = axis
    try {
      node.setPointerCapture(g.pointer)
    } catch {}
    window.getSelection()?.removeAllRanges()
    onDragBegin(uiText('Reordering {0}. Release to save, or press Escape to cancel.', [getLabel(key)]))

    applyFrame(0)
    frame = requestAnimationFrame(tick)
  }

  const move = (e: PointerEvent) => {
    if (e.pointerId !== g.pointer) return
    g.at = axisCoordinate(axis, e)
    g.crossAt = crossAxisCoordinate(axis, e)
    if (!g.active && !g.settling && Math.hypot(g.at - g.start, g.crossAt - g.cross) > DRAG_THRESHOLD_PX) {
      if (touch) {
        finish(false, true)
        return
      }
      begin()
    }
    if (g.active) e.preventDefault()
  }

  const up = (e: PointerEvent) => {
    if (e.pointerId !== g.pointer) return
    g.at = axisCoordinate(axis, e)
    g.crossAt = crossAxisCoordinate(axis, e)
    if (g.active) {
      e.preventDefault()
      applyFrame(0)
    }
    finish(true)
  }

  const cancel = (e: PointerEvent) => {
    if (e.pointerId === g.pointer) finish(false)
  }
  const escape = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      finish(false)
    }
  }
  const blur = () => finish(false)
  const hidden = () => {
    if (document.hidden) finish(false, true)
  }
  const menu = (e: Event) => {
    if (g.active) {
      e.preventDefault()
      e.stopImmediatePropagation()
    }
  }
  const touchMove = (e: TouchEvent) => {
    if (g.active && e.cancelable) e.preventDefault()
  }
  const multi = (e: PointerEvent) => {
    if (e.pointerId !== g.pointer) finish(false)
  }

  g.stop = () => {
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    window.removeEventListener('pointermove', move, true)
    window.removeEventListener('pointerup', up, true)
    window.removeEventListener('pointercancel', cancel, true)
    window.removeEventListener('keydown', escape, true)
    window.removeEventListener('blur', blur)
    window.removeEventListener('pointerdown', multi, true)
    window.removeEventListener('touchmove', touchMove, true)
    window.removeEventListener('contextmenu', menu, true)
    document.removeEventListener('visibilitychange', hidden)
  }

  window.addEventListener('pointermove', move, { capture: true, passive: false })
  window.addEventListener('pointerup', up, true)
  window.addEventListener('pointercancel', cancel, true)
  window.addEventListener('keydown', escape, true)
  window.addEventListener('blur', blur)
  window.addEventListener('pointerdown', multi, true)
  window.addEventListener('touchmove', touchMove, { capture: true, passive: false })
  window.addEventListener('contextmenu', menu, true)
  document.addEventListener('visibilitychange', hidden)

  if (touch) timer = setTimeout(begin, TOUCH_HOLD_MS)
}
