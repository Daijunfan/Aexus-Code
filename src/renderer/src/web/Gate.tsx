import { translate as uiText, useI18n } from '../i18n'
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { initializeWeb, onWebState, loginWeb, logoutWeb, reconnectWebNow } from './transport'
import { isImeComposing } from '../utils/clientPlatform'
import { api } from '../api'
import { flushPlugins } from '../plugins'
import companyIcon from '../../../../app_icon.png'

export function WebGate({ children, embedded = false }: { children: ReactNode; embedded?: boolean }) {
  useI18n()

  const [state, setState] = useState({ authenticated: false, checking: true, connected: false })
  const [opened, setOpened] = useState(false)
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const isQuietConnected = state.connected && !error

  // Embedded clients omit the standalone DOM inspector but still guard navigation.
  useEffect(() => {
    if (!embedded) return
    return api.onUiRequest(async ({ id, op, args }) => {
      if (op !== 'flush') return
      try {
        await flushPlugins(args)
        api.answerUi({ id, data: { saved: true } })
      } catch (cause) {
        api.answerUi({ id, error: (cause as Error).message })
      }
    })
  }, [embedded])

  useLayoutEffect(() => {
    if (state.authenticated && !isQuietConnected) {
      document.documentElement.dataset.webConnection = 'true'
    } else {
      delete document.documentElement.dataset.webConnection
    }
    return () => {
      delete document.documentElement.dataset.webConnection
    }
  }, [state.authenticated, isQuietConnected])

  useEffect(() => {
    const off = onWebState((value) => {
      setState(value)
      if (value.authenticated) setOpened(true)
    })
    void initializeWeb()
    return off
  }, [])

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (busy || !token.trim()) return
    setBusy(true)
    setError('')
    try {
      await loginWeb(token.trim())
      setToken('')
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const signOut = async () => {
    setBusy(true)
    setError('')
    try {
      await logoutWeb()
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (embedded && state.checking && !opened) return null

  return (
    <>
      {opened && children}
      {state.authenticated ? (
        <div
          className="web-connection"
          role="status"
          data-connected={state.connected ? 'true' : 'false'}
          data-quiet={isQuietConnected ? 'true' : undefined}
          data-has-error={error ? 'true' : undefined}
        >
          {state.connected ? (
            <span className="web-connection-pill">
              <i className="web-connection-dot" aria-hidden="true" />
              <span className="web-connection-label">{uiText('Connected to Core')}</span>
            </span>
          ) : (
            <button
              type="button"
              className="web-connection-pill"
              aria-label={`${uiText('Reconnect')} · ${uiText('Reconnecting · Work continues on the Core host')}`}
              style={{
                padding: 0,
                border: 0,
                background: 'transparent',
                color: 'inherit',
                font: 'inherit',
              }}
              onClick={reconnectWebNow}
            >
              <i className="web-connection-dot" aria-hidden="true" />
              <span className="web-connection-label">
                {uiText('Reconnecting · Work continues on the Core host')}
              </span>
            </button>
          )}
          {!embedded && (
            <button
              type="button"
              className="web-signout-btn"
              tabIndex={isQuietConnected ? -1 : 0}
              disabled={busy}
              onClick={() => void signOut()}
            >
              {uiText('Sign out')}
            </button>
          )}
          {error && (
            <div className="web-session-error" role="alert">
              <span>{uiText(error)}</span>
              <button type="button" aria-label={uiText('Dismiss error')} onClick={() => setError('')}>
                ×
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="web-login-overlay">
          <form
            className="web-login"
            onSubmit={submit}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && isImeComposing(e)) e.preventDefault()
            }}
          >
            <div className="web-login-brand">
              <img className="brand-symbol" src={companyIcon} alt="" aria-hidden="true" />
              <div>
                <h1>Aexus Bot</h1>
                <p>{uiText('Connect to your Agent workspace.')}</p>
              </div>
            </div>
            {state.checking ? (
              <p className="web-login-checking">{uiText('Connecting…')}</p>
            ) : (
              <>
                <label className="web-login-field">
                  <span>{uiText('Access token')}</span>
                  <input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    autoFocus
                    required
                  />
                </label>
                <small className="web-login-hint">
                  {uiText('Run on the Core host')} <code>agents web token</code>{' '}
                  {uiText('for a token. It is used only to establish a session and is not stored in the browser.')}
                </small>
                {error && <p role="alert">{error}</p>}
                <button className="btn primary" disabled={busy}>
                  {busy ? uiText('Signing in…') : uiText('Enter workspace')}
                </button>
              </>
            )}
          </form>
        </div>
      )}
    </>
  )
}
