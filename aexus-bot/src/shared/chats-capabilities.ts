import type { ChatProviderId, ChatProviderModelOption, ChatToolState } from './chats-types.ts'
import { getCapabilityDef, getProviderProfile } from './chats-provider-profiles.ts'

export * from './chats-provider-profiles.ts'
export * from './chats-mode-catalog.ts'

/** All active Web AI providers backed by native drivers. */
export const NATIVE_WEB_AI_PROVIDER_IDS = [
  'gemini',
  'chatgpt',
  'grok',
  'claude_code',
  'doubao',
  'qwen',
  'kimi',
  'claude',
  'deepseek',
] as const

const NATIVE_WEB_AI_PROVIDER_SET = new Set<string>(NATIVE_WEB_AI_PROVIDER_IDS)

export function isNativeWebAiProvider(providerId?: string | null): boolean {
  return Boolean(providerId && NATIVE_WEB_AI_PROVIDER_SET.has(providerId))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function chatModelLabel(provider: ChatProviderId | undefined, model: string | undefined): string {
  const raw = String(model || '').trim()
  if (!raw) return ''
  if ((provider === 'claude_code' || provider === 'claude') && /\b(?:claude|opus|sonnet|haiku)\b/i.test(raw)) {
    return 'Claude'
  }
  if (/^gpt[- ]/i.test(raw)) {
    return raw.replace(/^gpt/i, 'GPT')
  }
  return raw
}

export function matchesModelName(candidate: string | undefined, current: string | undefined): boolean {
  const a = String(candidate ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  const b = String(current ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!a || !b) return false
  if (a === b) return true
  if (b.length >= 2 && new RegExp(`(?:^|[\\s\\-/])${escapeRegExp(b)}(?:$|[\\s\\-/])`, 'i').test(a)) {
    return true
  }
  if (a.length >= 2 && new RegExp(`(?:^|[\\s\\-/])${escapeRegExp(a)}(?:$|[\\s\\-/])`, 'i').test(b)) {
    return true
  }
  return false
}

export function resolveSelectedModelId(
  models: readonly ChatProviderModelOption[],
  effectiveModel?: string,
): string {
  if (!models.length) return ''
  const needle = String(effectiveModel ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (needle) {
    const exact = models.find(
      (m) =>
        String(m.id ?? '').trim().toLowerCase().replace(/\s+/g, ' ') === needle ||
        String(m.name ?? '').trim().toLowerCase().replace(/\s+/g, ' ') === needle,
    )
    if (exact) return exact.id

    const tokenMatches = models.filter((m) => matchesModelName(m.name, needle) || matchesModelName(m.id, needle))
    if (tokenMatches.length === 1) return tokenMatches[0].id
    if (tokenMatches.length > 1) {
      const domPreferred = tokenMatches.find((m) => m.selected)
      return (domPreferred ?? tokenMatches[0]).id
    }

    // Handle shorthand triggers like ChatGPT's "6 Extra High" -> "GPT-6" or "6.2 Extra High" -> "GPT-6.2"
    const versionTokens = Array.from(needle.matchAll(/(?:^|\s)(\d+(?:\.\d+)?)(?=$|\s)/g), (m) => m[1])
    if (versionTokens.length === 1) {
      const verRe = new RegExp(
        `(?:^|[\\s\\-/])(?:gpt[-\\s]?|gemini\\s+|claude\\s+|grok[-\\s]?|qwen[-\\s]?|o)?${escapeRegExp(versionTokens[0])}(?:$|[\\s\\-/])`,
        'i',
      )
      const versionMatches = models.filter(
        (m) => verRe.test(String(m.name ?? '')) || verRe.test(String(m.id ?? '')),
      )
      if (versionMatches.length === 1) return versionMatches[0].id
      if (versionMatches.length > 1) {
        const domPreferred = versionMatches.find((m) => m.selected)
        if (domPreferred) return domPreferred.id
      }
    }

    const descMatches = models.filter((m) => matchesModelName(m.description, needle))
    if (descMatches.length === 1) return descMatches[0].id
  }
  const domSelected = models.find((m) => m.selected)
  return domSelected ? domSelected.id : ''
}

export function projectSelectedModels(
  models: readonly ChatProviderModelOption[],
  effectiveModel?: string,
): { models: ChatProviderModelOption[]; selectedId: string; resolvedModelName: string } {
  const selectedId = resolveSelectedModelId(models, effectiveModel)
  const selectedModel = selectedId ? models.find((m) => m.id === selectedId) : undefined
  return {
    selectedId,
    resolvedModelName: selectedModel?.name || String(effectiveModel ?? '').trim(),
    models: models.map((m) => ({
      ...m,
      selected: selectedId ? m.id === selectedId : Boolean(m.selected),
    })),
  }
}

export type ResolvedCapabilityTool = {
  id: string
  icon: string
  label: string
  shortLabel: string
  description: string
  slashCommand?: string
  active: boolean
  priority: number
}

/**
 * Truthful capability resolver: surfaces built-in provider capabilities and tools verified on the live provider
 * plus any currently active tools on the character.
 */
export function resolveProviderCapabilities(
  providerId: ChatProviderId,
  activeToolIds: readonly string[],
  isZh: boolean,
  verifiedTools?: readonly ChatToolState[],
): ResolvedCapabilityTool[] {
  const activeSet = new Set(activeToolIds)
  const seen = new Set<string>()
  const result: ResolvedCapabilityTool[] = []

  const addTool = (id: string, fallbackName?: string) => {
    if (!id || seen.has(id)) return
    seen.add(id)
    const def = getCapabilityDef(id)
    if (providerId === 'deepseek' && id === 'think') {
      result.push({
        id,
        icon: def?.icon ?? 'lightbulb',
        label: isZh ? '深度思考 (R1)' : 'DeepThink (R1)',
        shortLabel: isZh ? '深度思考 (R1)' : 'DeepThink (R1)',
        description: isZh ? '在 DeepSeek V3 与 R1 深度思考推理之间切换' : 'Toggle DeepSeek R1 step-by-step reasoning',
        slashCommand: def?.slashCommand,
        active: activeSet.has(id),
        priority: def?.priority ?? 10,
      })
      return
    }
    result.push({
      id,
      icon: def?.icon ?? 'sliders',
      label: def ? (isZh ? def.labelZh : def.label) : (fallbackName || id),
      shortLabel: def ? (isZh ? def.shortLabelZh : def.shortLabel) : (fallbackName || id),
      description: def ? (isZh ? def.descriptionZh : def.description) : (fallbackName || id),
      slashCommand: def?.slashCommand,
      active: activeSet.has(id),
      priority: def?.priority ?? 100,
    })
  }

  const profile = getProviderProfile(providerId)
  if (profile.builtInTools?.length) {
    for (const id of profile.builtInTools) addTool(id)
  }
  if (verifiedTools?.length) {
    for (const tool of verifiedTools) addTool(tool.id, tool.name)
  }
  for (const id of activeToolIds) addTool(id)

  return result.sort((a, b) => a.priority - b.priority)
}

export type WebAiSlashCommand = {
  cmd: string
  group: 'capability' | 'session'
  icon: string
  label: string
  desc: string
  toolId?: string
  active?: boolean
}

/**
 * Provider-aware slash command builder: only exposes capability commands that are
 * genuinely verified available for this AI, plus universal session & layout commands.
 */
export function buildProviderSlashCommands(
  providerId: ChatProviderId | undefined,
  activeTools: readonly string[],
  isZh: boolean,
  verifiedTools?: readonly ChatToolState[],
  hasEffortOptions = false,
  hasConnectors = false,
): WebAiSlashCommand[] {
  const items: WebAiSlashCommand[] = []
  const profile = providerId ? getProviderProfile(providerId) : undefined

  if (profile) {
    if (profile.supportsModelSwitch) {
      items.push({
        cmd: '/model',
        group: 'capability',
        icon: 'layers',
        label: isZh ? '切换模型' : 'Switch model',
        desc: isZh ? '切换当前网页端 AI 模型' : 'Switch the live web AI model',
      })
    }
    if (hasEffortOptions) {
      items.push({
        cmd: '/effort',
        group: 'capability',
        icon: 'sliders',
        label: isZh ? '思考强度' : 'Thinking effort',
        desc: isZh ? '调整当前模型的思考深度与推理强度' : 'Adjust reasoning / thinking effort level',
      })
    }
    const caps = resolveProviderCapabilities(profile.id, activeTools, isZh, verifiedTools)
    const seenCmds = new Set<string>(items.map((i) => i.cmd))
    for (const cap of caps) {
      if (cap.id === 'connectors' && !hasConnectors && !activeTools.includes('connectors')) continue
      if (!cap.slashCommand || seenCmds.has(cap.slashCommand)) continue
      seenCmds.add(cap.slashCommand)
      items.push({
        cmd: cap.slashCommand,
        group: 'capability',
        icon: cap.icon,
        label: cap.label,
        desc: cap.description,
        toolId: cap.id,
        active: cap.active,
      })
    }
    // Grok uses its dedicated mode switcher for Think & DeepSearch, while still supporting /think and /research.
    if (profile.id === 'grok') {
      for (const grokCapId of ['think', 'deep_research'] as const) {
        const def = getCapabilityDef(grokCapId)
        if (!def?.slashCommand || seenCmds.has(def.slashCommand)) continue
        seenCmds.add(def.slashCommand)
        items.push({
          cmd: def.slashCommand,
          group: 'capability',
          icon: def.icon,
          label: grokCapId === 'deep_research' ? (isZh ? '深度搜索' : 'DeepSearch') : (isZh ? def.labelZh : def.label),
          desc: isZh ? def.descriptionZh : def.description,
          toolId: def.id,
          active: activeTools.includes(grokCapId),
        })
      }
    }
  } else {
    items.push({
      cmd: '/model',
      group: 'capability',
      icon: 'layers',
      label: isZh ? '切换模型' : 'Switch model',
      desc: isZh ? '切换当前网页端 AI 模型' : 'Switch the live web AI model',
    })
  }

  const supportsModel = profile ? profile.supportsModelSwitch : true
  const syncDesc = supportsModel
    ? hasEffortOptions
      ? isZh ? '重新读取可用模型、思考强度与工具' : 'Refresh live models, effort & available tools'
      : isZh ? '重新读取可用模型与工具' : 'Refresh live models & available tools'
    : hasEffortOptions
      ? isZh ? '重新读取思考强度与可用工具' : 'Refresh thinking effort & available tools'
      : isZh ? '重新读取页面状态与可用工具' : 'Refresh page status & available tools'

  const stopDesc =
    profile?.id === 'grok'
      ? isZh ? '中止当前回复或深度搜索' : 'Stop active reply or DeepSearch'
      : profile?.supportsDeepResearch
        ? isZh ? '中止当前回复或深度研究' : 'Stop active reply or Deep Research'
        : isZh ? '中止当前回复' : 'Stop active reply'

  const sessionCommands: WebAiSlashCommand[] = [
    {
      cmd: '/new',
      group: 'session',
      icon: 'add',
      label: isZh ? '新建对话' : 'New Chat',
      desc: isZh ? '开启全新网页上下文，保留本地历史' : 'Start a fresh remote chat, keeping local history',
    },
    {
      cmd: '/sync',
      group: 'session',
      icon: 'sync',
      label: isZh ? '同步状态' : 'Sync',
      desc: syncDesc,
    },
    {
      cmd: '/stop',
      group: 'session',
      icon: 'primitive-square',
      label: isZh ? '停止生成' : 'Stop generation',
      desc: stopDesc,
    },
    {
      cmd: '/clear',
      group: 'session',
      icon: 'close',
      label: isZh ? '清空输入' : 'Clear input',
      desc: isZh ? '清空当前草稿与附件' : 'Clear composer draft and attachments',
    },
  ]

  return [...items, ...sessionCommands]
}

export function normalizeConversationImportUrl(url?: string | null): string {
  return String(url || '').trim().split('#')[0].replace(/\/+$/, '')
}

export function detectProviderFromConversationUrl(rawUrl: string): ChatProviderId | null {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com') || host === 'chat.openai.com') return 'chatgpt'
    if (host === 'gemini.google.com') return 'gemini'
    if (
      host === 'grok.com' ||
      host.endsWith('.grok.com') ||
      ((host === 'x.com' || host === 'www.x.com') && parsed.pathname.startsWith('/i/grok'))
    ) {
      return 'grok'
    }
    if (host === 'chat.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek'
    if (host === 'doubao.com' || host.endsWith('.doubao.com')) return 'doubao'
    if (host === 'qianwen.com' || host.endsWith('.qianwen.com') || host === 'tongyi.aliyun.com' || host === 'chat.qwen.ai') return 'qwen'
    if (host === 'kimi.com' || host.endsWith('.kimi.com') || host === 'kimi.moonshot.cn') return 'kimi'
    if (host === 'claude.ai' || host.endsWith('.claude.ai')) return 'claude'
    if (host === 'aistudio.google.com') return 'aistudio'
    if (host === 'perplexity.ai' || host.endsWith('.perplexity.ai')) return 'perplexity'
    if (host === 'fixture.local') return 'fixture'
    if ((host === '127.0.0.1' || host === 'localhost') && parsed.port === '8766') return 'claude_code'
  } catch {
    // Ignore incomplete or invalid URL.
  }
  return null
}
