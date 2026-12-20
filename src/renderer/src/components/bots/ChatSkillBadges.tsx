import { memo, useCallback, useEffect, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { ChatSkill, ChatSkillRef } from '../../../../shared/bot-skills'
import { skillAccentHex } from '../../../../shared/bot-skills'
import { usePortalContainer } from '../../runtime/hostContext'
import { Icon } from '../Icon'
import '../../styles/chats-skills.css'

/**
 * Composer chip bar for attached local Aexus @Skills (Web AI, Board, Cloud Bots).
 */
export const ChatSkillChips = memo(function ChatSkillChips({
  skills,
  isZh,
  onRemove,
  onInspect,
}: {
  skills: readonly ChatSkillRef[]
  isZh: boolean
  onRemove: (skill: ChatSkillRef) => void
  onInspect?: (skill: ChatSkillRef) => void
}) {
  if (!skills.length) return null
  return (
    <div
      className="chats-skill-chips-bar"
      data-chats-skill-chips="true"
      aria-label={isZh ? '已挂载的本软件通用 Skill' : 'Attached Aexus Universal Skills'}
    >
      {skills.map((skill) => {
        const hex = skillAccentHex(skill.accent)
        return (
          <span
            key={skill.id || skill.slug}
            className="chats-skill-composer-chip"
            data-skill-chip={skill.slug}
            data-skill-origin="local"
            style={{ '--skill-accent': hex } as CSSProperties}
          >
            <button
              type="button"
              className="chats-skill-composer-chip-main"
              title={
                isZh
                  ? `本软件通用 Skill（全 LLM 厂商通用）· @${skill.slug} · ${skill.name}${skill.description ? ` — ${skill.description}` : ''}`
                  : `Aexus Universal Skill (works on all LLMs) · @${skill.slug} · ${skill.name}${skill.description ? ` — ${skill.description}` : ''}`
              }
              onClick={() => onInspect?.(skill)}
            >
              <span className="chats-skill-orb" aria-hidden="true">
                <Icon name={skill.icon || 'sparkle'} />
              </span>
              <span className="chats-skill-handle">@{skill.slug}</span>
              {skill.name && skill.name.toLowerCase() !== skill.slug.toLowerCase() && (
                <span className="chats-skill-title">{skill.name}</span>
              )}
              <small className="chats-skill-tag">{isZh ? '本软件通用' : 'Aexus'}</small>
            </button>
            <button
              type="button"
              className="chats-skill-chip-remove"
              data-skill-chip-remove={skill.slug}
              aria-label={isZh ? `移除技能 @${skill.slug}` : `Remove skill @${skill.slug}`}
              onClick={() => onRemove(skill)}
            >
              <Icon name="close" />
            </button>
          </span>
        )
      })}
    </div>
  )
})

/**
 * Sent-message plugin-style Skill pills rendered inside user bubbles & Board prompt headers.
 * Clicking any badge reveals the exact skill instructions packaged onto the wire.
 */
export const ChatSkillBadges = memo(function ChatSkillBadges({
  skills,
  isZh,
  compact = false,
  theme = 'light',
}: {
  skills?: readonly ChatSkillRef[]
  isZh: boolean
  compact?: boolean
  theme?: 'light' | 'dark'
}) {
  const portalContainer = usePortalContainer()
  const [inspecting, setInspecting] = useState<ChatSkillRef | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!inspecting) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setInspecting(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [inspecting])

  const handleCopy = useCallback(async () => {
    const text = inspecting?.instructions?.trim()
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // ignore clipboard errors
    }
  }, [inspecting?.instructions])

  if (!skills?.length) return null

  return (
    <>
      <div
        className={`chats-sent-skill-badges${compact ? ' is-compact' : ''}`}
        data-sent-skill-badges="true"
        aria-label={isZh ? '本次使用的技能' : 'Applied skills'}
      >
        {skills.map((skill) => {
          const hex = skillAccentHex(skill.accent)
          return (
            <button
              key={skill.id || skill.slug}
              type="button"
              className="chats-sent-skill-pill"
              data-sent-skill={skill.slug}
              data-skill-origin="local"
              style={{ '--skill-accent': hex } as CSSProperties}
              title={
                isZh
                  ? `本软件通用 Skill · 点击查看 @${skill.slug}（${skill.name}）打包发送的完整技能指令`
                  : `Aexus Universal Skill · Click to inspect packaged instructions for @${skill.slug} (${skill.name})`
              }
              onClick={(e) => {
                e.stopPropagation()
                setCopied(false)
                setInspecting(skill)
              }}
            >
              <span className="chats-skill-orb" aria-hidden="true">
                <Icon name={skill.icon || 'sparkle'} />
              </span>
              <span className="chats-skill-handle">@{skill.slug}</span>
              {!compact && skill.name && skill.name.toLowerCase() !== skill.slug.toLowerCase() && (
                <span className="chats-skill-title">{skill.name}</span>
              )}
              <small className="chats-skill-tag">
                {compact ? (isZh ? '通用' : 'Local') : (isZh ? '本软件通用' : 'Aexus')}
              </small>
            </button>
          )
        })}
      </div>

      {inspecting &&
        portalContainer &&
        createPortal(
          <div
            className="chats-skill-inspect-backdrop"
            data-theme={theme}
            role="presentation"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setInspecting(null)
            }}
          >
            <div
              className="chats-skill-inspect-card"
              role="dialog"
              aria-modal="true"
              aria-label={inspecting.name}
              style={{ '--skill-accent': skillAccentHex(inspecting.accent) } as CSSProperties}
            >
              <header className="chats-skill-inspect-head">
                <div className="chats-skill-inspect-identity">
                  <span className="chats-skill-orb is-lg" aria-hidden="true">
                    <Icon name={inspecting.icon || 'sparkle'} />
                  </span>
                  <div className="chats-skill-inspect-copy">
                    <div className="chats-skill-inspect-title-row">
                      <strong>{inspecting.name}</strong>
                      <code className="chats-skill-slug-code">@{inspecting.slug}</code>
                    </div>
                    {inspecting.description && <p>{inspecting.description}</p>}
                  </div>
                </div>
                <button
                  type="button"
                  className="chats-skill-modal-close"
                  aria-label={isZh ? '关闭' : 'Close'}
                  onClick={() => setInspecting(null)}
                >
                  <Icon name="close" />
                </button>
              </header>

              <div className="chats-skill-inspect-body">
                <div className="chats-skill-inspect-meta">
                  <Icon name="sparkle" />
                  <span>
                    {isZh
                      ? '发送时已由 Aexus Bot 自动打包为结构化文本传给远端模型，界面内保持插件化清爽展示。'
                      : 'Automatically packaged into structured text for the remote model on send while staying a sleek plugin badge in Aexus Bot.'}
                  </span>
                </div>
                <pre className="chats-skill-inspect-pre">
                  {inspecting.instructions?.trim() ||
                    (isZh ? '（此历史记录未保存指令快照）' : '(No instruction snapshot stored for this record)')}
                </pre>
              </div>

              <footer className="chats-skill-inspect-foot">
                {inspecting.instructions?.trim() && (
                  <button type="button" className="chats-skill-btn-secondary" onClick={() => void handleCopy()}>
                    <Icon name={copied ? 'check' : 'copy'} />
                    <span>{copied ? (isZh ? '已复制' : 'Copied') : (isZh ? '复制指令' : 'Copy Instructions')}</span>
                  </button>
                )}
                <button type="button" className="chats-skill-btn-primary" onClick={() => setInspecting(null)}>
                  {isZh ? '知道了' : 'Done'}
                </button>
              </footer>
            </div>
          </div>,
          portalContainer,
        )}
    </>
  )
})

/**
 * Helper to convert a full ChatSkill into a lightweight ChatSkillRef for draft/composer state.
 */
export function skillToRef(skill: ChatSkill): ChatSkillRef {
  return {
    id: skill.id,
    slug: skill.slug,
    name: skill.name,
    icon: skill.icon,
    accent: skill.accent,
    ...(skill.description ? { description: skill.description } : {}),
    instructions: skill.instructions,
  }
}
