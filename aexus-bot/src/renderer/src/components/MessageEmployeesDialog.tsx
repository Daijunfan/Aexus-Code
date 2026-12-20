import { useMemo, useState } from 'react'
import { formatHostLabel, resolveEmployeeHost, shortTailPath } from '../../../shared/employee-host'
import { engineDefinition } from '../../../shared/engines'
import { rolePolicy } from '../../../shared/roles'
import { employeeReady, type Store, type StoredSession } from '../../../shared/types'
import { api } from '../api'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { useAvatarCatalog, useEmployeesMap } from '../state/appStore'
import { EmployeePortrait } from './EmployeePortrait'
import { Icon } from './Icon'
import { MessageWorkspace } from './MessageWorkspace'
import { EmployeeHostBadge } from './StorageHostBadge'
import { useCloudHosts } from './useCloudHosts'
import '../styles/runtime-settings.css'

type HostFilterOption = {
  key: string
  label: string
  isRemote: boolean
  count: number
}

export function MessageEmployeesDialog({
  store,
  onClose,
  onNew,
  onOpen,
  onEdit,
  onClone,
  onMigrate,
  onRemove,
}: {
  store?: Store
  onClose: () => void
  onNew: () => void
  onOpen: (card: StoredSession) => void
  onEdit: (card: StoredSession) => void
  onClone?: (card: StoredSession) => void
  onMigrate?: (card: StoredSession) => void
  onRemove: (card: StoredSession) => void
}) {
  useI18n()
  useAvatarCatalog()
  const employeesMap = useEmployeesMap()
  const isZh = interfaceLanguage() === 'zh-CN'
  const [query, setQuery] = useState('')
  const [hostFilter, setHostFilter] = useState<string>('all')
  const { hostById } = useCloudHosts(true)

  const activeCards = useMemo(
    () => (store?.sessions ?? Array.from(employeesMap.values())).filter((card) => !card.deleting),
    [store?.sessions, employeesMap],
  )

  const hostFilters = useMemo<HostFilterOption[]>(() => {
    const groups = new Map<string, HostFilterOption>()
    let localCount = 0
    for (const card of activeCards) {
      const info = resolveEmployeeHost(card, hostById)
      if (!info.isCloud) {
        localCount += 1
        continue
      }
      const existing = groups.get(info.filterKey)
      if (existing) {
        existing.count += 1
      } else {
        groups.set(info.filterKey, {
          key: info.filterKey,
          label: formatHostLabel(info, { isZh }),
          isRemote: true,
          count: 1,
        })
      }
    }
    const remoteOptions = [...groups.values()].sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label),
    )
    return [
      { key: 'all', label: isZh ? '全部' : 'All', isRemote: false, count: activeCards.length },
      { key: 'local', label: isZh ? '本机' : 'Local', isRemote: false, count: localCount },
      ...remoteOptions,
    ]
  }, [activeCards, hostById, isZh])

  const effectiveFilter =
    hostFilter === 'all' || hostFilters.some((opt) => opt.key === hostFilter) ? hostFilter : 'all'

  const shown = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return activeCards.filter((card) => {
      const info = resolveEmployeeHost(card, hostById)
      if (effectiveFilter !== 'all' && info.filterKey !== effectiveFilter) return false
      if (!needle) return true
      const haystack = [
        card.title,
        card.cwd,
        card.engine,
        card.model,
        card.clonedContext?.sourceTitle,
        info.isCloud ? 'cloud 云端' : 'local 本机',
        info.hostName,
        info.hostAddress,
      ]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase()
      return haystack.includes(needle)
    })
  }, [activeCards, hostById, effectiveFilter, query])

  const localTotal = hostFilters.find((f) => f.key === 'local')?.count ?? 0
  const cloudTotal = activeCards.length - localTotal
  const subtitle = isZh
    ? `共 ${activeCards.length} 名 · 本机 ${localTotal} · 云端 ${cloudTotal}`
    : `${activeCards.length} total · ${localTotal} local · ${cloudTotal} cloud`

  return (
    <MessageWorkspace
      className="message-employees-dialog"
      size="lg"
      title={uiText('Manage employees')}
      subtitle={subtitle}
      icon="person"
      closeLabel={uiText('Close')}
      onClose={onClose}
      scroll={false}
      actions={
        <button
          className="message-workspace-primary-action"
          onClick={() => {
            onClose()
            onNew()
          }}
        >
          <Icon name="add" />
          {uiText('Add Employee')}
        </button>
      }
    >
      <label className="group-member-search">
        <Icon name="search" />
        <input
          type="search"
          aria-label={uiText('Search employees')}
          placeholder={isZh ? '搜索员工名、主机（如 bupt208 / 本机）、模型或路径…' : uiText('Search employees')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>

      {hostFilters.length > 2 && (
        <div
          className="employee-host-filter-bar"
          role="group"
          aria-label={isZh ? '按执行主机筛选员工' : 'Filter employees by host'}
        >
          {hostFilters.map((opt) => (
            <button
              key={opt.key}
              type="button"
              className={`employee-host-filter-pill${opt.isRemote ? ' is-remote' : ''}`}
              aria-pressed={effectiveFilter === opt.key}
              data-host-filter={opt.key}
              onClick={() => setHostFilter(opt.key)}
            >
              {opt.key === 'local' && <Icon name="device-desktop" />}
              {opt.isRemote && <Icon name="server" />}
              <span>{opt.label}</span>
              <small>{opt.count}</small>
            </button>
          ))}
        </div>
      )}

      <div className="message-employees-list">
        {shown.map((card) => (
          <div className="message-employee-row" key={card.id} data-employee-row={card.id}>
            <button
              className="message-employee-open"
              onClick={() => {
                onClose()
                onOpen(card)
              }}
            >
              <EmployeePortrait employeeId={card.id} avatar={card.avatar} color={card.color} />
              <span style={{ minWidth: 0, flex: 1 }}>
                <strong className="message-employee-title-line">
                  <span>{card.title}</span>
                  <EmployeeHostBadge employee={card} hosts={hostById} size="xs" />
                </strong>
                <small className="message-employee-meta" title={card.cwd}>
                  {uiText(rolePolicy(card.managementRole).label)} · {engineDefinition(card.engine).label}
                  {card.model ? ` · ${card.model}` : ''}
                  {card.cwd ? ` · ${shortTailPath(card.cwd)}` : ''}
                </small>
              </span>
            </button>
            {onMigrate && (
              <button
                aria-label={uiText('Migrate {0}', [card.title])}
                title={uiText('Migrate host / storage…')}
                disabled={!employeeReady(card)}
                onClick={() => {
                  onClose()
                  onMigrate(card)
                }}
              >
                <Icon name="arrow-swap" />
              </button>
            )}
            <button
              aria-label={uiText('Clone {0}', [card.title])}
              title={uiText('Clone employee')}
              disabled={!employeeReady(card)}
              onClick={() => {
                onClose()
                if (onClone) onClone(card)
                else void api.call('view.open', { kind: 'clone', employee: card.id })
              }}
            >
              <Icon name="git-branch" />
            </button>
            <button
              aria-label={uiText('Edit {0}', [card.title])}
              title={uiText('Edit employee')}
              onClick={() => {
                onClose()
                onEdit(card)
              }}
            >
              <Icon name="edit" />
            </button>
            <button
              className="employee-row-delete"
              aria-label={uiText('Delete {0}', [card.title])}
              title={uiText('Delete employee')}
              onClick={() => onRemove(card)}
            >
              <Icon name="trash" />
            </button>
          </div>
        ))}
        {!shown.length && <p className="message-workspace-empty">{uiText('No employees match your search.')}</p>}
      </div>
    </MessageWorkspace>
  )
}
