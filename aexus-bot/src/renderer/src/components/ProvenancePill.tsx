import '../styles/hub-bridge.css'
import { useEffect, useMemo, useRef, type KeyboardEvent, type MouseEvent } from 'react'
import { ArrowUpRight, Library, MessageSquare, Radio } from 'lucide-react'
import {
  hubEntityDomain,
  hubEntitySummaryLabel,
  parseHubEntityUri,
  type HubEntityRef,
} from '../../../shared/hub-entity'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import {
  openHubEntity,
  openHubSplit,
  prefetchHubEntityPreview,
  type OpenHubEntityOptions,
} from '../navigation/hubRouter'
import { clientModSymbol, isPrimaryModEvent } from '../utils/clientPlatform'

export type ProvenancePillProps = {
  entity?: HubEntityRef
  uri?: string
  label?: string
  origin?: OpenHubEntityOptions['origin']
  defaultMode?: 'peek' | 'jump'
  compact?: boolean
  className?: string
}

function renderDomainIcon(ref: HubEntityRef) {
  if (ref.kind === 'chat') {
    if (ref.channelId || ref.conversation.startsWith('channel:')) return <Radio size={12} strokeWidth={1.9} />
    return <MessageSquare size={12} strokeWidth={1.9} />
  }
  return <Library size={12} strokeWidth={1.9} />
}

export function ProvenancePill({
  entity,
  uri,
  label,
  origin,
  defaultMode = 'peek',
  compact = false,
  className = '',
}: ProvenancePillProps) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const resolvedRef = useMemo<HubEntityRef | null>(() => {
    if (entity) return entity
    if (uri) return parseHubEntityUri(uri)
    return null
  }, [entity, uri])

  useEffect(
    () => () => {
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = null
      }
    },
    [resolvedRef],
  )

  if (!resolvedRef) return null

  const domain = hubEntityDomain(resolvedRef)
  const displayLabel = label?.trim() || hubEntitySummaryLabel(resolvedRef, isZh)
  const viewName =
    domain === 'bots'
      ? uiText('Bots')
      : domain === 'news'
        ? uiText('Channels')
        : uiText('Library')
  const modSym = clientModSymbol()
  const tooltip =
    defaultMode === 'peek'
      ? isZh
        ? `单击右侧共读分屏 · Shift/${modSym}单击在 ${viewName} 中打开完整视图`
        : `Click for Co-Read Split · Shift/${modSym}Click to open full view in ${viewName}`
      : isZh
        ? `在 ${viewName} 中打开：${displayLabel}`
        : `Open in ${viewName}: ${displayLabel}`

  const schedulePrefetch = () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null
      prefetchHubEntityPreview(resolvedRef)
    }, 120)
  }

  const cancelPrefetch = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
  }

  const triggerOpen = (jumpFull: boolean) => {
    cancelPrefetch()
    if (jumpFull || defaultMode === 'jump') {
      void openHubEntity(resolvedRef, { mode: 'jump', origin })
    } else {
      prefetchHubEntityPreview(resolvedRef)
      openHubSplit(resolvedRef, { origin })
    }
  }

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    triggerOpen(event.shiftKey || isPrimaryModEvent(event))
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.defaultPrevented) return
    if ((event.key === 'Enter' || event.key === ' ') && (event.shiftKey || isPrimaryModEvent(event))) {
      event.preventDefault()
      event.stopPropagation()
      triggerOpen(true)
    }
  }

  return (
    <button
      type="button"
      className={`hub-provenance-pill aexus-provenance-link${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      data-source-view={domain}
      data-hub-provenance="true"
      title={tooltip}
      aria-label={displayLabel}
      onPointerEnter={schedulePrefetch}
      onPointerLeave={cancelPrefetch}
      onFocus={schedulePrefetch}
      onBlur={cancelPrefetch}
      onKeyDown={handleKeyDown}
      onClick={handleClick}
    >
      <span className="hub-provenance-pill-icon" aria-hidden="true">
        {renderDomainIcon(resolvedRef)}
      </span>
      <span className="hub-provenance-pill-label">{displayLabel}</span>
      <span className="hub-provenance-pill-arrow" aria-hidden="true">
        <ArrowUpRight size={11} strokeWidth={2} />
      </span>
    </button>
  )
}

export default ProvenancePill
