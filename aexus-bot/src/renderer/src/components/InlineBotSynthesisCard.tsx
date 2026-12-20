import { memo, useCallback, useState } from 'react'
import { Bot, ChevronDown, ChevronUp, Cpu, MessageSquarePlus, X } from 'lucide-react'
import type { ChannelPost } from '../../../shared/channels'
import type { HubAgentPresetId, HubPostSynthesis } from '../../../shared/hub-agent'
import { interfaceLanguage, useI18n } from '../i18n'
import { openHubQuickPeek } from '../navigation/hubActivityStore'

const PRESET_LABELS: Record<HubAgentPresetId, { zh: string; en: string }> = {
  'summarize-facts': { zh: '提炼三点核心事实', en: '3 Core Facts' },
  'verify-sources': { zh: '核查信源与利益相关方', en: 'Verify Sources' },
  'translate-study': { zh: '翻译并对照精解', en: 'Translate & Study' },
  'multi-bot-debate': { zh: '多 Bot 正反交锋', en: 'Multi-Bot Debate' },
  custom: { zh: '自定义研判', en: 'Custom Synthesis' },
}

export type InlineBotSynthesisCardProps = {
  synthesis: HubPostSynthesis
  post?: Pick<ChannelPost, 'id' | 'channelId' | 'title' | 'body' | 'url' | 'sourceName' | 'authorName' | 'plugin'>
  defaultCollapsed?: boolean
  onDismiss?: () => void
  onFollowUp?: (synthesis: HubPostSynthesis) => void
}

/**
 * Compact frosted-glass summary strip shown in resting state on ChannelNewsCard
 * when a synthesis already exists and is collapsed.
 */
export const BotSummaryStrip = memo(function BotSummaryStrip({
  synthesis,
  onExpand,
}: {
  synthesis: HubPostSynthesis
  onExpand: () => void
}) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const firstLine =
    synthesis.summaryMd
      .split(/\r?\n/)
      .map((l) => l.replace(/^[\s#>*\-•\d.]+/, '').trim())
      .find((l) => l.length > 0) || (isZh ? 'Bot 正在生成研判摘要…' : 'Bot is synthesizing…')

  return (
    <button
      type="button"
      className="hub-bot-summary-strip"
      data-synthesis-id={synthesis.id}
      data-synthesis-status={synthesis.status}
      onClick={(event) => {
        event.stopPropagation()
        onExpand()
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        width: '100%',
        marginTop: 8,
        padding: '6px 10px',
        borderRadius: 10,
        border: '1px solid color-mix(in srgb, var(--accent, #3b82f6) 24%, transparent)',
        background: 'color-mix(in srgb, var(--surface-elevated, rgba(15,23,42,0.06)) 78%, transparent)',
        backdropFilter: 'blur(10px)',
        WebkitBackdropFilter: 'blur(10px)',
        color: 'var(--text-primary, inherit)',
        fontSize: 12,
        lineHeight: 1.4,
        textAlign: 'left',
        cursor: 'pointer',
      }}
    >
      <Cpu size={13} style={{ flex: 'none', color: 'var(--accent, #3b82f6)' }} />
      <strong style={{ flex: 'none', fontWeight: 600 }}>
        {synthesis.employeeName || (isZh ? 'Bot 摘要' : 'Bot Summary')}
      </strong>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          opacity: 0.85,
        }}
      >
        {firstLine}
      </span>
      <ChevronDown size={13} style={{ flex: 'none', opacity: 0.65 }} />
    </button>
  )
})

/**
 * In-place dark micro-terminal synthesis card expanding directly beneath a channel post.
 * Keeps the user in their feed while streaming the Bot's structured analysis, with 3 closing actions.
 */
export const InlineBotSynthesisCard = memo(function InlineBotSynthesisCard({
  synthesis,
  defaultCollapsed = false,
  onDismiss,
  onFollowUp,
}: InlineBotSynthesisCardProps) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const [collapsed, setCollapsed] = useState(defaultCollapsed)

  const presetLabel = synthesis.preset
    ? isZh
      ? PRESET_LABELS[synthesis.preset].zh
      : PRESET_LABELS[synthesis.preset].en
    : isZh
      ? 'Bot 研判'
      : 'Bot Synthesis'

  const handleFollowUp = useCallback(() => {
    if (onFollowUp) {
      onFollowUp(synthesis)
      return
    }
    const targetConversation = `employee:${synthesis.employeeId}`
    openHubQuickPeek({
      ref: {
        kind: 'chat',
        conversation: targetConversation,
        title: synthesis.employeeName || (isZh ? 'Bot 伴读' : 'Bot Co-Read'),
      },
    })
  }, [onFollowUp, synthesis, isZh])

  if (collapsed && synthesis.status !== 'streaming') {
    return <BotSummaryStrip synthesis={synthesis} onExpand={() => setCollapsed(false)} />
  }

  return (
    <section
      className="hub-inline-synthesis-card"
      data-synthesis-id={synthesis.id}
      data-synthesis-status={synthesis.status}
      aria-label={isZh ? 'Bot 原位研判卡片' : 'Inline Bot Synthesis'}
      onClick={(event) => event.stopPropagation()}
      style={{
        marginTop: 10,
        borderRadius: 12,
        border: '1px solid rgba(148, 163, 184, 0.22)',
        background: 'rgba(15, 23, 42, 0.92)',
        color: '#e2e8f0',
        boxShadow: '0 10px 28px rgba(2, 6, 23, 0.24)',
        overflow: 'hidden',
        backdropFilter: 'blur(14px)',
        WebkitBackdropFilter: 'blur(14px)',
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '8px 12px',
          borderBottom: '1px solid rgba(148, 163, 184, 0.14)',
          background: 'rgba(30, 41, 59, 0.65)',
          fontSize: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <Bot size={14} style={{ color: '#60a5fa', flex: 'none' }} />
          <strong style={{ color: '#f8fafc', fontWeight: 600, whiteSpace: 'nowrap' }}>
            {synthesis.employeeName || 'Bot'}
          </strong>
          <span
            style={{
              padding: '1px 7px',
              borderRadius: 999,
              fontSize: 11,
              background: 'rgba(59, 130, 246, 0.18)',
              color: '#93c5fd',
              whiteSpace: 'nowrap',
            }}
          >
            {presetLabel}
          </span>
          {synthesis.status === 'streaming' && (
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                color: '#34d399',
                fontSize: 11,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              }}
            >
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: '50%',
                  background: '#34d399',
                  display: 'inline-block',
                }}
              />
              {isZh ? '推演中…' : 'Streaming…'}
            </span>
          )}
          {synthesis.status === 'error' && (
            <span style={{ color: '#f87171', fontSize: 11 }}>{isZh ? '执行异常' : 'Error'}</span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            aria-label={isZh ? '折叠摘要' : 'Collapse summary'}
            title={isZh ? '折叠摘要' : 'Collapse summary'}
            onClick={() => setCollapsed(true)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 24,
              height: 24,
              borderRadius: 6,
              border: 'none',
              background: 'transparent',
              color: '#94a3b8',
              cursor: 'pointer',
            }}
          >
            <ChevronUp size={14} />
          </button>
          {onDismiss && (
            <button
              type="button"
              aria-label={isZh ? '关闭研判卡片' : 'Dismiss synthesis'}
              title={isZh ? '关闭' : 'Dismiss'}
              onClick={onDismiss}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 24,
                height: 24,
                borderRadius: 6,
                border: 'none',
                background: 'transparent',
                color: '#94a3b8',
                cursor: 'pointer',
              }}
            >
              <X size={14} />
            </button>
          )}
        </div>
      </header>

      <div
        className="hub-inline-synthesis-body"
        style={{
          padding: '10px 12px',
          fontSize: 12.5,
          lineHeight: 1.6,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          color: synthesis.status === 'error' ? '#fca5a5' : '#e2e8f0',
          maxHeight: 320,
          overflowY: 'auto',
          fontFamily: 'ui-sans-serif, -apple-system, BlinkMacSystemFont, sans-serif',
        }}
      >
        {synthesis.summaryMd || (isZh ? '正在连接 Bot 并读取原文上下文…' : 'Connecting to Bot and reading context…')}
        {synthesis.status === 'streaming' && (
          <span
            aria-hidden="true"
            style={{
              display: 'inline-block',
              width: 7,
              height: 13,
              marginLeft: 3,
              verticalAlign: '-2px',
              background: '#60a5fa',
              borderRadius: 1,
            }}
          />
        )}
      </div>

      <footer
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 6,
          padding: '8px 12px',
          borderTop: '1px solid rgba(148, 163, 184, 0.14)',
          background: 'rgba(15, 23, 42, 0.6)',
        }}
      >
        <button
          type="button"
          data-synthesis-action="follow-up"
          onClick={handleFollowUp}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            padding: '4px 9px',
            borderRadius: 7,
            border: '1px solid rgba(148, 163, 184, 0.22)',
            background: 'rgba(30, 41, 59, 0.9)',
            color: '#e2e8f0',
            fontSize: 11.5,
            cursor: 'pointer',
          }}
        >
          <MessageSquarePlus size={12} />
          <span>{isZh ? '追问 (右侧伴读)' : 'Follow up (Co-read)'}</span>
        </button>
      </footer>
    </section>
  )
})

export default InlineBotSynthesisCard
