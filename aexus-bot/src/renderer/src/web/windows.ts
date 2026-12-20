import { translate as uiText, onInterfaceLanguageChange } from '../i18n'
import type { AgentsApi } from '../api'
import { onPluginFlush } from '../plugins'
import { isImeComposing } from '../utils/clientPlatform'

type RecordWindow = {
  element: HTMLDivElement
  frame: HTMLIFrameElement
  plugin: string
  workspace: string
  ready: boolean
  opener: HTMLElement | null
  flush: () => Promise<void>
  off: () => void
  api: AgentsApi
}

const windows = new Map<string, RecordWindow>()
const pending = new Map<
  string,
  { owner: string; resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
>()

function currentPageZoom(): number {
  const raw = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--page-zoom') || '1')
  return Number.isFinite(raw) && raw > 0 ? raw : 1
}

function unzoomedViewport(): { width: number; height: number } {
  const zoom = currentPageZoom()
  return {
    width: Math.round(window.innerWidth / zoom),
    height: Math.round(window.innerHeight / zoom),
  }
}

window.addEventListener('message', (event) => {
  const data = event.data
  const record = windows.get(data?.token)
  if (!record || event.source !== record.frame.contentWindow || (event.origin !== 'null' && event.origin !== location.origin)) {
    return
  }
  if (data.type === 'agents-plugin:host-rpc') {
    const port = event.ports[0]
    const request = data.request
    if (!port || !['plugin.resources', 'plugin.access'].includes(request?.cmd)) return
    void record.api
      .call(request.cmd, { ...request.args, id: record.plugin, workspace: record.workspace })
      .then((result) => port.postMessage({ ok: true, data: result }))
      .catch((error) => port.postMessage({ ok: false, error: { message: error.message } }))
      .finally(() => port.close())
    return
  }
  if (data.type === 'agents-plugin:rpc') {
    const port = event.ports[0]
    const request = data.request
    if (!port || request?.jsonrpc !== '2.0' || typeof request.method !== 'string') return
    // A MessagePort stays with the requesting document if its iframe later navigates.
    void record.api
      .call('plugin.call', {
        id: record.plugin,
        workspace: record.workspace,
        method: request.method,
        params: request.params ?? {},
        raw: true,
        viewId: data.token,
      })
      .then((reply) => port.postMessage({ ...reply, id: request.id }))
      .catch((error) => port.postMessage({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: error.message } }))
      .finally(() => port.close())
    return
  }
  if (data.type === 'agents-plugin:ready') record.ready = true
  if (data.type === 'agents-plugin:appearance' && ['light', 'dark'].includes(data.theme)) {
    record.element.dataset.theme = data.theme
  }
  if (data.type === 'agents-plugin:external' && typeof data.url === 'string') {
    void record.api.openExternal(data.url)
  }
  if (data.type === 'agents-plugin:flushed') {
    const item = pending.get(data.id)
    if (!item || item.owner !== data.token) return
    pending.delete(data.id)
    clearTimeout(item.timer)
    data.error ? item.reject(Error(String(data.error))) : item.resolve()
  }
})

export function showPlugin(state: any, api: AgentsApi): void {
  if (windows.has(state.id)) {
    const existing = windows.get(state.id)!
    existing.element.hidden = false
    return
  }
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const element = document.createElement('div')
  element.className = 'web-plugin-window'
  element.dataset.windowId = state.id
  element.tabIndex = -1
  element.setAttribute('role', 'dialog')
  element.setAttribute('aria-label', state.name)

  const header = document.createElement('header')
  const title = document.createElement('strong')
  const maximize = document.createElement('button')
  const close = document.createElement('button')
  const error = document.createElement('p')
  maximize.type = 'button'
  close.type = 'button'
  title.textContent = state.name
  maximize.textContent = '□'
  close.textContent = '×'

  const labels = () => {
    close.setAttribute('aria-label', uiText('Close {0}', [state.name]))
    maximize.setAttribute('aria-label', uiText('Maximize {0}', [state.name]))
  }
  labels()
  const offLanguage = onInterfaceLanguageChange(labels)

  header.append(title, maximize, close)
  element.append(header)

  const frame = document.createElement('iframe')
  frame.title = state.name
  frame.sandbox.add('allow-scripts', 'allow-forms', 'allow-downloads', 'allow-same-origin')
  frame.allowFullscreen = true
  frame.src = state.url
  element.append(frame, error)
  document.body.append(element)

  const record: RecordWindow = {
    element,
    frame,
    plugin: state.plugin,
    workspace: state.workspace,
    ready: false,
    opener,
    api,
    off: () => {},
    flush: () =>
      new Promise<void>((resolve, reject) => {
        if (!record.ready) {
          resolve()
          return
        }
        const id = crypto.randomUUID()
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(Error(uiText('The plugin has not confirmed saving. Try again shortly.')))
        }, 12000)
        pending.set(id, { owner: state.id, resolve, reject, timer })
        frame.contentWindow?.postMessage({ type: 'agents-plugin:flush', token: state.id, id }, '*')
      }),
  }

  const dismissWindow = () => {
    if (close.disabled) return
    close.disabled = true
    error.textContent = ''
    void api.call('plugin.dismiss', { id: state.id }).catch((cause) => {
      error.textContent = cause.message
      close.disabled = false
    })
  }

  const onWindowKeyDown = (e: KeyboardEvent) => {
    if (isImeComposing(e) || element.hidden) return
    if (e.key === 'Escape') {
      const topVisible = [...windows.values()].filter((w) => !w.element.hidden).at(-1)
      if (topVisible && topVisible.element !== element) return
      e.preventDefault()
      e.stopPropagation()
      dismissWindow()
    }
  }
  window.addEventListener('keydown', onWindowKeyDown)

  const offFlush = onPluginFlush(record.flush)
  record.off = () => {
    offFlush()
    offLanguage()
    window.removeEventListener('keydown', onWindowKeyDown)
  }
  windows.set(state.id, record)

  close.onclick = dismissWindow
  let maximized = state.mode === 'maximized' || state.mode === 'fullscreen'
  const toggleMaximize = () => {
    maximized = !maximized
    void api.call('plugin.mode', { id: state.id, mode: maximized ? 'maximized' : 'normal' })
  }
  maximize.onclick = toggleMaximize
  header.ondblclick = (e) => {
    if ((e.target as Element).closest('button')) return
    toggleMaximize()
  }

  // Pure 120Hz GPU compositor drag via translate3d — zero layout reflow per pointermove frame.
  let drag:
    | {
        pointerId: number
        startX: number
        startY: number
        baseLeft: number
        baseTop: number
        width: number
        height: number
        dx: number
        dy: number
      }
    | undefined

  header.onpointerdown = (e) => {
    if (e.button !== 0 || maximized || element.classList.contains('maximized') || (e.target as Element).closest('button')) {
      return
    }
    const zoom = currentPageZoom()
    const rect = element.getBoundingClientRect()
    drag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      baseLeft: element.offsetLeft,
      baseTop: element.offsetTop,
      width: rect.width / zoom,
      height: rect.height / zoom,
      dx: 0,
      dy: 0,
    }
    element.dataset.dragging = 'true'
    header.setPointerCapture(e.pointerId)
  }

  header.onpointermove = (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return
    const zoom = currentPageZoom()
    const vp = unzoomedViewport()
    const rawLeft = drag.baseLeft + (e.clientX - drag.startX) / zoom
    const rawTop = drag.baseTop + (e.clientY - drag.startY) / zoom
    const clampedLeft = Math.max(0, Math.min(rawLeft, Math.max(0, vp.width - Math.min(drag.width, 240))))
    const clampedTop = Math.max(0, Math.min(rawTop, Math.max(0, vp.height - 56)))
    drag.dx = clampedLeft - drag.baseLeft
    drag.dy = clampedTop - drag.baseTop
    element.style.transform = `translate3d(${drag.dx}px, ${drag.dy}px, 0)`
  }

  const finishDrag = (e: PointerEvent, cancelled = false) => {
    if (!drag || e.pointerId !== drag.pointerId) return
    const finished = drag
    drag = undefined
    delete element.dataset.dragging
    element.style.transform = ''
    if (header.hasPointerCapture(e.pointerId)) header.releasePointerCapture(e.pointerId)
    if (cancelled) return
    const finalLeft = Math.round(finished.baseLeft + finished.dx)
    const finalTop = Math.round(finished.baseTop + finished.dy)
    element.style.left = finalLeft + 'px'
    element.style.top = finalTop + 'px'
    if (finished.dx !== 0 || finished.dy !== 0) {
      void api.call('plugin.place', {
        id: state.id,
        x: finalLeft,
        y: finalTop,
        width: Math.round(finished.width),
        height: Math.round(finished.height),
      })
    }
  }

  header.onpointerup = (e) => finishDrag(e, false)
  header.onpointercancel = (e) => finishDrag(e, true)

  applyPluginState([state])
}

export async function closePlugin(id: string, remove: boolean): Promise<void> {
  const record = windows.get(id)
  if (!record) return
  if (!remove) {
    await record.flush()
    return
  }
  const opener = record.opener
  record.off()
  record.element.remove()
  windows.delete(id)
  if (opener?.isConnected) opener.focus({ preventScroll: true })
}

export function applyPluginState(states: any[]): void {
  const vp = unzoomedViewport()
  for (const state of states) {
    const record = windows.get(state.id)
    if (!record) continue
    const el = record.element
    el.hidden = state.mode === 'minimized'
    el.classList.toggle('maximized', state.mode === 'maximized' || state.mode === 'fullscreen')
    if (state.bounds && state.mode === 'normal') {
      const b = state.bounds
      el.style.width = Math.max(320, Math.min(b.width, vp.width - 24)) + 'px'
      el.style.height = Math.max(260, Math.min(b.height, vp.height - 24)) + 'px'
      el.style.left = Math.max(0, Math.min(b.x, Math.max(0, vp.width - 480))) + 'px'
      el.style.top = Math.max(0, Math.min(b.y, Math.max(0, vp.height - 100))) + 'px'
    }
  }
}

export function synchronizePluginWindows(states: any[], api: AgentsApi): void {
  const visible = new Set(states.map((state) => state.id))
  for (const id of windows.keys()) {
    if (!visible.has(id)) void closePlugin(id, true)
  }
  for (const state of states) {
    if (!windows.has(state.id)) showPlugin(state, api)
  }
  applyPluginState(states)
}
