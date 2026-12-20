// Establish layer order before App imports any component's @layer views rules.
import './styles/tokens.css'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { installDesktopQuitNotice } from './desktopQuit'
import { api } from './api'
import { installUiInspector } from './uiInspector'
import { AexusBotRoot, type AexusBotHandle, type AexusBotHostConfig } from './runtime/AexusBotRoot'
import './web/web.css'

// 4-Layer CSS Architecture: @layer reset, tokens, surfaces, views
import './styles/standalone-reset.css'
import './styles/base.css'
import './styles/surfaces.css'
import './styles/session.css'
import './styles/chat.css'
import './styles/panels.css'
import './styles/themes.css'
import './styles/workbench.css'

type Theme = 'light' | 'dark'

declare global {
  interface Window {
    __aexusHostControl?: {
      setTheme(theme: Theme): void
      setVisible(visible: boolean): void
      getStatus(): { ready: boolean; dirty: boolean; url: string }
    }
  }
}

const params = new URLSearchParams(location.search)
const embedded = ['1', 'true'].includes(params.get('embed') ?? '')
const theme = params.get('theme')
const initialTheme = theme === 'dark' || theme === 'light' ? theme : undefined
const html = document.documentElement

function applyTheme(value: Theme) {
  html.style.removeProperty('background')
  html.dataset.shellTheme = value
  html.dataset.theme = value === 'dark' ? 'black' : 'white'
}

html.dataset.clientMode = api.mode
if (initialTheme) applyTheme(initialTheme)

const root = createRoot(document.getElementById('root')!)
if (embedded) {
  const ref = React.createRef<AexusBotHandle>()
  let host: AexusBotHostConfig = {
    mode: 'embedded',
    hostTheme: initialTheme,
    chrome: { showWindowHeader: false, showTrafficLights: false, showGlobalSearch: true },
    shortcuts: {
      captureCommandPalette: true,
      captureHistory: true,
      captureZoom: false,
      captureSettings: true,
    },
  }
  // Reconcile the same mounted surface so hiding Work never discards drafts.
  const render = () => root.render(
    <React.StrictMode>
      <AexusBotRoot ref={ref} host={host} />
    </React.StrictMode>,
  )
  window.__aexusHostControl = {
    setTheme(value) {
      if (value !== 'dark' && value !== 'light') return
      applyTheme(value)
      if (host.hostTheme === value) return
      host = { ...host, hostTheme: value }
      render()
    },
    setVisible(visible) {
      if (host.visible === visible) return
      host = { ...host, visible }
      render()
    },
    getStatus() {
      return { ready: !!ref.current, dirty: ref.current?.hasDirtyState() ?? false, url: location.href }
    },
  }
  render()
} else {
  installDesktopQuitNotice()
  installUiInspector((a) => api.answerUi(a))
  root.render(
    <React.StrictMode>
      <AexusBotRoot host={{ mode: 'standalone', hostTheme: initialTheme }} />
    </React.StrictMode>,
  )
}

import './styles/shared.css'
import './styles/company-views.css'
import './styles/messenger.css'
import './styles/message-surface.css'
import './styles/audio-playback.css'
import './styles/voice-recorder.css'
import './styles/emoji-picker.css'
import './styles/message-categories.css'
import './styles/message-management.css'
import './styles/product-density.css'
import './styles/workspace-chrome.css'
import './styles/team-layout.css'
import './styles/scrollbars.css'
import './styles/collaboration.css'
import './styles/workspace-design.css'
import './styles/avatar-surfaces.css'
import './styles/application-launcher.css'
import './styles/message-navigation.css'
import './styles/message-polish.css'
import './styles/message-bubble-contour.css'
import './styles/visual-cards.css'
import './styles/fragments.css'
import './styles/ambient-motion.css'
