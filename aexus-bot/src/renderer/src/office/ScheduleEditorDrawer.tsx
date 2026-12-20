import { memo, type FormEvent } from 'react'
import { isBotChannel, type ChatGroupView } from '../../../shared/chat-groups'
import { formatHostLabel, resolveEmployeeHost } from '../../../shared/employee-host'
import type { CloudHost } from '../../../shared/remote'
import type { ScheduleRule } from '../../../shared/scheduler'
import type { Engine, StoredSession } from '../../../shared/types'
import { AppSelect } from '../components/AppSelect'
import { interfaceLanguage, translate as uiText } from '../i18n'

export type EventScheduleRule = Extract<ScheduleRule, { kind: 'event' }>

export type ScheduleEditorDraft = {
  id?: string
  revision?: number
  name: string
  employeeId: string
  engine: Engine
  model: string
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  destination: string
  ruleKind: 'weekly' | 'monthly' | 'interval' | 'once' | 'event'
  time: string
  days: number[]
  monthlyDay: number | 'last'
  timezone: string
  everyMinutes: number
  onceAt: string
  eventRule?: EventScheduleRule
  timeoutSeconds: number
  enabled: boolean
  prompt: string
  requirePost?: boolean
  thinking?: boolean
}

export const WEEKDAY_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
export const WEEKDAY_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const EFFORT_OPTIONS: Array<'low' | 'medium' | 'high' | 'xhigh' | 'max'> = ['low', 'medium', 'high', 'xhigh', 'max']
const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'Asia/Seoul',
  'America/Los_Angeles',
  'America/New_York',
  'America/Chicago',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Australia/Sydney',
  'UTC',
]

export function scheduleTr(en: string, zh: string): string {
  return interfaceLanguage() === 'zh-CN' ? zh : en
}

export function defaultLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

export function scheduleEffortLabel(effort: string | undefined): string {
  switch (effort) {
    case 'low':
      return uiText('Low') === 'Low' ? scheduleTr('Low', '低') : uiText('Low')
    case 'medium':
      return uiText('Medium') === 'Medium' ? scheduleTr('Medium', '中') : uiText('Medium')
    case 'high':
      return uiText('High') === 'High' ? scheduleTr('High', '高') : uiText('High')
    case 'xhigh':
      return uiText('Extra high') === 'Extra high' ? scheduleTr('Extra high', '极高') : uiText('Extra high')
    case 'max':
      return uiText('Max') === 'Max' ? scheduleTr('Max', '最高') : uiText('Max')
    default:
      return effort ?? ''
  }
}

export const ScheduleEditorDrawer = memo(function ScheduleEditorDrawer({
  editor,
  savingEditor,
  isZh,
  employees,
  employeesById,
  groups,
  hostById,
  onChangeEditor,
  onSubmit,
  onCancel,
}: {
  editor: ScheduleEditorDraft
  savingEditor: boolean
  isZh: boolean
  employees: StoredSession[]
  employeesById: ReadonlyMap<string, StoredSession>
  groups: ChatGroupView[]
  hostById: ReadonlyMap<string, CloudHost>
  onChangeEditor: (next: ScheduleEditorDraft) => void
  onSubmit: (e: FormEvent) => void
  onCancel: () => void
}) {
  const dayLabels = isZh ? WEEKDAY_ZH : WEEKDAY_EN
  const channels = groups.filter((g) => isBotChannel(g))
  const regularGroups = groups.filter((g) => !isBotChannel(g))

  return (
    <form className="schedule-editor-form" onSubmit={onSubmit}>
      <h3>{editor.id ? scheduleTr('Edit schedule', '编辑定时任务') : scheduleTr('New scheduled task', '新建定时任务')}</h3>
      <div className="schedule-form-grid">
        <label className="schedule-field is-full">
          <span>{scheduleTr('Task name', '任务名称')}</span>
          <input
            type="text"
            required
            value={editor.name}
            placeholder={scheduleTr('e.g. Daily Opinion Column · 16:00', '例如：每日观点文章 · 16:00')}
            onChange={(e) => onChangeEditor({ ...editor, name: e.target.value })}
          />
        </label>

        <label className="schedule-field">
          <span>{scheduleTr('Employee', '执行员工')}</span>
          <AppSelect
            aria-label={scheduleTr('Employee', '执行员工')}
            value={editor.employeeId}
            onChange={(e) => {
              const emp = employeesById.get(e.target.value)
              onChangeEditor({
                ...editor,
                employeeId: e.target.value,
                engine: (emp?.engine ?? editor.engine) as Engine,
                model: emp?.model ?? editor.model,
                effort: (emp?.effort as ScheduleEditorDraft['effort']) ?? editor.effort,
              })
            }}
          >
            {employees.map((emp) => (
              <option key={emp.id} value={emp.id}>
                {emp.title} ({emp.engine} · {formatHostLabel(resolveEmployeeHost(emp, hostById), { isZh })})
              </option>
            ))}
          </AppSelect>
        </label>

        <label className="schedule-field">
          <span>{scheduleTr('Delivery target', '交付频道 / 群组')}</span>
          <AppSelect
            aria-label={scheduleTr('Delivery target', '交付频道 / 群组')}
            value={editor.destination}
            onChange={(e) => onChangeEditor({ ...editor, destination: e.target.value })}
          >
            <option value="">{scheduleTr('Direct chat (private)', '员工私聊')}</option>
            {channels.length > 0 && (
              <optgroup label={scheduleTr('Bots Channels', 'Bots 频道')}>
                {channels.map((g) => (
                  <option key={g.id} value={`group:${g.id}`}>
                    {scheduleTr('Channel', '频道')} · {g.name}
                  </option>
                ))}
              </optgroup>
            )}
            {regularGroups.length > 0 && (
              <optgroup label={scheduleTr('Bots Groups', 'Bots 群组')}>
                {regularGroups.map((g) => (
                  <option key={g.id} value={`group:${g.id}`}>
                    {g.name}
                  </option>
                ))}
              </optgroup>
            )}
          </AppSelect>
        </label>

        <label className="schedule-field">
          <span>{scheduleTr('Model', '模型')}</span>
          <input
            type="text"
            value={editor.model}
            placeholder="gemini-4-neon"
            onChange={(e) => onChangeEditor({ ...editor, model: e.target.value })}
          />
        </label>

        <label className="schedule-field">
          <span>{scheduleTr('Reasoning effort', '思考强度')}</span>
          <AppSelect
            aria-label={scheduleTr('Reasoning effort', '思考强度')}
            value={editor.effort}
            onChange={(e) => onChangeEditor({ ...editor, effort: e.target.value as ScheduleEditorDraft['effort'] })}
          >
            {EFFORT_OPTIONS.map((lvl) => (
              <option key={lvl} value={lvl}>
                {scheduleEffortLabel(lvl)}
              </option>
            ))}
          </AppSelect>
        </label>

        <label className="schedule-field">
          <span>{scheduleTr('Frequency', '重复规则')}</span>
          <AppSelect
            aria-label={scheduleTr('Frequency', '重复规则')}
            value={editor.ruleKind}
            onChange={(e) => onChangeEditor({ ...editor, ruleKind: e.target.value as ScheduleEditorDraft['ruleKind'] })}
          >
            <option value="weekly">{scheduleTr('Daily / Weekly', '每天 / 每周固定时间')}</option>
            <option value="monthly">{scheduleTr('Monthly', '每月固定日期')}</option>
            <option value="interval">{scheduleTr('Fixed interval', '固定间隔重复')}</option>
            <option value="once">{scheduleTr('One-time', '单次定时')}</option>
            {editor.eventRule && (
              <option value="event">
                {scheduleTr(`Event · ${editor.eventRule.event}`, `事件触发 · ${editor.eventRule.event}`)}
              </option>
            )}
          </AppSelect>
        </label>

        {(editor.ruleKind === 'weekly' || editor.ruleKind === 'monthly') && (
          <label className="schedule-field">
            <span>{scheduleTr('Time (HH:mm)', '执行时间')}</span>
            <input type="time" value={editor.time} onChange={(e) => onChangeEditor({ ...editor, time: e.target.value })} />
          </label>
        )}

        {(editor.ruleKind === 'weekly' || editor.ruleKind === 'monthly' || editor.ruleKind === 'once') && (
          <label className="schedule-field">
            <span>{scheduleTr('Timezone', '时区')}</span>
            <AppSelect
              aria-label={scheduleTr('Timezone', '时区')}
              value={editor.timezone}
              onChange={(e) => onChangeEditor({ ...editor, timezone: e.target.value })}
            >
              {Array.from(new Set([editor.timezone, defaultLocalTimezone(), ...COMMON_TIMEZONES].filter(Boolean))).map(
                (tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ),
              )}
            </AppSelect>
          </label>
        )}

        {editor.ruleKind === 'weekly' && (
          <div className="schedule-field is-full">
            <span>{scheduleTr('Days of week', '重复日期')}</span>
            <div className="schedule-days-row">
              {[1, 2, 3, 4, 5, 6, 7].map((day) => {
                const active = editor.days.includes(day)
                return (
                  <button
                    key={day}
                    type="button"
                    className={active ? 'is-active' : ''}
                    onClick={() => {
                      const next = active
                        ? editor.days.filter((d) => d !== day)
                        : [...editor.days, day].sort((a, b) => a - b)
                      if (next.length) onChangeEditor({ ...editor, days: next })
                    }}
                  >
                    {dayLabels[day - 1]}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {editor.ruleKind === 'monthly' && (
          <label className="schedule-field">
            <span>{scheduleTr('Day of month', '每月执行日')}</span>
            <AppSelect
              aria-label={scheduleTr('Day of month', '每月执行日')}
              value={String(editor.monthlyDay)}
              onChange={(e) => {
                const val = e.target.value
                onChangeEditor({
                  ...editor,
                  monthlyDay: val === 'last' ? 'last' : Math.min(31, Math.max(1, Number(val) || 1)),
                })
              }}
            >
              {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                <option key={day} value={String(day)}>
                  {scheduleTr(`Day ${day}`, `每月 ${day} 日`)}
                </option>
              ))}
              <option value="last">{scheduleTr('Last day of month', '每月最后一天')}</option>
            </AppSelect>
          </label>
        )}

        {editor.ruleKind === 'event' && editor.eventRule && (
          <div className="schedule-field is-full">
            <span>{scheduleTr('Event trigger', '事件触发规则')}</span>
            <small style={{ color: 'var(--fg-dim)' }}>
              {scheduleTr(
                `Preserving existing event trigger (${editor.eventRule.event}).`,
                `保留现有事件触发规则（${editor.eventRule.event}）。`,
              )}
            </small>
          </div>
        )}

        {editor.ruleKind === 'interval' && (
          <label className="schedule-field">
            <span>{scheduleTr('Every (minutes)', '间隔（分钟）')}</span>
            <input
              type="number"
              min={1}
              max={10080}
              value={editor.everyMinutes}
              onChange={(e) => onChangeEditor({ ...editor, everyMinutes: Math.max(1, Number(e.target.value) || 1) })}
            />
          </label>
        )}

        {editor.ruleKind === 'once' && (
          <label className="schedule-field">
            <span>{scheduleTr('Run at', '执行时间')}</span>
            <input
              type="datetime-local"
              value={editor.onceAt}
              onChange={(e) => onChangeEditor({ ...editor, onceAt: e.target.value })}
            />
          </label>
        )}

        <label className="schedule-field is-full">
          <span>{scheduleTr('Task prompt', '任务提示词')}</span>
          <textarea
            required
            value={editor.prompt}
            placeholder={scheduleTr(
              'Describe what the employee should do and where to publish…',
              '描述员工在触发时需要完成的工作与交付方式…',
            )}
            onChange={(e) => onChangeEditor({ ...editor, prompt: e.target.value })}
          />
        </label>
      </div>
      <div className="schedule-form-footer">
        <button type="button" className="schedules-btn" disabled={savingEditor} onClick={onCancel}>
          {scheduleTr('Cancel', '取消')}
        </button>
        <button type="submit" className="schedules-btn is-primary" disabled={savingEditor}>
          {savingEditor
            ? scheduleTr('Saving…', '保存中…')
            : editor.id
              ? scheduleTr('Save changes', '保存修改')
              : scheduleTr('Create schedule', '创建任务')}
        </button>
      </div>
    </form>
  )
})
