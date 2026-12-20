import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { resolveScopedPortalContainer, resolveScopedRoot } from '../runtime/hostContext'

export function isPresentationMismatch(el: Element): boolean {
  const pres = resolveScopedRoot(el).dataset.presentation
  if (!pres) return false
  if (el.closest('.news-view')) return pres !== 'news'
  if (el.closest('.message-view')) return pres !== 'messages'
  return false
}

export function computeMessageSurfaceVisible(
  el: HTMLElement | null | undefined,
  explicitActive: boolean,
  standaloneConversation = false,
): boolean {
  if (!explicitActive || typeof document === 'undefined') return false
  if (!el) {
    const root = resolveScopedRoot(null)
    if (root.dataset.hostVisible === 'false') return false
    const pres = root.dataset.presentation
    if (
      pres &&
      pres !== 'messages' &&
      !standaloneConversation &&
      !root.querySelector('.conversation-layer:not([hidden]):not([inert])')
    ) {
      return false
    }
    return true
  }
  const root = resolveScopedRoot(el)
  if (root.dataset.hostVisible === 'false') return false
  if (
    !el.isConnected ||
    el.closest('[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"]')
  ) {
    return false
  }
  for (let cur: Element | null = el; cur && cur !== root.parentElement; cur = cur.parentElement) {
    if (cur instanceof HTMLElement && cur.style.display === 'none') return false
  }
  if (isPresentationMismatch(el)) return false
  return true
}

export interface MessageSurfaceVisibilityState {
  visible: boolean
  activationEpoch: number
}

export function useMessageSurfaceState(
  containerRef?: RefObject<Element | null>,
  explicitActive = true,
  standaloneConversation = false,
): MessageSurfaceVisibilityState {
  const [trackedEl, setTrackedEl] = useState<HTMLElement | null>(
    () => (containerRef?.current as HTMLElement | null) ?? null,
  )
  const [state, setState] = useState<MessageSurfaceVisibilityState>(() => ({
    visible: computeMessageSurfaceVisible(
      containerRef?.current as HTMLElement | null,
      explicitActive,
      standaloneConversation,
    ),
    activationEpoch: 0,
  }))
  const lastLiveVisibleRef = useRef<boolean>(state.visible)

  useLayoutEffect(() => {
    const current = (containerRef?.current as HTMLElement | null) ?? null
    if (trackedEl !== current) {
      setTrackedEl(current)
    }
  })

  useLayoutEffect(() => {
    let rafId = 0
    const sync = () => {
      const next = computeMessageSurfaceVisible(
        ((containerRef?.current as HTMLElement | null) ?? trackedEl),
        explicitActive,
        standaloneConversation,
      )
      const wasLiveVisible = lastLiveVisibleRef.current
      lastLiveVisibleRef.current = next
      const becameActive = !wasLiveVisible && next
      setState((prev) => {
        if (prev.visible === next && !becameActive) return prev
        return {
          visible: next,
          activationEpoch: becameActive ? prev.activationEpoch + 1 : prev.activationEpoch,
        }
      })
    }
    const syncAndConfirmNextFrame = () => {
      sync()
      if (typeof window !== 'undefined' && typeof requestAnimationFrame === 'function') {
        if (rafId) cancelAnimationFrame(rafId)
        rafId = requestAnimationFrame(() => {
          rafId = 0
          sync()
        })
      }
    }
    sync()
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
      return () => {
        if (rafId) cancelAnimationFrame(rafId)
      }
    }
    let cursor: HTMLElement | null = (containerRef?.current as HTMLElement | null) ?? trackedEl
    const root = resolveScopedRoot(cursor)
    const rootObserver = new MutationObserver(syncAndConfirmNextFrame)
    rootObserver.observe(root, {
      attributes: true,
      attributeFilter: ['data-presentation', 'data-host-visible', 'hidden', 'inert', 'style'],
    })
    const ancestorObserver = new MutationObserver(syncAndConfirmNextFrame)
    while (cursor && cursor !== root && cursor !== document.body && cursor !== document.documentElement) {
      ancestorObserver.observe(cursor, {
        attributes: true,
        attributeFilter: ['hidden', 'inert', 'data-view-frozen', 'data-host-visible', 'style'],
      })
      cursor = cursor.parentElement
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      rootObserver.disconnect()
      ancestorObserver.disconnect()
    }
  }, [containerRef, trackedEl, explicitActive, standaloneConversation])

  return state
}

export function useIsMessageSurfaceVisible(
  containerRef?: RefObject<Element | null>,
  explicitActive = true,
  standaloneConversation = false,
): boolean {
  return useMessageSurfaceState(containerRef, explicitActive, standaloneConversation).visible
}

export function isSurfaceNodeActive(el: Element | null | undefined): boolean {
  if (!el || !el.isConnected) return false
  const root = resolveScopedRoot(el)
  if (root.dataset.hostVisible === 'false') return false
  if (el.closest('[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"]')) return false
  for (let cur: Element | null = el; cur && cur !== root.parentElement; cur = cur.parentElement) {
    if (cur instanceof HTMLElement && cur.style.display === 'none') return false
  }
  if (isPresentationMismatch(el)) return false
  return true
}

export function hasVisibleModalDialog(exclude?: Element | null, scopeEl?: Element | null): boolean {
  if (typeof document === 'undefined') return false
  const anchor = scopeEl ?? exclude ?? null
  const root = resolveScopedRoot(anchor)
  const portal = resolveScopedPortalContainer(anchor)
  const containers = new Set<ParentNode>([root])
  if (portal && !root.contains(portal)) containers.add(portal)
  for (const container of containers) {
    for (const el of container.querySelectorAll<HTMLElement>('[aria-modal="true"]')) {
      if (!el.isConnected) continue
      if (exclude && (el === exclude || exclude.contains(el))) continue
      if (
        el.closest(
          '[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"], [aria-hidden="true"]',
        )
      ) {
        continue
      }
      if (isPresentationMismatch(el)) continue
      let hiddenByCss = false
      for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
        const style = getComputedStyle(cur)
        if (style.display === 'none' || style.visibility === 'hidden') {
          hiddenByCss = true
          break
        }
      }
      if (!hiddenByCss) return true
    }
  }
  return false
}

export function hasVisibleFloatingMenu(scopeEl?: Element | null): boolean {
  if (typeof document === 'undefined') return false
  const root = resolveScopedRoot(scopeEl)
  const portal = resolveScopedPortalContainer(scopeEl)
  const containers = new Set<ParentNode>([root])
  if (portal && !root.contains(portal)) containers.add(portal)
  for (const container of containers) {
    for (const el of container.querySelectorAll<HTMLElement>('.messenger-menu, .app-select-menu')) {
      if (
        !el.isConnected ||
        el.closest(
          '[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"], [aria-hidden="true"]',
        )
      ) {
        continue
      }
      const style = getComputedStyle(el)
      if (style.display !== 'none' && style.visibility !== 'hidden' && el.getBoundingClientRect().height > 0) {
        return true
      }
    }
  }
  return false
}
