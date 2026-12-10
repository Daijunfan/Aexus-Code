import React from 'react'
import { installDesktopQuitNotice } from './desktopQuit'
import { createRoot } from 'react-dom/client'
import App from './App'
import { CollaborationProvider } from './components/ChatQuestions'
import { installTransientScrollbars } from './scrollbars'
import { installGlobalTelegramRipple } from './chat/telegramRipple'
import { api } from './api'
import { attachSessionDeltaTransport } from './state/sessionStore'
import { WebGate } from './web/Gate'
import './web/web.css'
import { installUiInspector } from './uiInspector'

// 4-Layer CSS Architecture: @layer reset, tokens, surfaces, views
import './styles/tokens.css'
import './styles/base.css'
import './styles/surfaces.css'
import './styles/session.css'
import './styles/chat.css'
import './styles/panels.css'
import './styles/themes.css'
import './styles/workbench.css'

// Lets the CLI inspect what is on screen, so tests can assert rendering.
document.documentElement.dataset.clientMode = api.mode
attachSessionDeltaTransport(api)
installDesktopQuitNotice()
installTransientScrollbars()
installGlobalTelegramRipple()
installUiInspector((a) => api.answerUi(a))

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {api.mode === 'web' ? (
      <WebGate>
        <CollaborationProvider>
          <App />
        </CollaborationProvider>
      </WebGate>
    ) : (
      <CollaborationProvider>
        <App />
      </CollaborationProvider>
    )}
  </React.StrictMode>,
)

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
