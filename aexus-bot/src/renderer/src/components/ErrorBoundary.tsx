import React, { type CSSProperties, type ErrorInfo, type ReactNode } from 'react'
import type { InterfaceLanguage } from '../../../shared/preferences'
import { interfaceLanguage, onInterfaceLanguageChange } from '../i18n'
import { HostRuntimeContext } from '../runtime/hostContext'

export interface ErrorBoundaryProps {
  children: ReactNode
  onReset?: () => void
  onReload?: () => void
  embedded?: boolean
  resetKeys?: ReadonlyArray<unknown>
}

interface ErrorBoundaryState {
  error: Error | null
  language: InterfaceLanguage
}

function normalizeError(error: unknown): Error {
  if (error instanceof Error) return error
  if (typeof error === 'string' && error.trim()) return new Error(error)
  try {
    return new Error(JSON.stringify(error))
  } catch {
    return new Error('Unexpected render error')
  }
}

function sameResetKeys(a?: ReadonlyArray<unknown>, b?: ReadonlyArray<unknown>): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false
  }
  return true
}

const CONTAINER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flex: 1,
  width: '100%',
  height: '100%',
  minHeight: '100%',
  padding: '24px',
  boxSizing: 'border-box',
  background: 'var(--bg, #f8fafc)',
  color: 'var(--fg, #0f172a)',
}

const CARD_STYLE: CSSProperties = {
  width: '100%',
  maxWidth: '480px',
  padding: '24px',
  borderRadius: '16px',
  background: 'var(--bg-elev, #ffffff)',
  border: '1px solid var(--border-soft, rgba(15, 23, 42, 0.12))',
  boxShadow: '0 12px 32px -8px rgba(15, 23, 42, 0.16)',
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
}

const TITLE_STYLE: CSSProperties = {
  margin: 0,
  fontSize: '16px',
  fontWeight: 650,
  lineHeight: 1.35,
}

const DESC_STYLE: CSSProperties = {
  margin: 0,
  fontSize: '13px',
  lineHeight: 1.5,
  color: 'var(--fg-dim, #64748b)',
}

const SUMMARY_STYLE: CSSProperties = {
  margin: 0,
  padding: '10px 12px',
  borderRadius: '10px',
  background: 'color-mix(in srgb, var(--fg, #0f172a) 5%, transparent)',
  border: '1px solid var(--border-soft, rgba(15, 23, 42, 0.1))',
  fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
  fontSize: '12px',
  lineHeight: 1.45,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  maxHeight: '160px',
  overflowY: 'auto',
}

const ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: '8px',
  marginTop: '4px',
}

const PRIMARY_BTN_STYLE: CSSProperties = {
  appearance: 'none',
  border: '1px solid transparent',
  borderRadius: '9px',
  padding: '7px 14px',
  fontSize: '13px',
  fontWeight: 600,
  cursor: 'pointer',
  background: 'var(--accent, #526dc3)',
  color: '#ffffff',
}

const SECONDARY_BTN_STYLE: CSSProperties = {
  appearance: 'none',
  border: '1px solid var(--border-soft, rgba(15, 23, 42, 0.16))',
  borderRadius: '9px',
  padding: '7px 14px',
  fontSize: '13px',
  fontWeight: 550,
  cursor: 'pointer',
  background: 'transparent',
  color: 'var(--fg, #0f172a)',
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  static contextType = HostRuntimeContext
  declare context: React.ContextType<typeof HostRuntimeContext>
  private unsubscribeLanguage?: () => void

  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = {
      error: null,
      language: interfaceLanguage(),
    }
  }

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { error: normalizeError(error) }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary] Uncaught render error:', error, info.componentStack)
  }

  componentDidMount(): void {
    this.unsubscribeLanguage = onInterfaceLanguageChange(() => {
      this.setState({ language: interfaceLanguage() })
    })
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && !sameResetKeys(prevProps.resetKeys, this.props.resetKeys)) {
      this.setState({ error: null })
    }
  }

  componentWillUnmount(): void {
    this.unsubscribeLanguage?.()
    this.unsubscribeLanguage = undefined
  }

  private readonly handleReset = (): void => {
    this.setState({ error: null })
    this.props.onReset?.()
  }

  private readonly handleReload = (): void => {
    if (this.props.onReload) {
      this.props.onReload()
      return
    }
    const isEmbedded = this.props.embedded ?? this.context?.mode === 'embedded'
    if (isEmbedded) {
      this.handleReset()
      return
    }
    window.location.reload()
  }

  render(): ReactNode {
    const { error, language } = this.state
    if (!error) return this.props.children

    const isZh = language === 'zh-CN'
    const summary = error.message?.trim() || (isZh ? '未知渲染错误' : 'Unknown render error')

    return (
      <div
        role="alert"
        aria-live="assertive"
        className="app-error-boundary"
        data-error-boundary="fallback"
        style={CONTAINER_STYLE}
      >
        <div className="app-error-boundary-card" style={CARD_STYLE}>
          <h2 style={TITLE_STYLE}>{isZh ? '界面渲染出现异常' : 'Something went wrong'}</h2>
          <p style={DESC_STYLE}>
            {isZh
              ? '当前视图发生了未捕获的渲染错误。你可以尝试恢复视图，或重新加载页面。'
              : 'An unexpected error occurred while rendering this view. You can try again or reload the window.'}
          </p>
          <pre data-error-boundary-message="true" style={SUMMARY_STYLE}>
            {summary}
          </pre>
          <div style={ACTIONS_STYLE}>
            <button
              type="button"
              data-error-boundary-action="reload"
              style={SECONDARY_BTN_STYLE}
              onClick={this.handleReload}
            >
              {isZh ? '重新加载' : 'Reload'}
            </button>
            <button
              type="button"
              data-error-boundary-action="reset"
              style={PRIMARY_BTN_STYLE}
              onClick={this.handleReset}
            >
              {isZh ? '重试' : 'Try again'}
            </button>
          </div>
        </div>
      </div>
    )
  }
}
