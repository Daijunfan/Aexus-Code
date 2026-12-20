import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react'
import { api } from '../../api'
import { translate as uiText } from '../../i18n'
import { logoutWeb } from '../../web/transport'
import { useHostRuntime } from '../../runtime/hostContext'
import { BackButton } from '../BackButton'
import { Icon } from '../Icon'
import type { SettingsSectionId } from '../SettingsGeneralSections'

export type SettingsTabMode = 'appearance' | 'schedules' | 'library'

export function useSettingsScrollSpy({
  mode,
  bodyRef,
  employeeSectionRef,
  enginesSectionRef,
  hostsSectionRef,
  licenseSectionRef,
  setActiveSection,
  setEnginesVisited,
  setHostsVisited,
}: {
  mode: SettingsTabMode
  bodyRef: RefObject<HTMLDivElement | null>
  employeeSectionRef: RefObject<HTMLDetailsElement | null>
  enginesSectionRef: RefObject<HTMLDetailsElement | null>
  hostsSectionRef: RefObject<HTMLDetailsElement | null>
  licenseSectionRef: RefObject<HTMLDetailsElement | null>
  setActiveSection: (section: SettingsSectionId) => void
  setEnginesVisited: (visited: boolean) => void
  setHostsVisited: (visited: boolean) => void
}) {
  const scrollSpyLockUntilRef = useRef(0)
  const lastJumpedSectionRef = useRef<SettingsSectionId | null>(null)

  useEffect(() => {
    if (mode !== 'appearance') return
    const container = bodyRef.current
    if (!container) return
    const sectionMap: Array<[string, SettingsSectionId]> = [
      ['#settings-view-panel', 'appearance'],
      ['#settings-shared', 'shared'],
      ['#settings-employee', 'employee'],
      ['#settings-engines', 'engines'],
      ['#settings-hosts', 'hosts'],
      ['#settings-license', 'license'],
    ]
    const onScroll = () => {
      if (performance.now() < scrollSpyLockUntilRef.current) return
      const top = container.scrollTop
      if (top < 24) {
        lastJumpedSectionRef.current = null
        setActiveSection('appearance')
        return
      }
      const atBottom = top + container.clientHeight >= container.scrollHeight - 12
      if (atBottom) {
        if (lastJumpedSectionRef.current === 'hosts' || lastJumpedSectionRef.current === 'license') {
          setActiveSection(lastJumpedSectionRef.current)
          return
        }
        if (licenseSectionRef.current?.open) {
          setActiveSection('license')
          return
        }
        if (hostsSectionRef.current?.open) {
          setActiveSection('hosts')
          return
        }
      } else {
        lastJumpedSectionRef.current = null
      }
      const containerTop = container.getBoundingClientRect().top
      const threshold = Math.min(180, Math.max(112, Math.round(container.clientHeight * 0.25)))
      let current: SettingsSectionId = 'appearance'
      for (const [sel, id] of sectionMap) {
        const el = container.querySelector<HTMLElement>(sel)
        if (!el) continue
        if (el.getBoundingClientRect().top - containerTop <= threshold) {
          current = id
        }
      }
      setActiveSection(current)
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => container.removeEventListener('scroll', onScroll)
  }, [mode, bodyRef, hostsSectionRef, licenseSectionRef, setActiveSection])

  return (sectionId: SettingsSectionId) => {
    scrollSpyLockUntilRef.current = performance.now() + 900
    lastJumpedSectionRef.current = sectionId
    setActiveSection(sectionId)
    if (sectionId === 'employee' && employeeSectionRef.current) employeeSectionRef.current.open = true
    if (sectionId === 'engines') {
      setEnginesVisited(true)
      if (enginesSectionRef.current) enginesSectionRef.current.open = true
    }
    if (sectionId === 'hosts') {
      setHostsVisited(true)
      if (hostsSectionRef.current) hostsSectionRef.current.open = true
    }
    if (sectionId === 'license' && licenseSectionRef.current) licenseSectionRef.current.open = true

    const selectorById: Record<SettingsSectionId, string> = {
      appearance: '#settings-view-panel',
      shared: '#settings-shared',
      employee: '#settings-employee',
      engines: '#settings-engines',
      hosts: '#settings-hosts',
      license: '#settings-license',
    }
    requestAnimationFrame(() => {
      if (sectionId === 'appearance') {
        bodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
        return
      }
      bodyRef.current?.querySelector(selectorById[sectionId])?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    })
  }
}

export function SettingsPanelHeader({
  language,
  mode,
  backLabel,
  employeeSaving,
  employeePending,
  autoStatus,
  autoError,
  tabsRef,
  onClose,
  onOpenGeneralSettings,
  onOpenSchedulesTab,
  onOpenLibraryTab,
  onRetryAutosave,
}: {
  language: string
  mode: SettingsTabMode
  backLabel: string
  employeeSaving: boolean
  employeePending: boolean
  autoStatus: string
  autoError: string
  tabsRef: RefObject<HTMLDivElement | null>
  onClose: () => void
  onOpenGeneralSettings: () => void
  onOpenSchedulesTab: () => void
  onOpenLibraryTab: () => void
  onRetryAutosave: () => void
}) {
  const host = useHostRuntime()
  const totalTabs = 3
  const moveTab = (event: KeyboardEvent, index: number) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? totalTabs - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + totalTabs) % totalTabs
    if (next === 0) onOpenGeneralSettings()
    else if (next === 1) onOpenSchedulesTab()
    else onOpenLibraryTab()
    tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus()
  }

  return (
    <>
      <header className="panel-header settings-back-header">
        <div className="settings-header-left">
          <BackButton
            label={backLabel}
            ariaLabel={uiText('Close settings')}
            disabled={employeeSaving}
            onClick={onClose}
          />
          <button
            id="settings-header-title"
            type="button"
            className={`settings-header-title${mode !== 'appearance' ? ' is-returnable' : ''}`}
            aria-current={mode === 'appearance' ? 'page' : undefined}
            title={mode !== 'appearance' ? uiText('Settings') : undefined}
            onClick={() => {
              if (mode !== 'appearance') onOpenGeneralSettings()
            }}
          >
            <span className="settings-header-emblem" aria-hidden="true">
              <Icon name="gear" />
            </span>
            <h2>{uiText('Settings')}</h2>
          </button>
        </div>

        <div
          ref={tabsRef}
          className="settings-view-tabs"
          role="tablist"
          aria-label={uiText('Settings')}
          style={{ gridTemplateColumns: 'repeat(3, minmax(96px, auto))' }}
        >
          <button
            id="settings-tab-general"
            data-settings-tab="general"
            type="button"
            role="tab"
            aria-controls="settings-general-panel"
            aria-selected={mode === 'appearance'}
            tabIndex={mode === 'appearance' ? 0 : -1}
            onClick={onOpenGeneralSettings}
            onKeyDown={(event) => moveTab(event, 0)}
          >
            <Icon name="sliders" />
            <span>{language === 'zh-CN' ? '常规' : 'General'}</span>
          </button>
          <button
            id="settings-tab-schedules"
            data-settings-tab="schedules"
            type="button"
            role="tab"
            aria-controls="settings-schedules-panel"
            aria-selected={mode === 'schedules'}
            tabIndex={mode === 'schedules' ? 0 : -1}
            onClick={onOpenSchedulesTab}
            onKeyDown={(event) => moveTab(event, 1)}
          >
            <Icon name="clock" />
            <span>{uiText('Schedules')}</span>
          </button>
          <button
            id="settings-tab-library"
            data-settings-tab="library"
            type="button"
            role="tab"
            aria-controls="settings-library-panel"
            aria-selected={mode === 'library'}
            tabIndex={mode === 'library' ? 0 : -1}
            onClick={onOpenLibraryTab}
            onKeyDown={(event) => moveTab(event, 2)}
          >
            <Icon name="library" />
            <span>{uiText('Library')}</span>
          </button>
        </div>

        <div className="settings-header-right">
          {mode === 'appearance' ? (
            <span
              className="settings-save-status"
              role="status"
              data-state={
                ['saving', 'error'].includes(autoStatus)
                  ? autoStatus
                  : employeePending
                    ? 'pending'
                    : autoStatus
              }
            >
              <Icon
                name={
                  autoStatus === 'saving'
                    ? 'sync'
                    : autoStatus === 'error'
                      ? 'warning'
                      : employeePending
                        ? 'circle-filled'
                        : autoStatus === 'saved'
                          ? 'check'
                          : 'cloud-upload'
                }
              />
              <span>
                {uiText(
                  autoStatus === 'saving'
                    ? 'Saving…'
                    : autoStatus === 'error'
                      ? 'Save failed'
                      : employeePending
                        ? 'Employee defaults not applied'
                        : autoStatus === 'saved'
                          ? 'Auto-saved'
                          : 'Auto-save on',
                )}
              </span>
            </span>
          ) : null}
          {api.mode === 'web' && host.mode !== 'embedded' && (
            <button
              type="button"
              className="settings-reset"
              onClick={() => void logoutWeb().catch(() => {})}
            >
              <Icon name="sign-out" />
              <span>{uiText('Sign out')}</span>
            </button>
          )}
        </div>
      </header>

      {autoError && (
        <div className="settings-autosave-error" role="alert">
          <Icon name="warning" />
          <span>{uiText(autoError)}</span>
          <button type="button" onClick={onRetryAutosave}>
            {uiText('Retry save')}
          </button>
        </div>
      )}
    </>
  )
}
