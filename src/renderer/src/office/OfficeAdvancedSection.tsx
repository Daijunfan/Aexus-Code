import { useState } from 'react'
import { rolePolicy } from '../../../shared/roles'
import { canBindNativeSession, type Engine, type StoredSession } from '../../../shared/types'
import { api } from '../api'
import { AppSelect } from '../components/AppSelect'
import { Icon } from '../components/Icon'
import { translate as uiText } from '../i18n'
import type { EmployeeFields } from './OfficeEmployeeCreateFields'

export function OfficeAdvancedSection({
  employee,
  fields,
  engineCheck,
  engineWorkspaceError,
  onPatch,
  onBound,
  onReportError,
  onClearError,
}: {
  employee?: StoredSession
  fields: EmployeeFields
  engineCheck: { state: 'idle' | 'checking' | 'ready' | 'error'; message: string }
  engineWorkspaceError: (engine: Engine) => string
  onPatch: (next: Partial<EmployeeFields>) => void
  onBound?: (card: StoredSession) => Promise<void> | void
  onReportError: (cause: unknown) => void
  onClearError: () => void
}) {
  const [nativeSessions, setNativeSessions] = useState<{ id: string; cwd: string; preview: string }[]>([])
  const [nativeId, setNativeId] = useState('')
  const [nativeBusy, setNativeBusy] = useState(false)

  return (
    <details className="employee-advanced-settings" open={employee ? true : undefined}>
      <summary>
        <Icon name="settings-gear" />
        {uiText('Permissions and native session')}
        <Icon name="chevron-down" />
      </summary>
      {employee && (
        <div className="profile-fixed-role" aria-label={uiText('Employee role')}>
          <Icon name="lock" />
          <span>
            <small>{uiText('Role')}</small>
            <strong>{uiText(rolePolicy(employee.managementRole).label)}</strong>
          </span>
          <small>{uiText('Read-only in employee details')}</small>
        </div>
      )}
      {!employee && engineWorkspaceError(fields.engine) && (
        <p className="employee-form-error" role="alert">
          {engineWorkspaceError(fields.engine)}
        </p>
      )}
      {!employee && (
        <label>
          {uiText('Execution permissions')}
          <AppSelect
            name="permissionMode"
            value={fields.permissionMode ?? 'bypassPermissions'}
            onChange={(e) => onPatch({ permissionMode: e.target.value as StoredSession['permissionMode'] })}
          >
            <option value="default">
              {uiText(
                fields.engine === 'deepseek' ? 'Read only · Inspect without file changes' : 'Ask · Approve when needed',
              )}
            </option>
            <option value="acceptEdits">{uiText('Workspace write · Workspace edits')}</option>
            <option value="bypassPermissions">{uiText('Full access · Trust the host account')}</option>
          </AppSelect>
        </label>
      )}
      {fields.kind === 'cloud-native-worker' && (
        <p className={`native-engine-check ${engineCheck.state}`} role="status">
          {engineCheck.message}
        </p>
      )}
      {employee?.kind === 'cloud-native-worker' && (
        <section className="native-session-bind">
          <strong>{uiText('Remote native session')}</strong>
          {(employee.threadId || employee.claudeSessionId) && (
            <p>
              {uiText('Linked')} {employee.engine === 'codex' ? 'Codex' : 'Claude Agent'} {uiText('Conversations')}{' '}
              <code>{employee.threadId ?? employee.claudeSessionId}</code>
              {employee.nativeOwnership === 'external' ? uiText(' · 外部会话，移除员工不会删除远端原件') : ''}
            </p>
          )}
          {canBindNativeSession(employee) && (
            <>
              <p>
                {uiText(
                  'Start a new conversation, or bind an existing session on this cloud host in the same working directory.',
                )}
              </p>
              <button
                type="button"
                className="btn"
                disabled={nativeBusy || fields.engine !== employee.engine || !employee.hostId}
                onClick={async () => {
                  setNativeBusy(true)
                  try {
                    const result = await api.call<{ sessions: { id: string; cwd: string; preview: string }[] }>(
                      'engine.remote-sessions',
                      { hostId: employee.hostId, directory: employee.cwd, engine: employee.engine },
                    )
                    setNativeSessions(
                      result.sessions.filter(
                        (value) =>
                          value.cwd === employee.cwd && value.id !== (employee.threadId ?? employee.claudeSessionId),
                      ),
                    )
                    onClearError()
                  } catch (cause) {
                    onReportError(cause)
                  } finally {
                    setNativeBusy(false)
                  }
                }}
              >
                {nativeBusy ? uiText('Reading sessions…') : uiText('Read existing sessions')}
              </button>
              {!!nativeSessions.length && (
                <>
                  <AppSelect name="nativeSession" value={nativeId} onChange={(e) => setNativeId(e.target.value)}>
                    <option value="" disabled>
                      {uiText('Choose a session in the same directory')}
                    </option>
                    {nativeSessions.map((value) => (
                      <option key={value.id} value={value.id}>
                        {value.preview || value.id}
                      </option>
                    ))}
                  </AppSelect>
                  <button
                    type="button"
                    className="btn"
                    disabled={!nativeId || nativeBusy}
                    onClick={async () => {
                      setNativeBusy(true)
                      try {
                        const result = await api.call<{ card: StoredSession }>('card.native-bind', {
                          id: employee.id,
                          sessionId: nativeId,
                        })
                        await onBound?.(result.card)
                        onClearError()
                      } catch (cause) {
                        onReportError(cause)
                      } finally {
                        setNativeBusy(false)
                      }
                    }}
                  >
                    {uiText('Bind selected session')}
                  </button>
                </>
              )}
              {!nativeBusy && nativeSessions.length === 0 && (
                <small>{uiText('Only sessions in the current working directory are shown.')}</small>
              )}
            </>
          )}
        </section>
      )}
    </details>
  )
}
