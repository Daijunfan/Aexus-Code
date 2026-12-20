import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Approval } from '../../../shared/types'
import { api } from '../api'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { AppSelect } from './AppSelect'
import { Icon } from './Icon'

function resolveSafeExternalHref(rawHref: string | undefined): string | null {
  if (!rawHref) return null
  const trimmed = rawHref.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') return null
    return trimmed
  } catch {
    return null
  }
}

function summarizeApprovalInput(input: Record<string, unknown> | undefined): { kind: 'code' | 'text'; value: string } | null {
  if (!input || typeof input !== 'object') return null
  const codeKeys = ['command', 'cmd', 'script', 'file_path', 'filePath', 'path', 'targetPath', 'url']
  for (const key of codeKeys) {
    const val = input[key]
    if (typeof val === 'string' && val.trim()) {
      return { kind: 'code', value: val.trim() }
    }
  }
  const textKeys = ['description', 'reason', 'message', 'prompt', 'query']
  for (const key of textKeys) {
    const val = input[key]
    if (typeof val === 'string' && val.trim()) {
      return { kind: 'text', value: val.trim() }
    }
  }
  return null
}

function hasInputDetails(input: Record<string, unknown> | undefined): boolean {
  return Boolean(input && typeof input === 'object' && Object.keys(input).length > 0)
}

export function AgentApproval({
  approval,
  respond,
  onEnableFullAccess,
  english = false,
  compact = false,
}: {
  approval: Approval
  english?: boolean
  compact?: boolean
  respond: (decision: 'allow' | 'deny', answers?: Record<string, string[]>, form?: Record<string, unknown>) => Promise<any>
  onEnableFullAccess?: () => Promise<any>
}) {
  useI18n()
  void english
  const label = (en: string, zh: string) => (interfaceLanguage() === 'en' ? en : zh)
  const [form, setForm] = useState(() =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(approval.schema?.properties ?? {})
          .filter(([, field]: [string, any]) => field.default !== undefined || field.type === 'boolean')
          .map(([key, field]: [string, any]) => [key, field.default ?? false]),
      ),
    ),
  )
  const [answers, setAnswers] = useState<Record<string, string[]>>({})
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(!compact)
  const anchorRef = useRef<HTMLSpanElement>(null)
  const [workbenchDock, setWorkbenchDock] = useState<HTMLElement | null>(null)

  useEffect(() => {
    if (compact) {
      setWorkbenchDock(null)
      return
    }
    const resolveDock = () => {
      const container = anchorRef.current?.closest('.session-main') ?? anchorRef.current?.closest('.conversation-dialog')
      const dock = container?.querySelector<HTMLElement>('.workbench-agent-requests') ?? null
      setWorkbenchDock((prev) => (prev === dock ? prev : dock))
    }
    resolveDock()
    window.addEventListener('aexus:workbench-approval-dock-changed', resolveDock)
    return () => {
      window.removeEventListener('aexus:workbench-approval-dock-changed', resolveDock)
    }
  }, [compact])

  const fields = approval.schema?.properties as Record<string, any> | undefined
  const simple = Boolean(fields && !approval.allowNestedForm)
  const isQuestion = Boolean(approval.questions?.length)
  const isForm = Boolean(approval.schema)
  const isAuth = Boolean(approval.url)
  const isToolConfirm = !isQuestion && !isForm && !isAuth

  const values = (() => {
    try {
      return JSON.parse(form)
    } catch {
      return {}
    }
  })()
  const setField = (key: string, value: unknown) => setForm(JSON.stringify({ ...values, [key]: value }))

  const preview = useMemo(() => (isToolConfirm ? summarizeApprovalInput(approval.input) : null), [isToolConfirm, approval.input])
  const showDetails = isToolConfirm && hasInputDetails(approval.input)
  const detailsJson = useMemo(() => (showDetails ? JSON.stringify(approval.input, null, 2) : ''), [showDetails, approval.input])

  const submit = async (decision: 'allow' | 'deny', upgradeFull = false) => {
    if (sending) return
    setSending(true)
    setError('')
    try {
      if (upgradeFull && onEnableFullAccess) {
        await onEnableFullAccess()
      }
      await respond(decision, answers, approval.schema && decision === 'allow' ? JSON.parse(form) : undefined)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSending(false)
    }
  }

  const card = (
    <form
      className={`approval${compact ? ' is-compact' : ''}${isQuestion ? ' is-question' : ''}`}
      onSubmit={(e) => {
        e.preventDefault()
        void submit('allow')
      }}
    >
      <div className="approval-head">
        <span className="approval-badge" aria-hidden="true">
          <Icon name={isQuestion ? 'comment-discussion' : isAuth ? 'link-external' : 'shield'} />
        </span>
        <div className="approval-title-group">
          <strong>{uiText(approval.title)}</strong>
          {approval.tool && isToolConfirm && (
            <small className="approval-tool-meta">{approval.tool}</small>
          )}
        </div>
        {showDetails && (
          <button
            type="button"
            className="approval-details-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            <Icon name={detailsOpen ? 'chevron-down' : 'chevron-right'} />
            <span>{uiText('Details')}</span>
          </button>
        )}
      </div>

      {approval.url && (
        <div className="approval-auth-row">
          <button
            type="button"
            className="approval-link-btn"
            onClick={() => {
              const safeUrl = resolveSafeExternalHref(approval.url)
              if (!safeUrl) return
              void api.openExternal(safeUrl).catch((e) => setError((e as Error).message))
            }}
          >
            <Icon name="link-external" />
            <span>{label('Open authorization page', '打开授权页面')}</span>
          </button>
          <small className="approval-auth-url" title={approval.url}>
            {approval.url}
          </small>
        </div>
      )}

      {isForm ? (
        <div className="approval-body">
          {simple ? (
            Object.entries(fields!).map(([key, field]) => (
              <label className="elicitation-field" key={key}>
                <span className="elicitation-field-label">
                  {field.title || key}
                  {field.description && <small>{field.description}</small>}
                </span>
                {field.enum ? (
                  <AppSelect
                    aria-label={field.title || key}
                    required={approval.schema?.required?.includes(key)}
                    value={values[key] === undefined ? '' : JSON.stringify(values[key])}
                    onChange={(e) => setField(key, e.target.value ? JSON.parse(e.target.value) : undefined)}
                  >
                    <option value="">{label('Choose an option', '请选择')}</option>
                    {field.enum.map((value: any) => (
                      <option key={JSON.stringify(value)} value={JSON.stringify(value)}>
                        {String(value)}
                      </option>
                    ))}
                  </AppSelect>
                ) : field.type === 'boolean' ? (
                  <input type="checkbox" checked={values[key] ?? false} onChange={(e) => setField(key, e.target.checked)} />
                ) : field.type === 'array' ? (
                  <textarea
                    aria-label={field.title || key}
                    value={(values[key] ?? []).join('\n')}
                    onChange={(e) => setField(key, e.target.value.split('\n').filter(Boolean))}
                  />
                ) : (
                  <input
                    aria-label={field.title || key}
                    type={['number', 'integer'].includes(field.type) ? 'number' : field.format === 'password' || field.writeOnly ? 'password' : 'text'}
                    min={field.minimum}
                    max={field.maximum}
                    step={field.type === 'integer' ? 1 : 'any'}
                    required={approval.schema?.required?.includes(key)}
                    value={values[key] ?? ''}
                    onChange={(e) =>
                      setField(
                        key,
                        ['number', 'integer'].includes(field.type) ? (e.target.value === '' ? undefined : Number(e.target.value)) : e.target.value,
                      )
                    }
                  />
                )}
              </label>
            ))
          ) : (
            <>
              <p className="approval-hint">{label('Complete the requested JSON form.', '按服务要求填写表单（JSON）。')}</p>
              <button
                type="button"
                className="approval-details-toggle"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((open) => !open)}
              >
                <Icon name={detailsOpen ? 'chevron-down' : 'chevron-right'} />
                <span>{label('View field descriptions', '查看字段说明')}</span>
              </button>
              {detailsOpen && <pre className="approval-details-pre">{JSON.stringify(approval.schema, null, 2)}</pre>}
              <textarea
                className="approval-json-input"
                aria-label={label('MCP form', 'MCP 表单')}
                value={form}
                onChange={(e) => setForm(e.target.value)}
              />
            </>
          )}
        </div>
      ) : isQuestion ? (
        <div className="approval-questions">
          {approval.questions!.map((q) => (
            <fieldset key={q.id} className="approval-question-card">
              <legend>
                {q.header ? <span className="approval-question-tag">{q.header}</span> : null}
                <span>{q.question}</span>
              </legend>
              {!!q.options?.length && (
                <div className="approval-options">
                  {q.options.map((option) => {
                    const checked = answers[q.id]?.includes(option.label) ?? false
                    return (
                      <label key={option.label} className={`approval-option${checked ? ' is-checked' : ''}`}>
                        <input
                          type={q.multiSelect ? 'checkbox' : 'radio'}
                          name={q.id}
                          checked={checked}
                          onChange={(e) =>
                            setAnswers((previous) => ({
                              ...previous,
                              [q.id]: q.multiSelect
                                ? e.target.checked
                                  ? [...(previous[q.id] ?? []), option.label]
                                  : (previous[q.id] ?? []).filter((v) => v !== option.label)
                                : [option.label],
                            }))
                          }
                        />
                        <span className="approval-option-copy">
                          <strong>{option.label}</strong>
                          {option.description && <small>{option.description}</small>}
                        </span>
                      </label>
                    )
                  })}
                </div>
              )}
              {(q.isOther || !q.options?.length) && (
                <input
                  className="approval-other-input"
                  aria-label={`${label('Answer', '回答')} ${q.question}`}
                  type={q.isSecret ? 'password' : 'text'}
                  placeholder={label('Type your answer…', '输入回答…')}
                  value={answers[q.id]?.filter((v) => !q.options?.some((o) => o.label === v)).join(', ') ?? ''}
                  onChange={(e) => setAnswers((p) => ({ ...p, [q.id]: e.target.value ? [e.target.value] : [] }))}
                />
              )}
            </fieldset>
          ))}
        </div>
      ) : (
        <>
          {preview && !detailsOpen && (
            <div className={`approval-preview is-${preview.kind}`} title={preview.value}>
              {preview.kind === 'code' ? <code>{preview.value}</code> : <span>{preview.value}</span>}
            </div>
          )}
          {showDetails && detailsOpen && <pre className="approval-details-pre">{detailsJson}</pre>}
        </>
      )}

      {error && (
        <p className="approval-error" role="alert">
          {error}
        </p>
      )}

      <div className="approval-footer btn-row">
        {isToolConfirm && onEnableFullAccess && (
          <button
            type="button"
            className="btn approval-btn-full"
            disabled={sending}
            onClick={() => void submit('allow', true)}
          >
            <Icon name="shield" />
            <span>{label('Always allow (Full access)', '开启全权限并允许')}</span>
          </button>
        )}
        <div className="approval-footer-right">
          <button type="button" className="btn approval-btn-deny" disabled={sending} onClick={() => void submit('deny')}>
            {label('Deny', '拒绝')}
          </button>
          <button type="submit" className="btn primary approval-btn-allow" disabled={sending}>
            {sending ? <span className="spinner" /> : null}
            <span>
              {isQuestion || isForm
                ? label('Submit answers', '提交回答')
                : isAuth
                  ? label('Verification complete', '已完成验证')
                  : label('Allow once', '允许本次')}
            </span>
          </button>
        </div>
      </div>
    </form>
  )

  if (compact) return card

  return (
    <>
      <span ref={anchorRef} data-approval-portal-anchor="true" hidden />
      {workbenchDock ? createPortal(card, workbenchDock) : card}
    </>
  )
}
