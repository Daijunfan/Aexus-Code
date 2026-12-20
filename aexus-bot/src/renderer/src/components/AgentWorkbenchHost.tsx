import { lazy, memo, Suspense, type ReactNode } from 'react'
import type { Session, Store, StoredSession } from '../../../shared/types'
import type { ViewState } from '../../../shared/view'
import { api } from '../api'
import { AgentLivePeekDrawer } from '../chat/AgentLivePeekDrawer'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { BackButton } from './BackButton'
import { EngineMark } from './EngineMark'
import { Icon } from './Icon'
import { MessageProfile } from './MessageView'
import { SessionTitle } from './SessionTitle'
import { EmployeeHostBadge } from './StorageHostBadge'
import { useCloudHosts } from './useCloudHosts'

const EmployeeProfile = lazy(() => import('./EmployeeProfile').then((m) => ({ default: m.EmployeeProfile })))
const EngineTools = lazy(() => import('./EngineTools').then((m) => ({ default: m.EngineTools })))
const ClearPrivateHistoryDialog = lazy(() =>
  import('./PrivateConversationFiles').then((m) => ({ default: m.ClearPrivateHistoryDialog })),
)
const EmployeeDeleteDialog = lazy(() =>
  import('./EmployeeDeleteDialog').then((m) => ({ default: m.EmployeeDeleteDialog })),
)

export type AgentWorkbenchToolbarProps = {
  employee: StoredSession
  active: Session
  liveActive?: Session
  view: ViewState
  onClose: () => void
  onEditEmployee: () => void
  onOpenTools: () => void
  onClone: () => void
  onMigrate?: () => void
  onDelete: () => void
}

/** Standalone / embedded Agent Workbench header toolbar extracted from PrivateConversation. */
export const AgentWorkbenchToolbar = memo(function AgentWorkbenchToolbar({
  employee,
  active,
  liveActive,
  view,
  onClose,
  onEditEmployee,
  onOpenTools,
  onClone,
  onMigrate,
  onDelete,
}: AgentWorkbenchToolbarProps) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const { hostById } = useCloudHosts(Boolean(employee.hostId))
  const cloneBusy = active.busy || !!active.approvals?.length || !!active.pendingMessages?.length
  return (
    <header className="toolbar employee-details-toolbar">
      <BackButton
        className="back"
        label={
          view.returnTo?.kind === 'library'
            ? 'Back to Library'
            : view.returnTo?.kind === 'news'
              ? 'Back to Channels'
              : 'Back to conversation'
        }
        ariaLabel="Close conversation"
        onClick={onClose}
      />
      <span className="session-heading">
        <EngineMark engine={active.engine} size={20} />
        <SessionTitle title={employee.title ?? active.title} />
        <EmployeeHostBadge
          employee={employee}
          hosts={hostById}
          size="sm"
          showMode
          className="execution-badge"
        />
      </span>
      <button
        className="employee-details"
        aria-label={uiText('Employee details')}
        title={uiText('Employee details')}
        onClick={onEditEmployee}
      >
        <Icon name="account" />
        <span className="toolbar-action-label">{uiText('Employee details')}</span>
      </button>
      <button
        className="engine-tools-open"
        aria-label={uiText('Tools and usage')}
        title={uiText('Tools and usage')}
        disabled={!liveActive}
        onClick={onOpenTools}
      >
        <Icon name="tools" />
        <span className="toolbar-action-label">{uiText('Tools and usage')}</span>
      </button>
      <span className="session-state">
        <i
          className={
            active.busy ? 'working' : employee.kind === 'cloud-native-worker' && active.error ? 'disconnected' : ''
          }
        />
        {active.busy
          ? uiText('Working')
          : employee.kind === 'cloud-native-worker' && active.error
            ? uiText('Connection or execution failed')
            : uiText('Resting')}
      </span>
      <details className="employee-more">
        <summary aria-label={uiText('More employee actions')} title={uiText('More employee actions')}>
          <Icon name="ellipsis" />
        </summary>
        <div>
          {onMigrate && (
            <button
              className="employee-migrate"
              disabled={cloneBusy}
              title={
                cloneBusy
                  ? uiText('Wait for the active turn to finish before migrating.')
                  : uiText('Migrate host / storage…')
              }
              onClick={onMigrate}
            >
              <Icon name="arrow-swap" />
              {uiText('Migrate host / storage…')}
            </button>
          )}
          <button
            className="employee-clone"
            disabled={cloneBusy}
            title={
              cloneBusy
                ? uiText('Wait for the current turn and pending approvals to finish before cloning')
                : uiText('Clone employee')
            }
            onClick={onClone}
          >
            <Icon name="git-branch" />
            {uiText('Clone employee')}
          </button>
          <button
            className="close-session"
            onClick={onDelete}
            title={uiText('Delete employee and conversation')}
          >
            {isZh ? '删除员工…' : 'Delete employee…'}
          </button>
        </div>
      </details>
    </header>
  )
})

export type AgentWorkbenchHostProps = {
  employee: StoredSession
  active: Session
  liveActive?: Session
  /** @deprecated Consumes appStore selectors directly */
  store?: Store
  view: ViewState
  editingEmployee: boolean
  deletingEmployee: string | null
  surfaceVisible: boolean
  messageMode: boolean
  livePeekOpen: boolean
  messageProfile: boolean
  clearingPrivate: StoredSession | null
  onCloseEditingEmployee: () => void
  onCancelDelete: () => void
  onConfirmDelete: (deleteWorkspace: boolean) => Promise<void>
  onToolsSection: (section: string | null) => void
  onOpenWorkspace: (edit?: boolean) => void
  onCloseLivePeek: () => void
  onCloseMessageProfile: () => void
  onCloseClearingPrivate: () => void
  children: ReactNode
}

/**
 * Hosts Agent Workbench sub-views (EngineTools, EmployeeProfile inspector) and modal/drawer overlays
 * cleanly outside the main PrivateConversation chat body.
 */
export const AgentWorkbenchHost = memo(function AgentWorkbenchHost({
  employee,
  active,
  liveActive,
  store,
  view,
  editingEmployee,
  deletingEmployee,
  onCloseEditingEmployee,
  onCancelDelete,
  onConfirmDelete,
  onToolsSection,
  children,
}: Pick<
  AgentWorkbenchHostProps,
  | 'employee'
  | 'active'
  | 'liveActive'
  | 'store'
  | 'view'
  | 'editingEmployee'
  | 'deletingEmployee'
  | 'onCloseEditingEmployee'
  | 'onCancelDelete'
  | 'onConfirmDelete'
  | 'onToolsSection'
  | 'children'
>) {
  return (
    <>
      {deletingEmployee === employee.id && (
        <Suspense fallback={null}>
          <EmployeeDeleteDialog employee={employee} onCancel={onCancelDelete} onRemove={onConfirmDelete} />
        </Suspense>
      )}
      {view.tools && liveActive ? (
        <Suspense fallback={null}>
          <EngineTools
            id={active.id}
            section={view.tools}
            onSection={(section) => onToolsSection(section)}
            onClose={() => onToolsSection(null)}
          />
        </Suspense>
      ) : editingEmployee ? (
        <div className="employee-inspector">
          <Suspense fallback={null}>
            <EmployeeProfile
              key={employee.id}
              employee={employee}
              store={store}
              onBack={onCloseEditingEmployee}
              onWorkspace={onCloseEditingEmployee}
            />
          </Suspense>
        </div>
      ) : (
        children
      )}
    </>
  )
})

export const AgentWorkbenchOverlays = memo(function AgentWorkbenchOverlays({
  employee,
  liveActive,
  store,
  surfaceVisible,
  messageMode,
  livePeekOpen,
  messageProfile,
  clearingPrivate,
  onOpenWorkspace,
  onCloseLivePeek,
  onCloseMessageProfile,
  onCloseClearingPrivate,
}: Pick<
  AgentWorkbenchHostProps,
  | 'employee'
  | 'liveActive'
  | 'store'
  | 'surfaceVisible'
  | 'messageMode'
  | 'livePeekOpen'
  | 'messageProfile'
  | 'clearingPrivate'
  | 'onOpenWorkspace'
  | 'onCloseLivePeek'
  | 'onCloseMessageProfile'
  | 'onCloseClearingPrivate'
>) {
  return (
    <>
      {surfaceVisible && messageMode && livePeekOpen && (
        <AgentLivePeekDrawer
          employeeId={employee.id}
          employees={store?.sessions}
          sessions={liveActive ? [liveActive] : []}
          onOpenWorkbench={() => onOpenWorkspace()}
          onClose={onCloseLivePeek}
        />
      )}
      {surfaceVisible && messageMode && messageProfile && (
        <MessageProfile
          employee={employee}
          store={store}
          onClose={onCloseMessageProfile}
          onWorkspace={() => onOpenWorkspace()}
          onEdit={() => onOpenWorkspace(true)}
        />
      )}
      {clearingPrivate && (
        <Suspense fallback={null}>
          <ClearPrivateHistoryDialog
            employeeId={clearingPrivate.id}
            employeeTitle={clearingPrivate.title}
            workspacePath={clearingPrivate.cwd}
            onClose={onCloseClearingPrivate}
          />
        </Suspense>
      )}
    </>
  )
})

export { api as _workbenchApiRef }
