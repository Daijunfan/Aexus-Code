import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { orderedKeys } from '../../../shared/messenger-order'
import { translate as uiText } from '../i18n'
import {
  axisCoordinate,
  clearSortStyles,
  crossAxisCoordinate,
  type Gesture,
  type Options,
  type SortableListOptions,
} from './sortableListGeometry'
import { startSortablePointerGesture } from './sortableListPointer'
import { useConversationListMotion } from './useConversationListMotion'
import '../styles/message-sorting.css'

export type { Options, SortableListOptions }

/**
 * 120Hz GPU-composited drag-to-reorder engine for vertical rows and horizontal tabs.
 * Zero DOM mutations and zero React re-renders during drag; siblings glide via C1-continuous
 * CSS transform transitions; drop settles smoothly and commits atomically with zero flash.
 */
export function useSortableList(options: Options) {
  const latest = useRef(options)
  latest.current = options

  const [preview, setPreview] = useState<{ identity: string; keys: string[] } | null>(null)
  const [phase, setPhase] = useState<'idle' | 'dragging' | 'saving'>('idle')
  const [announcement, setAnnouncement] = useState('')
  const [cleanupNonce, setCleanupNonce] = useState(0)

  const keys =
    preview?.identity === options.identity
      ? orderedKeys(options.keys, preview.keys)
      : options.keys

  const root = useRef<HTMLDivElement>(null)
  const skipFlipRef = useRef(false)
  const pendingCleanup = useRef<{ list: HTMLElement; nodes: HTMLElement[] } | null>(null)
  const gesture = useRef<Gesture | null>(null)
  const blocked = useRef(false)
  const suppressClick = useRef(false)
  const mounted = useRef(true)

  const axis = options.axis
  const orderKey = keys.join('\n')

  const announce = (key: string, order: string[]) =>
    setAnnouncement(
      uiText('Moved {0} to position {1} of {2}', [
        latest.current.label(key),
        order.indexOf(key) + 1,
        order.length,
      ]),
    )

  const save = async (order: string[], identity: string, commit: Options['save']) => {
    blocked.current = true
    setPhase('saving')
    setPreview({ identity, keys: order })
    let ok = false
    try {
      ok = await commit(order)
    } finally {
      blocked.current = false
      if (mounted.current) {
        setPreview(null)
        setPhase('idle')
        if (!ok) {
          setAnnouncement(uiText('Order could not be saved. The current saved order has been restored.'))
        }
      }
    }
  }

  const abortActiveGesture = () => {
    const g = gesture.current
    if (!g) return
    gesture.current = null
    g.stop()
    g.cancelSettle?.()
    if (g.active || g.settling) {
      try {
        if (g.node.hasPointerCapture(g.pointer)) g.node.releasePointerCapture(g.pointer)
      } catch {}
      clearSortStyles(g.list, g.slots.length ? g.slots.map((s) => s.node) : [g.node])
      if (mounted.current) {
        setPreview(null)
        setPhase('idle')
      }
    }
  }

  // Runs BEFORE useConversationListMotion's useLayoutEffect so DOM inline transforms
  // are cleared synchronously right after React commits the reordered DOM (before paint).
  useLayoutEffect(() => {
    const cleanup = pendingCleanup.current
    if (cleanup) {
      pendingCleanup.current = null
      clearSortStyles(cleanup.list, cleanup.nodes)
    }
    const g = gesture.current
    if (
      g &&
      (g.identity !== options.identity ||
        options.disabled ||
        g.initial.some((key) => !options.keys.includes(key)))
    ) {
      abortActiveGesture()
    }
  }, [orderKey, options.identity, options.disabled, phase, cleanupNonce])

  useConversationListMotion(orderKey, 'data-sort-key', options.animate ?? true, options.identity, skipFlipRef, root)

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    suppressClick.current = false
    if (blocked.current || latest.current.disabled || event.button !== 0 || !event.isPrimary || event.defaultPrevented) {
      return
    }
    const list = root.current
    const node = (event.target as Element).closest<HTMLElement>('[data-sort-key]')
    const button = (event.target as Element).closest('button')
    if (
      !list ||
      !node ||
      node.parentElement !== list ||
      (button && button !== node && !button.hasAttribute('data-sort-start') && !button.hasAttribute('data-sort-handle')) ||
      latest.current.keys.length < 2
    ) {
      return
    }
    const key = node.dataset.sortKey!
    if (!latest.current.keys.includes(key)) return
    if (gesture.current) abortActiveGesture()

    startSortablePointerGesture({
      axis,
      key,
      node,
      list,
      pointerId: event.pointerId,
      touch: event.pointerType === 'touch',
      startCoord: axisCoordinate(axis, event),
      crossCoord: crossAxisCoordinate(axis, event),
      initialKeys: keys,
      identity: options.identity,
      commitSave: options.save,
      gestureRef: gesture,
      isDisabled: () => Boolean(latest.current.disabled),
      getLabel: (targetKey) => latest.current.label(targetKey),
      isMounted: () => mounted.current,
      onSuppressClick: () => {
        suppressClick.current = true
      },
      onDragBegin: (text) => {
        setPhase('dragging')
        setAnnouncement(text)
      },
      onCommitChanged: ({ key: movedKey, finalOrder, identity: nextIdentity, save: commit, list: targetList, nodes }) => {
        skipFlipRef.current = true
        pendingCleanup.current = { list: targetList, nodes }
        setCleanupNonce((n) => n + 1)
        announce(movedKey, finalOrder)
        void save(finalOrder, nextIdentity, commit)
      },
      onFinishUnchanged: ({ list: targetList, nodes, cancelled }) => {
        clearSortStyles(targetList, nodes)
        setPreview(null)
        setPhase('idle')
        if (cancelled) setAnnouncement(uiText('Reordering cancelled'))
      },
    })
  }

  const onKeyDownCapture = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const direction = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
    if (!event.altKey || !direction.includes(event.key) || event.ctrlKey || event.metaKey) return
    const node = (event.target as Element).closest<HTMLElement>('[data-sort-key]')
    if (!node || node.parentElement !== root.current) return
    event.preventDefault()
    event.stopPropagation()
    if (blocked.current || options.disabled) return
    const focus = (event.target as Element).closest<HTMLElement>('button') ?? node
    const index = keys.indexOf(node.dataset.sortKey!)
    const next = index + (event.key === direction[0] ? -1 : 1)
    if (index < 0 || next < 0 || next >= keys.length) return
    const order = [...keys]
    order.splice(next, 0, order.splice(index, 1)[0])
    announce(node.dataset.sortKey!, order)
    void save(order, options.identity, options.save)
    requestAnimationFrame(() => {
      if (focus.isConnected) {
        focus.focus({ preventScroll: true })
        node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    })
  }

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const g = gesture.current
      if (g) {
        gesture.current = null
        g.stop()
        g.cancelSettle?.()
        clearSortStyles(g.list, g.slots.length ? g.slots.map((s) => s.node) : [g.node])
      }
    }
  }, [])

  return {
    root,
    keys,
    phase,
    announcement,
    bindings: {
      onPointerDown,
      onKeyDownCapture,
      onDragStartCapture: (event: ReactDragEvent) => event.preventDefault(),
      onClickCapture: (event: ReactMouseEvent) => {
        if (suppressClick.current && event.detail !== 0) {
          suppressClick.current = false
          event.preventDefault()
          event.stopPropagation()
        }
      },
    },
  }
}
