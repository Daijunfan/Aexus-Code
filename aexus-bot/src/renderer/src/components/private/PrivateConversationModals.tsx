import { lazy, memo, Suspense } from 'react'
import type { EmployeeHostInfo } from '../../../../shared/employee-host'
import { fastTier } from '../../../../shared/engine-commands'
import { ENGINE_DEFINITIONS } from '../../../../shared/engines'
import { conversationKey } from '../../../../shared/messenger'
import type { ModelInfo, Session, Store, StoredSession } from '../../../../shared/types'
import { interfaceLanguage, translate as uiText, useI18n } from '../../i18n'
import { AgentWorkbenchOverlays } from '../AgentWorkbenchHost'
import { Dropdown } from '../Dropdown'
import { EngineMark } from '../EngineMark'
import { Icon } from '../Icon'
import { CopyPathButton, MessageSessionSettings, type RuntimeSettingGroup } from '../MessageSessionSettings'
import { StorageHostBadge } from '../StorageHostBadge'

const StorageMigrationModal = lazy(() =>
  import('../StorageMigrationModal').then((m) => ({ default: m.StorageMigrationModal })),
)

const wording = (english: string, chinese: string) => (interfaceLanguage() === 'en' ? english : chinese)
const formatEffortLabel = (value?: string) => {
  if (!value) return uiText('Default')
  const translated = uiText(value)
  if (translated !== value) return translated
  return value.charAt(0).toUpperCase() + value.slice(1)
}

export const PrivateRuntimeSettingsSection = memo(function PrivateRuntimeSettingsSection({
  employee,
  active,
  liveActive,
  opening,
  messageMode,
  messageSettings,
  menu,
  hostInfo,
  work,
  availableModels,
  modelsLoadError,
  modelLabel,
  model,
  permissions,
  efforts,
  fastAvailable,
  onSetMenu,
  onSetMessageSettings,
  onSetMigratingEmployee,
  onSetClearingPrivate,
  onRetryModels,
  onConfigure,
  onOpenFilesLibrary,
  act,
}: {
  employee: StoredSession
  active: Session
  liveActive?: Session
  opening: boolean
  messageMode: boolean
  messageSettings: boolean
  menu: 'engine' | 'model' | 'perm' | 'effort' | null
  hostInfo: EmployeeHostInfo
  work: boolean
  availableModels: ModelInfo[]
  modelsLoadError: string
  modelLabel: string
  model?: ModelInfo
  permissions: Array<{ value: string; label: string; hint: string }>
  efforts: string[]
  fastAvailable: boolean
  onSetMenu: (menu: 'engine' | 'model' | 'perm' | 'effort' | null) => void
  onSetMessageSettings: (open: boolean) => void
  onSetMigratingEmployee: (open: boolean) => void
  onSetClearingPrivate: (employee: StoredSession | null) => void
  onRetryModels: () => void
  onConfigure: (cmd: string, args: Record<string, unknown>) => Promise<any>
  onOpenFilesLibrary: (conversation: string) => void
  act: (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
}) {
  useI18n()
  const turnBusy = Boolean(liveActive && (active.busy || active.approvals?.length || active.pendingMessages?.length))
  const displayCwd = liveActive ? active.cwd : employee.cwd
  const closeSettingsModal = () => {
    onSetMenu(null)
    onSetMessageSettings(false)
  }
  const openClone = () => {
    closeSettingsModal()
    void act('view.open', { kind: 'clone', employee: employee.id })
  }
  const openMigrate = () => {
    closeSettingsModal()
    onSetMigratingEmployee(true)
  }

  const engineControl = (
    <span className="engine-readonly-group" data-control="engine">
      <span
        className="engine-readonly"
        title={wording(
          'The engine is fixed for this employee. Clone to migrate with full memory context.',
          '引擎创建后固定；如需更换，可克隆到其他引擎并保留完整记忆',
        )}
      >
        <EngineMark engine={liveActive ? active.engine : employee.engine} size={14} />
        {ENGINE_DEFINITIONS[liveActive ? active.engine : employee.engine].label}
      </span>
      <button
        type="button"
        className="engine-clone-link"
        data-offline-settings-clone={!liveActive ? 'true' : undefined}
        disabled={turnBusy}
        title={
          turnBusy
            ? uiText('Wait for the current turn and pending approvals to finish before cloning')
            : uiText('Clone to another engine…')
        }
        onClick={openClone}
      >
        <Icon name="git-branch" />
        <span>{wording('Clone engine', '切换引擎')}</span>
      </button>
    </span>
  )

  const migrateButton = (
    <button
      type="button"
      className="storage-migrate-trigger"
      data-session-migrate-trigger="true"
      disabled={turnBusy}
      title={
        turnBusy
          ? uiText('Wait for the active turn to finish before migrating.')
          : uiText('Migrate host / storage…')
      }
      onClick={openMigrate}
    >
      <Icon name="arrow-swap" />
      <span>{messageMode ? wording('Migrate…', '迁移…') : uiText('Migrate host / storage…')}</span>
    </button>
  )

  const modelDropdown = liveActive ? (
    <Dropdown
      control="model"
      icon={<Icon name="symbol-misc" />}
      open={menu === 'model'}
      onToggle={() => onSetMenu(menu === 'model' ? null : 'model')}
      onClose={() => onSetMenu(null)}
      label={modelLabel}
      width={330}
    >
      {availableModels.map((m) => (
        <button
          className={`menu-item col ${m.value === active.model ? 'sel' : ''}`}
          key={m.value}
          disabled={active.busy}
          onClick={() => {
            onSetMenu(null)
            void onConfigure('config.model', { model: m.value })
          }}
        >
          <span className="menu-name">
            {m.value === active.model ? '✓ ' : ''}
            {m.displayName}
          </span>
          <span className="menu-desc">{m.description || m.value}</span>
        </button>
      ))}
      {!availableModels.length &&
        (modelsLoadError ? (
          <button className="menu-item col" type="button" onClick={onRetryModels}>
            <span className="menu-name">{uiText('Reload')}</span>
            <span className="menu-desc">{modelsLoadError}</span>
          </button>
        ) : (
          <div className="menu-item">{uiText('Loading models…')}</div>
        ))}
    </Dropdown>
  ) : null

  const isScopedOrTunnel = Boolean(work || (employee.remote && employee.kind !== 'cloud-native-worker'))
  const scopeOrPermControl = liveActive ? (
    isScopedOrTunnel ? (
      <span className="work-permission" data-control="workspace" title={active.cwd}>
        <Icon name={employee.remote ? 'remote' : 'folder'} />
        {employee.remote ? uiText('SSH · {0}', [employee.remote.host]) : wording('Current workspace', '当前工作目录')}
      </span>
    ) : (
      <Dropdown
        control="perm"
        icon={<Icon name="shield" />}
        open={menu === 'perm'}
        onToggle={() => onSetMenu(menu === 'perm' ? null : 'perm')}
        onClose={() => onSetMenu(null)}
        label={uiText(permissions.find((p) => p.value === active.permissionMode)?.label ?? active.permissionMode)}
        width={310}
      >
        {permissions.map((p) => (
          <button
            key={p.value}
            className={`menu-item col ${p.value === active.permissionMode ? 'sel' : ''}`}
            onClick={() => {
              onSetMenu(null)
              void onConfigure('config.permission', { mode: p.value })
            }}
          >
            <span className="menu-name">{uiText(p.label)}</span>
            <span className="menu-desc">{uiText(p.hint)}</span>
          </button>
        ))}
      </Dropdown>
    )
  ) : null

  const effortControl =
    liveActive && ENGINE_DEFINITIONS[active.engine].capabilities.effort ? (
      <Dropdown
        control="effort"
        icon={<Icon name="lightbulb" />}
        open={menu === 'effort'}
        onToggle={() => onSetMenu(menu === 'effort' ? null : 'effort')}
        onClose={() => onSetMenu(null)}
        label={
          messageMode
            ? formatEffortLabel(active.effort)
            : `${wording('Reasoning', '思考')} · ${formatEffortLabel(active.effort)}`
        }
        width={190}
      >
        <button
          className="menu-item"
          onClick={() => {
            onSetMenu(null)
            void onConfigure('config.effort', { effort: 'default' })
          }}
        >
          {uiText('Default')}
        </button>
        {efforts.map((value) => (
          <button
            key={value}
            className={`menu-item ${value === active.effort ? 'sel' : ''}`}
            onClick={() => {
              onSetMenu(null)
              void onConfigure('config.effort', { effort: value })
            }}
          >
            {formatEffortLabel(value)}
          </button>
        ))}
      </Dropdown>
    ) : null

  const thinkingControl =
    liveActive && active.engine === 'claude' ? (
      <button
        className={`toggle ${active.thinking ? 'on' : ''}`}
        data-control="thinking"
        aria-pressed={!!active.thinking}
        disabled={active.busy || !active.thinkingSupported}
        onClick={() => void onConfigure('config.thinking', { enabled: !active.thinking })}
      >
        <Icon name="lightbulb" />
        {uiText('Thinking')} {active.thinking ? uiText('on') : uiText('off')}
      </button>
    ) : null

  const planControl =
    liveActive && ENGINE_DEFINITIONS[active.engine].capabilities.plan ? (
      <button
        className={`toggle ${active.planMode ? 'on' : ''}`}
        data-control="plan"
        aria-pressed={!!active.planMode}
        disabled={active.busy}
        onClick={() => void onConfigure('config.plan', { enabled: !active.planMode })}
      >
        <Icon name={active.planMode ? 'checklist' : 'play'} />
        {active.planMode ? wording('Plan mode', '计划模式') : wording('Act mode', '执行模式')}
      </button>
    ) : null

  const remoteAdminControl =
    liveActive && employee.remote && employee.kind !== 'cloud-native-worker' && active.engine === 'codex' ? (
      <button
        className={`toggle ${active.remoteAdmin ? 'on' : ''}`}
        data-control="remote-admin"
        aria-pressed={!!active.remoteAdmin}
        disabled={active.busy}
        title={wording(
          'Allow administration only on the remote host',
          '仅在远端使用 SSH 用户权限访问硬件和管理服务；不会授权本机执行',
        )}
        onClick={() => void onConfigure('config.remote-admin', { enabled: !active.remoteAdmin })}
      >
        <Icon name="shield" />
        {active.remoteAdmin
          ? wording('Remote administration: on', '远端主机管理：已授权')
          : wording('Remote administration: off', '远端主机管理：关闭')}
      </button>
    ) : null

  const fastControl =
    liveActive && (fastAvailable || active.fastMode) ? (
      <button
        className={`toggle ${active.fastMode ? 'on' : ''}`}
        data-control="fast"
        aria-label={wording('Fast mode', 'Fast 模式')}
        aria-pressed={!!active.fastMode}
        disabled={active.busy}
        onClick={() => void onConfigure('config.fast', { enabled: !active.fastMode })}
        title={
          active.fastModeDisabledReason
            ? uiText('Fast status: {0}', [active.fastModeDisabledReason])
            : (fastTier(model)?.description ?? uiText('Official Fast mode uses more quota when enabled'))
        }
      >
        <Icon name="zap" />
        {active.fastMode
          ? 'Fast' +
            (fastTier(model)?.description.match(/(\d+(?:\.\d+)?)x/)?.[1]
              ? ' · ' + fastTier(model)!.description.match(/(\d+(?:\.\d+)?)x/)![1] + '×'
              : '')
          : uiText('Standard')}
        {active.fastModeState === 'cooldown' ? wording(' · Cooling down', ' · 冷却中') : ''}
      </button>
    ) : null

  if (!messageMode) {
    if (liveActive) {
      return (
        <div className="session-settings controls" data-permission={active.permissionMode}>
          {engineControl}
          {modelDropdown}
          {scopeOrPermControl}
          {effortControl}
          {(['cline', 'opencode', 'kilo'].includes(active.engine) || active.engine === 'pi') &&
            !active.thinkingManaged && <span className="work-permission">{wording('Standard mode', '标准模式')}</span>}
          {active.thinkingManaged && (
            <span className="ctl-label">{wording('Managed by model', '由模型自动控制')}</span>
          )}
          {thinkingControl}
          {planControl}
          {remoteAdminControl}
          {fastControl}
          <div className="cwd session-directory-wrap" data-control="directory" title={displayCwd}>
            <div className="session-directory-top">{migrateButton}</div>
            <code className="storage-summary-path">{displayCwd}</code>
          </div>
        </div>
      )
    }
    return (
      <div className="session-opening">
        <span>
          {opening
            ? wording('Connecting…', '正在连接员工…')
            : employee.workspaceError
              ? uiText('Conversation opened. Check the workspace to start messaging.')
              : uiText('Offline')}
        </span>
        {!opening && (
          <button
            type="button"
            className="engine-clone-link"
            data-offline-clone-trigger="true"
            onClick={() => void act('view.open', { kind: 'clone', employee: employee.id })}
          >
            <Icon name="git-branch" />
            <span>{wording('Clone engine', '切换引擎')}</span>
          </button>
        )}
      </div>
    )
  }

  const modeHint =
    liveActive && active.thinkingManaged
      ? wording('Reasoning is managed automatically by this model.', '思考策略由当前模型自动控制。')
      : liveActive && (['cline', 'opencode', 'kilo'].includes(active.engine) || active.engine === 'pi')
        ? wording('Standard execution mode.', '标准模式。')
        : undefined

  const settingsGroups: (RuntimeSettingGroup | false)[] = [
    Boolean(liveActive) && {
      id: 'model',
      label: wording('Model & Reasoning', '模型与推理'),
      rows: [
        modelDropdown && {
          id: 'model',
          label: uiText('Model'),
          icon: 'cpu',
          growControl: true,
          control: modelDropdown,
        },
        effortControl && {
          id: 'effort',
          label: uiText('Reasoning effort'),
          icon: 'lightbulb',
          control: effortControl,
        },
        thinkingControl && {
          id: 'thinking',
          label: uiText('Extended thinking'),
          icon: 'sparkle',
          control: thinkingControl,
        },
        fastControl && {
          id: 'fast',
          label: uiText('Fast mode'),
          icon: 'zap',
          control: fastControl,
        },
      ],
      note: modeHint,
    },
    Boolean(liveActive) && {
      id: 'execution',
      label: wording('Execution & Safety', '执行与权限'),
      rows: [
        planControl && {
          id: 'plan',
          label: uiText('Planning mode'),
          icon: 'checklist',
          control: planControl,
        },
        scopeOrPermControl && {
          id: isScopedOrTunnel ? 'workspace' : 'perm',
          label: uiText(isScopedOrTunnel ? 'Execution scope' : 'Permissions'),
          icon: isScopedOrTunnel ? 'folder' : 'shield',
          control: scopeOrPermControl,
        },
        remoteAdminControl && {
          id: 'remote-admin',
          label: uiText('Remote administration'),
          hint: wording('Applies only to the remote host', '仅作用于远端主机'),
          icon: 'remote',
          control: remoteAdminControl,
        },
      ],
    },
    {
      id: 'host',
      label: wording('Host & Workspace', '主机与工作区'),
      rows: [
        {
          id: 'directory',
          dataControl: 'directory',
          label: uiText('Agent workspace'),
          hint: hostInfo.isCloud
            ? wording('Runs & stores workspace files on this cloud host', '在云端主机运行并存放工作区文件，可随时迁移')
            : wording('Runs & stores workspace files on this device', '在本机运行并存放工作区文件，可随时迁移到云主机'),
          icon: hostInfo.isCloud ? 'server' : 'folder-opened',
          iconTone: hostInfo.isCloud ? 'remote' : 'neutral',
          stacked: true,
          control: (
            <>
              <StorageHostBadge
                location={hostInfo.location}
                hostId={hostInfo.hostId}
                hostName={hostInfo.hostName}
                hostAddress={hostInfo.hostAddress}
                os={hostInfo.os}
                distribution={hostInfo.distribution}
                executionKind={hostInfo.executionKind}
                path={displayCwd}
                size="sm"
                showMode={hostInfo.isCloud}
              />
              {migrateButton}
            </>
          ),
          body: displayCwd ? (
            <div className="runtime-path-bar" title={displayCwd}>
              <code>{displayCwd}</code>
              <CopyPathButton value={displayCwd} />
            </div>
          ) : null,
        },
        {
          id: 'engine',
          label: uiText('Coding agent'),
          hint: wording('Fixed per employee · clone to switch', '创建后固定 · 可克隆切换并保留记忆'),
          icon: 'robot',
          iconTone: 'neutral',
          control: engineControl,
        },
      ],
    },
    {
      id: 'storage',
      label: uiText('Private storage'),
      rows: [
        {
          id: 'private-storage',
          dataControl: 'private-storage',
          label: wording('Chat files & history', '私聊文件与记录'),
          hint: wording('Stored locally on this device', '独立保存在本机，不影响工作区文件'),
          icon: 'archive',
          iconTone: 'neutral',
          control: (
            <div className="runtime-private-actions">
              <button
                type="button"
                className="runtime-btn"
                onClick={() => {
                  closeSettingsModal()
                  onOpenFilesLibrary(conversationKey('employee', employee.id))
                }}
              >
                <Icon name="file-text" />
                <span>{wording('Files & history', '文件与记录')}</span>
              </button>
              <button
                type="button"
                className="runtime-btn is-danger"
                onClick={() => {
                  closeSettingsModal()
                  onSetClearingPrivate(employee)
                }}
              >
                <Icon name="trash" />
                <span>{wording('Clear…', '清空…')}</span>
              </button>
            </div>
          ),
        },
      ],
    },
  ]

  const statusState: 'ready' | 'working' | 'offline' = !liveActive
    ? 'offline'
    : active.busy
      ? 'working'
      : 'ready'
  const statusLabel = !liveActive
    ? opening
      ? wording('Connecting…', '连接中…')
      : wording('Offline', '未连接')
    : active.busy
      ? uiText('Working')
      : uiText('Resting')

  return (
    <>
      {!liveActive && (opening || employee.workspaceError) && (
        <div className="session-opening">
          <span>
            {opening
              ? wording('Connecting…', '正在连接员工…')
              : wording(
                  'Conversation opened. Check the workspace to start messaging.',
                  '会话已打开，配置有效工作目录后即可开始。',
                )}
          </span>
          {!opening && (
            <button
              type="button"
              className="engine-clone-link"
              data-offline-clone-trigger="true"
              onClick={() => void act('view.open', { kind: 'clone', employee: employee.id })}
            >
              <Icon name="git-branch" />
              <span>{wording('Clone engine', '切换引擎')}</span>
            </button>
          )}
        </div>
      )}
      <MessageSessionSettings
        open={messageSettings}
        title={employee.title ?? active.title}
        employee={employee}
        hostInfo={hostInfo}
        statusState={statusState}
        statusLabel={statusLabel}
        groups={settingsGroups}
        onClose={closeSettingsModal}
      />
    </>
  )
})

export const PrivateConversationModals = memo(function PrivateConversationModals({
  employee,
  active,
  liveActive,
  propStore,
  hostInfo,
  surfaceVisible,
  messageMode,
  livePeekOpen,
  messageProfile,
  clearingPrivate,
  migratingEmployee,
  onOpenWorkspace,
  onCloseLivePeek,
  onCloseMessageProfile,
  onCloseClearingPrivate,
  onCloseMigratingEmployee,
  onMigrated,
}: {
  employee: StoredSession
  active: Session
  liveActive?: Session
  propStore?: Store
  hostInfo: EmployeeHostInfo
  surfaceVisible: boolean
  messageMode: boolean
  livePeekOpen: boolean
  messageProfile: boolean
  clearingPrivate: StoredSession | null
  migratingEmployee: boolean
  onOpenWorkspace: (edit?: boolean) => void
  onCloseLivePeek: () => void
  onCloseMessageProfile: () => void
  onCloseClearingPrivate: () => void
  onCloseMigratingEmployee: () => void
  onMigrated: () => void
}) {
  return (
    <>
      <AgentWorkbenchOverlays
        employee={employee}
        liveActive={liveActive}
        store={propStore}
        surfaceVisible={surfaceVisible}
        messageMode={messageMode}
        livePeekOpen={livePeekOpen}
        messageProfile={messageProfile}
        clearingPrivate={clearingPrivate}
        onOpenWorkspace={onOpenWorkspace}
        onCloseLivePeek={onCloseLivePeek}
        onCloseMessageProfile={onCloseMessageProfile}
        onCloseClearingPrivate={onCloseClearingPrivate}
      />
      {surfaceVisible && migratingEmployee && (
        <Suspense fallback={null}>
          <StorageMigrationModal
            entityKind="employee"
            entityId={employee.id}
            entityName={employee.title}
            employee={employee}
            busyReason={
              active.busy || !!active.approvals?.length || !!active.pendingMessages?.length
                ? 'Wait for the active turn to finish before migrating.'
                : undefined
            }
            current={{
              kind: hostInfo.location,
              hostId: hostInfo.hostId,
              hostName: hostInfo.hostName,
              os: hostInfo.os,
              directory: employee.cwd,
              executionKind: hostInfo.executionKind,
            }}
            onClose={onCloseMigratingEmployee}
            onMigrated={onMigrated}
          />
        </Suspense>
      )}
    </>
  )
})
