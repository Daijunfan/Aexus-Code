import { useEffect, useRef } from 'react'
import {
  resolveScopedPortalContainer,
  resolveScopedRoot,
  useHostRuntime,
} from '../runtime/hostContext'
import { isImeComposing } from '../utils/clientPlatform'

const FOCUSABLE_SELECTOR = 'a[href], button, input, select, textarea, iframe, [tabindex="0"]'
const HIDDEN_ANCESTOR_SELECTOR =
  '[hidden],[inert],[aria-hidden="true"],[data-view-frozen="true"],[data-host-visible="false"]'
const EXITING_DIALOG_SELECTOR = '[data-phase="exit"],.is-closing,[data-closing="true"],[data-message-image-exit]'

export type DialogScopeTarget =
  | Element
  | null
  | undefined
  | { readonly current: Element | null | undefined }

function unwrapScopeEl(scope?: DialogScopeTarget): Element | null {
  if (!scope) return null
  if ('current' in scope) return scope.current ?? null
  return scope
}

function isTopLevelDocumentNode(node: Node | null | undefined): boolean {
  if (!node || typeof document === 'undefined') return true
  return (
    node === document ||
    node === document.documentElement ||
    (node instanceof HTMLElement && node.tagName === 'BODY')
  )
}

export function isEmbeddedKeyInScope(
  event: KeyboardEvent,
  scopeRoot: HTMLElement | null | undefined,
  portalRoot?: HTMLElement | null,
  allowDocumentTargetWhenOpen = false,
): boolean {
  if (!scopeRoot) return true
  if (scopeRoot.dataset.hostVisible === 'false') return false
  if (scopeRoot.dataset.hostMode !== 'embedded') return true
  const inScope = (node: Node | null | undefined): boolean =>
    Boolean(node && (scopeRoot.contains(node) || portalRoot?.contains(node)))
  const targetNode = event.target instanceof Node ? event.target : null
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null
  if (!isTopLevelDocumentNode(targetNode)) return inScope(targetNode)
  if (!isTopLevelDocumentNode(activeEl)) return inScope(activeEl)
  return allowDocumentTargetWhenOpen
}

function hasVisibleClientBox(el: HTMLElement): boolean {
  const rects = el.getClientRects()
  if (rects.length === 0) return false
  for (let i = 0; i < rects.length; i += 1) {
    if (rects[i].height > 0 || rects[i].width > 0) return true
  }
  return false
}

function isDialogElementActive(el: HTMLElement, scopedRoot?: HTMLElement | null): boolean {
  if (!el.isConnected) return false
  if (scopedRoot && scopedRoot.dataset.hostVisible === 'false') return false
  if (resolveScopedRoot(el)?.dataset?.hostVisible === 'false') return false
  if (el.matches(EXITING_DIALOG_SELECTOR)) return false
  if (el.closest(HIDDEN_ANCESTOR_SELECTOR)) return false
  if (getComputedStyle(el).visibility === 'hidden') return false
  return hasVisibleClientBox(el)
}

function isFocusableElementVisible(el: HTMLElement): boolean {
  if (!el.isConnected || el.hasAttribute('disabled')) return false
  if (resolveScopedRoot(el)?.dataset?.hostVisible === 'false') return false
  if (el.closest(HIDDEN_ANCESTOR_SELECTOR)) return false
  if (getComputedStyle(el).visibility === 'hidden') return false
  return hasVisibleClientBox(el)
}

export const activeDialog = (scopeEl?: Element | null): HTMLElement | undefined => {
  if (typeof document === 'undefined' || !document.documentElement) return undefined
  const activeEl = document.activeElement instanceof Element ? document.activeElement : null
  const root = resolveScopedRoot(scopeEl ?? activeEl)
  const useScoped =
    Boolean(scopeEl) ||
    document.documentElement.dataset.aexusEmbedded === 'true' ||
    root?.dataset?.hostMode === 'embedded'

  if (!useScoped) {
    const modals = document.documentElement.querySelectorAll<HTMLElement>('[aria-modal="true"]')
    for (let i = modals.length - 1; i >= 0; i -= 1) {
      const candidate = modals[i]
      if (isDialogElementActive(candidate)) return candidate
    }
    return undefined
  }

  if (!root || root.dataset.hostVisible === 'false') return undefined
  const portal = resolveScopedPortalContainer(scopeEl ?? root)
  const seen = new Set<HTMLElement>()
  const candidates: HTMLElement[] = []
  const collect = (container: ParentNode | null | undefined) => {
    if (!container) return
    const nodes = container.querySelectorAll<HTMLElement>('[aria-modal="true"]')
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]
      if (!seen.has(node)) {
        seen.add(node)
        candidates.push(node)
      }
    }
  }
  collect(root)
  if (portal && !root.contains(portal)) {
    collect(portal)
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]
    if (isDialogElementActive(candidate, root)) return candidate
  }
  return undefined
}

export const dialogFocusables = (dialog: HTMLElement | undefined | null): HTMLElement[] => {
  if (!dialog || typeof document === 'undefined') return []
  const nodes = dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
  const items: HTMLElement[] = []
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]
    if (isFocusableElementVisible(node)) items.push(node)
  }
  return items
}

function findFirstFocusable(dialog: HTMLElement | null, initialFocus?: string): HTMLElement | undefined {
  if (!dialog) return undefined
  if (initialFocus) {
    const preferred = dialog.querySelector<HTMLElement>(initialFocus)
    if (preferred && isFocusableElementVisible(preferred)) return preferred
  }
  const nodes = dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]
    if (isFocusableElementVisible(node)) return node
  }
  return undefined
}

/** Keep keyboard focus inside the current overlay and return it to its opener without per-Tab layout thrash. */
export function useDialogFocus(
  selector: string,
  open: boolean,
  returnFocus?: () => HTMLElement | null,
  initialFocus?: string,
  scopeEl?: DialogScopeTarget,
) {
  const host = useHostRuntime()
  const restore = useRef(returnFocus)
  restore.current = returnFocus
  const initialFocusRef = useRef(initialFocus)
  initialFocusRef.current = initialFocus
  const scopeElRef = useRef(scopeEl)
  scopeElRef.current = scopeEl
  const hostRef = useRef(host)
  hostRef.current = host

  useEffect(() => {
    if (!open || typeof document === 'undefined' || !document.documentElement) return
    const currentHost = hostRef.current
    const explicitScope = unwrapScopeEl(scopeElRef.current)
    const anchor = explicitScope ?? currentHost.rootElement ?? currentHost.portalContainer ?? null
    const scopedRoot = resolveScopedRoot(anchor)
    const scopedPortal =
      currentHost.portalContainer ?? resolveScopedPortalContainer(anchor ?? scopedRoot)
    const useScoped =
      Boolean(explicitScope) ||
      currentHost.mode === 'embedded' ||
      document.documentElement.dataset.aexusEmbedded === 'true' ||
      scopedRoot?.dataset?.hostMode === 'embedded'

    const opener = document.activeElement as HTMLElement | null
    const dialog = useScoped
      ? (scopedRoot?.querySelector<HTMLElement>(selector) ??
        (scopedPortal && !scopedRoot?.contains(scopedPortal)
          ? scopedPortal.querySelector<HTMLElement>(selector)
          : null))
      : document.documentElement.querySelector<HTMLElement>(selector)
    const topmost = () => {
      if (hostRef.current.visible === false || scopedRoot?.dataset?.hostVisible === 'false') {
        return false
      }
      return (
        Boolean(dialog) &&
        activeDialog(dialog ?? unwrapScopeEl(scopeElRef.current) ?? anchor) === dialog
      )
    }

    let cachedItems: HTMLElement[] | null = null
    let cachedAt = -1

    const invalidateCache = () => {
      cachedItems = null
      cachedAt = -1
    }

    const observer =
      dialog && typeof MutationObserver !== 'undefined'
        ? new MutationObserver(invalidateCache)
        : null
    observer?.observe(dialog!, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['disabled', 'hidden', 'inert', 'aria-hidden', 'tabindex', 'class', 'style'],
    })

    const focusable = (): HTMLElement[] => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
      if (cachedItems && now - cachedAt <= 64) return cachedItems
      cachedItems = dialogFocusables(dialog)
      cachedAt = now
      return cachedItems
    }

    const openerOutsideEmbeddedScope =
      useScoped &&
      scopedRoot?.dataset?.hostMode === 'embedded' &&
      opener &&
      !isTopLevelDocumentNode(opener) &&
      !scopedRoot.contains(opener) &&
      !scopedPortal?.contains(opener)

    if (topmost() && !openerOutsideEmbeddedScope) {
      findFirstFocusable(dialog, initialFocusRef.current)?.focus({ preventScroll: true })
    }

    const key = (event: KeyboardEvent) => {
      if (
        event.key !== 'Tab' ||
        event.defaultPrevented ||
        isImeComposing(event) ||
        !topmost() ||
        (event.target instanceof Element && Boolean(event.target.closest('.xterm')))
      ) {
        return
      }
      if (
        useScoped &&
        scopedRoot &&
        !isEmbeddedKeyInScope(event, scopedRoot, scopedPortal, true)
      ) {
        return
      }
      const items = focusable()
      if (items.length === 0) return
      const index = items.indexOf(document.activeElement as HTMLElement)
      if (event.shiftKey && index <= 0) {
        event.preventDefault()
        items.at(-1)?.focus()
      } else if (!event.shiftKey && (index === items.length - 1 || index === -1)) {
        event.preventDefault()
        items[0]?.focus()
      }
    }

    document.addEventListener('keydown', key)
    return () => {
      observer?.disconnect()
      document.removeEventListener('keydown', key)
      if (hostRef.current.visible === false || scopedRoot?.dataset?.hostVisible === 'false') {
        return
      }
      const currentActive = document.activeElement
      if (
        useScoped &&
        scopedRoot?.dataset?.hostMode === 'embedded' &&
        currentActive &&
        !isTopLevelDocumentNode(currentActive) &&
        !scopedRoot.contains(currentActive) &&
        !scopedPortal?.contains(currentActive)
      ) {
        return
      }
      const target = restore.current?.() ?? opener
      const targetInScope =
        !useScoped ||
        scopedRoot?.dataset?.hostMode !== 'embedded' ||
        Boolean(target && (scopedRoot.contains(target) || scopedPortal?.contains(target)))
      const active = activeDialog(dialog ?? unwrapScopeEl(scopeElRef.current) ?? anchor)
      if (
        target &&
        targetInScope &&
        target.isConnected &&
        !target.closest(HIDDEN_ANCESTOR_SELECTOR) &&
        (!active || active === dialog || active.contains(target))
      ) {
        target.focus({ preventScroll: true })
      } else if (active && active !== dialog) {
        findFirstFocusable(active)?.focus({ preventScroll: true })
      }
    }
  }, [selector, open])
}
