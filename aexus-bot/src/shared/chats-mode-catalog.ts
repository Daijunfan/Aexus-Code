import type { ChatProviderId, ChatProviderModelOption } from './chats-types.ts'

// ---------------------------------------------------------------------------
// Cloud-Native Provider Modes Catalog (Single source of truth for UI, Core & CLI)
// ---------------------------------------------------------------------------

export type ProviderModeOption = {
  id: string
  label: string
  labelZh: string
  shortLabel: string
  shortLabelZh: string
  description: string
  descriptionZh: string
  icon: string
  aliases?: readonly string[]
  isDefault?: boolean
  /** Applied to ChatCharacter.providerMode when spawning or switching to this mode (`null` = standard Chat). */
  applyProviderMode?: string | null
  /** Applied to ChatCharacter.tools when spawning a new session in this mode. */
  applyTools?: readonly string[]
  /** Applied to ChatCharacter.effort when spawning a new session in this mode. */
  applyEffort?: string
}

const STANDARD_CHAT_MODE: ProviderModeOption = {
  id: 'chat',
  label: 'Chat Mode',
  labelZh: 'Chat 模式',
  shortLabel: 'Chat',
  shortLabelZh: 'Chat',
  description: 'Standard interactive conversation',
  descriptionZh: '标准日常多轮对话模式',
  icon: 'comment-discussion',
  aliases: ['default', 'chat'],
  isDefault: true,
  applyProviderMode: null,
  applyTools: [],
}

export const PROVIDER_MODE_CATALOG: Record<ChatProviderId, readonly ProviderModeOption[]> = {
  gemini: [
    STANDARD_CHAT_MODE,
    {
      id: 'task',
      label: 'Work / Task Mode',
      labelZh: 'Work / 任务模式',
      shortLabel: 'Work',
      shortLabelZh: 'Work',
      description: 'Autonomous Gemini Work / Task execution with multi-step plans & MCP connectors',
      descriptionZh: 'Gemini 自主任务/工作模式，支持多步执行、规划与 MCP 工具协同',
      icon: 'checklist',
      aliases: ['task', 'work', 'agent'],
      applyProviderMode: 'task',
      applyTools: [],
    },
    {
      id: 'deep_research',
      label: 'Deep Research',
      labelZh: '深度研究',
      shortLabel: 'Research',
      shortLabelZh: '深度研究',
      description: 'Multi-step web investigation with cited report',
      descriptionZh: '多轮网页检索与深度综合分析，输出带出处报告',
      icon: 'search-fuzzy',
      aliases: ['deep_research', 'research'],
      applyProviderMode: null,
      applyTools: ['deep_research'],
    },
  ],
  grok: [
    {
      ...STANDARD_CHAT_MODE,
      aliases: ['default', 'chat', 'auto'],
      applyEffort: 'Auto',
    },
    {
      id: 'builder',
      label: 'Builder Mode',
      labelZh: 'Builder 模式',
      shortLabel: 'Builder',
      shortLabelZh: 'Builder',
      description: 'Grok Build Mode for interactive apps, dashboards, and live code previews',
      descriptionZh: 'Grok Builder 构建模式，直接生成可交互应用、页面与实时代码预览',
      icon: 'tools',
      aliases: ['builder', 'build', 'grok_builder', 'work', 'task'],
      applyProviderMode: 'builder',
      applyTools: [],
    },
    {
      id: 'think',
      label: 'Think Mode',
      labelZh: '思考模式',
      shortLabel: 'Think',
      shortLabelZh: '思考',
      description: 'Step-by-step Grok reasoning',
      descriptionZh: '开启 Grok 分步深度推理',
      icon: 'lightbulb',
      aliases: ['think', 'reasoning'],
      applyProviderMode: null,
      applyTools: ['think'],
      applyEffort: 'Think',
    },
    {
      id: 'deep_search',
      label: 'DeepSearch',
      labelZh: '深度搜索',
      shortLabel: 'DeepSearch',
      shortLabelZh: '深度搜索',
      description: 'Multi-step web & X search synthesis',
      descriptionZh: '多轮全网与 X 实时检索与综合研判',
      icon: 'search-fuzzy',
      aliases: ['deep_search', 'deepsearch', 'deep_research'],
      applyProviderMode: null,
      applyTools: ['deep_research'],
      applyEffort: 'DeepSearch',
    },
  ],
  chatgpt: [
    STANDARD_CHAT_MODE,
    {
      id: 'deep_research',
      label: 'Deep Research',
      labelZh: '深度研究',
      shortLabel: 'Research',
      shortLabelZh: '深度研究',
      description: 'Multi-step web investigation with cited report',
      descriptionZh: '多轮联网深度研究与带引用报告',
      icon: 'search-fuzzy',
      aliases: ['deep_research', 'research'],
      applyProviderMode: null,
      applyTools: ['deep_research'],
    },
    {
      id: 'canvas',
      label: 'Canvas Mode',
      labelZh: '画布模式',
      shortLabel: 'Canvas',
      shortLabelZh: '画布',
      description: 'Side-by-side writing and code editing workspace',
      descriptionZh: '在独立画布中协作编辑文档与代码',
      icon: 'layout',
      aliases: ['canvas'],
      applyProviderMode: null,
      applyTools: ['canvas'],
    },
  ],
  claude: [
    STANDARD_CHAT_MODE,
    {
      id: 'think',
      label: 'Extended Thinking',
      labelZh: '深度思考',
      shortLabel: 'Think',
      shortLabelZh: '思考',
      description: 'Extended step-by-step Claude reasoning',
      descriptionZh: '开启 Claude 分步深度推理',
      icon: 'lightbulb',
      aliases: ['think', 'thinking'],
      applyProviderMode: null,
      applyTools: ['think'],
    },
    {
      id: 'deep_research',
      label: 'Research Mode',
      labelZh: '深度研究',
      shortLabel: 'Research',
      shortLabelZh: '深度研究',
      description: 'Multi-step cited research across web sources',
      descriptionZh: '多轮联网检索与综合分析',
      icon: 'search-fuzzy',
      aliases: ['deep_research', 'research'],
      applyProviderMode: null,
      applyTools: ['deep_research'],
    },
  ],
  deepseek: [
    {
      ...STANDARD_CHAT_MODE,
      label: 'Chat (V3)',
      labelZh: '对话 (V3)',
      shortLabel: 'Chat',
      shortLabelZh: '对话',
    },
    {
      id: 'think',
      label: 'DeepThink (R1)',
      labelZh: '深度思考 (R1)',
      shortLabel: 'Think R1',
      shortLabelZh: '思考 R1',
      description: 'DeepSeek R1 step-by-step reasoning',
      descriptionZh: '开启 DeepSeek R1 深度推理',
      icon: 'lightbulb',
      aliases: ['think', 'r1', 'reasoner'],
      applyProviderMode: null,
      applyTools: ['think'],
    },
  ],
  qwen: [
    STANDARD_CHAT_MODE,
    {
      id: 'think',
      label: 'Deep Think',
      labelZh: '深度思考',
      shortLabel: 'Think',
      shortLabelZh: '思考',
      description: 'Step-by-step reasoning mode',
      descriptionZh: '开启分步深度推理',
      icon: 'lightbulb',
      aliases: ['think'],
      applyProviderMode: null,
      applyTools: ['think'],
    },
    {
      id: 'deep_research',
      label: 'Deep Research',
      labelZh: '深度研究',
      shortLabel: 'Research',
      shortLabelZh: '深度研究',
      description: 'Multi-step web investigation',
      descriptionZh: '多轮联网深度研究',
      icon: 'search-fuzzy',
      aliases: ['deep_research', 'research'],
      applyProviderMode: null,
      applyTools: ['deep_research'],
    },
  ],
  doubao: [
    STANDARD_CHAT_MODE,
    {
      id: 'think',
      label: 'Deep Think',
      labelZh: '深度思考',
      shortLabel: 'Think',
      shortLabelZh: '思考',
      description: 'Step-by-step reasoning mode',
      descriptionZh: '开启分步深度推理',
      icon: 'lightbulb',
      aliases: ['think'],
      applyProviderMode: null,
      applyTools: ['think'],
    },
    {
      id: 'deep_research',
      label: 'Deep Research',
      labelZh: '深度研究',
      shortLabel: 'Research',
      shortLabelZh: '深度研究',
      description: 'Multi-step web investigation',
      descriptionZh: '多轮联网深度研究',
      icon: 'search-fuzzy',
      aliases: ['deep_research', 'research'],
      applyProviderMode: null,
      applyTools: ['deep_research'],
    },
  ],
  kimi: [
    STANDARD_CHAT_MODE,
    {
      id: 'think',
      label: 'Deep Think',
      labelZh: '深度思考',
      shortLabel: 'Think',
      shortLabelZh: '思考',
      description: 'Step-by-step reasoning mode',
      descriptionZh: '开启分步深度推理',
      icon: 'lightbulb',
      aliases: ['think'],
      applyProviderMode: null,
      applyTools: ['think'],
    },
    {
      id: 'deep_research',
      label: 'Deep Research',
      labelZh: '深度研究',
      shortLabel: 'Research',
      shortLabelZh: '深度研究',
      description: 'Multi-step web investigation',
      descriptionZh: '多轮联网深度研究',
      icon: 'search-fuzzy',
      aliases: ['deep_research', 'research'],
      applyProviderMode: null,
      applyTools: ['deep_research'],
    },
  ],
  claude_code: [STANDARD_CHAT_MODE],
  perplexity: [STANDARD_CHAT_MODE],
  aistudio: [STANDARD_CHAT_MODE],
  fixture: [
    STANDARD_CHAT_MODE,
    {
      id: 'task',
      label: 'Work / Task Mode',
      labelZh: 'Work / 任务模式',
      shortLabel: 'Work',
      shortLabelZh: 'Work',
      description: 'Deterministic fixture Work / Task mode',
      descriptionZh: '确定性测试 Work / 任务模式',
      icon: 'checklist',
      aliases: ['task', 'work'],
      applyProviderMode: 'task',
      applyTools: [],
    },
    {
      id: 'builder',
      label: 'Builder Mode',
      labelZh: 'Builder 模式',
      shortLabel: 'Builder',
      shortLabelZh: 'Builder',
      description: 'Deterministic fixture Builder mode',
      descriptionZh: '确定性测试 Builder 模式',
      icon: 'tools',
      aliases: ['builder', 'build'],
      applyProviderMode: 'builder',
      applyTools: [],
    },
  ],
}

/** Active Web AI providers surfaced in Board Quick-Dispatch & Auto-Spawn UI. */
export const QUICK_DISPATCH_PROVIDER_IDS: readonly ChatProviderId[] = [
  'gemini',
  'chatgpt',
  'grok',
  'claude',
  'deepseek',
  'qwen',
  'doubao',
  'kimi',
] as const

export function getProviderModes(providerId: ChatProviderId): readonly ProviderModeOption[] {
  return PROVIDER_MODE_CATALOG[providerId] ?? [STANDARD_CHAT_MODE]
}

export function resolveProviderMode(
  providerId: ChatProviderId,
  rawMode?: string | null,
): ProviderModeOption | null {
  const modes = getProviderModes(providerId)
  const clean = String(rawMode ?? '').trim().toLowerCase()
  if (!clean || clean === 'default' || clean === 'chat') {
    return modes.find((m) => m.isDefault) ?? modes[0] ?? null
  }
  for (const mode of modes) {
    if (mode.id.toLowerCase() === clean) return mode
    if (mode.aliases?.some((a) => a.toLowerCase() === clean)) return mode
  }
  return null
}

export function detectCharacterModeId(
  providerId: ChatProviderId,
  providerMode?: string | null,
  tools?: readonly string[],
  effort?: string | null,
): string {
  const modes = getProviderModes(providerId)
  if (providerMode) {
    const resolved = resolveProviderMode(providerId, providerMode)
    if (resolved) return resolved.id
  }
  const toolSet = new Set((tools ?? []).map((t) => t.toLowerCase()))
  const eff = String(effort ?? '').trim().toLowerCase()
  if (providerId === 'gemini' && toolSet.has('task')) return 'task'
  if (providerId === 'grok' && (eff === 'deep_search' || eff === 'deepsearch' || eff === 'deeper_search' || toolSet.has('deep_research'))) {
    return 'deep_search'
  }
  if (providerId === 'grok' && (eff === 'think' || toolSet.has('think'))) return 'think'
  if (toolSet.has('deep_research') && modes.some((m) => m.id === 'deep_research')) return 'deep_research'
  if (toolSet.has('canvas') && modes.some((m) => m.id === 'canvas')) return 'canvas'
  if (toolSet.has('think') && modes.some((m) => m.id === 'think')) return 'think'
  return modes.find((m) => m.isDefault)?.id ?? 'chat'
}

export function formatProviderModeLabel(
  providerId: ChatProviderId,
  modeId: string | undefined | null,
  isZh: boolean,
  short = true,
): string {
  const opt = resolveProviderMode(providerId, modeId)
  if (!opt) return String(modeId ?? '').trim()
  if (short) return isZh ? opt.shortLabelZh : opt.shortLabel
  return isZh ? opt.labelZh : opt.label
}

/** Guardrail: identify ChatGPT Pro models so Board presets & auto-defaults never spend precious Pro quota. */
export function isChatGptProModel(modelIdOrName?: string | null): boolean {
  const raw = String(modelIdOrName ?? '').trim().toLowerCase()
  if (!raw) return false
  return /(?:^|[\s\-_/])pro(?:$|[\s\-_/])/i.test(raw)
}

/** Resolve the preferred default non-Pro ChatGPT Thinking model from live models (never picks Pro). */
export function resolveSafeChatGptModel(models?: readonly ChatProviderModelOption[]): string | undefined {
  const safe = (models ?? []).filter((m) => !isChatGptProModel(m.id) && !isChatGptProModel(m.name))
  if (!safe.length) return undefined
  const exact62 = safe.find((m) => m.id === 'gpt-6-2-thinking')
  if (exact62) return exact62.id
  const thinking = safe.find((m) => /thinking/i.test(m.id) || /thinking/i.test(m.name))
  if (thinking) return thinking.id
  const nonResearch = safe.find((m) => m.id !== 'research' && !/deep research/i.test(m.name))
  return nonResearch?.id
}

/** Map high-level Chat vs Task(Work) mode onto each provider's native mode ID. ChatGPT strictly stays in Chat mode (never Work). */
export function resolveBoardCategoryMode(providerId: ChatProviderId, kind: 'chat' | 'task'): string {
  if (kind === 'chat') return 'chat'
  if (providerId === 'gemini' || providerId === 'fixture') return 'task'
  if (providerId === 'grok') return 'builder'
  return 'chat'
}

/** Whether a provider supports toggling between Chat Mode and Task/Work Mode on a Board. */
export function supportsBoardTaskMode(providerId: ChatProviderId): boolean {
  return providerId === 'gemini' || providerId === 'grok' || providerId === 'fixture'
}

export type ChatBoardPresetSpec = {
  id: string
  nameEn: string
  nameZh: string
  descEn: string
  descZh: string
  accent: 'indigo' | 'blue' | 'emerald' | 'amber' | 'rose' | 'violet' | 'teal' | 'slate'
  slots: readonly {
    providerId: ChatProviderId
    mode?: string
    count: number
    model?: string
    effort?: string
  }[]
}

/** Curated fresh-spawn multi-send Board presets. ChatGPT always uses Chat mode + Extra High (never Pro, never Work). */
export const CHAT_BOARD_PRESETS: readonly ChatBoardPresetSpec[] = [
  {
    id: 'gpt-multi',
    nameEn: 'Multi-GPT · Extra High',
    nameZh: 'GPT 多发 · Extra High',
    descEn: '3 fresh ChatGPT chats in Chat mode with Extra High reasoning (Pro reserved)',
    descZh: '同时新建 3 个 ChatGPT 聊天会话（Extra High 推理 · 聊天模式 · 保留 Pro 配额）',
    accent: 'emerald',
    slots: [{ providerId: 'chatgpt', mode: 'chat', count: 3, effort: 'extra_high' }],
  },
  {
    id: 'gemini-multi',
    nameEn: 'Multi-Gemini · Chat',
    nameZh: 'Gemini 多发',
    descEn: '3 fresh Gemini chats (switchable between Chat & Task mode anytime)',
    descZh: '同时新建 3 个 Gemini 会话（支持一键切换聊天模式 / 任务模式）',
    accent: 'blue',
    slots: [{ providerId: 'gemini', mode: 'chat', count: 3 }],
  },
  {
    id: 'gemini-task-multi',
    nameEn: 'Multi-Gemini · Task',
    nameZh: 'Gemini 任务多发',
    descEn: '2 fresh Gemini Task/Work sessions for parallel agentic work',
    descZh: '同时新建 2 个 Gemini 任务模式会话并行执行',
    accent: 'indigo',
    slots: [{ providerId: 'gemini', mode: 'task', count: 2 }],
  },
  {
    id: 'grok-multi',
    nameEn: 'Multi-Grok',
    nameZh: 'Grok 多发',
    descEn: '3 fresh Grok sessions (switchable between Chat & Task/Builder mode)',
    descZh: '同时新建 3 个 Grok 会话（支持一键切换聊天模式 / 任务模式）',
    accent: 'slate',
    slots: [{ providerId: 'grok', mode: 'chat', count: 3 }],
  },
  {
    id: 'trio-mix',
    nameEn: 'GPT + Gemini + Grok Trio',
    nameZh: 'GPT + Gemini + Grok 三家混合',
    descEn: '1× ChatGPT (Extra High · Chat) + 1× Gemini + 1× Grok fresh side-by-side',
    descZh: 'ChatGPT（Extra High 聊天模式）+ Gemini + Grok 三家全新会话同步对比',
    accent: 'violet',
    slots: [
      { providerId: 'chatgpt', mode: 'chat', count: 1, effort: 'extra_high' },
      { providerId: 'gemini', mode: 'chat', count: 1 },
      { providerId: 'grok', mode: 'chat', count: 1 },
    ],
  },
  {
    id: 'frontier-five',
    nameEn: '5-Model Frontier Panel',
    nameZh: '五家全量对比',
    descEn: 'Fresh chats across ChatGPT (Extra High), Gemini, Grok, Claude & DeepSeek',
    descZh: '同时新建 ChatGPT（Extra High）、Gemini、Grok、Claude、DeepSeek 五家对比',
    accent: 'amber',
    slots: [
      { providerId: 'chatgpt', mode: 'chat', count: 1, effort: 'extra_high' },
      { providerId: 'gemini', mode: 'chat', count: 1 },
      { providerId: 'grok', mode: 'chat', count: 1 },
      { providerId: 'claude', mode: 'chat', count: 1 },
      { providerId: 'deepseek', mode: 'chat', count: 1 },
    ],
  },
] as const
