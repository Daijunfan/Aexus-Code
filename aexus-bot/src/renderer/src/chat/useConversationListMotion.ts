import { useLayoutEffect, useRef, type RefObject } from 'react'
import { playMessageMotion, springEase } from './surfaceMotion'

/** Keep each existing row visually connected when pinning or incoming activity reorders it.
 *  Skips FLIP completely on category/filter/search scope changes (0ms instant switch),
 *  on drag-drop atomic commits (`skipFlipRef`), and strictly batches DOM reads before writes
 *  to prevent N× forced synchronous layout thrash. */
export function useConversationListMotion(
  order: string,
  attribute = 'data-conversation-key',
  animate = true,
  scopeIdentity = '',
  skipFlipRef?: { current: boolean },
  externalRef?: RefObject<HTMLDivElement | null>,
) {
  const internalRoot = useRef<HTMLDivElement>(null)
  const root = externalRef ?? internalRoot
  const previous = useRef<Map<string, { x: number; y: number }> | null>(null)
  const width = useRef(0)
  const wasAnimated = useRef(animate)
  const prevScope = useRef(scopeIdentity)
  const activeAnimations = useRef(new Set<Animation>())
  const hasAnimatedRef = useRef(false)

  useLayoutEffect(() => {
    const list = root.current
    if (!list) return
    const scopeChanged = prevScope.current !== scopeIdentity
    prevScope.current = scopeIdentity
    const shouldAnimate = animate && wasAnimated.current && !scopeChanged
    wasAnimated.current = animate

    const skipFlip = Boolean(skipFlipRef?.current)
    if (skipFlip && skipFlipRef) {
      skipFlipRef.current = false
    }

    // Category / filter / search switch or inactive view: cancel tracked animations and bail with 0 DOM queries / layout reads.
    if (scopeChanged || !shouldAnimate) {
      if (hasAnimatedRef.current || activeAnimations.current.size > 0) {
        for (const anim of activeAnimations.current) anim.cancel()
        activeAnimations.current.clear()
        hasAnimatedRef.current = false
      }
      previous.current = null
      width.current = 0
      return
    }

    const rows = [...list.querySelectorAll<HTMLElement>(`[${attribute}]`)]

    // Atomic drag-drop handoff: silently refresh resting positions with ZERO duplicate FLIP animation.
    if (skipFlip) {
      if (hasAnimatedRef.current || activeAnimations.current.size > 0) {
        for (const anim of activeAnimations.current) anim.cancel()
        activeAnimations.current.clear()
        hasAnimatedRef.current = false
      }
      const box = list.getBoundingClientRect()
      const factor = box.width / list.offsetWidth || 1
      const scrollLeft = list.scrollLeft
      const scrollTop = list.scrollTop
      const next = new Map<string, { x: number; y: number }>()
      for (const row of rows) {
        const key = row.getAttribute(attribute)!
        const rect = row.getBoundingClientRect()
        next.set(key, {
          x: (rect.left - box.left) / factor + scrollLeft,
          y: (rect.top - box.top) / factor + scrollTop,
        })
      }
      previous.current = next
      width.current = box.width
      return
    }

    // Pass 1 (read current transforms only when animations or drag-sorting are active)
    const old = previous.current
    const offsets = new Map<HTMLElement, { dx: number; dy: number; dragging: boolean }>()
    let hasActive = false
    const checkAnimations = activeAnimations.current.size > 0 || list.dataset.sorting !== undefined
    for (const row of rows) {
      const dragging = row.dataset.sortDragging === 'true'
      const active = checkAnimations ? row.getAnimations() : []
      if (active.length || dragging) {
        const matrix = new DOMMatrix(getComputedStyle(row).transform)
        offsets.set(row, { dx: matrix.m41, dy: matrix.m42, dragging })
        if (!dragging) {
          hasActive = true
          for (const a of active) a.cancel()
        }
      }
    }
    activeAnimations.current.clear()
    hasAnimatedRef.current = false

    // Pass 2 (single batched layout read pass — at most 1 layout recalc regardless of row count)
    const box = list.getBoundingClientRect()
    const factor = box.width / list.offsetWidth || 1
    const scrollLeft = list.scrollLeft
    const scrollTop = list.scrollTop
    const next = new Map<string, { x: number; y: number }>()
    const pendingAnims: Array<{ row: HTMLElement; frames: Keyframe[]; duration: number }> = []

    for (const row of rows) {
      const key = row.getAttribute(attribute)!
      const meta = offsets.get(row)
      const dragging = meta?.dragging ?? false
      const rect = row.getBoundingClientRect()
      const point = {
        x: (rect.left - box.left) / factor + scrollLeft - (dragging ? (meta?.dx ?? 0) : 0),
        y: (rect.top - box.top) / factor + scrollTop - (dragging ? (meta?.dy ?? 0) : 0),
      }
      next.set(key, point)
      if (
        dragging ||
        !old ||
        width.current !== box.width ||
        rect.bottom < box.top ||
        rect.top > box.bottom ||
        rect.right < box.left ||
        rect.left > box.right
      ) {
        continue
      }
      const before = old.get(key)
      if (before) {
        const x = before.x + (meta && !dragging ? meta.dx : 0) - point.x
        const y = before.y + (meta && !dragging ? meta.dy : 0) - point.y
        if (Math.abs(x) > 0.5 || Math.abs(y) > 0.5) {
          pendingAnims.push({
            row,
            frames: [{ transform: `translate3d(${x}px,${y}px,0)` }, { transform: 'none' }],
            duration: 210,
          })
        }
      } else if (hasActive || old.size > 0) {
        pendingAnims.push({
          row,
          frames: [
            { opacity: 0, transform: 'translate3d(0,5px,0) scale(.985)' },
            { opacity: 1, transform: 'none' },
          ],
          duration: 175,
        })
      }
    }

    // Pass 3 (batched animation writes)
    for (const item of pendingAnims) {
      let anim: Animation | undefined
      anim = playMessageMotion(
        item.row,
        item.frames,
        item.duration,
        () => {
          if (anim) activeAnimations.current.delete(anim)
        },
        springEase,
      )
      if (anim) activeAnimations.current.add(anim)
    }
    hasAnimatedRef.current = activeAnimations.current.size > 0

    previous.current = next
    width.current = box.width
  }, [order, attribute, animate, scopeIdentity, root, skipFlipRef])

  return root
}
