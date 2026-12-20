import { lazy, Suspense, type RefObject } from 'react'
import type { ChannelView } from '../../../../shared/channels'
import type { ChatGroupView } from '../../../../shared/chat-groups'
import { mergePreferences, presentationForView, type Preferences } from '../../../../shared/preferences'
import { employeeReady, type StoredSession } from '../../../../shared/types'
import type { ViewState } from '../../../../shared/view'
import { api } from '../../api'
import { emitAmbientFeedback } from '../../chat/ambientFeedback'
import { translate as uiText } from '../../i18n'
import type { HomeAction } from './useHomeNavigationHistory'

const GlobalCommandPalette = lazy(() =>
  import('../GlobalCommandPalette').then((m) => ({ default: m.GlobalCommandPalette })),
)
const ShortcutCheatsheetModal = lazy(() =>
  import('../ShortcutCheatsheetModal').then((m) => ({ default: m.ShortcutCheatsheetModal })),
)
const EmployeeProfile = lazy(() =>
  import('../EmployeeProfile').then((m) => ({ default: m.EmployeeProfile })),
)
const EmployeeInitialization = lazy(() =>
  import('../EmployeeInitialization').then((m) => ({ default: m.EmployeeInitialization })),
)
const CloneEmployeeForm = lazy(() =>
  import('../CloneEmployeeForm').then((m) => ({ default: m.CloneEmployeeForm })),
)
const SettingsPanel = lazy(() =>
  import('../SettingsPanel').then((m) => ({ default: m.SettingsPanel })),
)
const EmployeeForm = lazy(() =>
  import('../../office/OfficeForms').then((m) => ({ default: m.EmployeeForm })),
)

export function HomeOverlays({
  preferences,
  view,
  act,
  groups,
  channels,
  focusMode,
  spotlightOpen,
  spotlightClosing,
  shortcutsOpen,
  shortcutsClosing,
  canBack,
  canForward,
  returnLabel,
  initializing,
  cloning,
  panel,
  lastEmployee,
  discardForm,
  formExitRef,
  creationAttemptRef,
  onBack,
  onForward,
  onToggleFocusMode,
  onOpenShortcuts,
  onCloseShortcuts,
  onCloseSpotlight,
  onRefreshHosts,
  onSetDiscardForm,
  onCloseCreatePanel,
}: {
  preferences: Preferences
  view: ViewState
  act: HomeAction
  groups: ChatGroupView[]
  channels: ChannelView[]
  focusMode: boolean
  spotlightOpen: boolean
  spotlightClosing: boolean
  shortcutsOpen: boolean
  shortcutsClosing: boolean
  canBack: boolean
  canForward: boolean
  returnLabel: string
  initializing?: StoredSession
  cloning?: StoredSession
  panel: { kind: 'employee'; card?: StoredSession } | null
  lastEmployee?: StoredSession
  discardForm: boolean
  formExitRef: RefObject<{ dirty: boolean; saving: boolean; done: boolean }>
  creationAttemptRef: RefObject<{ panel: string; signature: string; id: string }>
  onBack: () => void
  onForward: () => void
  onToggleFocusMode: () => void
  onOpenShortcuts: () => void
  onCloseShortcuts: () => void
  onCloseSpotlight: () => void
  onRefreshHosts: () => void
  onSetDiscardForm: (discard: boolean) => void
  onCloseCreatePanel: () => void
}) {
  return (
    <>
      {spotlightOpen && (
        <Suspense fallback={null}>
          <GlobalCommandPalette
            open={spotlightOpen}
            closing={spotlightClosing}
            onClose={onCloseSpotlight}
            groups={groups}
            channels={channels}
            view={view}
            focusMode={focusMode}
            canBack={canBack}
            canForward={canForward}
            onBack={onBack}
            onForward={onForward}
            onToggleFocusMode={onToggleFocusMode}
            onOpenShortcuts={onOpenShortcuts}
            onRefreshHosts={onRefreshHosts}
            act={act}
          />
        </Suspense>
      )}
      {shortcutsOpen && (
        <Suspense fallback={null}>
          <ShortcutCheatsheetModal open={shortcutsOpen} closing={shortcutsClosing} onClose={onCloseShortcuts} />
        </Suspense>
      )}
      {initializing && (
        <Suspense fallback={null}>
          <EmployeeInitialization employee={initializing} onClose={() => void act('view.close')} />
        </Suspense>
      )}
      {view.kind === 'settings' && (
        <Suspense fallback={null}>
          <SettingsPanel
            backLabel={returnLabel}
            initialView={presentationForView(view)}
            value={mergePreferences(preferences)}
            view={view}
            act={act}
            onSave={(value) => act('settings.set', value, true)}
            onClose={() => void act('view.close')}
          />
        </Suspense>
      )}
      {cloning && (
        <div
          className="office-panel-wrap"
          onKeyDown={(e) => {
            if (
              e.key === 'Escape' &&
              !e.defaultPrevented &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault()
              e.stopPropagation()
              void act('view.close')
            }
          }}
        >
          <div className="panel-backdrop" onClick={() => void act('view.close')} />
          <section
            className="office-panel creation-panel employee-clone-panel"
            role="dialog"
            aria-modal="true"
            aria-label={uiText('Clone employee')}
          >
            <header className="panel-header">
              <div>
                <h2>{uiText('Clone employee')}</h2>
              </div>
              <button
                className="panel-close"
                onClick={() => void act('view.close')}
                aria-label={uiText('Close panel')}
              >
                ×
              </button>
            </header>
            <Suspense fallback={null}>
              <CloneEmployeeForm
                source={cloning}
                onCancel={() => void act('view.close')}
                onCreated={(created) => {
                  const targetView = employeeReady(created)
                    ? view.returnTo?.kind === 'messages' || !view.returnTo
                      ? { kind: 'messages' as const, employee: created.id }
                      : { kind: 'conversation' as const, employee: created.id }
                    : { kind: 'initialization' as const, employee: created.id }
                  emitAmbientFeedback({
                    source: 'conversation',
                    tone: 'success',
                    icon: 'git-branch',
                    label: uiText('Cloned {0}', [created.title]),
                    durationMs: 4200,
                  })
                  void act('view.open', targetView)
                }}
              />
            </Suspense>
          </section>
        </div>
      )}
      {panel?.card && (
        <div className="office-panel-wrap">
          <div className="panel-backdrop" />
          <section
            className="office-panel employee-profile-panel"
            role="dialog"
            aria-modal="true"
            aria-label={uiText('Employee details')}
          >
            <Suspense fallback={null}>
              <EmployeeProfile
                key={panel.card.id}
                employee={panel.card}
                onBack={() => void act('view.close')}
                backLabel={returnLabel}
                onWorkspace={() => void act('view.open', { kind: 'conversation', employee: panel.card!.id })}
              />
            </Suspense>
          </section>
        </div>
      )}
      {panel && !panel.card && (
        <div
          className="office-panel-wrap"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) {
              e.preventDefault()
              e.stopPropagation()
              onCloseCreatePanel()
            }
          }}
        >
          <div className="panel-backdrop" onClick={onCloseCreatePanel} />
          <section
            className="office-panel creation-panel"
            role="dialog"
            aria-modal="true"
            aria-label={uiText('Create employee')}
          >
            <header className="panel-header">
              <div>
                <h2>{uiText('Create employee')}</h2>
              </div>
              <button className="panel-close" onClick={onCloseCreatePanel} aria-label={uiText('Close panel')}>
                ×
              </button>
            </header>
            {discardForm && (
              <div className="creation-discard" role="alert">
                <p>{uiText('Discard unsaved form changes?')}</p>
                <button type="button" onClick={() => onSetDiscardForm(false)}>
                  {uiText('Keep editing')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    formExitRef.current.done = true
                    onSetDiscardForm(false)
                    onCloseCreatePanel()
                  }}
                >
                  {uiText('Discard changes')}
                </button>
              </div>
            )}
            <Suspense fallback={null}>
              <EmployeeForm
                inert={discardForm}
                onDirtyChange={(value) => {
                  formExitRef.current.dirty = value
                }}
                onSavingChange={(value) => {
                  formExitRef.current.saving = value
                }}
                onCancel={() => {
                  formExitRef.current.done = true
                  onCloseCreatePanel()
                }}
                template={lastEmployee}
                onSave={async (fields) => {
                  const patch = { ...fields, title: fields.title.trim() }
                  const signature = JSON.stringify(patch)
                  if (signature !== creationAttemptRef.current.signature) {
                    creationAttemptRef.current = {
                      ...creationAttemptRef.current,
                      signature,
                      id: crypto.randomUUID(),
                    }
                  }
                  const created = await api.call<StoredSession>('card.create', {
                    ...patch,
                    clientRequestId: creationAttemptRef.current.id,
                  })
                  if (created) {
                    formExitRef.current.done = true
                    await act(
                      'view.open',
                      employeeReady(created)
                        ? { kind: 'messages', employee: created.id }
                        : { kind: 'initialization', employee: created.id },
                    )
                  }
                  return !!created
                }}
              />
            </Suspense>
          </section>
        </div>
      )}
    </>
  )
}
