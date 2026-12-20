import { useEffect, useRef, type ReactNode } from 'react'
import { api } from '../api'
import { usePreferencesSlice } from '../state/appStore'
import { EmployeeTerminal } from './EmployeeTerminal'
import { FileWorkspace } from './FileWorkspace'

export const WORKBENCH_APPROVAL_DOCK_EVENT = 'aexus:workbench-approval-dock-changed'

export type EmployeeWorkbenchProps = {
  employee: string
  settingsRevision?: number
  explorerWidth?: number
  terminalHeight?: number
  explorerCollapsed?: boolean
  explorerTreeCollapsed?: boolean
  active?: boolean
  autoOpenTerminal?: boolean
  terminalReady?: boolean
  onAttachImage: (path: string) => void
  children: ReactNode
}

export function EmployeeWorkbench({
  employee,
  settingsRevision,
  explorerWidth: propExplorerWidth,
  terminalHeight: propTerminalHeight,
  explorerCollapsed: propExplorerCollapsed,
  explorerTreeCollapsed: propExplorerTreeCollapsed,
  active = true,
  autoOpenTerminal = true,
  terminalReady = true,
  onAttachImage,
  children,
}: EmployeeWorkbenchProps) {
  const dockRef = useRef<HTMLDivElement>(null)
  const preferences = usePreferencesSlice()
  const explorerWidth = propExplorerWidth ?? preferences.explorerWidth
  const terminalHeight = propTerminalHeight ?? preferences.terminalHeight
  const explorerCollapsed = propExplorerCollapsed ?? preferences.explorerCollapsed
  const explorerTreeCollapsed = propExplorerTreeCollapsed ?? preferences.explorerTreeCollapsed

  const layoutKey = `${explorerWidth ?? ''}:${terminalHeight ?? ''}:${explorerCollapsed ?? ''}:${explorerTreeCollapsed ?? ''}`
  const prevLayoutRef = useRef<{ key: string; rev: number }>({ key: layoutKey, rev: 0 })
  if (prevLayoutRef.current.key !== layoutKey) {
    prevLayoutRef.current = { key: layoutKey, rev: prevLayoutRef.current.rev + 1 }
  }
  const effectiveSettingsRevision = settingsRevision ?? prevLayoutRef.current.rev

  useEffect(() => {
    window.dispatchEvent(new CustomEvent(WORKBENCH_APPROVAL_DOCK_EVENT))
    return () => {
      window.dispatchEvent(new CustomEvent(WORKBENCH_APPROVAL_DOCK_EVENT))
    }
  }, [employee])

  return (
    <div
      className="employee-workbench"
      data-explorer-collapsed={explorerCollapsed ? 'true' : undefined}
      data-tree-collapsed={explorerTreeCollapsed ? 'true' : undefined}
    >
      <FileWorkspace
        active={active}
        revealAvailable={api.mode !== 'web'}
        settingsRevision={effectiveSettingsRevision}
        explorerWidth={explorerWidth}
        explorerCollapsed={explorerCollapsed}
        explorerTreeCollapsed={explorerTreeCollapsed}
        bottomPanel={
          <EmployeeTerminal
            active={active}
            settingsRevision={effectiveSettingsRevision}
            autoOpen={autoOpenTerminal}
            ready={terminalReady}
            terminalHeight={terminalHeight}
            key={'terminal-' + employee}
            employee={employee}
          />
        }
        onAttachImage={onAttachImage}
        key={'files-' + employee}
        employee={employee}
      >
        {children}
        <div
          ref={dockRef}
          className="agent-requests workbench-agent-requests"
          data-workbench-approval-dock={employee}
        />
      </FileWorkspace>
    </div>
  )
}
export default EmployeeWorkbench
