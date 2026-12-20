import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Store } from '../../../shared/types'
import { api } from '../api'
import { interfaceLanguage, useI18n } from '../i18n'
import {
  ScheduleEditorDrawer,
  scheduleEffortLabel,
  scheduleTr as tr,
} from '../office/ScheduleEditorDrawer'
import {
  formatScheduleNextAt,
  formatScheduleRuleBadge,
  formatScheduleShortClock,
  ScheduleRunHistory,
} from '../office/ScheduleRunHistory'
import { useEmployeesMap, usePreferencesSlice } from '../state/appStore'
import '../styles/settings-schedules.css'
import { EmployeePortrait } from './EmployeePortrait'
import { Icon } from './Icon'
import { useScheduleActions } from './settings/useScheduleActions'
import { EmployeeHostBadge } from './StorageHostBadge'
import { useCloudHosts } from './useCloudHosts'

export function SettingsSchedulesView({
  store: _deprecatedStore,
  keepBackgroundTasksRunning: keepBgProp,
  onToggleBackgroundTasks,
  onOpenBotsTarget,
}: {
  /** @deprecated Unused internally; SettingsSchedulesView reads granular `appStore` slices directly. */
  store?: Store
  keepBackgroundTasksRunning?: boolean
  onToggleBackgroundTasks?: (enabled: boolean) => void
  onOpenBotsTarget?: (target: { employee?: string; chatId?: string }) => void
}) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const slicePreferences = usePreferencesSlice()
  const sliceEmployeesMap = useEmployeesMap()
  const { hostById } = useCloudHosts(true)
  const isMacDesktop = api.platform === 'macos'
  const quitShortcut = isMacDesktop ? '⌘Q' : 'Ctrl+Q'
  const fullQuitShortcut = isMacDesktop ? '⌥⌘Q' : 'Alt+Ctrl+Q'
  const resolvedKeepBg = keepBgProp ?? slicePreferences.keepBackgroundTasksRunning ?? true

  const employees = useMemo(
    () => Array.from(sliceEmployeesMap.values()).filter((s) => !s.deleting),
    [sliceEmployeesMap],
  )
  const employeesById = sliceEmployeesMap

  const {
    keepBg,
    handleToggleKeepBg,
    jobs,
    groups,
    loading,
    error,
    setError,
    statusFilter,
    setStatusFilter,
    query,
    setQuery,
    selectedId,
    setSelectedId,
    selectedJob,
    runs,
    runsLoading,
    busyJobId,
    confirmAction,
    setConfirmAction,
    editor,
    setEditor,
    savingEditor,
    stats,
    groupedJobs,
    resolveDestination,
    loadAll,
    loadHistory,
    toggleEnabled,
    runJobNow,
    deleteJob,
    openNewEditor,
    openEditEditor,
    submitEditor,
  } = useScheduleActions({
    employees,
    employeesById,
    resolvedKeepBg,
    onToggleBackgroundTasks,
  })

  const [promptExpanded, setPromptExpanded] = useState(false)
  const [promptOverflow, setPromptOverflow] = useState(false)
  const promptBodyRef = useRef<HTMLPreElement | null>(null)
  const [copiedPrompt, setCopiedPrompt] = useState(false)

  useEffect(() => {
    setPromptExpanded(false)
    setPromptOverflow(false)
    setCopiedPrompt(false)
  }, [selectedId])

  useEffect(() => {
    const el = promptBodyRef.current
    if (!el) {
      setPromptOverflow(false)
      return
    }
    const measure = () => {
      if (promptExpanded) return
      setPromptOverflow(el.scrollHeight > el.clientHeight + 2)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [selectedJob?.id, selectedJob?.action.prompt, promptExpanded, editor])

  const openBotsTarget = useCallback(
    (target: { employee?: string; chatId?: string }) => {
      if (onOpenBotsTarget) {
        onOpenBotsTarget(target)
      } else {
        void api.call('view.open', { kind: 'messages', ...target }).catch(() => {})
      }
    },
    [onOpenBotsTarget],
  )

  const selectedEmp = selectedJob ? employeesById.get(selectedJob.action.employeeId) : undefined
  const selectedDest = selectedJob ? resolveDestination(selectedJob) : null

  return (
    <div className="schedules-center" data-settings-schedules="true">
      <div className="schedules-ribbon">
        <div className="schedules-kpi-group">
          <div className="schedules-kpi">
            <span>{tr('Total', '全部任务')}</span>
            <strong>{stats.total}</strong>
          </div>
          <div className="schedules-kpi is-active">
            <span className="schedules-kpi-dot is-active" aria-hidden="true" />
            <span>{tr('Active', '运行中')}</span>
            <strong>{stats.active}</strong>
          </div>
          {stats.paused > 0 && (
            <div className="schedules-kpi">
              <span className="schedules-kpi-dot is-paused" aria-hidden="true" />
              <span>{tr('Paused', '已暂停')}</span>
              <strong>{stats.paused}</strong>
            </div>
          )}
          {stats.upcoming && (
            <div
              className="schedules-kpi is-next"
              title={`${stats.upcoming.name} · ${formatScheduleNextAt(stats.upcoming.nextAt)}`}
            >
              <Icon name="clock" />
              <span>{tr('Next', '下一次')}</span>
              <strong>
                {formatScheduleShortClock(stats.upcoming.nextAt)} · {stats.upcoming.name}
              </strong>
            </div>
          )}
        </div>
        <div className="schedules-ribbon-actions">
          <button
            type="button"
            className="schedules-btn is-icon"
            title={tr('Refresh schedules', '刷新定时任务')}
            aria-label={tr('Refresh schedules', '刷新定时任务')}
            onClick={() => void loadAll()}
          >
            <Icon name="refresh" />
          </button>
          <button type="button" className="schedules-btn is-primary" data-schedule-new="true" onClick={openNewEditor}>
            <Icon name="add" />
            <span>{tr('New schedule', '新建定时任务')}</span>
          </button>
        </div>
      </div>

      <label
        className={`schedules-bg-guard${keepBg ? ' is-enabled' : ' is-disabled'}`}
        data-schedules-background-bar="true"
      >
        <div className="schedules-bg-guard-copy">
          <div className="schedules-bg-guard-title-row">
            <span className={`schedules-kpi-dot${keepBg ? ' is-active' : ' is-paused'}`} aria-hidden="true" />
            <strong>
              {tr(
                `Keep background tasks running after ${quitShortcut}`,
                `退出后保留后台任务（${quitShortcut} 不中断）`,
              )}
            </strong>
            <span className={`schedules-bg-guard-pill${keepBg ? ' is-enabled' : ' is-disabled'}`}>
              {keepBg
                ? tr(
                    isMacDesktop ? 'Menu bar & login guard active' : 'Background guard active',
                    isMacDesktop ? '后台与开机守护已开启' : '后台守护已开启',
                  )
                : tr(`Stops on ${quitShortcut}`, `${quitShortcut} 将停止任务`)}
            </span>
          </div>
          <small id="schedules-bg-guard-help">
            {keepBg
              ? tr(
                  `Pressing ${quitShortcut} closes windows while scheduled and active tasks keep running in the menu bar${isMacDesktop ? ' and auto-resume at login' : ''}. Use "Quit Completely" (${fullQuitShortcut}) in the menu bar to stop everything.`,
                  `按 ${quitShortcut} 退出界面后转入顶部菜单栏静默运行，所有定时任务与进行中的工作照常执行${isMacDesktop ? '，开机自动恢复后台守护' : ''}；如需彻底停止，请在菜单栏点「彻底退出」或按 ${fullQuitShortcut}。`,
                )
              : tr(
                  `Turn this on so scheduled tasks keep running even after you press ${quitShortcut} to close the app.`,
                  `开启后，即使按 ${quitShortcut} 退出界面，定时任务也会在后台按时执行，不会中断。`,
                )}
          </small>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="schedules-bg-switch"
          data-schedules-keep-background="true"
          aria-label={tr(
            `Keep background tasks running after ${quitShortcut}`,
            `退出后保留后台任务（${quitShortcut} 不中断）`,
          )}
          aria-describedby="schedules-bg-guard-help"
          checked={keepBg}
          onChange={(event) => void handleToggleKeepBg(event.target.checked)}
        />
      </label>

      <div className="schedules-toolbar">
        <div className="schedules-filter-pills" role="group" aria-label={tr('Filter schedules', '筛选定时任务')}>
          {(
            [
              ['all', tr('All', '全部'), stats.total],
              ['active', tr('Active', '启用中'), stats.active],
              ['paused', tr('Paused', '已暂停'), stats.paused],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              className={statusFilter === key ? 'is-active' : ''}
              onClick={() => setStatusFilter(key)}
            >
              <span>{label}</span>
              <small>{count}</small>
            </button>
          ))}
        </div>
        <div className="schedules-search-box">
          <Icon name="search" />
          <input
            type="search"
            value={query}
            placeholder={tr('Search task, channel, employee, or model…', '搜索任务名、频道、员工或模型…')}
            aria-label={tr('Search schedules', '搜索定时任务')}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="schedules-search-clear"
              aria-label={tr('Clear search', '清空搜索')}
              onClick={() => setQuery('')}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="schedules-error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="schedules-btn" onClick={() => setError('')}>
            {tr('Dismiss', '关闭')}
          </button>
        </div>
      )}

      {!loading && jobs.length === 0 && !editor ? (
        <div
          className="schedules-empty-pane"
          data-schedules-empty="true"
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            padding: '40px 24px',
            textAlign: 'center',
          }}
        >
          <Icon name="calendar" />
          <strong>{tr('No scheduled tasks yet', '暂无定时任务')}</strong>
          <span>
            {tr(
              'Create recurring briefings, opinion articles, or automations for your AI employees.',
              '为 AI 员工设置每日简报、观点撰稿或周期性后台任务。',
            )}
          </span>
          <button
            type="button"
            className="schedules-btn is-primary"
            data-schedule-empty-new="true"
            style={{ marginTop: 6 }}
            onClick={openNewEditor}
          >
            <Icon name="add" />
            <span>{tr('New schedule', '新建定时任务')}</span>
          </button>
        </div>
      ) : (
        <div className="schedules-split">
          <div className="schedules-list-pane" role="list" aria-label={tr('Scheduled tasks', '定时重复任务列表')}>
            {loading && jobs.length === 0 ? (
              <div className="schedules-empty-pane">
                <Icon name="sync" />
                <span>{tr('Loading scheduled tasks…', '正在加载定时任务…')}</span>
              </div>
            ) : groupedJobs.length === 0 ? (
              <div className="schedules-empty-pane">
                <Icon name="calendar" />
                <strong>
                  {query || statusFilter !== 'all'
                    ? tr('No matching schedules', '没有符合条件的定时任务')
                    : tr('No scheduled tasks yet', '暂无定时重复任务')}
                </strong>
                <span>
                  {tr(
                    'Create recurring briefings, opinion articles, or automations for your AI employees.',
                    '为 AI 员工设置每日简报、观点撰稿或周期性后台任务。',
                  )}
                </span>
              </div>
            ) : (
              groupedJobs.map((bucket) => (
                <section key={bucket.key} className="schedules-group-block">
                  <header className="schedules-group-head">
                    <Icon
                      name={
                        bucket.kind === 'channel'
                          ? 'megaphone'
                          : bucket.kind === 'group'
                            ? 'organization'
                            : bucket.kind === 'news'
                              ? 'broadcast'
                              : 'person'
                      }
                    />
                    <span className="is-title">{bucket.title}</span>
                    <span className="schedules-group-kind">
                      {bucket.kind === 'channel'
                        ? tr('Channel', '频道')
                        : bucket.kind === 'group'
                          ? tr('Group', '群组')
                          : bucket.kind === 'news'
                            ? tr('News', '新闻')
                            : tr('Direct', '私聊')}
                    </span>
                    <span className="schedules-group-count">{bucket.jobs.length}</span>
                  </header>
                  <div className="schedules-card-list">
                    {bucket.jobs.map((job) => {
                      const emp = employeesById.get(job.action.employeeId)
                      const isSelected = !editor && selectedId === job.id
                      const isBusy = busyJobId === job.id
                      return (
                        <div
                          key={job.id}
                          role="listitem"
                          tabIndex={0}
                          data-schedule-id={job.id}
                          className={`schedule-row-card${isSelected ? ' is-selected' : ''}${!job.enabled ? ' is-paused' : ''}`}
                          onClick={() => {
                            setEditor(null)
                            setSelectedId(job.id)
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              setEditor(null)
                              setSelectedId(job.id)
                            }
                          }}
                        >
                          <div className="schedule-row-avatar">
                            {emp ? (
                              <EmployeePortrait
                                employeeId={emp.id}
                                engine={emp.engine}
                                avatar={emp.avatar}
                                color={emp.color}
                              />
                            ) : (
                              <Icon name="robot" />
                            )}
                            <span
                              className={`schedule-row-status-dot${!job.enabled ? (job.disabledReason ? ' is-warning' : ' is-paused') : ''}`}
                              aria-hidden="true"
                            />
                          </div>
                          <div className="schedule-row-main">
                            <div className="schedule-row-top">
                              <span className="schedule-row-title">{job.name}</span>
                              <span className="schedule-cadence-pill">{formatScheduleRuleBadge(job.rule)}</span>
                            </div>
                            <div className="schedule-row-sub">
                              <span>{emp?.title ?? job.action.employeeId}</span>
                              {emp && <EmployeeHostBadge employee={emp} hosts={hostById} size="xs" />}
                              <span className="schedule-model-chip">
                                {[
                                  job.action.engine,
                                  job.action.model,
                                  job.action.effort ? scheduleEffortLabel(job.action.effort) : '',
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                            </div>
                          </div>
                          <div className="schedule-row-right" onClick={(e) => e.stopPropagation()}>
                            <span className="schedule-next-label">
                              {job.enabled ? formatScheduleShortClock(job.nextAt) : tr('Paused', '已暂停')}
                            </span>
                            <input
                              type="checkbox"
                              role="switch"
                              className="schedule-switch"
                              aria-label={tr(`Toggle ${job.name}`, `开关 ${job.name}`)}
                              checked={job.enabled}
                              disabled={isBusy}
                              onChange={() => void toggleEnabled(job)}
                            />
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </section>
              ))
            )}
          </div>

          <div className="schedules-detail-pane">
            {editor ? (
              <ScheduleEditorDrawer
                editor={editor}
                savingEditor={savingEditor}
                isZh={isZh}
                employees={employees}
                employeesById={employeesById}
                groups={groups}
                hostById={hostById}
                onChangeEditor={setEditor}
                onSubmit={(e) => void submitEditor(e)}
                onCancel={() => setEditor(null)}
              />
            ) : !selectedJob ? (
              <div className="schedules-empty-pane">
                <Icon name="clock" />
                <strong>{tr('Select a schedule to inspect', '选择左侧定时任务查看详情')}</strong>
                <span>
                  {tr(
                    'View prompt, next trigger time, model configuration, and run history.',
                    '可查看提示词、下次触发时间、模型配置及历史执行记录。',
                  )}
                </span>
              </div>
            ) : (
              <ScheduleRunHistory
                selectedJob={selectedJob}
                selectedEmp={selectedEmp}
                selectedDest={selectedDest}
                hostById={hostById}
                busyJobId={busyJobId}
                confirmAction={confirmAction}
                promptBodyRef={promptBodyRef}
                promptExpanded={promptExpanded}
                promptOverflow={promptOverflow}
                copiedPrompt={copiedPrompt}
                runs={runs}
                runsLoading={runsLoading}
                onSetConfirmAction={setConfirmAction}
                onOpenEditEditor={openEditEditor}
                onRunJobNow={(job) => void runJobNow(job)}
                onDeleteJob={(job) => void deleteJob(job)}
                onOpenBotsTarget={openBotsTarget}
                onCopyPrompt={() => {
                  void navigator.clipboard?.writeText(selectedJob.action.prompt)
                  setCopiedPrompt(true)
                  setTimeout(() => setCopiedPrompt(false), 1600)
                }}
                onTogglePromptExpanded={() => setPromptExpanded((v) => !v)}
                onRefreshHistory={() => void loadHistory(selectedJob.id)}
              />
            )}
          </div>
        </div>
      )}
    </div>
  )
}
