import { interfaceLanguage, translate as uiText, onInterfaceLanguageChange } from '../i18n'
import type { AgentsApi } from '../api'
import { isImeComposing, isPrimaryModEvent } from '../utils/clientPlatform'

const SVG_NS = 'http://www.w3.org/2000/svg'

function createFolderIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute(
    'd',
    'M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8a1.5 1.5 0 0 1 1.1.48l.85.92H12.5A1.5 1.5 0 0 1 14 5.9v5.6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z',
  )
  svg.append(path)
  return svg
}

/** Select a directory on the execution server, never pretend it is a browser-local path. */
export function chooseServerFolder(api: AgentsApi, initial: string): Promise<{ path: string | null }> {
  return new Promise((resolve) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const overlay = document.createElement('div')
    overlay.className = 'web-login-overlay web-folder-overlay'

    const panel = document.createElement('section')
    panel.className = 'web-folder-picker'
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-modal', 'true')

    const header = document.createElement('header')
    header.className = 'web-folder-header'
    const title = document.createElement('h2')
    const note = document.createElement('p')
    header.append(title, note)

    const bar = document.createElement('div')
    bar.className = 'web-folder-bar'
    const input = document.createElement('input')
    input.value = initial
    input.spellcheck = false
    const up = document.createElement('button')
    up.type = 'button'
    up.className = 'web-folder-up'
    bar.append(input, up)

    const list = document.createElement('div')
    list.className = 'web-folder-list'
    list.setAttribute('role', 'group')

    const error = document.createElement('p')
    error.className = 'web-folder-error'
    error.setAttribute('role', 'alert')

    const footer = document.createElement('footer')
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'web-folder-cancel'
    const select = document.createElement('button')
    select.type = 'button'
    select.className = 'web-folder-confirm primary'

    const syncCopy = () => {
      const label = uiText('Choose a Core-host folder')
      panel.setAttribute('aria-label', label)
      list.setAttribute('aria-label', label)
      title.textContent = label
      note.textContent = uiText('These folders belong to the Core host. Upload files from the browser’s device instead.')
      input.setAttribute('aria-label', uiText('Core-host directory path'))
      cancel.textContent = uiText('Cancel')
      select.textContent = uiText('Choose this directory')
      up.textContent = uiText('Parent folder')
    }
    syncCopy()

    footer.append(cancel, select)
    panel.append(header, bar, list, error, footer)
    overlay.append(panel)
    document.body.append(overlay)

    const offLanguage = onInterfaceLanguageChange(syncCopy)
    let directory = ''
    let parent = ''
    let sequence = 0
    let activeIdx = -1
    let rowButtons: HTMLButtonElement[] = []
    let closed = false

    const setActiveRow = (idx: number, focusRow = false) => {
      if (!rowButtons.length) {
        activeIdx = -1
        return
      }
      const clamped = ((idx % rowButtons.length) + rowButtons.length) % rowButtons.length
      activeIdx = clamped
      rowButtons.forEach((btn, i) => {
        if (i === clamped) {
          btn.dataset.active = 'true'
          btn.setAttribute('aria-current', 'true')
          btn.tabIndex = 0
        } else {
          delete btn.dataset.active
          btn.removeAttribute('aria-current')
          btn.tabIndex = -1
        }
      })
      const activeBtn = rowButtons[clamped]
      activeBtn?.scrollIntoView({ block: 'nearest' })
      if (focusRow) activeBtn?.focus({ preventScroll: true })
    }

    const finish = (path: string | null) => {
      if (closed) return
      closed = true
      offLanguage()
      overlay.remove()
      if (opener?.isConnected) opener.focus({ preventScroll: true })
      resolve({ path })
    }

    const load = async (value: string, focusList = false) => {
      const id = ++sequence
      select.disabled = true
      error.textContent = ''
      try {
        const data = await api.call<{ path: string; parent: string; entries: { name: string; path: string }[] }>(
          'system.directories',
          { path: value },
        )
        if (id !== sequence || closed) return
        directory = data.path
        parent = data.parent
        up.disabled = !parent || parent === directory
        input.value = directory
        list.replaceChildren()
        rowButtons = []
        activeIdx = -1
        if (!data.entries.length) {
          const empty = document.createElement('div')
          empty.className = 'web-folder-empty'
          empty.textContent =
            interfaceLanguage() === 'zh-CN' ? '当前目录无子文件夹' : 'No subdirectories in this folder'
          list.append(empty)
        } else {
          data.entries.forEach((item, idx) => {
            const button = document.createElement('button')
            button.type = 'button'
            button.className = 'web-folder-item'
            button.tabIndex = idx === 0 ? 0 : -1
            const iconWrap = document.createElement('span')
            iconWrap.className = 'web-folder-icon'
            iconWrap.append(createFolderIcon())
            const nameSpan = document.createElement('span')
            nameSpan.className = 'web-folder-name'
            nameSpan.textContent = item.name
            button.append(iconWrap, nameSpan)
            button.onmouseenter = () => setActiveRow(idx, false)
            button.onclick = () => void load(item.path, true)
            rowButtons.push(button)
            list.append(button)
          })
          setActiveRow(0, focusList)
        }
        select.disabled = false
      } catch (cause) {
        if (id === sequence && !closed) error.textContent = (cause as Error).message
      }
    }

    overlay.onmousedown = (e) => {
      if (e.target === overlay) finish(null)
    }

    input.onkeydown = (e) => {
      if (isImeComposing(e)) return
      if (e.key === 'Enter') {
        e.preventDefault()
        if (isPrimaryModEvent(e) && !select.disabled && directory) {
          finish(directory)
          return
        }
        void load(input.value)
      } else if (e.key === 'ArrowDown' && rowButtons.length > 0) {
        e.preventDefault()
        setActiveRow(activeIdx >= 0 ? activeIdx : 0, true)
      }
    }

    list.onkeydown = (e) => {
      if (isImeComposing(e)) return
      if (e.key === 'ArrowDown' || (e.key === 'j' && !e.metaKey && !e.ctrlKey && !e.altKey)) {
        if (!rowButtons.length) return
        e.preventDefault()
        setActiveRow(activeIdx + 1, true)
      } else if (e.key === 'ArrowUp' || (e.key === 'k' && !e.metaKey && !e.ctrlKey && !e.altKey)) {
        if (!rowButtons.length) return
        e.preventDefault()
        if (activeIdx <= 0 && e.key === 'ArrowUp') {
          input.focus({ preventScroll: true })
        } else {
          setActiveRow(activeIdx - 1, true)
        }
      } else if (e.key === 'Home' && rowButtons.length > 0) {
        e.preventDefault()
        setActiveRow(0, true)
      } else if (e.key === 'End' && rowButtons.length > 0) {
        e.preventDefault()
        setActiveRow(rowButtons.length - 1, true)
      } else if ((e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp')) && parent && parent !== directory) {
        e.preventDefault()
        void load(parent, true)
      } else if (e.key === 'Enter' && isPrimaryModEvent(e) && !select.disabled && directory) {
        e.preventDefault()
        finish(directory)
      }
    }

    panel.onkeydown = (e) => {
      if (isImeComposing(e)) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        finish(null)
        return
      }
      if (e.key === 'Tab') {
        const candidates: Array<HTMLElement | null> = [
          input,
          !up.disabled ? up : null,
          rowButtons[activeIdx >= 0 ? activeIdx : 0] ?? null,
          cancel,
          !select.disabled ? select : null,
        ]
        const focusables = candidates.filter((el): el is HTMLElement => Boolean(el && el.isConnected))
        if (!focusables.length) return
        const currentIdx = document.activeElement instanceof HTMLElement ? focusables.indexOf(document.activeElement) : -1
        if (e.shiftKey && currentIdx <= 0) {
          e.preventDefault()
          focusables[focusables.length - 1]?.focus({ preventScroll: true })
        } else if (!e.shiftKey && (currentIdx === focusables.length - 1 || currentIdx === -1)) {
          e.preventDefault()
          focusables[0]?.focus({ preventScroll: true })
        }
      }
    }

    up.onclick = () => {
      if (parent) void load(parent)
    }
    cancel.onclick = () => finish(null)
    select.onclick = () => finish(directory)

    void load(initial)
    requestAnimationFrame(() => input.focus({ preventScroll: true }))
  })
}
