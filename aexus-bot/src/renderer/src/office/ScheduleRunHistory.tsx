import { memo, type RefObject } from 'react'
import type { CloudHost } from '../../../shared/remote'
import type { ScheduleRule, ScheduleRun, ScheduledJob } from '../../../shared/scheduler'
import type { StoredSession } from '../../../shared/types'
import { Icon } from '../components/Icon'
import { EmployeeHostBadge } from '../components/StorageHostBadge'
import { interfaceLanguage } from '../i18n'
import { scheduleEffortLabel, scheduleTr, WEEKDAY_EN, WEEKDAY_ZH } from './ScheduleEditorDrawer'

export function formatScheduleRuleBadge(rule: ScheduleRule): string {
  if (rule.kind === 'weekly') {
    const days = [...new Set(rule.days)].sort((a, b) => a - b)
    if (days.length === 7) return scheduleTr(`Daily ${rule.time}`, `每天 ${rule.time}`)
    if (days.length === 5 && days[0] === 1 && days[4] === 5) {
      return scheduleTr(`Weekdays ${rule.time}`, `工作日 ${rule.time}`)
    }
    const labels = interfaceLanguage() === 'zh-CN' ? WEEKDAY_ZH : WEEKDAY_EN
    const dayStr = days.map((d) => labels[d - 1] ?? String(d)).join('·')
    return `${dayStr} ${rule.time}`
  }
  if (rule.kind === 'monthly') {
    const dayStr = rule.day === 'last' ? scheduleTr('Last day', '月末') : scheduleTr(`Day ${rule.day}`, `每月 ${rule.day} 日`)
    return `${dayStr} ${rule.time}`
  }
  if (rule.kind === 'interval') {
    const mins = Math.round(rule.everySeconds / 60)
    if (rule.everySeconds < 60) return scheduleTr(`Every ${rule.everySeconds}s`, `每 ${rule.everySeconds} 秒`)
    if (mins < 60) return scheduleTr(`Every ${mins}m`, `每 ${mins} 分钟`)
    const hrs = +(mins / 60).toFixed(1)
    return scheduleTr(`Every ${hrs}h`, `每 ${hrs} 小时`)
  }
  if (rule.kind === 'once') {
    const dt = new Date(rule.at)
    if (Number.isNaN(dt.getTime())) return scheduleTr('One-time', '单次')
    return (
      scheduleTr('Once · ', '单次 · ') +
      dt.toLocaleString(interfaceLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    )
  }
  return scheduleTr(`Event · ${rule.event}`, `事件 · ${rule.event}`)
}

export function formatScheduleNextAt(iso: string | null | undefined): string {
  if (!iso) return scheduleTr('Paused', '已暂停')
  const target = Date.parse(iso)
  if (!Number.isFinite(target)) return '—'
  const diffMs = target - Date.now()
  const dt = new Date(target)
  const clock = dt.toLocaleTimeString(interfaceLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const now = new Date()
  const sameDay = dt.toDateString() === now.toDateString()
  const tomorrow = new Date(now.getTime() + 86400000).toDateString() === dt.toDateString()
  const dayPrefix = sameDay
    ? scheduleTr('Today ', '今天 ')
    : tomorrow
      ? scheduleTr('Tomorrow ', '明天 ')
      : dt.toLocaleDateString(interfaceLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric' }) + ' '
  if (diffMs <= 0) return dayPrefix + clock
  const mins = Math.round(diffMs / 60000)
  if (mins < 60) return `${dayPrefix}${clock} · ${scheduleTr(`in ${mins}m`, `${mins}分钟后`)}`
  const hrs = Math.floor(mins / 60)
  const remM = mins % 60
  if (hrs < 24) return `${dayPrefix}${clock} · ${scheduleTr(`in ${hrs}h ${remM}m`, `${hrs}小时${remM ? remM + '分' : ''}后`)}`
  return dayPrefix + clock
}

export function formatScheduleShortClock(iso: string | null | undefined): string {
  if (!iso) return '—'
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return '—'
  const now = new Date()
  const sameDay = dt.toDateString() === now.toDateString()
  const clock = dt.toLocaleTimeString(interfaceLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  return sameDay ? `${scheduleTr('Today', '今天')} ${clock}` : `${dt.getMonth() + 1}/${dt.getDate()} ${clock}`
}

function formatRunDuration(run: ScheduleRun): string {
  if (!run.finishedAt) return scheduleTr('Running…', '执行中…')
  const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt)
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${ms}ms`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}

function runStatusLabel(status: ScheduleRun['status']): string {
  switch (status) {
    case 'succeeded':
      return scheduleTr('Succeeded', '成功')
    case 'running':
      return scheduleTr('Running', '运行中')
    case 'failed':
      return scheduleTr('Failed', '失败')
    case 'skipped':
      return scheduleTr('Skipped', '跳过')
    case 'cancelled':
      return scheduleTr('Cancelled', '已取消')
    case 'timed_out':
      return scheduleTr('Timed out', '超时')
    case 'interrupted':
      return scheduleTr('Interrupted', '中断')
    default:
      return status
  }
}

export const ScheduleRunHistory = memo(function ScheduleRunHistory({
  selectedJob,
  selectedEmp,
  selectedDest,
  hostById,
  busyJobId,
  confirmAction,
  promptBodyRef,
  promptExpanded,
  promptOverflow,
  copiedPrompt,
  runs,
  runsLoading,
  onSetConfirmAction,
  onOpenEditEditor,
  onRunJobNow,
  onDeleteJob,
  onOpenBotsTarget,
  onCopyPrompt,
  onTogglePromptExpanded,
  onRefreshHistory,
}: {
  selectedJob: ScheduledJob
  selectedEmp?: StoredSession
  selectedDest: { key: string; title: string; kind: 'channel' | 'group' | 'news' | 'direct' } | null
  hostById: ReadonlyMap<string, CloudHost>
  busyJobId: string | null
  confirmAction: 'run' | 'delete' | null
  promptBodyRef: RefObject<HTMLPreElement | null>
  promptExpanded: boolean
  promptOverflow: boolean
  copiedPrompt: boolean
  runs: ScheduleRun[]
  runsLoading: boolean
  onSetConfirmAction: (next: 'run' | 'delete' | null) => void
  onOpenEditEditor: (job: ScheduledJob) => void
  onRunJobNow: (job: ScheduledJob) => void
  onDeleteJob: (job: ScheduledJob) => void
  onOpenBotsTarget: (target: { employee?: string; chatId?: string }) => void
  onCopyPrompt: () => void
  onTogglePromptExpanded: () => void
  onRefreshHistory: () => void
}) {
  return (
    <>
      <div className="schedule-detail-header">
        <div className="schedule-detail-title-wrap">
          <h3>{selectedJob.name}</h3>
          <div className="schedule-detail-badges">
            <span className={`schedule-state-pill ${selectedJob.enabled ? 'is-active' : 'is-paused'}`}>
              {selectedJob.enabled ? scheduleTr('Active', '启用中') : scheduleTr('Paused', '已暂停')}
            </span>
            {selectedDest &&
              (selectedDest.kind === 'channel' || selectedDest.kind === 'group' || selectedDest.kind === 'direct' ? (
                <button
                  type="button"
                  className="schedule-dest-pill is-clickable"
                  data-schedule-open-dest="true"
                  title={scheduleTr('Open in Bots', '在 Bots 中打开')}
                  onClick={() => {
                    if (selectedJob.action.groupId) {
                      onOpenBotsTarget({ chatId: selectedJob.action.groupId })
                    } else if (selectedJob.action.employeeId) {
                      onOpenBotsTarget({ employee: selectedJob.action.employeeId })
                    }
                  }}
                >
                  <Icon
                    name={
                      selectedDest.kind === 'channel'
                        ? 'megaphone'
                        : selectedDest.kind === 'group'
                          ? 'organization'
                          : 'person'
                    }
                  />
                  <span>{selectedDest.title}</span>
                  <Icon name="arrow-up-right" />
                </button>
              ) : (
                <span className="schedule-dest-pill">
                  <Icon name="person" />
                  <span>{selectedDest.title}</span>
                </span>
              ))}
            <span className="schedule-cadence-pill">{formatScheduleRuleBadge(selectedJob.rule)}</span>
          </div>
        </div>
        <div className="schedule-detail-actions">
          <button
            type="button"
            className="schedules-btn is-tonal"
            disabled={busyJobId === selectedJob.id}
            onClick={() => onSetConfirmAction(confirmAction === 'run' ? null : 'run')}
          >
            <Icon name="play" />
            <span>{scheduleTr('Run now', '立即运行')}</span>
          </button>
          <button
            type="button"
            className="schedules-btn"
            disabled={busyJobId === selectedJob.id}
            onClick={() => onOpenEditEditor(selectedJob)}
          >
            <Icon name="edit" />
            <span>{scheduleTr('Edit', '编辑')}</span>
          </button>
          <button
            type="button"
            className="schedules-btn is-danger is-icon"
            title={scheduleTr('Delete schedule', '删除定时任务')}
            aria-label={scheduleTr('Delete schedule', '删除定时任务')}
            disabled={busyJobId === selectedJob.id}
            onClick={() => onSetConfirmAction(confirmAction === 'delete' ? null : 'delete')}
          >
            <Icon name="trash" />
          </button>
        </div>
      </div>

      {confirmAction === 'run' && (
        <div className="schedule-inline-confirm" role="alert">
          <span>
            {scheduleTr(
              'Trigger one manual run now? This invokes the model immediately.',
              '确认立即手动触发一次执行？这会马上调用模型。',
            )}
          </span>
          <div>
            <button type="button" className="schedules-btn" onClick={() => onSetConfirmAction(null)}>
              {scheduleTr('Cancel', '取消')}
            </button>
            <button type="button" className="schedules-btn is-primary" onClick={() => onRunJobNow(selectedJob)}>
              {scheduleTr('Confirm run', '确认执行')}
            </button>
          </div>
        </div>
      )}

      {confirmAction === 'delete' && (
        <div className="schedule-inline-confirm is-danger" role="alert">
          <span>
            {scheduleTr(
              'Delete this schedule permanently? Past messages remain.',
              '确定永久删除此定时任务？已发布的历史消息会保留。',
            )}
          </span>
          <div>
            <button type="button" className="schedules-btn" onClick={() => onSetConfirmAction(null)}>
              {scheduleTr('Cancel', '取消')}
            </button>
            <button type="button" className="schedules-btn is-danger" onClick={() => onDeleteJob(selectedJob)}>
              {scheduleTr('Delete', '确认删除')}
            </button>
          </div>
        </div>
      )}

      <div className="schedule-meta-grid">
        <div className="schedule-meta-tile">
          <small>{scheduleTr('Next run', '下次执行')}</small>
          <strong>{selectedJob.enabled ? formatScheduleNextAt(selectedJob.nextAt) : scheduleTr('Paused', '已暂停')}</strong>
          <span>
            {selectedJob.rule.kind === 'weekly' || selectedJob.rule.kind === 'monthly'
              ? selectedJob.rule.timezone
              : scheduleTr('Host clock', '主机时钟')}
          </span>
        </div>
        <div className="schedule-meta-tile">
          <small>{scheduleTr('Executor & model', '执行员工与模型')}</small>
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {selectedEmp ? (
              <button
                type="button"
                className="schedule-target-link"
                data-schedule-open-executor="true"
                title={scheduleTr('Open employee in Bots', '在 Bots 中打开该员工')}
                onClick={() => onOpenBotsTarget({ employee: selectedEmp.id })}
              >
                <span>{selectedEmp.title}</span>
                <Icon name="arrow-up-right" />
              </button>
            ) : (
              <span>{selectedJob.action.employeeId}</span>
            )}
            {selectedEmp && <EmployeeHostBadge employee={selectedEmp} hosts={hostById} size="xs" />}
          </strong>
          <span>
            {[
              selectedJob.action.engine,
              selectedJob.action.model,
              selectedJob.action.effort ? scheduleEffortLabel(selectedJob.action.effort) : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
        <div className="schedule-meta-tile">
          <small>{scheduleTr('Delivery', '投递目标')}</small>
          <strong>
            {selectedDest && (selectedJob.action.groupId || selectedJob.action.employeeId) ? (
              <button
                type="button"
                className="schedule-target-link"
                data-schedule-open-delivery="true"
                title={scheduleTr('Open in Bots', '在 Bots 中打开')}
                onClick={() => {
                  if (selectedJob.action.groupId) {
                    onOpenBotsTarget({ chatId: selectedJob.action.groupId })
                  } else if (selectedJob.action.employeeId) {
                    onOpenBotsTarget({ employee: selectedJob.action.employeeId })
                  }
                }}
              >
                <span>{selectedDest.title}</span>
                <Icon name="arrow-up-right" />
              </button>
            ) : (
              selectedDest?.title ?? '—'
            )}
          </strong>
          <span>
            {selectedDest?.kind === 'channel'
              ? scheduleTr('Read-only Bot channel', 'Bots 只读频道')
              : selectedDest?.kind === 'group'
                ? scheduleTr('Bot group', 'Bots 群组')
                : scheduleTr('Private chat', '员工私聊')}
          </span>
        </div>
        <div className="schedule-meta-tile">
          <small>{scheduleTr('Runs & limits', '执行次数与超时')}</small>
          <strong>{scheduleTr(`${selectedJob.occurrences ?? 0} runs`, `累计 ${selectedJob.occurrences ?? 0} 次`)}</strong>
          <span>
            {scheduleTr(
              `Timeout ${Math.round((selectedJob.timeoutSeconds || 1800) / 60)}m`,
              `超时 ${Math.round((selectedJob.timeoutSeconds || 1800) / 60)} 分钟`,
            )}
          </span>
        </div>
      </div>

      <div className="schedule-section-card">
        <div className="schedule-section-head">
          <h4>{scheduleTr('Prompt', '任务提示词')}</h4>
          <div>
            <button type="button" onClick={onCopyPrompt}>
              {copiedPrompt ? scheduleTr('Copied', '已复制') : scheduleTr('Copy', '复制')}
            </button>
            {(promptOverflow || promptExpanded) && (
              <button type="button" onClick={onTogglePromptExpanded}>
                {promptExpanded ? scheduleTr('Collapse', '收起') : scheduleTr('Expand', '展开全文')}
              </button>
            )}
          </div>
        </div>
        <pre ref={promptBodyRef} className={`schedule-prompt-body${promptExpanded ? ' is-expanded' : ''}`}>
          {selectedJob.action.prompt}
        </pre>
      </div>

      <div className="schedule-section-card">
        <div className="schedule-section-head">
          <h4>{scheduleTr('Recent runs', '近期执行记录')}</h4>
          <button type="button" onClick={onRefreshHistory}>
            {scheduleTr('Refresh', '刷新')}
          </button>
        </div>
        {runsLoading && runs.length === 0 ? (
          <span style={{ fontSize: 12, color: 'var(--fg-dim)' }}>
            {scheduleTr('Loading history…', '加载执行记录…')}
          </span>
        ) : runs.length === 0 ? (
          <span style={{ fontSize: 12, color: 'var(--fg-dim)' }}>
            {scheduleTr('No execution records yet.', '尚无执行记录。')}
          </span>
        ) : (
          <div className="schedule-history-list">
            {runs.map((run) => (
              <div key={run.id} className="schedule-run-row">
                <span className={`schedule-run-badge status-${run.status}`}>{runStatusLabel(run.status)}</span>
                <div className="schedule-run-copy">
                  <div className="schedule-run-top">
                    <span>
                      {new Date(run.startedAt).toLocaleString(
                        interfaceLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US',
                        { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false },
                      )}
                    </span>
                    <small>
                      {formatRunDuration(run)} · {run.trigger}
                    </small>
                  </div>
                  {run.message && <span className="schedule-run-msg">{run.message}</span>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  )
})
