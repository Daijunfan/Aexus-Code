import type { CSSProperties, RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { ChatGroupView } from '../../../../shared/chat-groups'
import { engineDefinition } from '../../../../shared/engines'
import type { StoredSession } from '../../../../shared/types'
import { interfaceLanguage, translate as uiText } from '../../i18n'
import { resolveScopedPortalContainer, resolveScopedRoot, usePortalContainer } from '../../runtime/hostContext'
import { ComposerTools } from '../ComposerTools'
import { Icon } from '../Icon'
import { MessageListAvatar } from '../MessageListAvatar'

const OVERLAY_ROOT_CANDIDATE_SELECTOR =
  '[role="dialog"],[role="alertdialog"],[aria-modal],.office-panel-wrap,.spotlight-backdrop,.cmdk-backdrop,.message-workspace-overlay,.message-image-overlay,.voice-recorder-overlay,.messenger-menu,.app-select-menu'

export function observeTopLevelOverlays(onOverlayChange: () => void, scopeRootEl?: Element | null): () => void {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return () => {}
  const trackedOverlays = new Set<Element>()
  const attrObserver = new MutationObserver(onOverlayChange)
  const trackCandidate = (node: Node) => {
    if (!(node instanceof HTMLElement)) return
    const matches = node.matches(OVERLAY_ROOT_CANDIDATE_SELECTOR)
      ? [node]
      : [...node.querySelectorAll(OVERLAY_ROOT_CANDIDATE_SELECTOR)]
    for (const el of matches) {
      if (!trackedOverlays.has(el)) {
        trackedOverlays.add(el)
        attrObserver.observe(el, { attributes: true, attributeFilter: ['aria-modal', 'hidden', 'inert', 'data-phase'] })
      }
    }
  }
  const childObserver = new MutationObserver((records) => {
    let relevant = false
    for (const rec of records) {
      for (const added of rec.addedNodes) {
        if (
          added instanceof HTMLElement &&
          (added.matches(OVERLAY_ROOT_CANDIDATE_SELECTOR) || Boolean(added.querySelector(OVERLAY_ROOT_CANDIDATE_SELECTOR)))
        ) {
          trackCandidate(added)
          relevant = true
        }
      }
      for (const removed of rec.removedNodes) {
        if (
          removed instanceof HTMLElement &&
          (trackedOverlays.delete(removed) || removed.matches(OVERLAY_ROOT_CANDIDATE_SELECTOR))
        ) {
          relevant = true
        }
      }
    }
    if (relevant) onOverlayChange()
  })
  const roots = new Set<Element>()
  if (scopeRootEl) {
    const scopedPortal = resolveScopedPortalContainer(scopeRootEl)
    if (scopedPortal) roots.add(scopedPortal)
    const scopedApp = resolveScopedRoot(scopeRootEl).querySelector('.app')
    if (scopedApp) roots.add(scopedApp)
  } else {
    const scopedRoot = resolveScopedRoot(null)
    const scopedPortal = resolveScopedPortalContainer(scopedRoot)
    if (scopedPortal) roots.add(scopedPortal)
    const appEl = scopedRoot.querySelector('.app') ?? document.querySelector('.app')
    if (appEl) roots.add(appEl)
    if (scopedRoot.dataset.hostMode !== 'embedded') {
      roots.add(document.body)
      const modalRoot = document.getElementById('modal-root')
      if (modalRoot) roots.add(modalRoot)
    }
  }
  for (const r of roots) {
    childObserver.observe(r, { childList: true, subtree: false })
    for (const child of r.children) trackCandidate(child)
  }
  return () => {
    childObserver.disconnect()
    attrObserver.disconnect()
    trackedOverlays.clear()
  }
}

export function GroupMentionDropdown({
  group,
  choices,
  mentionIndex,
  findCard,
  onSetMentionIndex,
  onSelectMention,
}: {
  group: ChatGroupView
  choices: Array<{ id: string; title: string }>
  mentionIndex: number
  findCard: (id: string) => StoredSession | undefined
  onSetMentionIndex: (index: number) => void
  onSelectMention: (id: string) => void
}) {
  return (
    <div className="group-mention-menu" role="listbox" aria-label={uiText('Mention group members')}>
      <div className="group-mention-options">
        {choices.map((member, index) => {
          const card = member.id === 'all' ? undefined : findCard(member.id)
          return (
            <button
              role="option"
              aria-selected={index === mentionIndex}
              key={member.id}
              onMouseEnter={() => onSetMentionIndex(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelectMention(member.id)}
            >
              <span className={`group-mention-avatar${member.id === 'all' ? ' is-all' : ''}`} aria-hidden="true">
                {card ? (
                  <MessageListAvatar
                    avatar={card.avatar ?? (card.engine === 'codex' ? 'robot' : 'cat')}
                    color={card.color}
                    state="idle"
                  />
                ) : (
                  <Icon name={member.id === 'all' ? 'organization' : 'person'} />
                )}
              </span>
              <span className="group-mention-copy">
                <strong>{member.id === 'all' ? uiText('All members') : member.title}</strong>
                <small>
                  {member.id === 'all'
                    ? uiText('{0} employees', [group.members.length])
                    : card
                      ? card.role || engineDefinition(card.engine).label
                      : ''}
                </small>
              </span>
            </button>
          )
        })}
        {!choices.length && <p>{uiText('No matching members.')}</p>}
      </div>
      {choices.length > 0 && (
        <div className="group-mention-footer" aria-hidden="true">
          <kbd>↑↓</kbd>
          <kbd>↵</kbd>
          <kbd>Esc</kbd>
        </div>
      )}
    </div>
  )
}

export function GroupComposerFooter({
  composer,
  text,
  botMode,
  sending,
  topicUnavailable,
  playbooksOpen,
  playbookPos,
  playbookWrapRef,
  playbookMenuRef,
  mentionTriggerRef,
  onChangeText,
  onTogglePlaybooks,
  onClosePlaybooks,
  onApplyPlaybook,
  onOpenStickers,
  onOpenCardComposer,
  onToggleMentionPicker,
  onSelectAllMentions,
}: {
  composer: RefObject<HTMLTextAreaElement | null>
  text: string
  botMode: boolean
  sending: boolean
  topicUnavailable: boolean
  playbooksOpen: boolean
  playbookPos: { left: number; bottom: number } | null
  playbookWrapRef: RefObject<HTMLSpanElement | null>
  playbookMenuRef: RefObject<HTMLDivElement | null>
  mentionTriggerRef: RefObject<HTMLButtonElement | null>
  onChangeText: (value: string) => void
  onTogglePlaybooks: () => void
  onClosePlaybooks: () => void
  onApplyPlaybook: (promptText: string, mentionAll?: boolean) => void
  onOpenStickers: () => void
  onOpenCardComposer: (kind: 'poll' | 'checklist') => void
  onToggleMentionPicker: () => void
  onSelectAllMentions: () => void
}) {
  const portalTarget = usePortalContainer()
  const isZh = interfaceLanguage() === 'zh-CN'
  const playbooks = [
    {
      id: 'roundtable',
      title: isZh ? '多 Bot 圆桌辩论（三角色）' : 'Multi-Bot Roundtable (3 Roles)',
      desc: isZh ? '乐观派分析师 + 红队审稿人 + 主编汇总员，一键收敛为行动清单' : 'Optimist Analyst + Red-Team Reviewer + Chief Editor',
      prompt: isZh
        ? '请开启【多 Bot 圆桌研判】并按以下三个角色依次发言：\n1. 【乐观派分析师】：提炼最大机会、上行催化与核心论据；\n2. 【红队审稿人】：针锋相对指出逻辑盲区、反证与最大风险；\n3. 【主编汇总员】：收敛共识与关键分歧，输出 3 条可验证的今日可执行行动项。\n\n议题：'
        : 'Let’s run a 3-role roundtable discussion in order:\n1. Optimist Analyst: highlight the strongest opportunities, upside catalysts, and supporting evidence;\n2. Red-Team Reviewer: challenge blind spots, counter-evidence, and top risks;\n3. Chief Editor: synthesize consensus and key disagreements into 3 verifiable action items for today.\n\nTopic: ',
      mentionAll: true,
    },
    {
      id: 'brainstorm',
      title: uiText('Brainstorm @All'),
      desc: uiText('Ask every member for independent ideas & trade-offs'),
      prompt: isZh
        ? '请各位结合各自专业视角，独立给出 3 条核心思路与关键权衡，避免重复彼此结论：'
        : 'Please share 3 independent ideas and key trade-offs from your own perspective without repeating each other: ',
      mentionAll: true,
    },
    {
      id: 'review',
      title: uiText('Parallel code review'),
      desc: uiText('Split architecture, security & test review across teammates'),
      prompt: isZh
        ? '请各位并行评审当前改动：分别聚焦架构解耦、权限/安全边界与测试覆盖，列出必须修复的问题与建议。'
        : 'Please review the current changes in parallel—focusing on architecture, security/permission boundaries, and test coverage—and list must-fix issues and recommendations.',
      mentionAll: true,
    },
    {
      id: 'debate',
      title: uiText('Red-team debate'),
      desc: uiText('Challenge assumptions with pros, cons & risks'),
      prompt: isZh
        ? '请针对该方案展开正反辩论：指出最容易被忽视的 2 个风险点、替代方案以及最低成本验证方式。'
        : 'Please debate this proposal from both sides: call out the 2 most overlooked risks, viable alternatives, and the lowest-cost way to validate.',
      mentionAll: true,
    },
    {
      id: 'synthesize',
      title: uiText('Synthesize decisions'),
      desc: uiText('Turn the discussion into crisp decisions & next actions'),
      prompt: isZh
        ? '请将上述讨论收敛为：1）已达成结论；2）待确认分歧；3）可执行行动清单（含负责人）。'
        : 'Please synthesize the discussion above into: 1) Agreed decisions; 2) Open questions; 3) Actionable next steps with owners.',
      mentionAll: false,
    },
  ]

  return (
    <footer>
      <ComposerTools input={composer} value={text} onChange={onChangeText} disabled={sending || topicUnavailable} />
      {!botMode && (
        <span className="group-collaboration-tools">
          <span ref={playbookWrapRef} className="group-playbook-wrap">
            <button
              type="button"
              data-group-playbooks-trigger="true"
              aria-expanded={playbooksOpen}
              aria-label={uiText('Multi-Agent playbooks')}
              title={uiText('Multi-Agent playbooks')}
              disabled={sending || topicUnavailable}
              onClick={onTogglePlaybooks}
            >
              <Icon name="book" />
              <span>{uiText('Templates')}</span>
            </button>
            {playbooksOpen &&
              playbookPos &&
              (() => {
                const scopeRoot = resolveScopedRoot(playbookWrapRef.current)
                const isEmbedded = scopeRoot.dataset.hostMode === 'embedded'
                let menuStyle: CSSProperties = {
                  position: 'var(--aexus-overlay-pos, fixed)' as CSSProperties['position'],
                  left: playbookPos.left,
                  bottom: playbookPos.bottom,
                  zIndex: 220,
                }
                if (isEmbedded && portalTarget !== document.body) {
                  const portalRect = portalTarget.getBoundingClientRect()
                  const wrapRect = playbookWrapRef.current?.getBoundingClientRect()
                  const scale = parseFloat(scopeRoot.style.zoom) || parseFloat(getComputedStyle(scopeRoot).zoom) || 1
                  const portalW = (portalRect.width > 0 ? portalRect.width : window.innerWidth) / scale
                  const hasWrap = Boolean(wrapRect && (wrapRect.width > 0 || wrapRect.height > 0))
                  const rawLeft = hasWrap
                    ? (wrapRect!.left - portalRect.left) / scale
                    : (playbookPos.left - portalRect.left) / scale
                  const rawBottom = hasWrap
                    ? (portalRect.bottom - wrapRect!.top) / scale + 8
                    : (playbookPos.bottom - (window.innerHeight - portalRect.bottom)) / scale
                  menuStyle = {
                    position: 'var(--aexus-overlay-pos, absolute)' as CSSProperties['position'],
                    left: Math.max(12, Math.min(rawLeft, portalW - 324)),
                    bottom: Math.max(12, rawBottom),
                    zIndex: 220,
                  }
                }
                return createPortal(
                  <div
                    ref={playbookMenuRef}
                    className="group-playbook-menu"
                    data-group-playbooks-menu="true"
                    role="menu"
                    style={menuStyle}
                  >
                    <div className="group-playbook-head">{uiText('Multi-Agent playbooks')}</div>
                    {playbooks.map((pb) => (
                      <button
                        key={pb.id}
                        type="button"
                        role="menuitem"
                        className="group-playbook-item"
                        data-group-playbook={pb.id}
                        onClick={() => onApplyPlaybook(pb.prompt, pb.mentionAll)}
                      >
                        <strong>{pb.title}</strong>
                        <small>{pb.desc}</small>
                      </button>
                    ))}
                  </div>,
                  portalTarget,
                )
              })()}
          </span>
          <button
            aria-label={uiText('Stickers')}
            title={uiText('Local stickers')}
            disabled={sending || topicUnavailable}
            onClick={() => {
              onClosePlaybooks()
              onOpenStickers()
            }}
          >
            <Icon name="sticker" />
            <span>{uiText('Stickers')}</span>
          </button>
          <button
            aria-label={uiText('New poll')}
            title={uiText('New poll')}
            disabled={sending || topicUnavailable}
            onClick={() => {
              onClosePlaybooks()
              onOpenCardComposer('poll')
            }}
          >
            <Icon name="graph" />
            <span>{uiText('Poll')}</span>
          </button>
          <button
            aria-label={uiText('New checklist')}
            title={uiText('New checklist')}
            disabled={sending || topicUnavailable}
            onClick={() => {
              onClosePlaybooks()
              onOpenCardComposer('checklist')
            }}
          >
            <Icon name="checklist" />
            <span>{uiText('Checklist')}</span>
          </button>
        </span>
      )}
      {!botMode && (
        <>
          <button
            ref={mentionTriggerRef}
            className="group-mention-action"
            aria-label={uiText('Mention a member')}
            title={uiText('Mention a member')}
            onClick={() => {
              onClosePlaybooks()
              onToggleMentionPicker()
            }}
          >
            <span className="group-mention-glyph" aria-hidden="true">
              @
            </span>
            <span className="group-mention-label">{uiText('@ Mention')}</span>
          </button>
          <button
            className="group-mention-action"
            aria-label={uiText('@ All')}
            title={uiText('@ All')}
            onClick={() => {
              onClosePlaybooks()
              onSelectAllMentions()
            }}
          >
            <Icon name="organization" />
            <span className="group-mention-label">{uiText('@ All')}</span>
          </button>
        </>
      )}
    </footer>
  )
}
