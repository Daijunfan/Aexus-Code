import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

const MIN_ZOOM = 0.5
const MAX_ZOOM = 2
const WHEEL_END_MS = 220

const clampZoom = (value: number) =>
  Math.round(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number.isFinite(value) ? value : 1)) * 10000) / 10000

type GestureEventLike = Event & { scale?: number; clientX?: number; clientY?: number }

export type PostsZoomOptions = {
  maxBaseWidth?: number
  onSave?: (scale: number) => void
  onStart?: () => void
  onEnd?: () => void
}

type ActiveGesture = {
  ux: number
  uy: number
  originX: number
  originY: number
  targetX: number
  targetY: number
  startCentered: boolean
  startScrollLeft: number
  startScrollTop: number
  startOffsetX: number
  startSizerTop: number
  targetScrollLeft: number
  targetScrollTop: number
  targetOffsetX: number
  feedRect: DOMRect
  callbacks: PostsZoomOptions
}

/**
 * Telegram / macOS-native GPU pinch-to-zoom for News surfaces:
 * - Locks internal card layout to a fixed canonical 1x width (zero text re-wrapping at any scale).
 * - Scales purely via GPU transform3d during active gestures (zero layout, zero React re-renders, 120 FPS).
 * - Settles atomically with algebraically exact scroll coordinates (zero jump) and crisp Retina vector text.
 */
export function usePostsZoom(
  root: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  identity: string,
  initial: number,
  options: PostsZoomOptions = {},
) {
  const latest = useRef(options)
  const apply = useRef<(scale: number) => void>(() => {})
  const indicator = useRef<HTMLButtonElement>(null)
  const [value, setValue] = useState(() => clampZoom(initial))
  const initialScale = useRef(initial)
  latest.current = options
  initialScale.current = initial
  const maxBaseWidth = options.maxBaseWidth

  useLayoutEffect(() => {
    const element = root.current
    if (!element || !enabled) return
    const sizer = element.querySelector<HTMLElement>(':scope > .channel-zoom-sizer')
    const stage = sizer?.querySelector<HTMLElement>(':scope > .channel-zoom-stage')
    if (!sizer || !stage) return

    let committed = clampZoom(initialScale.current)
    let scale = committed
    let padLeft = 0
    let padRight = 0
    let padTop = 0
    let padBottom = 0
    let viewportW = 0
    let sideGutter = 0
    let baseW = 0
    let baseH = 0
    let committedOffsetX = 0
    let hasFlexSpacer = false
    let pageScale = 1

    let gesture: ActiveGesture | undefined
    let frame = 0
    let pending: { scale: number; x?: number; y?: number } | undefined
    let touch: { distance: number; scale: number } | undefined
    let gestureBaseScale: number | undefined
    let wheelTimer: ReturnType<typeof setTimeout> | undefined
    let indicatorTimer: ReturnType<typeof setTimeout> | undefined

    const percent = indicator.current
    setValue(committed)

    const readPaddingAndViewport = () => {
      const style = getComputedStyle(element)
      padLeft = parseFloat(style.paddingLeft) || 0
      padRight = parseFloat(style.paddingRight) || 0
      padTop = parseFloat(style.paddingTop) || 0
      padBottom = parseFloat(style.paddingBottom) || 0
      hasFlexSpacer =
        style.display.includes('flex') &&
        style.flexDirection === 'column' &&
        element.classList.contains('group-transcript')
      const rect = element.getBoundingClientRect()
      pageScale = rect.height && element.offsetHeight ? rect.height / element.offsetHeight || 1 : 1
      viewportW = Math.max(200, element.clientWidth - padLeft - padRight)
      if (maxBaseWidth) {
        sideGutter = viewportW <= 520 ? 12 : 20
      } else if (element.classList.contains('channel-post-feed')) {
        sideGutter = viewportW <= 480 ? 12 : viewportW <= 760 ? 18 : 24
      } else {
        sideGutter = 0
      }
      const availableW = Math.max(200, viewportW - sideGutter * 2)
      const nextBaseW = maxBaseWidth ? Math.min(maxBaseWidth, availableW) : availableW
      if (Math.abs(nextBaseW - baseW) >= 0.5) {
        baseW = nextBaseW
        stage.style.width = `${baseW}px`
        element.style.setProperty('--posts-stage-width', `${baseW}px`)
      }
      if (!baseH) {
        baseH = stage.offsetHeight
      }
    }

    const layoutMetrics = (targetScale: number) => {
      const scaledW = baseW * targetScale
      const scaledH = baseH * targetScale
      const spanW = scaledW + sideGutter * 2
      const sizerW = spanW > viewportW + 0.5 ? Math.ceil(spanW) : viewportW
      const ox = (sizerW - scaledW) / 2
      const maxSL = Math.max(0, sizerW - viewportW)
      return { scaledW, scaledH, sizerW, ox, maxSL }
    }

    const syncStaticLayout = (targetScale: number) => {
      const { scaledH, sizerW, ox } = layoutMetrics(targetScale)
      committedOffsetX = ox
      element.style.setProperty('--posts-zoom', String(targetScale))
      stage.dataset.postsZoom = String(targetScale)
      sizer.style.width = sizerW > viewportW + 0.5 ? `${sizerW}px` : '100%'
      sizer.style.height = `${Math.ceil(scaledH)}px`
      stage.style.left = `${ox}px`
      stage.style.transform = targetScale === 1 ? '' : `scale(${targetScale})`
    }

    const paintIndicator = (targetScale: number) => {
      if (!percent) return
      percent.textContent = `${Math.round(targetScale * 100)}%`
      percent.hidden = false
      clearTimeout(indicatorTimer)
    }

    const computeTargets = (
      nextScale: number,
      ux: number,
      uy: number,
      targetCx: number,
      targetCy: number,
      startCentered: boolean,
    ) => {
      const { scaledH, ox, maxSL } = layoutMetrics(nextScale)
      const nextSizerTop = hasFlexSpacer
        ? padTop + Math.max(4, element.clientHeight - padTop - padBottom - scaledH)
        : padTop
      const maxST = Math.max(0, nextSizerTop + scaledH + padBottom - element.clientHeight)
      const desiredSL = startCentered ? maxSL / 2 : ux * nextScale + padLeft + ox - targetCx
      const targetSL = maxSL > 0 ? Math.max(0, Math.min(maxSL, desiredSL)) : 0
      const targetST = maxST > 0 ? Math.max(0, Math.min(maxST, uy * nextScale + nextSizerTop - targetCy)) : 0
      return { ox, nextSizerTop, targetSL, targetST }
    }

    const begin = (clientX?: number, clientY?: number): ActiveGesture => {
      const style = getComputedStyle(element)
      padTop = parseFloat(style.paddingTop) || 0
      padBottom = parseFloat(style.paddingBottom) || 0
      const feedRect = element.getBoundingClientRect()
      pageScale = feedRect.height && element.offsetHeight ? feedRect.height / element.offsetHeight || 1 : 1
      const originX = clientX ?? (feedRect.left + feedRect.right) / 2
      const originY = clientY ?? (feedRect.top + feedRect.bottom) / 2
      const cx = (originX - feedRect.left) / pageScale
      const cy = (originY - feedRect.top) / pageScale
      const startScrollLeft = element.scrollLeft
      const startScrollTop = element.scrollTop
      const sizerRect = sizer.getBoundingClientRect()
      const startSizerTop = (sizerRect.top - feedRect.top) / pageScale + startScrollTop - element.clientTop
      const startOffsetX = committedOffsetX
      const startCentered = layoutMetrics(committed).maxSL === 0
      const ux = (startScrollLeft + cx - padLeft - startOffsetX) / committed
      const uy = (startScrollTop + cy - startSizerTop) / committed

      element.dataset.channelZooming = 'true'
      stage.dataset.channelZoomActive = 'true'
      latest.current.onStart?.()

      return {
        ux,
        uy,
        originX,
        originY,
        targetX: originX,
        targetY: originY,
        startCentered,
        startScrollLeft,
        startScrollTop,
        startOffsetX,
        startSizerTop,
        targetScrollLeft: startScrollLeft,
        targetScrollTop: startScrollTop,
        targetOffsetX: startOffsetX,
        feedRect,
        callbacks: latest.current,
      }
    }

    const draw = () => {
      frame = 0
      if (!pending) return
      const next = pending
      pending = undefined
      if (!gesture && next.scale === committed) return
      if (
        gesture &&
        next.scale === scale &&
        (next.x ?? gesture.originX) === gesture.targetX &&
        (next.y ?? gesture.originY) === gesture.targetY
      ) {
        return
      }
      gesture ??= begin(next.x, next.y)
      gesture.targetX = next.x ?? gesture.originX
      gesture.targetY = next.y ?? gesture.originY
      scale = next.scale

      const targetCx = (gesture.targetX - gesture.feedRect.left) / pageScale
      const targetCy = (gesture.targetY - gesture.feedRect.top) / pageScale
      const { ox, nextSizerTop, targetSL, targetST } = computeTargets(
        scale,
        gesture.ux,
        gesture.uy,
        targetCx,
        targetCy,
        gesture.startCentered,
      )
      gesture.targetScrollLeft = targetSL
      gesture.targetScrollTop = targetST
      gesture.targetOffsetX = ox

      const tx = (ox - gesture.startOffsetX) + (gesture.startScrollLeft - targetSL)
      const ty = (nextSizerTop - gesture.startSizerTop) + (gesture.startScrollTop - targetST)
      stage.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`
      paintIndicator(scale)
    }

    const end = (mode: 'settle' | 'interaction' | 'dispose' = 'settle') => {
      const flush = mode !== 'dispose'
      clearTimeout(wheelTimer)
      wheelTimer = undefined
      if (frame) {
        cancelAnimationFrame(frame)
        frame = 0
      }
      if (flush && pending) draw()
      else pending = undefined
      if (!gesture) return

      const active = gesture
      const next = scale
      gesture = undefined

      delete stage.dataset.channelZoomActive
      delete element.dataset.channelZooming

      if (flush) {
        const changed = next !== committed
        committed = next
        syncStaticLayout(next)
        const settledRect = element.getBoundingClientRect()
        const settledSizerRect = sizer.getBoundingClientRect()
        const settledSizerTop =
          (settledSizerRect.top - settledRect.top) / pageScale + element.scrollTop - element.clientTop
        const settledTargetCy = (active.targetY - settledRect.top) / pageScale
        const settledTargetCx = (active.targetX - settledRect.left) / pageScale
        const settledMaxSL = Math.max(0, element.scrollWidth - element.clientWidth)
        const settledMaxST = Math.max(0, element.scrollHeight - element.clientHeight)
        const settledDesiredSL = active.startCentered
          ? settledMaxSL / 2
          : active.ux * next + padLeft + committedOffsetX - settledTargetCx
        element.scrollLeft =
          settledMaxSL > 0
            ? Math.max(0, Math.min(settledMaxSL, settledDesiredSL))
            : 0
        element.scrollTop =
          settledMaxST > 0
            ? Math.max(0, Math.min(settledMaxST, active.uy * next + settledSizerTop - settledTargetCy))
            : 0
        if (changed) {
          setValue(next)
          active.callbacks.onSave?.(next)
        }
        active.callbacks.onEnd?.()
        indicatorTimer = setTimeout(() => {
          if (percent) percent.hidden = true
        }, 900)
      } else {
        committed = next
        if (next !== initialScale.current) active.callbacks.onSave?.(next)
      }
    }

    const queue = (next: number, x?: number, y?: number) => {
      pending = { scale: clampZoom(next), x, y }
      if (!frame) frame = requestAnimationFrame(draw)
    }

    apply.current = (next) => {
      const targetScale = clampZoom(next)
      if (!gesture && targetScale === committed) {
        paintIndicator(targetScale)
        indicatorTimer = setTimeout(() => {
          if (percent) percent.hidden = true
        }, 900)
        return
      }
      queue(targetScale)
      end('settle')
    }

    // Initial measurement & static layout before first paint.
    readPaddingAndViewport()
    syncStaticLayout(committed)

    // Watch viewport size (window resize) and unscaled stage height (new posts / read-more / images).
    // CSS transform: scale() NEVER triggers ResizeObserver on stage!
    const feedObserver = new ResizeObserver(() => {
      if (gesture) return
      const prevW = baseW
      const prevViewportW = viewportW
      readPaddingAndViewport()
      if (Math.abs(baseW - prevW) >= 0.5 || Math.abs(viewportW - prevViewportW) >= 0.5) {
        syncStaticLayout(committed)
      }
    })
    feedObserver.observe(element)

    const stageObserver = new ResizeObserver((entries) => {
      const box = entries[0]?.borderBoxSize?.[0]
      const nextH = box ? box.blockSize : stage.offsetHeight
      if (Math.abs(nextH - baseH) < 0.5) return
      baseH = nextH
      if (!gesture) {
        sizer.style.height = `${Math.ceil(baseH * committed)}px`
      }
    })
    stageObserver.observe(stage)

    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) {
        if (gesture) end('interaction')
        return
      }
      event.preventDefault()
      if (touch || gestureBaseScale !== undefined) return
      const current = pending?.scale ?? scale
      let multiplier: number
      if (event.deltaMode === 0 && Math.abs(event.deltaY) < 50) {
        // Trackpad pinch: crisp, natural 1:1 exponential scaling
        multiplier = Math.exp(-event.deltaY * 0.01)
      } else {
        // Mouse Ctrl+wheel notch
        const dy = Math.max(-60, Math.min(60, event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY))
        multiplier = Math.exp(-dy * 0.0045)
      }
      queue(current * multiplier, event.clientX, event.clientY)
      clearTimeout(wheelTimer)
      wheelTimer = setTimeout(() => end('settle'), WHEEL_END_MS)
    }

    const distance = (event: TouchEvent) =>
      Math.hypot(
        event.touches[1].clientX - event.touches[0].clientX,
        event.touches[1].clientY - event.touches[0].clientY,
      )

    const touchStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        touch = { distance: Math.max(1, distance(event)), scale: pending?.scale ?? scale }
      }
    }

    const touchMove = (event: TouchEvent) => {
      if (!touch || event.touches.length !== 2) return
      event.preventDefault()
      queue(
        (touch.scale * distance(event)) / touch.distance,
        (event.touches[0].clientX + event.touches[1].clientX) / 2,
        (event.touches[0].clientY + event.touches[1].clientY) / 2,
      )
    }

    const touchEnd = () => {
      if (touch) {
        touch = undefined
        end('settle')
      }
    }

    const gestureStart = (event: GestureEventLike) => {
      event.preventDefault()
      gestureBaseScale = pending?.scale ?? scale
    }

    const gestureChange = (event: GestureEventLike) => {
      if (gestureBaseScale === undefined || typeof event.scale !== 'number') return
      event.preventDefault()
      queue(gestureBaseScale * event.scale, event.clientX, event.clientY)
    }

    const gestureEnd = () => {
      if (gestureBaseScale !== undefined) {
        gestureBaseScale = undefined
        end('settle')
      }
    }

    const pointerDown = () => {
      if (gesture) end('interaction')
    }

    element.addEventListener('wheel', wheel, { passive: false })
    element.addEventListener('pointerdown', pointerDown)
    element.addEventListener('touchstart', touchStart, { passive: true })
    element.addEventListener('touchmove', touchMove, { passive: false })
    element.addEventListener('touchend', touchEnd)
    element.addEventListener('touchcancel', touchEnd)
    element.addEventListener('gesturestart', gestureStart as EventListener, { passive: false })
    element.addEventListener('gesturechange', gestureChange as EventListener, { passive: false })
    element.addEventListener('gestureend', gestureEnd)

    return () => {
      end('dispose')
      feedObserver.disconnect()
      stageObserver.disconnect()
      delete element.dataset.channelZooming
      delete stage.dataset.channelZoomActive
      clearTimeout(indicatorTimer)
      if (percent) percent.hidden = true
      element.removeEventListener('wheel', wheel)
      element.removeEventListener('pointerdown', pointerDown)
      element.removeEventListener('touchstart', touchStart)
      element.removeEventListener('touchmove', touchMove)
      element.removeEventListener('touchend', touchEnd)
      element.removeEventListener('touchcancel', touchEnd)
      element.removeEventListener('gesturestart', gestureStart as EventListener)
      element.removeEventListener('gesturechange', gestureChange as EventListener)
      element.removeEventListener('gestureend', gestureEnd)
      apply.current = () => {}
    }
  }, [root, enabled, identity, maxBaseWidth])

  return { value, indicator, change: (scale: number) => apply.current(scale) }
}
