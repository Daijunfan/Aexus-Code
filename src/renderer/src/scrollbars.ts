/** Transient scrollbars for bounded panels. Geometry and overflow never change. */
export const PANEL_SCROLLERS =
  '.scroll-area > :first-child,.file-list,.tool-io,.chat-question textarea,.question-inbox-scroll,.plan-editor-scroll,.plan-editor textarea,.task-composer textarea,.workbench-tab-list,.worker-send-retry p,.file-preview > textarea,.shared-files-list,.shared-file-cover,.shared-file-confirm,.message-library-tabs,.conversation-control-body,.conversation-member-picker>div,.group-hub-body,.group-hub-tabs,.group-profile-form textarea,.group-card-compose-body,.group-card-composer textarea,.group-thread-messages,.group-thread-compose textarea,.group-sticker-grid,.group-sticker-picker>nav,.group-topic-bar,.group-removed-list,.group-creation-body,.group-creation-members,.remote-directory-browser'

type ActiveScrollbarInstall = {
  refCount: number
  dispose: () => void
}

const activeInstallations = new Map<Document | HTMLElement, ActiveScrollbarInstall>()

function isElementNode(value: unknown): value is Element {
  return Boolean(value && typeof value === 'object' && (value as Node).nodeType === 1)
}

function isHtmlElementNode(value: unknown): value is HTMLElement {
  return isElementNode(value) && 'scrollWidth' in value
}

export function installTransientScrollbars(root?: Document | HTMLElement | null): () => void {
  const fallbackDoc = typeof document !== 'undefined' ? document : null
  const eventTarget: Document | HTMLElement | null = root ?? fallbackDoc
  if (!eventTarget) return () => {}

  const existing = activeInstallations.get(eventTarget)
  if (existing) {
    existing.refCount++
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      existing.refCount--
      if (existing.refCount <= 0) {
        activeInstallations.delete(eventTarget)
        existing.dispose()
      }
    }
  }

  const isDocTarget = (eventTarget as Node).nodeType === 9
  const ownerDoc: Document = isDocTarget
    ? (eventTarget as Document)
    : (eventTarget as HTMLElement).ownerDocument ?? (fallbackDoc as Document)
  const ownerWin: Window | null =
    ownerDoc?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  const stopParent: Node | null = isDocTarget ? null : (eventTarget as HTMLElement).parentElement

  const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>()
  let dragging: HTMLElement | null = null
  let keyboard: HTMLElement | null = null

  const frame = (el: HTMLElement) =>
    el.parentElement?.classList.contains('scroll-area') ? el.parentElement : null

  const flag = (el: HTMLElement, key: string, value: boolean) => {
    for (const node of [el, frame(el)]) {
      if (node) {
        if (value) node.setAttribute(key, 'true')
        else node.removeAttribute(key)
      }
    }
  }

  const clear = (el: HTMLElement) => {
    clearTimeout(timers.get(el))
    timers.delete(el)
    flag(el, 'data-scroll-active', false)
  }

  const reveal = (el: HTMLElement) => {
    if (el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1) return
    clearTimeout(timers.get(el))
    flag(el, 'data-scroll-active', true)
    if (el !== dragging && el !== keyboard) {
      timers.set(
        el,
        setTimeout(() => clear(el), 900),
      )
    }
  }

  const target = (node: EventTarget | null): HTMLElement | null => {
    for (let el: Element | null = isElementNode(node) ? node : null; el && el !== stopParent; el = el.parentElement) {
      if (el.classList.contains('horizontal-scroll-track') || el.classList.contains('scroll-area')) {
        const child = el.closest('.scroll-area')?.firstElementChild
        if (isHtmlElementNode(child)) return child
      }
      if (
        isHtmlElementNode(el) &&
        el.matches(PANEL_SCROLLERS) &&
        (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
      ) {
        return el
      }
    }
    return null
  }

  const resetKeyboard = () => {
    if (keyboard) {
      const previous = keyboard
      keyboard = null
      flag(previous, 'data-scroll-keyboard', false)
      reveal(previous)
    }
  }

  const release = () => {
    if (dragging) {
      const el = dragging
      dragging = null
      flag(el, 'data-scroll-drag', false)
      reveal(el)
    }
  }

  const onWheel = (event: Event) => {
    const el = target(event.target)
    if (el) reveal(el)
  }

  const onScroll = (event: Event) => {
    const el = event.target
    if (
      isHtmlElementNode(el) &&
      el.matches(PANEL_SCROLLERS) &&
      (el.matches(':hover') || el === dragging || el === keyboard)
    ) {
      reveal(el)
    }
  }

  const onPointerDown = (event: Event) => {
    const ptr = event as PointerEvent
    resetKeyboard()
    const el = target(ptr.target)
    if (!el || !ptr.isPrimary) return
    const box = el.getBoundingClientRect()
    const scale = box.width / el.offsetWidth || 1
    const range = isElementNode(ptr.target) && ptr.target.classList.contains('horizontal-scroll-track')
    const gutter =
      ptr.target === el &&
      (ptr.clientX >= box.left + el.clientWidth * scale ||
        ptr.clientY >= box.top + el.clientHeight * scale)
    if (range || gutter) {
      dragging = el
      flag(el, 'data-scroll-drag', true)
      reveal(el)
    }
  }

  const onPointerOut = (event: Event) => {
    const ptr = event as PointerEvent
    const el = target(ptr.target)
    if (!el || el === dragging || el === keyboard) return
    const region = frame(el) ?? el
    const related = ptr.relatedTarget as Node | null
    if (!related || typeof related.nodeType !== 'number' || !region.contains(related)) {
      clear(el)
    }
  }

  const onKeyDown = (event: Event) => {
    const kb = event as KeyboardEvent
    if (
      !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(
        kb.key,
      )
    ) {
      return
    }
    const el = target(kb.target)
    if (!el) return
    resetKeyboard()
    keyboard = el
    flag(el, 'data-scroll-keyboard', true)
    reveal(el)
  }

  const onFocusIn = (event: Event) => {
    const node = event.target
    if (
      isElementNode(node) &&
      node.classList.contains('horizontal-scroll-track') &&
      node.matches(':focus-visible') &&
      !dragging
    ) {
      const el = target(node)
      if (el) {
        resetKeyboard()
        keyboard = el
        flag(el, 'data-scroll-keyboard', true)
        reveal(el)
      }
    }
  }

  const onFocusOut = (event: Event) => {
    const fe = event as FocusEvent
    if (keyboard) {
      const region = frame(keyboard) ?? keyboard
      const related = fe.relatedTarget as Node | null
      if (!related || typeof related.nodeType !== 'number' || !region.contains(related)) {
        resetKeyboard()
      }
    }
  }

  const onBlur = () => {
    release()
    resetKeyboard()
    for (const el of [...timers.keys()]) clear(el)
  }

  eventTarget.addEventListener('wheel', onWheel, { capture: true, passive: true })
  eventTarget.addEventListener('scroll', onScroll, true)
  eventTarget.addEventListener('pointerdown', onPointerDown, true)
  ownerDoc?.addEventListener('pointerup', release, true)
  ownerDoc?.addEventListener('pointercancel', release, true)
  eventTarget.addEventListener('pointerout', onPointerOut, true)
  eventTarget.addEventListener('keydown', onKeyDown, true)
  eventTarget.addEventListener('focusin', onFocusIn, true)
  eventTarget.addEventListener('focusout', onFocusOut, true)
  ownerWin?.addEventListener('blur', onBlur)

  const dispose = () => {
    eventTarget.removeEventListener('wheel', onWheel, true)
    eventTarget.removeEventListener('scroll', onScroll, true)
    eventTarget.removeEventListener('pointerdown', onPointerDown, true)
    ownerDoc?.removeEventListener('pointerup', release, true)
    ownerDoc?.removeEventListener('pointercancel', release, true)
    eventTarget.removeEventListener('pointerout', onPointerOut, true)
    eventTarget.removeEventListener('keydown', onKeyDown, true)
    eventTarget.removeEventListener('focusin', onFocusIn, true)
    eventTarget.removeEventListener('focusout', onFocusOut, true)
    ownerWin?.removeEventListener('blur', onBlur)
    if (dragging) {
      flag(dragging, 'data-scroll-drag', false)
      dragging = null
    }
    if (keyboard) {
      flag(keyboard, 'data-scroll-keyboard', false)
      keyboard = null
    }
    for (const el of [...timers.keys()]) clear(el)
  }

  const entry: ActiveScrollbarInstall = { refCount: 1, dispose }
  activeInstallations.set(eventTarget, entry)

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    entry.refCount--
    if (entry.refCount <= 0) {
      activeInstallations.delete(eventTarget)
      entry.dispose()
    }
  }
}
