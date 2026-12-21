import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react'
import type { BotBinding } from '../../../../shared/bot-workers'

export type SavedWorkflow = { id: string; name: string; kind: 'prompt' | 'workflow'; template?: string }
import type { ChatComposerChoice, ChatComposerTrigger, ChatSkill, ChatSkillRef } from '../../../../shared/bot-skills'
import { skillAccentHex, skillMatchesQuery } from '../../../../shared/bot-skills'
import { api } from '../../api'
import { BotAvatar } from '../BotAvatar'
import { ConnectedBotsContext, NativeBotDirectoryContext } from '../BotDirectory'
import { Icon } from '../Icon'
import '../../styles/native-composer.css'
import '../../styles/chats-skills.css'

export type NativeComposerGroupMember = {
  id: string
  name: string
  grokShape?: string
  grokColor?: string
  avatarUrl?: string
  description?: string
}

const choiceKey = (choice: ChatComposerChoice) => `${choice.trigger}:${choice.kind}:${choice.label}`
const choiceIcon = (choice: ChatComposerChoice) => choice.kind === 'app' ? 'plug' : choice.kind === 'skill' ? 'extensions' : 'tools'
type MenuCache = Partial<Record<ChatComposerTrigger, ChatComposerChoice[]>>

function useGrokMemberLookup(groupMembers?: NativeComposerGroupMember[]) {
  const nativeDirectory = useContext(NativeBotDirectoryContext)
  const connectedBots = useContext(ConnectedBotsContext)

  return useMemo(() => {
    const byName = new Map<string, BotBinding>()
    const register = (name: string | undefined, binding: BotBinding) => {
      const key = name?.trim().toLowerCase()
      if (!key || byName.has(key)) return
      byName.set(key, binding)
    }

    for (const member of groupMembers ?? []) {
      register(member.name, {
        provider: 'grok',
        remoteId: member.id,
        nativeId: member.id,
        kind: 'private',
        role: 'worker',
        grokShape: member.grokShape,
        grokColor: member.grokColor,
        avatarUrl: member.avatarUrl,
      })
    }

    for (const item of nativeDirectory) {
      if (item.provider === 'grok' && item.kind === 'private') {
        register(item.name, {
          provider: 'grok',
          remoteId: item.nativeId,
          nativeId: item.nativeId,
          kind: 'private',
          role: 'worker',
          grokShape: item.grokShape,
          grokColor: item.grokColor,
          avatarUrl: item.avatarUrl,
        })
      }
    }

    for (const group of connectedBots) {
      if (group.bot?.provider === 'grok' && group.bot.kind === 'private') {
        register(group.name, group.bot)
      }
    }

    return byName
  }, [connectedBots, groupMembers, nativeDirectory])
}

function resolveMemberBinding(
  choice: ChatComposerChoice,
  memberLookup: Map<string, BotBinding>,
): BotBinding | undefined {
  if (choice.trigger !== '@') return undefined
  const key = choice.label.trim().toLowerCase()
  const matched = memberLookup.get(key)
  if (matched) return matched
  if (choice.description === 'Grok Bot member' || choice.description === 'Grok Bot 群成员') {
    return {
      provider: 'grok',
      remoteId: choice.label,
      nativeId: choice.label,
      kind: 'private',
      role: 'worker',
    }
  }
  return undefined
}

export function useNativeComposerPicker({
  target,
  input,
  text,
  selections,
  update,
  autoRefresh = true,
  workflows,
  onPickWorkflow,
  localSkills,
  selectedSkills = [],
  onPickSkill,
  allowLocalAt = false,
}: {
  target?: { id: string; binding?: string | null; command: 'bot.composer-options' }
  input: RefObject<HTMLTextAreaElement | null>
  text: string
  selections: ChatComposerChoice[]
  update: (text: string, selections: ChatComposerChoice[]) => void
  autoRefresh?: boolean
  workflows?: SavedWorkflow[]
  onPickWorkflow?: (workflow:SavedWorkflow)=>void
  localSkills?: readonly ChatSkill[]
  selectedSkills?: readonly ChatSkillRef[]
  onPickSkill?: (skill: ChatSkill) => void
  allowLocalAt?: boolean
}) {
  const listId = useId()
  const [cursor, setCursor] = useState<number | null>(null)
  const [dismissed, setDismissed] = useState<string>()
  const [catalog, setCatalog] = useState<{ key: string; items: MenuCache }>()
  const [job, setJob] = useState<{ key: string; error?: true }>()
  const [active, setActive] = useState(0)
  const autoRefreshedKeys = useRef(new Set<string>())
  const id = target?.id
  const command = target?.command
  const catalogKey = id && command ? JSON.stringify([command, id, target?.binding]) : undefined
  const currentCatalog = useRef(catalogKey)
  currentCatalog.current = catalogKey
  const startOfQuery = Math.min(cursor ?? text.length, text.length)
  const match = /(?:^|[\s(])([@/])([\p{L}\p{N}_-]{0,80})$/u.exec(text.slice(0, startOfQuery))
  const trigger = match?.[1] as ChatComposerTrigger | undefined
  const query = match?.[2] ?? ''
  const supportsLocalAt = Boolean(allowLocalAt && onPickSkill)
  const effectiveCatalogKey = catalogKey ?? (supportsLocalAt && trigger === '@' ? 'local-skills-only' : undefined)
  const menuKey = effectiveCatalogKey && trigger ? JSON.stringify([effectiveCatalogKey, trigger]) : undefined
  const key = menuKey ? JSON.stringify([menuKey, query, startOfQuery]) : undefined
  const hasCapacity = trigger === '@' ? selections.length < 6 || selectedSkills.length < 10 : selections.length < 6
  const open = Boolean(key && key !== dismissed && hasCapacity)
  const ready = trigger && catalogKey && catalog?.key === catalogKey ? catalog?.items[trigger] : undefined
  const skillChoices = useMemo(() => {
    if (!open || trigger !== '@' || !supportsLocalAt || !localSkills?.length) return []
    const pickedSlugs = new Set(selectedSkills.map((s) => s.slug.toLowerCase()))
    return localSkills.filter((skill) => !pickedSlugs.has(skill.slug.toLowerCase()) && skillMatchesQuery(skill, query))
  }, [open, trigger, supportsLocalAt, localSkills, selectedSkills, query])
  const choices = useMemo(
    () =>
      open && catalogKey
        ? ready?.filter(
            (item) =>
              (item.label.toLowerCase().replaceAll('_','-').includes(query.toLowerCase().replaceAll('_','-')) ||
                (item.description || '').toLowerCase().includes(query.toLowerCase())) &&
              !selections.some((choice) => choiceKey(choice) === choiceKey(item)),
          ) ?? []
        : [],
    [open, catalogKey, ready, query, selections],
  )
  const workflowChoices = open && trigger === '@' && supportsLocalAt
    ? (workflows ?? []).filter(w=>w.name.toLowerCase().includes(query.toLowerCase())) : []
  const localCount = skillChoices.length + workflowChoices.length
  const totalCount = localCount + choices.length
  const clampedActive = totalCount > 0 ? Math.min(active, totalCount - 1) : 0
  const selectedSkill = clampedActive < skillChoices.length ? skillChoices[clampedActive] : undefined
  const selectedWorkflow = workflowChoices[clampedActive - skillChoices.length]
  const selected = clampedActive >= localCount ? choices[clampedActive - localCount] : undefined
  const [refreshId,reload] = useState(0)
  const refreshing = Boolean(catalogKey && menuKey && job?.key === menuKey && !job.error)

  useEffect(() => {
    if (!catalogKey || !id || !command) return
    let stale = false
    for (const trig of ['@', '/'] as const) {
      void api.call<ChatComposerChoice[]>(command, { id, trigger: trig }).catch(() => []).then(items => {
        if (stale) return
        setCatalog(previous => {
          const current = previous?.key === catalogKey ? previous.items : {}
          return { key: catalogKey, items: { ...current, [trig]: items } }
        })
      })
    }
    return () => { stale = true }
  }, [catalogKey, command, id, refreshId])

  const refreshTrigger = useCallback(async (targetTrigger: ChatComposerTrigger, targetQuery = '') => {
    if (!catalogKey || !id || !command) return
    const tKey = JSON.stringify([catalogKey, targetTrigger])
    setJob((prev) => (prev?.key === tKey && !prev.error ? prev : { key: tKey }))
    try {
      const refreshed = await api.call<ChatComposerChoice[]>(command, {
        id,
        trigger: targetTrigger,
        query: targetQuery,
        refresh: true,
      })
      const items = targetQuery
        ? await api.call<ChatComposerChoice[]>(command, { id, trigger: targetTrigger })
        : refreshed
      if (currentCatalog.current === catalogKey) {
        setCatalog((previous) => ({
          key: catalogKey,
          items: { ...(previous?.key === catalogKey ? previous.items : {}), [targetTrigger]: items },
        }))
      }
      setJob((previous) => (previous?.key === tKey ? undefined : previous))
    } catch {
      setJob((previous) => (previous?.key === tKey ? { key: tKey, error: true } : previous))
    }
  }, [catalogKey, command, id])

  const refresh = useCallback(async () => {
    if (!trigger || refreshing) return
    await refreshTrigger(trigger, query)
  }, [trigger, query, refreshing, refreshTrigger])

  // Auto-load live Chrome native options the very first time the user opens @ or / if cache is empty.
  useEffect(() => {
    if (!autoRefresh || !open || !menuKey || !trigger || !ready || ready.length > 0 || refreshing || localCount) return
    if (autoRefreshedKeys.current.has(menuKey)) return
    autoRefreshedKeys.current.add(menuKey)
    void refreshTrigger(trigger, '')
  }, [autoRefresh, open, menuKey, trigger, ready, refreshing, refreshTrigger, localCount])

  const cachedFor = useCallback(
    (trig: ChatComposerTrigger): ChatComposerChoice[] =>
      catalog && catalog.key === catalogKey ? catalog.items[trig] ?? [] : [],
    [catalog, catalogKey],
  )

  function sync(element: HTMLTextAreaElement) {
    setCursor(element.selectionStart)
    setDismissed(undefined)
    setActive(0)
  }

  function pick(choice: ChatComposerChoice) {
    const start = trigger ? startOfQuery - query.length - 1 : text.length
    const prefix = trigger ? text.slice(0, start) : text.trim().startsWith('/') ? '' : text
    const suffix = trigger ? text.slice(startOfQuery) : ''
    const next = prefix + (!prefix || /\s$/.test(prefix) ? suffix.replace(/^ /, '') : suffix)
    const alreadyPicked = selections.some((item) => choiceKey(item) === choiceKey(choice))
    update(next, alreadyPicked ? selections : [...selections, choice])
    setDismissed(key)
    setCursor(prefix.length)
    requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true })
      input.current?.setSelectionRange(prefix.length, prefix.length)
    })
  }

  function pickWorkflow(item: SavedWorkflow) {
    const start = startOfQuery - query.length - 1
    const insert = item.kind === 'prompt' ? (item.template ?? '') : ''
    update(text.slice(0,start) + insert + text.slice(startOfQuery),selections)
    setDismissed(key)
    setCursor(start+insert.length)
    if (item.kind === 'workflow') onPickWorkflow?.(item)
    else requestAnimationFrame(()=>{
      input.current?.focus({preventScroll:true})
      input.current?.setSelectionRange(start+insert.length,start+insert.length)
    })
  }

  function pickSkill(skill: ChatSkill) {
    if (!onPickSkill) return
    const start = trigger ? startOfQuery - query.length - 1 : text.length
    const prefix = trigger ? text.slice(0, start) : text
    const suffix = trigger ? text.slice(startOfQuery) : ''
    const next = prefix + (!prefix || /\s$/.test(prefix) ? suffix.replace(/^ /, '') : suffix)
    update(next, selections)
    onPickSkill(skill)
    setDismissed(key)
    setCursor(prefix.length)
    requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true })
      input.current?.setSelectionRange(prefix.length, prefix.length)
    })
  }

  function openWith(symbol: ChatComposerTrigger) {
    const at = input.current?.selectionStart ?? text.length
    const prefix = at && !/\s/.test(text[at - 1]) ? ' ' : ''
    const next = at + prefix.length + 1
    update(text.slice(0, at) + prefix + symbol + text.slice(at), selections)
    setDismissed(undefined)
    setActive(0)
    setCursor(next)
    requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true })
      input.current?.setSelectionRange(next, next)
    })
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>, allowFallback = false) {
    if (!open) return false
    if (event.key === 'Escape') {
      setDismissed(key)
    } else if (totalCount && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      const next = (clampedActive + (event.key === 'ArrowDown' ? 1 : -1) + totalCount) % totalCount
      setActive(next)
      document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' })
    } else if ((selectedSkill || selectedWorkflow || selected) && !event.shiftKey && (event.key === 'Tab' || event.key === 'Enter')) {
      if (selectedWorkflow) pickWorkflow(selectedWorkflow)
      else if (selectedSkill) pickSkill(selectedSkill)
      else if (selected) pick(selected)
    } else if (allowFallback || ready || !catalogKey || event.shiftKey || event.key !== 'Enter') {
      return false
    }
    event.preventDefault()
    event.stopPropagation()
    return true
  }

  return {
    open,
    trigger,
    listId,
    selected,
    selectedSkill,
    selectedWorkflow,
    pickWorkflow,
    reload:()=>reload(n=>n+1),
    workflowChoices,
    skillChoices,
    choices,
    hasRemoteTarget: Boolean(catalogKey),
    cachedFor,
    loading: Boolean(catalogKey && !ready),
    refreshing,
    refresh,
    refreshTrigger,
    error: catalogKey && menuKey && job?.key === menuKey && job.error,
    pick,
    pickSkill,
    sync,
    openWith,
    onKeyDown,
    close: () => setDismissed(key),
    remove: (choice: ChatComposerChoice) =>
      update(text, selections.filter((item) => choiceKey(item) !== choiceKey(choice))),
  }
}

export function NativeComposerOptions({
  picker,
  isZh,
  nativeEngine = false,
  providerLabel,
  groupMembers,
  hasDraftToSave = false,
  onSaveDraftAsSkill,
  onOpenSkillModal,
}: {
  picker: ReturnType<typeof useNativeComposerPicker>
  isZh: boolean
  nativeEngine?: boolean
  providerLabel?: string
  groupMembers?: NativeComposerGroupMember[]
  hasDraftToSave?: boolean
  onSaveDraftAsSkill?: () => void
  onOpenSkillModal?: (mode: 'browse' | 'create') => void
}) {
  const memberLookup = useGrokMemberLookup(groupMembers)
  const cloudPrefix = providerLabel?.trim() || (isZh ? '云端' : 'Cloud')

  const grouped = useMemo(() => {
    const members: Array<{ item: ChatComposerChoice; binding: BotBinding }> = []
    const remaining: ChatComposerChoice[] = []

    for (const item of picker.choices) {
      const memberBinding = resolveMemberBinding(item, memberLookup)
      if (memberBinding) {
        members.push({ item, binding: memberBinding })
      } else {
        remaining.push(item)
      }
    }

    const groups: Array<{
      kind: 'member' | 'app' | 'skill' | 'tool'
      title: string
      items: Array<{ item: ChatComposerChoice; memberBinding?: BotBinding }>
    }> = []

    if (members.length > 0) {
      groups.push({
        kind: 'member',
        title: isZh ? `${cloudPrefix} 原生群成员 (@)` : `${cloudPrefix} Native Members (@)`,
        items: members.map(({ item, binding }) => ({ item, memberBinding: binding })),
      })
    }

    const order: ('app' | 'skill' | 'tool')[] = ['app', 'skill', 'tool']
    for (const kind of order) {
      const items = remaining.filter((item) => item.kind === kind)
      if (items.length > 0) {
        groups.push({
          kind,
          title:
            kind === 'app'
              ? isZh ? `${cloudPrefix} 云端原生 @ 应用与插件` : `${cloudPrefix} Cloud-Native @ Apps`
              : kind === 'skill'
                ? isZh ? `${cloudPrefix} 云端原生技能` : `${cloudPrefix} Cloud-Native Skills`
                : isZh ? `${cloudPrefix} 云端原生指令` : `${cloudPrefix} Cloud-Native Commands`,
          items: items.map((item) => ({ item })),
        })
      }
    }

    return groups
  }, [picker.choices, memberLookup, isZh, cloudPrefix])

  if (!picker.open) return null
  const isSlash = picker.trigger === '/'
  const isAt = picker.trigger === '@'
  const hasSkills = isAt && picker.skillChoices.length > 0
  const label = isSlash
    ? isZh ? `${cloudPrefix} 原生指令 (/)` : `${cloudPrefix} Commands (/)`
    : picker.hasRemoteTarget
      ? isZh ? '本地内容与网页应用' : 'Saved items & apps'
      : isZh ? '本软件 · 通用 Skill' : 'Universal @Skills'
  const refreshLabel = nativeEngine ? (isZh ? '同步云端' : 'Sync Cloud') : (isZh ? '同步云端' : 'Sync Cloud')

  return <div className="native-composer-options" data-chats-at-popover="true">
    <header className="native-composer-options-header">
      <strong>{label}</strong>
      <div className="native-composer-header-actions">
        {isAt && hasDraftToSave && onSaveDraftAsSkill && (
          <button
            type="button"
            className="native-composer-skill-action is-save-draft"
            data-at-save-draft-skill="true"
            title={isZh ? '将当前草稿保存为跨厂商通用 Skill' : 'Save current draft as a Universal @Skill'}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              picker.close()
              onSaveDraftAsSkill()
            }}
          >
            <Icon name="sparkle" />
            <span>{isZh ? '存草稿' : 'Save Draft'}</span>
          </button>
        )}
        {isAt && onOpenSkillModal && (
          <>
            <button
              type="button"
              className="native-composer-skill-action is-primary"
              data-at-create-skill="true"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                picker.close()
                onOpenSkillModal('create')
              }}
            >
              <Icon name="add" />
              <span>{isZh ? '新建' : 'New'}</span>
            </button>
            <button
              type="button"
              className="native-composer-skill-action"
              data-at-manage-skills="true"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                picker.close()
                onOpenSkillModal('browse')
              }}
            >
              <Icon name="sliders" />
              <span>{isZh ? '管理' : 'Manage'}</span>
            </button>
          </>
        )}
        {picker.hasRemoteTarget && (
          <button type="button" disabled={picker.refreshing} onMouseDown={event => event.preventDefault()} onClick={() => void picker.refresh()}>
            <Icon name="refresh" />
            {picker.refreshing ? (isZh ? '读取中…' : 'Syncing…') : refreshLabel}
          </button>
        )}
      </div>
    </header>
    {picker.error && !hasSkills && <p role="status">{nativeEngine
      ? (isZh ? '云端原生列表读取失败，请确认已在应用内登录该平台后重试。' : 'Cloud sync failed. Make sure you are signed in to this provider and retry.')
      : (isZh ? '云端原生列表读取失败，请确认已连接并登录该网页后重试。' : 'Cloud sync failed. Make sure you are connected and signed in.')}</p>}
    <div className="native-composer-options-list" id={picker.listId} role="listbox" aria-label={label}>
    {hasSkills && (
      <div className="native-composer-group is-local-skills" data-at-source="local">
        <div className="native-composer-group-title is-local">
          <span>{isZh ? '本软件 · 通用 Skill（全厂商复用）' : 'Aexus Universal Skills (All LLMs)'}</span>
          <span className="native-composer-source-pill is-local">{isZh ? '本软件负责' : 'Aexus Local'}</span>
        </div>
        {picker.skillChoices.map((skill, idx) => (
          <button
            key={`local-skill:${skill.id}`}
            id={`${picker.listId}-${idx}`}
            type="button"
            role="option"
            className="is-local-skill-option"
            data-chats-skill-option={skill.slug}
            data-at-source="local"
            aria-selected={picker.selectedSkill === skill}
            style={{ '--skill-accent': skillAccentHex(skill.accent) } as CSSProperties}
            title={
              isZh
                ? `由本软件打包指令，所有 LLM 厂商通用：@${skill.slug}${skill.description ? ` — ${skill.description}` : ''}`
                : `Managed by Aexus Bot across all LLMs: @${skill.slug}${skill.description ? ` — ${skill.description}` : ''}`
            }
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => picker.pickSkill(skill)}
          >
            <span className="native-composer-skill-orb" aria-hidden="true">
              <Icon name={skill.icon || 'sparkle'} />
            </span>
            <span className="native-composer-option-copy">
              <strong>
                {skill.name}
                <span className="native-composer-option-slug">@{skill.slug}</span>
              </strong>
              {skill.description && <span className="native-composer-option-desc">{skill.description}</span>}
            </span>
            <small className="native-composer-item-badge is-local">{isZh ? '本软件通用' : 'Aexus'}</small>
          </button>
        ))}
      </div>
    )}
    {!!picker.workflowChoices.length && <div className="native-composer-group is-local-skills" data-at-source="workflows">
      <div className="native-composer-group-title is-local">{isZh ? '工作流与提示词' : 'Workflows & prompts'}</div>
      {picker.workflowChoices.map((item,index)=><button key={item.id} type="button" role="option"
        id={`${picker.listId}-${picker.skillChoices.length+index}`} data-flow-option={item.id}
        aria-selected={picker.selectedWorkflow===item} className="is-local-skill-option"
        onMouseDown={e=>e.preventDefault()} onClick={()=>picker.pickWorkflow(item)}>
        <span className="native-composer-skill-orb"><Icon name={item.kind==='prompt'?'edit':'layers'}/></span>
        <span className="native-composer-option-copy"><strong>{item.name}</strong>
          <span className="native-composer-option-desc">{(item.template ?? '').slice(0,90)}</span></span>
        <small className="native-composer-item-badge is-local">{item.kind==='prompt'?(isZh?'插入草稿':'Insert'):(isZh?'预览':'Preview')}</small>
      </button>)}
    </div>}
    {grouped.map((group) => (
      <div
        key={group.kind}
        className={`native-composer-group is-cloud-native${group.kind === 'member' ? ' is-members' : ''}`}
        data-at-source="cloud"
      >
        <div className="native-composer-group-title is-cloud">
          <span>{group.title}</span>
          <span className="native-composer-source-pill is-cloud">{isZh ? '云端原生' : 'Cloud Native'}</span>
        </div>
        {group.items.map(({ item, memberBinding }) => {
          const flatIndex = picker.skillChoices.length + picker.workflowChoices.length + picker.choices.indexOf(item)
          const description =
            memberBinding && (item.description === 'Grok Bot member' || item.description === 'Grok Bot 群成员')
              ? (isZh ? 'Grok Bot 群成员' : 'Grok Bot member')
              : item.description
          const cloudBadge = memberBinding
            ? (isZh ? '云端成员' : 'Cloud Bot')
            : item.kind === 'app'
              ? (isZh ? '云端插件' : 'Cloud App')
              : item.kind === 'skill'
                ? (isZh ? '云端技能' : 'Cloud Skill')
                : (isZh ? '云端指令' : 'Cloud Cmd')
          return (
            <button
              key={choiceKey(item)}
              id={`${picker.listId}-${flatIndex}`}
              type="button"
              role="option"
              data-at-source="cloud"
              data-cloud-option={item.label}
              aria-selected={picker.selected === item}
              className={`is-cloud-option${memberBinding ? ' is-group-member' : ''}`}
              title={
                isZh
                  ? `${cloudPrefix} 云端原生功能：直接调用官网 ${item.trigger}${item.label}`
                  : `${cloudPrefix} cloud-native feature: invokes official ${item.trigger}${item.label} directly`
              }
              onMouseDown={event => event.preventDefault()}
              onClick={() => picker.pick(item)}
            >
              {memberBinding ? (
                <span className="native-composer-member-avatar" aria-hidden="true">
                  <BotAvatar provider="grok" bot={memberBinding} state="idle" />
                </span>
              ) : (
                <span className="native-composer-cloud-orb" aria-hidden="true">
                  <Icon name={choiceIcon(item)} />
                </span>
              )}
              <span className="native-composer-option-copy">
                <strong>{item.label}</strong>
                {description && <span className="native-composer-option-desc">{description}</span>}
              </span>
              <small className="native-composer-item-badge is-cloud">{cloudBadge}</small>
            </button>
          )
        })}
      </div>
    ))}
    </div>
    {!picker.skillChoices.length && !picker.workflowChoices.length && !picker.choices.length && !picker.error && <p role="status">{picker.refreshing
      ? (isZh ? '正在读取云端原生插件与技能列表…' : 'Reading live cloud-native apps & skills…')
      : picker.loading ? (isZh ? '正在加载…' : 'Loading…')
      : isAt && onOpenSkillModal
        ? (isZh ? '还没有匹配的通用 Skill 或云端原生项，点击上方「新建」或「存草稿」即可创建全厂商通用的 @Skill。' : 'No matching universal skills or cloud items — click "New" or "Save Draft" above to create a cross-LLM @Skill.')
        : (isZh ? '当前没有匹配项，点击右上角同步按钮刷新云端列表。' : 'No matching items. Click Sync Cloud above to refresh.')}</p>}
  </div>
}

export function NativeComposerChips({
  selections,
  isZh,
  providerLabel,
  onRemove,
  groupMembers,
}: {
  selections: ChatComposerChoice[]
  isZh: boolean
  providerLabel?: string
  onRemove: (choice: ChatComposerChoice) => void
  groupMembers?: NativeComposerGroupMember[]
}) {
  const memberLookup = useGrokMemberLookup(groupMembers)
  if (!selections.length) return null
  const cloudPrefix = providerLabel?.trim()
  return <div className="native-composer-chips" data-cloud-native-chips="true" aria-label={isZh ? '已选云端原生功能' : 'Selected cloud-native items'}>
    {selections.map(choice => {
      const memberBinding = resolveMemberBinding(choice, memberLookup)
      const originLabel = memberBinding
        ? (isZh ? '云端成员' : 'Cloud Bot')
        : choice.kind === 'skill'
          ? cloudPrefix
            ? (isZh ? `${cloudPrefix} 云端技能` : `${cloudPrefix} Cloud Skill`)
            : (isZh ? '云端技能' : 'Cloud Skill')
          : cloudPrefix
            ? (isZh ? `${cloudPrefix} 云端` : `${cloudPrefix} Cloud`)
            : (isZh ? '云端原生' : 'Cloud Native')
      return <span
        className={`native-composer-chip is-cloud-native${memberBinding ? ' is-group-member' : ''}`}
        data-chip-origin="cloud"
        data-cloud-chip={choice.label}
        title={
          isZh
            ? `云端原生 @：直接触发 ${cloudPrefix || '远端平台'} 官方 ${choice.trigger}${choice.label}（非本软件本地技能）`
            : `Cloud-native @: triggers official ${cloudPrefix || 'remote provider'} ${choice.trigger}${choice.label} directly`
        }
        key={choiceKey(choice)}
      >
        {memberBinding ? (
          <span className="native-composer-chip-avatar" aria-hidden="true">
            <BotAvatar provider="grok" bot={memberBinding} state="idle" />
          </span>
        ) : (
          <span className="native-composer-chip-cloud-orb" aria-hidden="true">
            <Icon name={choiceIcon(choice)} />
          </span>
        )}
        <span className="native-composer-chip-label">{choice.trigger}{choice.label}</span>
        <small className="native-composer-chip-origin">{originLabel}</small>
        <button type="button" aria-label={`${isZh ? '移除' : 'Remove'} ${choice.label}`} onClick={() => onRemove(choice)}><Icon name="close" /></button>
      </span>
    })}
  </div>
}
