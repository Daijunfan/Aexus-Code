import { normalizeQuoteText, QUOTE_LIMIT, type MessageQuote } from '../../../shared/message-quotes'
import { resolveScopedPortalContainer, resolveScopedRoot } from '../runtime/hostContext'
import { isPresentationMismatch } from './useMessageSurfaceVisible'

export type SelectionState = {
  id: string
  quote: MessageQuote
  visualCenterX: number
  x: number
  y: number
  above: boolean
  visualRectTop: number
  visualRectBottom: number
  visualSafeTop: number
  visualSafeBottom: number
}

const OVERLAY_MUTATION_SELECTOR =
  '.spotlight-backdrop, .cmdk-backdrop, .message-workspace-overlay, .message-image-overlay, .voice-recorder-overlay, .messenger-menu, .app-select-menu, .office-panel-wrap, [role="dialog"], [role="alertdialog"], [aria-modal]'

export function observeOverlayPortals(onOverlayChange: () => void, scopeEl?: Element | null): () => void {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return () => {}
  const tracked = new Set<Element>()
  const attrObserver = new MutationObserver(() => {
    onOverlayChange()
  })
  const registerOverlayCandidates = (node: Node) => {
    if (!(node instanceof HTMLElement)) return
    const candidates = node.matches(OVERLAY_MUTATION_SELECTOR)
      ? [node, ...node.querySelectorAll(OVERLAY_MUTATION_SELECTOR)]
      : [...node.querySelectorAll(OVERLAY_MUTATION_SELECTOR)]
    for (const el of candidates) {
      if (!tracked.has(el)) {
        tracked.add(el)
        attrObserver.observe(el, {
          attributes: true,
          attributeFilter: ['hidden', 'inert', 'aria-modal', 'aria-hidden', 'data-phase', 'role'],
        })
      }
    }
  }
  const directChildObserver = new MutationObserver((records) => {
    let touched = false
    for (const rec of records) {
      for (const added of rec.addedNodes) {
        if (
          added instanceof HTMLElement &&
          (added.matches(OVERLAY_MUTATION_SELECTOR) || Boolean(added.querySelector(OVERLAY_MUTATION_SELECTOR)))
        ) {
          registerOverlayCandidates(added)
          touched = true
        }
      }
      for (const removed of rec.removedNodes) {
        if (
          removed instanceof HTMLElement &&
          (tracked.delete(removed) || removed.matches(OVERLAY_MUTATION_SELECTOR))
        ) {
          touched = true
        }
      }
    }
    if (touched) onOverlayChange()
  })
  // Observe ONLY direct children of scoped portal containers (subtree: false) so streaming tokens never fire callbacks.
  const portalRoots = new Set<Element>()
  if (scopeEl) {
    const scopedPortal = resolveScopedPortalContainer(scopeEl)
    if (scopedPortal) portalRoots.add(scopedPortal)
    const scopedApp = resolveScopedRoot(scopeEl).querySelector('.app')
    if (scopedApp) portalRoots.add(scopedApp)
  } else {
    const scopedRoot = resolveScopedRoot(null)
    const scopedPortal = resolveScopedPortalContainer(scopedRoot)
    if (scopedPortal) portalRoots.add(scopedPortal)
    const appRoot = scopedRoot.querySelector('.app') ?? document.querySelector('.app')
    if (appRoot) portalRoots.add(appRoot)
    if (scopedRoot.dataset.hostMode !== 'embedded') {
      portalRoots.add(document.body)
      const modalRoot = document.getElementById('modal-root')
      if (modalRoot) portalRoots.add(modalRoot)
    }
  }
  for (const root of portalRoots) {
    directChildObserver.observe(root, { childList: true, subtree: false })
    for (const child of root.children) registerOverlayCandidates(child)
  }
  return () => {
    directChildObserver.disconnect()
    attrObserver.disconnect()
    tracked.clear()
  }
}

function isElementVisiblyRendered(node: HTMLElement): boolean {
  for (let cur: HTMLElement | null = node; cur; cur = cur.parentElement) {
    const style = getComputedStyle(cur)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  if (typeof node.checkVisibility === 'function') {
    return node.checkVisibility({ checkVisibilityCSS: true })
  }
  return node.offsetWidth > 0 || node.offsetHeight > 0 || node.getClientRects().length > 0
}

export function hasBlockingOverlayForQuote(containerEl: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false
  const scopeRoot = resolveScopedRoot(containerEl)
  if (scopeRoot.dataset.hostVisible === 'false') return true
  const portalRoot = resolveScopedPortalContainer(containerEl ?? scopeRoot)
  const queryRoots: ParentNode[] = [scopeRoot]
  if (portalRoot && !scopeRoot.contains(portalRoot) && (portalRoot !== document.body || scopeRoot === document.documentElement)) {
    if (!queryRoots.includes(portalRoot)) queryRoots.push(portalRoot)
  }
  const queryAll = <T extends Element>(sel: string): T[] => {
    const out: T[] = []
    for (const r of queryRoots) {
      for (const hit of r.querySelectorAll<T>(sel)) {
        if (!out.includes(hit)) out.push(hit)
      }
    }
    return out
  }

  for (const menu of queryAll<HTMLElement>(
    '.messenger-menu:not([aria-hidden="true"]), .app-select-menu:not([aria-hidden="true"])',
  )) {
    if (!menu.isConnected) continue
    if (menu.closest('[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"]')) continue
    if (isElementVisiblyRendered(menu)) return true
  }

  for (const node of queryAll<HTMLElement>(
    '.spotlight-backdrop, .cmdk-backdrop, .message-workspace-overlay, .message-image-overlay:not([data-message-image-exit]), .voice-recorder-overlay, [role="dialog"], [role="alertdialog"], [aria-modal="true"]',
  )) {
    if (!node.isConnected) continue
    if (containerEl && (node === containerEl || node.contains(containerEl))) continue
    if (
      node.closest(
        '[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"], [aria-hidden="true"], [data-phase="exit"]',
      )
    ) {
      continue
    }
    if (isPresentationMismatch(node)) continue
    if (isElementVisiblyRendered(node)) return true
  }
  return false
}

type ZoomCacheEntry = {
  inlineZoom: string
  docInlineZoom: string
  pageZoomVar: string
  innerW: number
  innerH: number
  clientW: number
  rectW: number
  rectH: number
  cssZoom: number
  visualW: number
  visualH: number
}

let zoomCacheMap = new WeakMap<HTMLElement, ZoomCacheEntry>()
let lastScopedRootEl: HTMLElement | null = null

export function invalidateZoomCache(): void {
  zoomCacheMap = new WeakMap()
}

export function readZoomMetrics(scopeEl?: Element | null): { cssZoom: number; visualW: number; visualH: number } {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { cssZoom: 1, visualW: 1024, visualH: 768 }
  }
  const targetRoot = scopeEl
    ? resolveScopedRoot(scopeEl)
    : lastScopedRootEl?.isConnected
      ? lastScopedRootEl
      : resolveScopedRoot(null)
  if (scopeEl) lastScopedRootEl = targetRoot

  const isEmbedded = targetRoot.dataset.hostMode === 'embedded'
  const docEl = document.documentElement

  if (isEmbedded) {
    const portalEl = resolveScopedPortalContainer(scopeEl ?? targetRoot)
    const measureEl = portalEl !== document.body ? portalEl : targetRoot
    const rect = measureEl.getBoundingClientRect()
    const inlineZoom = targetRoot.style.zoom
    const pageZoomVar = targetRoot.style.getPropertyValue('--page-zoom')
    const innerW = window.innerWidth
    const innerH = window.innerHeight
    const rectW = Math.round(rect.width * 100) / 100
    const rectH = Math.round(rect.height * 100) / 100
    const cached = zoomCacheMap.get(targetRoot)
    if (
      cached &&
      cached.inlineZoom === inlineZoom &&
      cached.pageZoomVar === pageZoomVar &&
      cached.rectW === rectW &&
      cached.rectH === rectH &&
      cached.innerW === innerW &&
      cached.innerH === innerH
    ) {
      return cached
    }
    const parsedInline = inlineZoom ? parseFloat(inlineZoom) : 0
    const cssZoom = parsedInline > 0 ? parsedInline : parseFloat(getComputedStyle(targetRoot).zoom) || 1
    const visualW = rect.width > 0 ? rect.width : innerW
    const visualH = rect.height > 0 ? rect.height : innerH
    const entry: ZoomCacheEntry = {
      inlineZoom,
      docInlineZoom: '',
      pageZoomVar,
      innerW,
      innerH,
      clientW: targetRoot.clientWidth,
      rectW,
      rectH,
      cssZoom,
      visualW,
      visualH,
    }
    zoomCacheMap.set(targetRoot, entry)
    return entry
  }

  const inlineZoom = targetRoot.style.zoom
  const docInlineZoom = docEl.style.zoom
  const pageZoomVar = docEl.style.getPropertyValue('--page-zoom') || targetRoot.style.getPropertyValue('--page-zoom')
  const innerW = window.innerWidth
  const innerH = window.innerHeight
  const clientW = docEl.clientWidth
  const cached = zoomCacheMap.get(docEl)
  if (
    cached &&
    cached.inlineZoom === inlineZoom &&
    cached.docInlineZoom === docInlineZoom &&
    cached.pageZoomVar === pageZoomVar &&
    cached.innerW === innerW &&
    cached.innerH === innerH &&
    cached.clientW === clientW
  ) {
    return cached
  }
  const parsedInline = docInlineZoom ? parseFloat(docInlineZoom) : inlineZoom ? parseFloat(inlineZoom) : 0
  const cssZoom =
    parsedInline > 0
      ? parsedInline
      : (parseFloat(getComputedStyle(docEl).zoom) || 1) *
        (targetRoot !== docEl ? parseFloat(getComputedStyle(targetRoot).zoom) || 1 : 1)
  const visualW = clientW > 0 ? Math.min(innerW, clientW * cssZoom) : innerW
  const visualH = innerH
  const entry: ZoomCacheEntry = {
    inlineZoom,
    docInlineZoom,
    pageZoomVar,
    innerW,
    innerH,
    clientW,
    rectW: 0,
    rectH: 0,
    cssZoom,
    visualW,
    visualH,
  }
  zoomCacheMap.set(docEl, entry)
  return entry
}

export function readContainerInsets(
  el: HTMLElement,
  cached: { el: HTMLElement | null; top: number; bottom: number; valid: boolean },
): { top: number; bottom: number } {
  const chromeRoot = el.closest<HTMLElement>('[data-floating-messages]')
  if (chromeRoot) {
    const inlineTop = parseFloat(chromeRoot.style.getPropertyValue('--message-read-inset'))
    const inlineBottom = parseFloat(chromeRoot.style.getPropertyValue('--message-read-bottom-inset'))
    if (Number.isFinite(inlineTop) || Number.isFinite(inlineBottom)) {
      return {
        top: Number.isFinite(inlineTop) ? inlineTop : 0,
        bottom: Number.isFinite(inlineBottom) ? inlineBottom : 0,
      }
    }
  }
  if (cached.valid && cached.el === el) {
    return { top: cached.top, bottom: cached.bottom }
  }
  const elStyle = getComputedStyle(el)
  const top = Math.max(
    parseFloat(elStyle.getPropertyValue('--message-read-inset')) || 0,
    parseFloat(elStyle.getPropertyValue('--channel-header-height')) || 0,
  )
  const bottom = parseFloat(elStyle.getPropertyValue('--message-read-bottom-inset')) || 0
  cached.el = el
  cached.top = top
  cached.bottom = bottom
  cached.valid = true
  return { top, bottom }
}

export function computeToolbarPlacement(params: {
  visualCenterX: number
  visualRectTop: number
  visualRectBottom: number
  visualSafeTop: number
  visualSafeBottom: number
  visualToolbarW: number
  visualToolbarH: number
  cssZoom: number
  visualW: number
  visualH: number
}): { left: number; top: number; above: boolean } {
  const {
    visualCenterX,
    visualRectTop,
    visualRectBottom,
    visualSafeTop,
    visualSafeBottom,
    visualToolbarW,
    visualToolbarH,
    cssZoom,
    visualW,
    visualH,
  } = params

  const gapAbove = 6 * cssZoom
  const gapBelow = 8 * cssZoom
  const padEdge = 4 * cssZoom

  const canStayAbove = visualRectTop - visualToolbarH - gapAbove >= visualSafeTop + padEdge
  const canFitBelow = visualRectBottom + gapBelow + visualToolbarH <= visualSafeBottom - padEdge
  const above = canStayAbove || (!canFitBelow && visualRectTop - visualSafeTop >= visualSafeBottom - visualRectBottom)

  const desiredVisualTop = above ? visualRectTop - visualToolbarH - gapAbove : visualRectBottom + gapBelow
  const minVisualTop = Math.max(8, visualSafeTop)
  const maxVisualTop = Math.max(
    minVisualTop,
    Math.min(visualH - 8 - visualToolbarH, visualSafeBottom - visualToolbarH),
  )
  const clampedVisualTop = Math.max(minVisualTop, Math.min(maxVisualTop, desiredVisualTop))

  // Strictly clamp visual right edge <= visualW - 8 (e.g. <= 392px on 400px viewport even at --page-zoom: 1.5)
  const maxVisualLeft = Math.max(8, Math.floor((visualW - 8 - visualToolbarW) * 100) / 100)
  const clampedVisualLeft = Math.max(8, Math.min(maxVisualLeft, visualCenterX - visualToolbarW / 2))

  return {
    left: clampedVisualLeft / cssZoom,
    top: clampedVisualTop / cssZoom,
    above,
  }
}

export function fallbackChannelQuote(row: HTMLElement, range: Range, projected: string): MessageQuote | null {
  const el = (node: Node) => (node instanceof Element ? node : node.parentElement)
  const startEl = el(range.startContainer)
  const endEl = el(range.endContainer)
  const bodyRoot = startEl?.closest<HTMLElement>('.channel-news-body')
  if (!bodyRoot || bodyRoot !== endEl?.closest('.channel-news-body')) return null
  if (startEl?.closest('[data-quote-ignore]') || endEl?.closest('[data-quote-ignore]')) return null
  if ([...row.querySelectorAll('[data-quote-atomic]')].some((node) => range.intersectsNode(node))) return null
  const text = normalizeQuoteText(range.toString())
  if (!text || Array.from(text).length > QUOTE_LIMIT) return null
  let approxOffset = 0
  try {
    const prefixRange = document.createRange()
    prefixRange.setStart(bodyRoot, 0)
    prefixRange.setEnd(range.startContainer, range.startOffset)
    const rawPrefix = prefixRange.toString()
    const normPrefix = normalizeQuoteText(rawPrefix)
    approxOffset = normPrefix.length + (/\s$/.test(rawPrefix) && normPrefix.length > 0 ? 1 : 0)
  } catch {
    approxOffset = 0
  }
  const matches: number[] = []
  let cursor = 0
  while ((cursor = projected.indexOf(text, cursor)) >= 0) {
    matches.push(cursor)
    cursor += 1
  }
  if (!matches.length) return { text, offset: 0 }
  const best = matches.reduce(
    (prev, cur) => (Math.abs(cur - approxOffset) < Math.abs(prev - approxOffset) ? cur : prev),
    matches[0],
  )
  return { text, offset: best }
}
