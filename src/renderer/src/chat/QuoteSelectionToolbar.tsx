import { useLayoutEffect, useState } from 'react'
import { Icon } from '../components/Icon'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { computeToolbarPlacement, readZoomMetrics, type SelectionState } from './quoteSelectionPlacement'
import { useSurfaceMotion } from './surfaceMotion'

export function QuoteSelectionToolbar({
  state,
  hasQuote,
  showAskBot,
  busyAction,
  onQuote,
  onAskBot,
}: {
  state: SelectionState
  hasQuote: boolean
  showAskBot: boolean
  busyAction: 'ask' | null
  onQuote: () => void
  onAskBot: () => void
}) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const root = useSurfaceMotion<HTMLDivElement>('menu')
  const { cssZoom: renderCssZoom, visualW: renderVisualW } = readZoomMetrics()
  const [coords, setCoords] = useState<{ left: number; top: number; above: boolean }>({
    left: state.x,
    top: state.y,
    above: state.above,
  })

  useLayoutEffect(() => {
    const el = root.current
    if (!el) {
      setCoords({ left: state.x, top: state.y, above: state.above })
      return
    }
    const { cssZoom, visualW, visualH } = readZoomMetrics()
    const rect = el.getBoundingClientRect()
    const maxAllowedVisualW = Math.max(80, visualW - 16)
    const rawVisualW = Math.max(rect.width, (el.offsetWidth || (isZh ? 304 : 352)) * cssZoom)
    const visualToolbarW = Math.min(maxAllowedVisualW, rawVisualW)
    const visualToolbarH = Math.max(rect.height, (el.offsetHeight || 40) * cssZoom)

    const placed = computeToolbarPlacement({
      visualCenterX: state.visualCenterX,
      visualRectTop: state.visualRectTop,
      visualRectBottom: state.visualRectBottom,
      visualSafeTop: state.visualSafeTop,
      visualSafeBottom: state.visualSafeBottom,
      visualToolbarW,
      visualToolbarH,
      cssZoom,
      visualW,
      visualH,
    })

    setCoords((prev) =>
      Math.abs(prev.left - placed.left) < 0.5 &&
      Math.abs(prev.top - placed.top) < 0.5 &&
      prev.above === placed.above
        ? prev
        : placed,
    )
  }, [
    root,
    state.visualCenterX,
    state.x,
    state.y,
    state.above,
    state.visualRectTop,
    state.visualRectBottom,
    state.visualSafeTop,
    state.visualSafeBottom,
    isZh,
  ])

  const inlineMaxWidth = renderCssZoom !== 1 ? Math.max(80, (renderVisualW - 16) / renderCssZoom) : undefined

  return (
    <div
      ref={root}
      className="message-quote-selection is-omni-capsule"
      data-placement={coords.above ? 'above' : 'below'}
      style={{
        left: coords.left,
        top: coords.top,
        zIndex: 450,
        ...(inlineMaxWidth !== undefined ? { maxWidth: inlineMaxWidth } : {}),
      }}
      role="toolbar"
      aria-label={uiText('Selected text actions')}
      onPointerDown={(event) => event.preventDefault()}
    >
      {hasQuote && (
        <button
          type="button"
          className="quote-capsule-btn is-quote"
          data-quote-action="quote"
          disabled={busyAction !== null}
          onClick={onQuote}
          aria-label={uiText('Quote selected text')}
        >
          <Icon name="quote" />
          <span>{uiText('Quote selection')}</span>
        </button>
      )}
      {showAskBot && (
        <button
          type="button"
          className="quote-capsule-btn is-ask-bot"
          data-quote-action="ask-bot"
          disabled={busyAction !== null}
          onClick={onAskBot}
          aria-label={isZh ? '交由 Bot 解读' : 'Ask Bot'}
          title={isZh ? '携带选中片段交由 Bot 深度解读' : 'Send selected excerpt to Bot'}
        >
          <Icon name={busyAction === 'ask' ? 'loading' : 'comment-discussion'} />
          <span>{isZh ? '问 Bot' : 'Ask Bot'}</span>
        </button>
      )}
    </div>
  )
}
