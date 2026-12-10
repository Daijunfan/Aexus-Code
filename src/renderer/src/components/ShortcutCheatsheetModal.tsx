import { useEffect, useMemo, useRef, useState } from 'react'
import { translate as uiText, useI18n } from '../i18n'
import { useDialogFocus } from '../office/useDialogFocus'
import { isClientMac, isImeComposing } from '../utils/clientPlatform'
import { Icon } from './Icon'

type ActiveHubPresentation = 'library' | 'messages' | 'news'

type ShortcutRow = {
  id: string
  label: string
  keys: string[]
  keywords?: string
}

type ShortcutGroup = {
  id: 'global' | 'triage' | 'messages' | 'library'
  title: string
  icon: string
  matchesViews: readonly ActiveHubPresentation[]
  rows: ShortcutRow[]
}

function detectPresentation(explicit?: ActiveHubPresentation): ActiveHubPresentation {
  if (explicit) return explicit
  if (typeof document !== 'undefined') {
    const raw = document.documentElement.dataset.presentation
    if (raw === 'library' || raw === 'messages' || raw === 'news') return raw
  }
  return 'messages'
}

export function ShortcutCheatsheetModal({
  open,
  closing = false,
  onClose,
  activeView,
}: {
  open: boolean
  closing?: boolean
  onClose: () => void
  activeView?: ActiveHubPresentation
}) {
  const { language } = useI18n()
  const isZh = language === 'zh-CN'
  const bi = (en: string, zh: string) => (isZh ? zh : en)
  const mod = isClientMac() ? '⌘' : 'Ctrl'

  const [query, setQuery] = useState('')
  const filterInputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useDialogFocus('.shortcuts-dialog', open && !closing, undefined, '[data-shortcuts-filter="true"]')

  useEffect(() => {
    if (open && !closing) {
      setQuery('')
    }
  }, [open, closing])

  useEffect(() => {
    if (!open || closing) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frame = requestAnimationFrame(() => filterInputRef.current?.focus({ preventScroll: true }))
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
      }
      if (
        event.key === '/' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        document.activeElement !== filterInputRef.current
      ) {
        event.preventDefault()
        filterInputRef.current?.focus({ preventScroll: true })
        filterInputRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('keydown', onKeyDown, true)
      const prev = previousFocusRef.current
      if (prev?.isConnected) prev.focus({ preventScroll: true })
    }
  }, [open, closing, onClose])

  const presentation = open ? detectPresentation(activeView) : 'messages'

  const orderedGroups = useMemo<ShortcutGroup[]>(() => {
    const baseGroups: ShortcutGroup[] = [
      {
        id: 'global',
        title: uiText('Global & Navigation'),
        icon: 'globe',
        matchesViews: [],
        rows: [
          { id: 'cmdk', label: uiText('Global search & commands'), keys: [mod, 'K'], keywords: 'spotlight omni search find jump' },
          { id: 'view-library', label: uiText('Switch to Library'), keys: [mod, '1'], keywords: 'library files workspace hosts storage' },
          { id: 'view-bots', label: uiText('Switch to Bots'), keys: [mod, '2'], keywords: 'chat messages groups' },
          { id: 'view-news', label: uiText('Switch to Channels'), keys: [mod, '3'], keywords: 'channels feeds news' },
          { id: 'nav-back', label: uiText('Navigate back'), keys: [mod, '['], keywords: 'history previous alt left' },
          { id: 'nav-fwd', label: uiText('Navigate forward'), keys: [mod, ']'], keywords: 'history next alt right' },
          { id: 'zen', label: uiText('Toggle focus mode'), keys: [mod, '⇧', '\\'], keywords: 'zen distraction free fullscreen' },
          { id: 'help', label: uiText('Keyboard shortcuts'), keys: [mod, '/'], keywords: 'help cheatsheet ?' },
        ],
      },
      {
        id: 'triage',
        title: bi('Channels', '频道操作'),
        icon: 'radio-tower',
        matchesViews: ['news'],
        rows: [
          { id: 'jk', label: bi('Next / previous channel card', '下一张 / 上一张频道卡片'), keys: ['J', 'K'], keywords: 'feed scroll post news' },
          { id: 'open-post', label: bi('Open or expand focused post', '打开详情或展开全文'), keys: ['Enter', 'O'], keywords: 'detail read more' },
          { id: 'peek-post', label: bi('Quick Peek focused post', '原位侧滑速览情报'), keys: ['Space'], keywords: 'drawer preview peek' },
          { id: 'save-post', label: bi('Bookmark channel article', '收藏 / 取消收藏频道文章'), keys: ['S'], keywords: 'star saved clips' },
          { id: 'ask-bot', label: bi('Ask Bot to analyze post', '交由 Bot 深度解读'), keys: ['B'], keywords: 'ai assistant quote analyze' },
        ],
      },
      {
        id: 'messages',
        title: uiText('Messaging'),
        icon: 'comment-discussion',
        matchesViews: ['messages'],
        rows: [
          { id: 'conv-find', label: uiText('Find in conversation'), keys: [mod, 'F'], keywords: 'search chat channel' },
          { id: 'msg-sidebar', label: uiText('Toggle sidebar'), keys: [mod, '\\'], keywords: 'collapse contacts list' },
          { id: 'dbl-reply', label: uiText('Quick reply to bubble'), keys: [uiText('Double-click')], keywords: 'quote reply message' },
          { id: 'edit-last', label: uiText('Edit last group message'), keys: ['↑'], keywords: 'arrow up revise' },
          { id: 'mention', label: uiText('Mention teammate'), keys: ['@'], keywords: 'bot agent group' },
          { id: 'slash', label: uiText('Slash commands'), keys: ['/'], keywords: 'skills prompt template' },
        ],
      },
      {
        id: 'library',
        title: uiText('Library'),
        icon: 'library',
        matchesViews: [],
        rows: [
          { id: 'quick-look', label: uiText('Quick Look selected file'), keys: ['Space'], keywords: 'preview pdf image asset' },
          { id: 'prov-peek', label: bi('Preview or open source link', '预览或跳转来源链接'), keys: [bi('Click', '单击'), `${mod}+Click`], keywords: 'aexus trace source backlink' },
          { id: 'lib-sidebar', label: uiText('Toggle sidebar'), keys: [mod, '\\'], keywords: 'collapse tree shelf' },
          { id: 'zoom', label: uiText('Zoom in / out / reset'), keys: [mod, '+ / - / 0'], keywords: 'scale font size' },
          { id: 'esc', label: uiText('Close panel or dialog'), keys: ['Esc'], keywords: 'dismiss cancel modal' },
        ],
      },
    ]

    if (presentation === 'library') {
      return [baseGroups[3], baseGroups[0], baseGroups[2], baseGroups[1]]
    }
    if (presentation === 'news') {
      return [baseGroups[1], baseGroups[0], baseGroups[2], baseGroups[3]]
    }
    return [baseGroups[2], baseGroups[0], baseGroups[1], baseGroups[3]]
  }, [isZh, mod, presentation])

  const normalizedQuery = query.trim().toLowerCase()

  const filteredGroups = useMemo(() => {
    if (!normalizedQuery) return orderedGroups
    const tokens = normalizedQuery.split(/\s+/).filter(Boolean)
    return orderedGroups
      .map((group) => {
        const groupTitleHay = group.title.toLowerCase()
        const rows = group.rows.filter((row) => {
          const hay = `${groupTitleHay} ${row.label} ${row.keys.join(' ')} ${row.keywords ?? ''}`.toLowerCase()
          return tokens.every((token) => hay.includes(token))
        })
        return { ...group, rows }
      })
      .filter((group) => group.rows.length > 0)
  }, [normalizedQuery, orderedGroups])

  if (!open) return null

  const activeViewLabelEn =
    presentation === 'library' ? 'Library' : presentation === 'news' ? 'Channels' : 'Bots'
  const activeViewLabelZh =
    presentation === 'library' ? uiText('Library') : presentation === 'news' ? uiText('Channels') : uiText('Bots')

  return (
    <div
      className="spotlight-backdrop"
      data-phase={closing ? 'exit' : undefined}
      onMouseDown={(event) => {
        if (!closing && event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="shortcuts-dialog"
        data-phase={closing ? 'exit' : undefined}
        data-active-presentation={presentation}
        role="dialog"
        aria-modal={closing ? undefined : true}
        aria-label={uiText('Keyboard shortcuts')}
        style={{ width: 'min(740px, calc(100vw - 32px))', height: 'auto', maxHeight: 'min(640px, 100%)' }}
      >
        <header className="shortcuts-header" style={{ flexWrap: 'wrap', gap: 10 }}>
          <span className="shortcuts-title">
            <span className="spotlight-icon-badge" aria-hidden="true">
              <Icon name="zap" />
            </span>
            <span>
              <h2>{uiText('Keyboard shortcuts')}</h2>
              <small>{uiText('Navigate Aexus Bot at the speed of thought')}</small>
            </span>
          </span>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto' }}>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                height: 30,
                padding: '0 9px',
                borderRadius: 8,
                border: '1px solid color-mix(in srgb, var(--fg) 12%, var(--border-soft))',
                background: 'color-mix(in srgb, var(--bg-alt) 72%, transparent)',
                color: 'var(--fg-dim)',
                fontSize: 12.5,
              }}
            >
              <Icon name="search" />
              <input
                ref={filterInputRef}
                data-shortcuts-filter="true"
                type="text"
                value={query}
                aria-label={bi('Filter keyboard shortcuts', '筛选快捷键')}
                placeholder={bi('Filter shortcuts…', '筛选快捷键…')}
                onChange={(event) => setQuery(event.target.value)}
                style={{
                  width: 156,
                  border: 0,
                  outline: 'none',
                  background: 'transparent',
                  color: 'var(--fg)',
                  fontSize: 12.5,
                  fontFamily: 'inherit',
                }}
              />
              {query.length > 0 && (
                <button
                  type="button"
                  aria-label={bi('Clear filter', '清空筛选')}
                  onClick={() => {
                    setQuery('')
                    filterInputRef.current?.focus({ preventScroll: true })
                  }}
                  style={{
                    display: 'grid',
                    placeItems: 'center',
                    width: 18,
                    height: 18,
                    padding: 0,
                    border: 0,
                    borderRadius: '50%',
                    background: 'transparent',
                    color: 'var(--fg-dim)',
                    cursor: 'pointer',
                  }}
                >
                  <Icon name="close" />
                </button>
              )}
            </label>

            <button
              type="button"
              className="shortcuts-close"
              aria-label={uiText('Close panel')}
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          </div>
        </header>

        <div className="shortcuts-grid" style={{ gap: 10, padding: '12px 16px 14px' }}>
          {filteredGroups.length === 0 ? (
            <div
              data-shortcuts-empty="true"
              style={{
                gridColumn: '1 / -1',
                padding: '28px 16px',
                textAlign: 'center',
                color: 'var(--fg-dim)',
                fontSize: 13,
              }}
            >
              {bi('No matching shortcuts found.', '未找到匹配的快捷键。')}
            </div>
          ) : (
            filteredGroups.map((group) => {
              const isContextual = group.matchesViews.includes(presentation)
              return (
                <section
                  key={group.id}
                  className="shortcuts-section"
                  data-shortcut-group={group.id}
                  data-contextual-active={isContextual ? 'true' : undefined}
                  style={{
                    padding: '10px 12px',
                    ...(isContextual
                      ? {
                          borderColor: 'color-mix(in srgb, var(--accent) 32%, var(--border-soft))',
                        }
                      : {}),
                  }}
                >
                  <h3 style={{ justifyContent: 'space-between', marginBottom: 7, gap: 8 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      <Icon name={group.icon} />
                      {group.title}
                    </span>
                    {isContextual && (
                      <span
                        data-active-view-badge={activeViewLabelEn}
                        style={{
                          padding: '1px 7px',
                          borderRadius: 999,
                          fontSize: 10,
                          fontWeight: 620,
                          letterSpacing: '0.02em',
                          textTransform: 'none',
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                          background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                          color: 'var(--accent)',
                        }}
                      >
                        {bi(`${activeViewLabelEn} · Active`, `${activeViewLabelZh} · 当前视图`)}
                      </span>
                    )}
                  </h3>
                  <dl style={{ gap: 2 }}>
                    {group.rows.map((row) => (
                      <div key={row.id} className="shortcuts-row" style={{ padding: '2.5px 6px' }}>
                        <dt>{row.label}</dt>
                        <dd>
                          {row.keys.map((key) => (
                            <kbd key={key}>{key}</kbd>
                          ))}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              )
            })
          )}
        </div>

        <footer className="shortcuts-footer" aria-hidden="true">
          <span>
            <kbd>?</kbd>
            <kbd>{mod}/</kbd>
            {uiText('Toggle anytime')}
          </span>
          <span>
            <kbd>/</kbd>
            {bi('Filter', '筛选')}
            <kbd style={{ marginLeft: 8 }}>Esc</kbd>
            {uiText('Close')}
          </span>
        </footer>
      </section>
    </div>
  )
}
