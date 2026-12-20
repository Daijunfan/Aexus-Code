import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  CHAT_SKILL_ACCENT_OPTIONS,
  CHAT_SKILL_ICON_OPTIONS,
  CHAT_SKILL_STARTER_TEMPLATES,
  deriveSkillSlug,
  normalizeSkillSlug,
  skillAccentHex,
  skillMatchesQuery,
  type ChatSkill,
  type ChatSkillAccentId,
  type ChatSkillIconId,
  type ChatSkillStarterTemplate,
} from '../../../../shared/bot-skills'
import { usePortalContainer } from '../../runtime/hostContext'
import { Icon } from '../Icon'
import type { SaveChatSkillInput } from './useChatSkills'
import '../../styles/chats-skills.css'

export type ChatSkillModalDraft = {
  name?: string
  description?: string
  instructions?: string
}

type ChatsSkillModalProps = {
  theme?: 'light' | 'dark'
  isZh: boolean
  skills: ChatSkill[]
  initialMode?: 'browse' | 'create'
  initialSkillId?: string | null
  initialDraft?: ChatSkillModalDraft | null
  onSave: (input: SaveChatSkillInput) => Promise<ChatSkill>
  onDelete: (id: string) => Promise<void>
  onPickSkill?: (skill: ChatSkill) => void
  onClose: () => void
}

export const ChatsSkillModal = memo(function ChatsSkillModal({
  theme = 'light',
  isZh,
  skills,
  initialMode = 'browse',
  initialSkillId = null,
  initialDraft = null,
  onSave,
  onDelete,
  onPickSkill,
  onClose,
}: ChatsSkillModalProps) {
  const portalContainer = usePortalContainer()
  const [search, setSearch] = useState('')
  const [editingId, setEditingId] = useState<string | 'new'>(() => {
    if (initialMode === 'create' || initialDraft) return 'new'
    if (initialSkillId && skills.some((s) => s.id === initialSkillId)) return initialSkillId
    return skills[0]?.id ?? 'new'
  })
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState('')
  const [instructions, setInstructions] = useState('')
  const [icon, setIcon] = useState<ChatSkillIconId>('sparkle')
  const [accent, setAccent] = useState<ChatSkillAccentId>('violet')
  const [pinned, setPinned] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)

  const activeSkill = useMemo(
    () => (editingId !== 'new' ? skills.find((s) => s.id === editingId) ?? null : null),
    [editingId, skills],
  )

  const draftAppliedRef = useRef(false)
  const populateForm = useCallback((skill: ChatSkill | null, draft?: ChatSkillModalDraft | null) => {
    setError(null)
    setConfirmDelete(false)
    if (!skill) {
      const prefillName = draft?.name?.trim() || ''
      const prefillDesc = draft?.description?.trim() || ''
      const prefillInstructions = draft?.instructions?.trim() || ''
      setName(prefillName)
      setSlug(prefillName ? deriveSkillSlug(prefillName) : '')
      setSlugTouched(false)
      setDescription(prefillDesc)
      setCategory('')
      setInstructions(prefillInstructions)
      setIcon('sparkle')
      setAccent('violet')
      setPinned(false)
      return
    }
    setName(skill.name)
    setSlug(skill.slug)
    setSlugTouched(true)
    setDescription(skill.description ?? '')
    setCategory(skill.category ?? '')
    setInstructions(skill.instructions)
    setIcon(skill.icon)
    setAccent(skill.accent)
    setPinned(Boolean(skill.pinned))
  }, [])

  useEffect(() => {
    if (!activeSkill && initialDraft && !draftAppliedRef.current) {
      draftAppliedRef.current = true
      populateForm(null, initialDraft)
      return
    }
    populateForm(activeSkill)
  }, [activeSkill, initialDraft, populateForm])

  useEffect(() => {
    if (editingId === 'new') {
      requestAnimationFrame(() => nameInputRef.current?.focus())
    }
  }, [editingId])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const filteredSkills = useMemo(
    () => skills.filter((s) => skillMatchesQuery(s, search)),
    [skills, search],
  )

  const previewSlug = normalizeSkillSlug(slug || deriveSkillSlug(name)) || 'my-skill'
  const previewName = name.trim() || (isZh ? '未命名技能' : 'Untitled Skill')
  const previewAccentHex = skillAccentHex(accent)

  const applyStarterTemplate = (tpl: ChatSkillStarterTemplate) => {
    setEditingId('new')
    setError(null)
    setConfirmDelete(false)
    setName(isZh ? tpl.nameZh : tpl.nameEn)
    setSlug(tpl.slug)
    setSlugTouched(true)
    setDescription(isZh ? tpl.descriptionZh : tpl.descriptionEn)
    setCategory(isZh ? tpl.categoryZh : tpl.categoryEn)
    setInstructions(isZh ? tpl.instructionsZh : tpl.instructionsEn)
    setIcon(tpl.icon)
    setAccent(tpl.accent)
    setPinned(false)
  }

  const handleSave = async (attachAfterSave = false) => {
    const trimmedName = name.trim()
    const cleanSlug = normalizeSkillSlug(slug || deriveSkillSlug(trimmedName))
    const trimmedInstructions = instructions.trim()
    if (!trimmedName) {
      setError(isZh ? '请填写技能名称' : 'Enter a Skill name.')
      return
    }
    if (!cleanSlug) {
      setError(isZh ? '请填写有效的 @触发代号（字母、数字、中文、- 或 _）' : 'Enter a valid @slug handle.')
      return
    }
    if (!trimmedInstructions) {
      setError(isZh ? '请填写发送给模型的技能指令内容' : 'Enter the prompt instructions for this Skill.')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const saved = await onSave({
        ...(activeSkill ? { id: activeSkill.id, expectedRevision: activeSkill.revision } : {}),
        slug: cleanSlug,
        name: trimmedName,
        description: description.trim(),
        category: category.trim(),
        instructions: trimmedInstructions,
        icon,
        accent,
        pinned,
      })
      setEditingId(saved.id)
      if (attachAfterSave && onPickSkill) {
        onPickSkill(saved)
        onClose()
      }
    } catch (cause) {
      setError((cause as Error).message || String(cause))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!activeSkill) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setDeleting(true)
    setError(null)
    try {
      const nextFallback = skills.find((s) => s.id !== activeSkill.id)?.id ?? 'new'
      await onDelete(activeSkill.id)
      setEditingId(nextFallback)
      setConfirmDelete(false)
    } catch (cause) {
      setError((cause as Error).message || String(cause))
    } finally {
      setDeleting(false)
    }
  }

  const modalNode = (
    <div
      className="chats-skill-modal-backdrop"
      data-theme={theme}
      data-chats-skill-modal="true"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="chats-skill-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="chats-skill-modal-title"
        style={{ '--skill-accent': previewAccentHex } as React.CSSProperties}
      >
        <header className="chats-skill-modal-head">
          <div className="chats-skill-modal-head-copy">
            <span className="chats-skill-modal-head-orb" aria-hidden="true">
              <Icon name="sparkle" />
            </span>
            <div>
              <h2 id="chats-skill-modal-title">
                {isZh ? '通用 Skill 库（全厂商 @ 复用）' : 'Universal @Skills Library (All LLMs)'}
              </h2>
              <p>
                {isZh
                  ? '由本软件统一托管：一次保存，ChatGPT、Gemini、Grok、Claude、DeepSeek 等所有 LLM 厂商与多 AI Board 均可直接 @ 复用；与云端原生 @ 自动清晰区分。'
                  : 'Managed by Aexus Bot: save once and reuse across ChatGPT, Gemini, Grok, Claude, DeepSeek & Multi-AI Board via @ — clearly separated from cloud-native @ options.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="chats-skill-modal-close"
            aria-label={isZh ? '关闭' : 'Close'}
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>

        <div className="chats-skill-modal-body">
          {/* Left Master List */}
          <aside className="chats-skill-sidebar">
            <div className="chats-skill-sidebar-top">
              <div className="chats-skill-search-wrap">
                <Icon name="search" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={isZh ? '搜索技能名称或 @代号…' : 'Search skills or @slug…'}
                  aria-label={isZh ? '搜索本地技能' : 'Search local skills'}
                />
              </div>
              <button
                type="button"
                className={`chats-skill-new-btn${editingId === 'new' ? ' is-active' : ''}`}
                data-chats-skill-new="true"
                onClick={() => {
                  setEditingId('new')
                  populateForm(null)
                }}
              >
                <Icon name="add" />
                <span>{isZh ? '新建' : 'New'}</span>
              </button>
            </div>

            <div className="chats-skill-list" role="listbox" aria-label={isZh ? '已保存技能' : 'Saved skills'}>
              {filteredSkills.length === 0 ? (
                <div className="chats-skill-empty">
                  <Icon name="sparkle" />
                  <strong>
                    {skills.length === 0
                      ? (isZh ? '还没有自定义技能' : 'No custom skills yet')
                      : (isZh ? '没有匹配的技能' : 'No matching skills')}
                  </strong>
                  <p>
                    {skills.length === 0
                      ? (isZh ? '在右侧填写内容，或点击下方模板一键创建。' : 'Create one on the right, or pick a starter template below.')
                      : (isZh ? '换个关键词试试，或直接新建一个。' : 'Try another keyword or create a new skill.')}
                  </p>
                </div>
              ) : (
                filteredSkills.map((item) => {
                  const selected = editingId === item.id
                  return (
                    <div
                      key={item.id}
                      role="option"
                      aria-selected={selected}
                      data-chats-skill-item={item.slug}
                      className={`chats-skill-list-item${selected ? ' is-selected' : ''}`}
                      style={{ '--skill-accent': skillAccentHex(item.accent) } as React.CSSProperties}
                      onClick={() => setEditingId(item.id)}
                    >
                      <span className="chats-skill-item-orb" aria-hidden="true">
                        <Icon name={item.icon || 'sparkle'} />
                      </span>
                      <div className="chats-skill-item-copy">
                        <div className="chats-skill-item-row">
                          <strong>{item.name}</strong>
                          {item.pinned && <Icon name="pinned" className="chats-skill-pin-icon" />}
                        </div>
                        <span className="chats-skill-item-slug">@{item.slug}</span>
                        {item.description && <small>{item.description}</small>}
                      </div>
                      {onPickSkill && (
                        <button
                          type="button"
                          className="chats-skill-item-use"
                          data-chats-skill-use={item.slug}
                          title={isZh ? `插入 @${item.slug}` : `Attach @${item.slug}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            onPickSkill(item)
                            onClose()
                          }}
                        >
                          {isZh ? '使用' : 'Use'}
                        </button>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          </aside>

          {/* Right Editor */}
          <section className="chats-skill-editor">
            <div className="chats-skill-editor-scroll">
            {/* Live Plugin Pill Preview */}
            <div className="chats-skill-preview-card">
              <span className="chats-skill-preview-label">
                {isZh ? '消息内展示效果预览' : 'In-App Plugin Display Preview'}
              </span>
              <div className="chats-skill-preview-row">
                <span
                  className="chats-sent-skill-badge is-preview"
                  style={{ '--skill-accent': previewAccentHex } as React.CSSProperties}
                >
                  <span className="chats-sent-skill-orb" aria-hidden="true">
                    <Icon name={icon} />
                  </span>
                  <span className="chats-sent-skill-handle">@{previewSlug}</span>
                  {previewName.toLowerCase() !== previewSlug.toLowerCase() && (
                    <span className="chats-sent-skill-title">{previewName}</span>
                  )}
                  <span className="chats-sent-skill-kind">{isZh ? '技能' : 'Skill'}</span>
                </span>
                <span className="chats-skill-preview-hint">
                  {isZh ? '服务端将收到完整打包文本，本地始终保持插件胶囊外观' : 'Wire sends packed instructions · Local UI stays sleek'}
                </span>
              </div>
            </div>

            {editingId === 'new' && (
              <div className="chats-skill-starters">
                <span className="chats-skill-starters-label">
                  {isZh ? '一键套用精选模板：' : 'Quick starter templates:'}
                </span>
                <div className="chats-skill-starters-row">
                  {CHAT_SKILL_STARTER_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.slug}
                      type="button"
                      className="chats-skill-starter-chip"
                      data-skill-starter={tpl.slug}
                      style={{ '--skill-accent': skillAccentHex(tpl.accent) } as React.CSSProperties}
                      onClick={() => applyStarterTemplate(tpl)}
                    >
                      <Icon name={tpl.icon} />
                      <span>{isZh ? tpl.nameZh : tpl.nameEn}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="chats-skill-form-grid">
              <label className="chats-skill-field">
                <span>{isZh ? '技能名称' : 'Skill Name'}</span>
                <input
                  ref={nameInputRef}
                  type="text"
                  maxLength={80}
                  data-skill-input="name"
                  value={name}
                  onChange={(e) => {
                    const nextName = e.target.value
                    setName(nextName)
                    if (!slugTouched) {
                      setSlug(normalizeSkillSlug(nextName))
                    }
                  }}
                  placeholder={isZh ? '例如：深度代码评审、学术论文润色' : 'e.g. Staff Code Reviewer, Academic Polish'}
                />
              </label>

              <label className="chats-skill-field">
                <span>{isZh ? '@ 触发代号 (Slug)' : '@ Handle (Slug)'}</span>
                <div className="chats-skill-slug-input">
                  <span className="chats-skill-slug-at" aria-hidden="true">@</span>
                  <input
                    type="text"
                    maxLength={48}
                    data-skill-input="slug"
                    value={slug}
                    onChange={(e) => {
                      setSlugTouched(true)
                      setSlug(e.target.value.replace(/\s+/g, '-'))
                    }}
                    placeholder={isZh ? 'code-review' : 'code-review'}
                  />
                </div>
              </label>
            </div>

            <div className="chats-skill-form-grid">
              <label className="chats-skill-field">
                <span>{isZh ? '一句话说明（可选）' : 'Short Description (optional)'}</span>
                <input
                  type="text"
                  maxLength={240}
                  data-skill-input="description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={isZh ? '在 @ 菜单中展示的简要用途' : 'Shown in the @ mention picker'}
                />
              </label>

              <label className="chats-skill-field">
                <span>{isZh ? '分类标签（可选）' : 'Category (optional)'}</span>
                <input
                  type="text"
                  maxLength={48}
                  data-skill-input="category"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  placeholder={isZh ? '例如：研发、写作、分析' : 'e.g. Engineering, Writing'}
                />
              </label>
            </div>

            <div className="chats-skill-appearance-row">
              <div className="chats-skill-picker-block">
                <span className="chats-skill-field-label">{isZh ? '图标' : 'Icon'}</span>
                <div className="chats-skill-icon-grid" role="radiogroup" aria-label={isZh ? '选择技能图标' : 'Choose skill icon'}>
                  {CHAT_SKILL_ICON_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={icon === opt.id}
                      title={isZh ? opt.labelZh : opt.labelEn}
                      className={`chats-skill-icon-choice${icon === opt.id ? ' is-selected' : ''}`}
                      onClick={() => setIcon(opt.id)}
                    >
                      <Icon name={opt.id} />
                    </button>
                  ))}
                </div>
              </div>

              <div className="chats-skill-picker-block">
                <span className="chats-skill-field-label">{isZh ? '主题色' : 'Accent'}</span>
                <div className="chats-skill-accent-row" role="radiogroup" aria-label={isZh ? '选择技能主题色' : 'Choose skill accent'}>
                  {CHAT_SKILL_ACCENT_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={accent === opt.id}
                      title={isZh ? opt.labelZh : opt.labelEn}
                      className={`chats-skill-accent-dot${accent === opt.id ? ' is-selected' : ''}`}
                      style={{ background: opt.hex }}
                      onClick={() => setAccent(opt.id)}
                    />
                  ))}
                </div>
                <label className="chats-skill-pin-toggle">
                  <input
                    type="checkbox"
                    checked={pinned}
                    onChange={(e) => setPinned(e.target.checked)}
                  />
                  <span>{isZh ? '置顶在 @ 列表最前' : 'Pin at top of @ menu'}</span>
                </label>
              </div>
            </div>

            <label className="chats-skill-field chats-skill-instructions-field">
              <div className="chats-skill-field-head">
                <span>{isZh ? '技能完整指令（发送时自动打包给模型）' : 'Skill Instructions (auto-packaged on send)'}</span>
                <small>{instructions.trim().length} {isZh ? '字' : 'chars'}</small>
              </div>
              <textarea
                rows={6}
                data-skill-input="instructions"
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder={
                  isZh
                    ? '输入希望模型严格遵守的角色设定、步骤约束、输出格式或评审维度…'
                    : 'Write the role, constraints, workflow steps, or output format the AI should follow…'
                }
              />
            </label>

            {error && (
              <div className="chats-skill-error" role="alert">
                <Icon name="warning" />
                <span>{error}</span>
              </div>
            )}
            </div>

            <footer className="chats-skill-editor-foot">
              <div className="chats-skill-editor-foot-left">
                {activeSkill && (
                  <button
                    type="button"
                    className={`chats-skill-delete-btn${confirmDelete ? ' is-confirming' : ''}`}
                    data-chats-skill-delete="true"
                    disabled={deleting || saving}
                    onClick={() => void handleDelete()}
                  >
                    <Icon name={confirmDelete ? 'check' : 'trash'} />
                    <span>
                      {confirmDelete
                        ? (isZh ? '再次点击确认删除' : 'Click again to delete')
                        : (isZh ? '删除技能' : 'Delete')}
                    </span>
                  </button>
                )}
              </div>
              <div className="chats-skill-editor-foot-right">
                <button type="button" className="chats-skill-cancel-btn" onClick={onClose}>
                  {isZh ? '关闭' : 'Close'}
                </button>
                <button
                  type="button"
                  className="chats-skill-save-btn"
                  data-chats-skill-save="true"
                  disabled={saving}
                  onClick={() => void handleSave(false)}
                >
                  <Icon name="check" />
                  <span>{saving ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存技能' : 'Save Skill')}</span>
                </button>
                {onPickSkill && (
                  <button
                    type="button"
                    className="chats-skill-save-use-btn"
                    data-chats-skill-save-use="true"
                    disabled={saving}
                    onClick={() => void handleSave(true)}
                  >
                    <Icon name="sparkle" />
                    <span>{isZh ? '保存并插入 @' : 'Save & Attach'}</span>
                  </button>
                )}
              </div>
            </footer>
          </section>
        </div>
      </div>
    </div>
  )

  return portalContainer ? createPortal(modalNode, portalContainer) : modalNode
})
