import type { ChatProviderId } from './chats-types.ts'

export type UnifiedCapabilityId =
  | 'think'
  | 'web_search'
  | 'deep_research'
  | 'task'
  | 'connectors'
  | 'gems'
  | 'projects'
  | 'image'
  | 'video'
  | 'canvas'
  | 'study'
  | 'code'
  | 'temp_chat'
  | 'translate'
  | 'writing'
  | 'ppt'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'url_context'
  | 'structured'

export type UnifiedCapabilityDef = {
  id: UnifiedCapabilityId
  icon: string
  label: string
  labelZh: string
  shortLabel: string
  shortLabelZh: string
  description: string
  descriptionZh: string
  slashCommand?: string
  priority: number
}

export const UNIFIED_CAPABILITIES: Record<UnifiedCapabilityId, UnifiedCapabilityDef> = {
  think: {
    id: 'think',
    icon: 'lightbulb',
    label: 'Deep Think',
    labelZh: '深度思考',
    shortLabel: 'Think',
    shortLabelZh: '思考',
    description: 'Step-by-step reasoning for complex analysis and coding',
    descriptionZh: '开启分步推理，适合复杂分析与编程',
    slashCommand: '/think',
    priority: 10,
  },
  web_search: {
    id: 'web_search',
    icon: 'globe',
    label: 'Web Search',
    labelZh: '联网搜索',
    shortLabel: 'Search',
    shortLabelZh: '联网',
    description: 'Search live web pages for up-to-date information',
    descriptionZh: '实时检索网页获取最新信息',
    slashCommand: '/search',
    priority: 20,
  },
  deep_research: {
    id: 'deep_research',
    icon: 'search-fuzzy',
    label: 'Deep Research',
    labelZh: '深度研究',
    shortLabel: 'Deep Research',
    shortLabelZh: '深度研究',
    description: 'Multi-step web investigation with cited report',
    descriptionZh: '多轮检索与综合分析，生成带出处的报告',
    slashCommand: '/research',
    priority: 30,
  },
  task: {
    id: 'task',
    icon: 'checklist',
    label: 'Task Mode',
    labelZh: '任务模式',
    shortLabel: 'Task',
    shortLabelZh: '任务',
    description: 'Autonomous task delegation with remote tools and MCP connectors',
    descriptionZh: '开启任务模式，支持自主委托执行与调用 MCP 连接器',
    slashCommand: '/task',
    priority: 25,
  },
  connectors: {
    id: 'connectors',
    icon: 'plug',
    label: 'Connectors',
    labelZh: '连接器',
    shortLabel: 'Connectors',
    shortLabelZh: '连接器',
    description: 'Enable provider apps, plugins, and MCP connectors',
    descriptionZh: '启用平台原生应用、插件与 MCP 连接器',
    slashCommand: '/connectors',
    priority: 35,
  },
  gems: {
    id: 'gems',
    icon: 'gem',
    label: 'Gems',
    labelZh: 'Gems',
    shortLabel: 'Gems',
    shortLabelZh: 'Gems',
    description: 'Use Gemini Gems custom assistants and presets',
    descriptionZh: '使用 Gemini Gems 自定义助手与预设',
    priority: 52,
  },
  projects: {
    id: 'projects',
    icon: 'folder-library',
    label: 'Projects',
    labelZh: '项目空间',
    shortLabel: 'Projects',
    shortLabelZh: '项目',
    description: 'Organize threads with shared project instructions and files',
    descriptionZh: '使用项目空间的共享指令与参考文件组织会话',
    priority: 54,
  },
  image: {
    id: 'image',
    icon: 'file-media',
    label: 'Image Gen',
    labelZh: '图像生成',
    shortLabel: 'Image',
    shortLabelZh: '生图',
    description: 'Generate or edit images from your prompt',
    descriptionZh: '根据提示词生成或编辑图片',
    slashCommand: '/image',
    priority: 40,
  },
  video: {
    id: 'video',
    icon: 'device-camera-video',
    label: 'Video Gen',
    labelZh: '视频生成',
    shortLabel: 'Video',
    shortLabelZh: '视频',
    description: 'Generate short videos directly on the provider page',
    descriptionZh: '调用网页端原生能力生成视频',
    slashCommand: '/video',
    priority: 45,
  },
  canvas: {
    id: 'canvas',
    icon: 'layout',
    label: 'Canvas',
    labelZh: '画布协作',
    shortLabel: 'Canvas',
    shortLabelZh: '画布',
    description: 'Side-by-side writing and code editing workspace',
    descriptionZh: '在独立画布中协作编辑文档与代码',
    slashCommand: '/canvas',
    priority: 50,
  },
  study: {
    id: 'study',
    icon: 'book',
    label: 'Study & Learn',
    labelZh: '学习辅导',
    shortLabel: 'Study',
    shortLabelZh: '学习',
    description: 'Interactive step-by-step guided learning mode',
    descriptionZh: '开启互动式分步学习与辅导模式',
    slashCommand: '/study',
    priority: 55,
  },
  code: {
    id: 'code',
    icon: 'code',
    label: 'Code Mode',
    labelZh: '编程模式',
    shortLabel: 'Code',
    shortLabelZh: '编程',
    description: 'Focused code generation, debugging, or execution',
    descriptionZh: '专注代码生成、调试或沙箱执行',
    slashCommand: '/code',
    priority: 60,
  },
  temp_chat: {
    id: 'temp_chat',
    icon: 'eye-closed',
    label: 'Temp Chat',
    labelZh: '临时对话',
    shortLabel: 'Temp',
    shortLabelZh: '临时',
    description: 'Incognito thread excluded from remote history',
    descriptionZh: '无痕会话，不保留在网页端历史记录中',
    slashCommand: '/temp',
    priority: 70,
  },
  translate: {
    id: 'translate',
    icon: 'globe',
    label: 'Translate',
    labelZh: '翻译',
    shortLabel: 'Translate',
    shortLabelZh: '翻译',
    description: 'Provider native translation mode',
    descriptionZh: '启用平台原生翻译模式',
    slashCommand: '/translate',
    priority: 80,
  },
  writing: {
    id: 'writing',
    icon: 'edit',
    label: 'AI Writing',
    labelZh: 'AI 写作',
    shortLabel: 'Write',
    shortLabelZh: '写作',
    description: 'Long-form writing assistant mode',
    descriptionZh: '启用长文创作与润色模式',
    slashCommand: '/write',
    priority: 85,
  },
  ppt: {
    id: 'ppt',
    icon: 'layers',
    label: 'Slides / PPT',
    labelZh: 'PPT 创作',
    shortLabel: 'PPT',
    shortLabelZh: 'PPT',
    description: 'Generate presentation outlines and slides',
    descriptionZh: '自动规划大纲并生成演示文稿',
    slashCommand: '/ppt',
    priority: 90,
  },
  docx: {
    id: 'docx', icon: 'file-text', label: 'Word document', labelZh: 'Word 文档',
    shortLabel: 'Word', shortLabelZh: 'Word', description: 'Create a downloadable Word document',
    descriptionZh: '创建可下载的 Word 文档', slashCommand: '/word', priority: 90,
  },
  xlsx: {
    id: 'xlsx', icon: 'table', label: 'Excel workbook', labelZh: 'Excel 工作簿',
    shortLabel: 'Excel', shortLabelZh: 'Excel', description: 'Create a downloadable Excel workbook',
    descriptionZh: '创建可下载的 Excel 工作簿', slashCommand: '/excel', priority: 91,
  },
  pptx: {
    id: 'pptx', icon: 'layers', label: 'PowerPoint presentation', labelZh: 'PowerPoint 演示',
    shortLabel: 'PowerPoint', shortLabelZh: 'PPT', description: 'Create a downloadable PowerPoint presentation',
    descriptionZh: '创建可下载的 PowerPoint 演示', slashCommand: '/ppt', priority: 92,
  },
  url_context: {
    id: 'url_context',
    icon: 'link',
    label: 'URL Context',
    labelZh: '网页上下文',
    shortLabel: 'URL',
    shortLabelZh: '网页',
    description: 'Read referenced URLs directly as context',
    descriptionZh: '直接读取输入链接的网页正文作为上下文',
    priority: 92,
  },
  structured: {
    id: 'structured',
    icon: 'json',
    label: 'Structured Output',
    labelZh: '结构化输出',
    shortLabel: 'JSON',
    shortLabelZh: '结构化',
    description: 'Constrain replies to a structured schema',
    descriptionZh: '按指定结构化格式稳定输出结果',
    priority: 95,
  },
}

export type ProviderStarterPrompt = {
  icon: string
  label: string
  labelZh: string
  prompt: string
  promptZh: string
}

export type ProviderEffortDefault = {
  id: string
  label: string
  labelZh?: string
  description?: string
  descriptionZh?: string
  defaultSelected?: boolean
}

export type ProviderCapabilityProfile = {
  id: ChatProviderId
  label: string
  shortLabel: string
  shortLabelZh?: string
  defaultModelLabel?: string
  defaultModelLabelZh?: string
  color: string
  darkColor?: string
  url: string
  supportsModelSwitch: boolean
  supportsThinkingEffort?: boolean
  defaultEfforts?: ProviderEffortDefault[]
  supportsDeepResearch?: boolean
  builtInTools?: readonly UnifiedCapabilityId[]
  modelNote?: string
  modelNoteZh?: string
  supportsUpload: boolean
  supportsNativeMentions: boolean
  starters: ProviderStarterPrompt[]
}

const STANDARD_EFFORT_DEFAULTS: ProviderEffortDefault[] = [
  { id: 'low', label: 'Low', labelZh: '低', description: 'Quick answers with light reasoning', descriptionZh: '轻量思考，快速响应' },
  { id: 'medium', label: 'Medium', labelZh: '中', description: 'Balanced reasoning and speed', descriptionZh: '平衡推理深度与响应速度', defaultSelected: true },
  { id: 'high', label: 'High', labelZh: '高', description: 'Deeper analysis for complex tasks', descriptionZh: '深入分析，适合复杂任务' },
]

const CHATGPT_EFFORT_DEFAULTS: ProviderEffortDefault[] = [
  { id: 'instant', label: 'Instant', labelZh: '即时', description: 'Fast responses without extended thinking', descriptionZh: '快速响应，无需长思考' },
  { id: 'medium', label: 'Medium', labelZh: '中', description: 'Balanced reasoning and speed', descriptionZh: '平衡推理深度与响应速度', defaultSelected: true },
  { id: 'high', label: 'High', labelZh: '高', description: 'Deep reasoning for complex analysis', descriptionZh: '深度推理，适合复杂分析与编程' },
  { id: 'extra_high', label: 'Extra High', labelZh: '极高', description: 'Maximum reasoning effort for hard problems', descriptionZh: '最高推理强度，攻坚高难问题' },
]

const GROK_EFFORT_DEFAULTS: ProviderEffortDefault[] = [
  { id: 'auto', label: 'Auto', labelZh: '自动', description: 'Balanced response speed', descriptionZh: '标准响应速度', defaultSelected: true },
  { id: 'think', label: 'Think', labelZh: '深度思考', description: 'Step-by-step Grok reasoning', descriptionZh: '开启 Grok 分步推理' },
  { id: 'deep_search', label: 'DeepSearch', labelZh: '深度搜索', description: 'Multi-step web search & synthesis', descriptionZh: '多轮网页检索与综合分析' },
  { id: 'deeper_search', label: 'DeeperSearch', labelZh: '更深搜索', description: 'Extended deep web investigation', descriptionZh: '更深入的多源研究与长篇推理' },
]

const UNIVERSAL_STARTERS: ProviderStarterPrompt[] = [
  {
    icon: 'sparkle',
    label: 'Plan & break down',
    labelZh: '拆解复杂问题',
    prompt: 'Break down this problem step by step and compare the best trade-offs:\n',
    promptZh: '帮我分步拆解下面这个问题，并对比最可行的方案与权衡：\n',
  },
  {
    icon: 'edit',
    label: 'Polish writing',
    labelZh: '润色与改写',
    prompt: 'Polish the following text to be clearer, tighter, and more persuasive:\n',
    promptZh: '请帮我把下面这段文字润色得更清晰、精炼且有说服力：\n',
  },
  {
    icon: 'code',
    label: 'Review code',
    labelZh: '代码审查排错',
    prompt: 'Review this code for edge cases, bugs, and cleaner structure:\n',
    promptZh: '帮我审查下面这段代码的边界问题、潜在 Bug 与优化空间：\n',
  },
]

export const PROVIDER_CAPABILITY_PROFILES: Record<ChatProviderId, ProviderCapabilityProfile> = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    shortLabel: 'Gemini',
    shortLabelZh: 'Gemini',
    defaultModelLabel: 'Gemini 2.5 Pro',
    color: '#4285f4',
    url: 'https://gemini.google.com/app',
    supportsModelSwitch: true,
    supportsThinkingEffort: false,
    supportsDeepResearch: true,
    builtInTools: ['task', 'deep_research', 'image', 'canvas', 'connectors', 'temp_chat'],
    supportsUpload: true,
    supportsNativeMentions: true,
    starters: UNIVERSAL_STARTERS,
  },
  chatgpt: {
    id: 'chatgpt',
    label: 'ChatGPT',
    shortLabel: 'ChatGPT',
    shortLabelZh: 'ChatGPT',
    defaultModelLabel: 'GPT-5',
    color: '#111827',
    darkColor: '#10a37f',
    url: 'https://chatgpt.com/',
    supportsModelSwitch: true,
    supportsThinkingEffort: true,
    defaultEfforts: CHATGPT_EFFORT_DEFAULTS,
    supportsDeepResearch: true,
    builtInTools: ['web_search', 'deep_research', 'image', 'canvas', 'connectors', 'temp_chat'],
    supportsUpload: true,
    supportsNativeMentions: true,
    starters: UNIVERSAL_STARTERS,
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    shortLabel: 'DeepSeek',
    shortLabelZh: 'DeepSeek',
    defaultModelLabel: 'DeepSeek V3',
    color: '#4d6bfe',
    url: 'https://chat.deepseek.com/',
    supportsModelSwitch: false,
    supportsThinkingEffort: false,
    supportsDeepResearch: false,
    builtInTools: ['think', 'web_search'],
    modelNote: 'DeepSeek switches between V3 and R1 via the DeepThink toggle.',
    modelNoteZh: 'DeepSeek 通过「深度思考」开关在 V3 与 R1 之间切换。',
    supportsUpload: true,
    supportsNativeMentions: false,
    starters: UNIVERSAL_STARTERS,
  },
  grok: {
    id: 'grok',
    label: 'Grok',
    shortLabel: 'Grok',
    shortLabelZh: 'Grok',
    defaultModelLabel: 'Grok 4',
    color: '#111827',
    darkColor: '#cbd5e1',
    url: 'https://grok.com/',
    supportsModelSwitch: true,
    supportsThinkingEffort: false,
    defaultEfforts: GROK_EFFORT_DEFAULTS,
    supportsDeepResearch: false,
    builtInTools: ['image', 'connectors', 'temp_chat'],
    supportsUpload: true,
    supportsNativeMentions: true,
    starters: UNIVERSAL_STARTERS,
  },
  doubao: {
    id: 'doubao',
    label: 'Doubao',
    shortLabel: 'Doubao',
    shortLabelZh: '豆包',
    defaultModelLabel: 'Doubao 1.5',
    defaultModelLabelZh: '豆包 1.5',
    color: '#2563eb',
    url: 'https://www.doubao.com/chat/',
    supportsModelSwitch: true,
    supportsThinkingEffort: false,
    supportsDeepResearch: true,
    builtInTools: ['think', 'web_search', 'deep_research', 'image', 'code'],
    supportsUpload: true,
    supportsNativeMentions: false,
    starters: UNIVERSAL_STARTERS,
  },
  qwen: {
    id: 'qwen',
    label: 'Qwen',
    shortLabel: 'Qwen',
    shortLabelZh: '通义千问',
    defaultModelLabel: 'Qwen Max',
    color: '#6366f1',
    url: 'https://www.qianwen.com/',
    supportsModelSwitch: true,
    supportsThinkingEffort: false,
    supportsDeepResearch: true,
    builtInTools: ['think', 'web_search', 'deep_research', 'image', 'code', 'translate', 'writing', 'ppt'],
    supportsUpload: true,
    supportsNativeMentions: false,
    starters: UNIVERSAL_STARTERS,
  },
  claude_code: {
    id: 'claude_code',
    label: 'Claude',
    shortLabel: 'Claude',
    shortLabelZh: 'Claude',
    defaultModelLabel: 'Claude',
    color: '#d97757',
    url: 'http://127.0.0.1:8766/',
    supportsModelSwitch: true,
    builtInTools: ['docx', 'xlsx', 'pptx'],
    supportsUpload: true,
    supportsNativeMentions: true,
    starters: UNIVERSAL_STARTERS,
  },
  claude: {
    id: 'claude',
    label: 'Claude',
    shortLabel: 'Claude',
    shortLabelZh: 'Claude',
    defaultModelLabel: 'Claude Sonnet 4',
    color: '#d97757',
    url: 'https://claude.ai/new',
    supportsModelSwitch: true,
    supportsThinkingEffort: false,
    supportsDeepResearch: true,
    builtInTools: ['think', 'web_search', 'deep_research', 'canvas'],
    supportsUpload: true,
    supportsNativeMentions: false,
    starters: UNIVERSAL_STARTERS,
  },
  kimi: {
    id: 'kimi',
    label: 'Kimi',
    shortLabel: 'Kimi',
    shortLabelZh: 'Kimi',
    defaultModelLabel: 'Kimi K2',
    color: '#0f172a',
    darkColor: '#38bdf8',
    url: 'https://www.kimi.com/',
    supportsModelSwitch: true,
    supportsThinkingEffort: false,
    supportsDeepResearch: true,
    builtInTools: ['think', 'web_search', 'deep_research'],
    supportsUpload: true,
    supportsNativeMentions: false,
    starters: UNIVERSAL_STARTERS,
  },
  perplexity: {
    id: 'perplexity',
    label: 'Perplexity',
    shortLabel: 'Perplexity',
    defaultModelLabel: 'Perplexity',
    color: '#20b8cd',
    url: 'https://www.perplexity.ai/',
    supportsModelSwitch: false,
    supportsDeepResearch: true,
    builtInTools: ['deep_research'],
    modelNote: 'Live cited web search is always active on Perplexity.',
    modelNoteZh: 'Perplexity 默认全程联网检索并附带引用来源。',
    supportsUpload: true,
    supportsNativeMentions: false,
    starters: [
      {
        icon: 'globe',
        label: 'Fact-check with sources',
        labelZh: '带出处核查事实',
        prompt: 'Find authoritative primary sources and verify:\n',
        promptZh: '请检索权威一手来源并核查以下内容：\n',
      },
      UNIVERSAL_STARTERS[0],
      UNIVERSAL_STARTERS[1],
    ],
  },
  aistudio: {
    id: 'aistudio',
    label: 'Google AI Studio',
    shortLabel: 'AI Studio',
    defaultModelLabel: 'Gemini 2.5 Pro',
    color: '#1a73e8',
    url: 'https://aistudio.google.com/prompts/new_chat',
    supportsModelSwitch: true,
    supportsThinkingEffort: true,
    defaultEfforts: STANDARD_EFFORT_DEFAULTS,
    supportsUpload: true,
    supportsNativeMentions: false,
    starters: UNIVERSAL_STARTERS,
  },
  fixture: {
    id: 'fixture',
    label: 'Fixture',
    shortLabel: 'Fixture',
    defaultModelLabel: 'Fixture',
    color: '#64748b',
    url: 'https://example.invalid/',
    supportsModelSwitch: true,
    supportsUpload: true,
    supportsNativeMentions: false,
    starters: UNIVERSAL_STARTERS,
  },
}

export type DefaultConnectorSpec = {
  id: string
  name: string
  label: string
  description: string
  kind: 'mcp' | 'app' | 'plugin' | 'connector'
  aliases: readonly string[]
  trigger?: '@' | '/'
}

// Connectors must only appear when genuinely discovered/connected for the active user account.
export const DEFAULT_GROK_CONNECTORS: readonly DefaultConnectorSpec[] = [] as const

export function normalizeConnectorKey(raw: string): string {
  const trimmed = String(raw ?? '').trim().replace(/^@+/, '')
  const lower = trimmed.toLowerCase()
  if (lower === 'djf-mac' || lower === 'djf_mac') return 'djf-mac'
  if (lower === 'djf-gpu' || lower === 'djf_gpu') return 'djf-GPU'
  return trimmed
}

export function getProviderProfile(providerId: ChatProviderId): ProviderCapabilityProfile {
  return PROVIDER_CAPABILITY_PROFILES[providerId] ?? PROVIDER_CAPABILITY_PROFILES.gemini
}

export function getProviderShortLabel(profile: Pick<ProviderCapabilityProfile, 'shortLabel' | 'shortLabelZh'>, isZh: boolean): string {
  return isZh ? (profile.shortLabelZh || profile.shortLabel) : profile.shortLabel
}

export function getProviderDefaultModelLabel(
  profile: Pick<ProviderCapabilityProfile, 'defaultModelLabel' | 'defaultModelLabelZh' | 'shortLabel' | 'shortLabelZh'>,
  isZh: boolean,
): string {
  if (isZh) return profile.defaultModelLabelZh || profile.defaultModelLabel || profile.shortLabelZh || profile.shortLabel
  return profile.defaultModelLabel || profile.shortLabel
}

const PROVIDER_OPTION_DESC_ZH: Record<string, string> = {
  // Effort descriptions
  'fast responses without extended thinking': '快速响应，无需长思考',
  'fast responses': '快速响应，无需长思考',
  'quick answers with light reasoning': '轻量思考，快速响应',
  'balanced reasoning and speed': '平衡推理深度与响应速度',
  'balanced reasoning': '平衡推理深度与响应速度',
  'deep reasoning for complex analysis': '深度推理，适合复杂分析与编程',
  'deep reasoning': '深度推理，适合复杂分析与编程',
  'deeper analysis for complex tasks': '深入分析，适合复杂任务',
  'maximum reasoning effort for hard problems': '最高推理强度，攻坚高难问题',
  'maximum reasoning effort': '最高推理强度，攻坚高难问题',
  'balanced response speed': '标准响应速度',
  'standard response speed': '标准响应速度',
  'step-by-step grok reasoning': '开启 Grok 分步推理',
  'enable grok reasoning trace': '开启 Grok 分步推理',
  'multi-step web search & synthesis': '多轮网页检索与综合分析',
  'extended deep web investigation': '更深入的多源研究与长篇推理',
  // Fallback model descriptions across all 8 native drivers
  'answers quickly': '快速响应日常提问',
  'solves complex problems': '分步推理解决复杂问题',
  'advanced math and code': '高阶数学、编程与深度分析',
  'automatic model routing': '自动选择最合适的模型',
  'grok automatic model routing': '自动选择最合适的 Grok 模型',
  'fast everyday responses': '快速响应日常问答',
  'deep reasoning & complex tasks': '深度推理与复杂任务',
  'maximum capability': '最强综合与推理能力',
  'most capable model for deep reasoning & code': '最强旗舰，擅长深度推理与编程',
  'balanced intelligence & speed': '智能与速度均衡之选',
  'fastest everyday model': '极速响应，适合轻量日常任务',
  'default chat model': '默认通用对话模型',
  'deepseek v3 default chat model': 'DeepSeek V3 默认通用对话模型',
  'step-by-step deep reasoning': '分步深度推理模型',
  'deepseek r1 step-by-step reasoning': 'DeepSeek R1 分步深度推理模型',
  'flagship general & coding model': '旗舰通用与编程模型',
  'kimi · flagship general & coding model': '旗舰通用与编程模型',
  'deep step-by-step reasoning': '分步深度思考与复杂推理',
  'kimi · deep reasoning': '分步深度思考与复杂推理',
  'doubao · fast responses': '快速响应日常问答',
  'doubao · deep reasoning': '分步深度思考与复杂推理',
  'doubao · adaptive thinking depth': '根据问题自动调节思考深度',
  'adaptive thinking depth': '根据问题自动调节思考深度',
  'qwen · fast mode': '快速响应日常问答',
  'qwen · deep reasoning': '分步深度思考与复杂推理',
  'qwen · flagship general model': '旗舰通用大模型',
  'flagship general model': '旗舰通用大模型',
}

export function localizeProviderOptionDescription(description: string | undefined, isZh: boolean): string {
  const trimmed = String(description ?? '').trim()
  if (!trimmed || !isZh) return trimmed
  return PROVIDER_OPTION_DESC_ZH[trimmed.toLowerCase()] ?? trimmed
}

export function getCapabilityDef(toolId: string): UnifiedCapabilityDef | undefined {
  return (UNIFIED_CAPABILITIES as Record<string, UnifiedCapabilityDef | undefined>)[toolId]
}

export function matchCanonicalCapabilityId(raw: string): UnifiedCapabilityId | null {
  const text = String(raw ?? '').trim().toLowerCase().replace(/^\/+/, '')
  if (!text) return null
  if ((UNIFIED_CAPABILITIES as Record<string, UnifiedCapabilityDef | undefined>)[text]) {
    return text as UnifiedCapabilityId
  }
  if (/任务模式|task\s*mode|^task$|^任务$/.test(text)) return 'task'
  if (/deep\s*research|deep\s*search|deeper\s*search|深度研究|深入研究|深度搜索|更深搜索/.test(text)) return 'deep_research'
  if (/deep\s*think|extended\s*thinking|深度思考|思考研究|思考模式|长思考|^think$|^思考$|\br1\b/.test(text)) return 'think'
  if (/web\s*search|google\s*搜索|google\s*search|联网搜索|^search$|^搜索$/.test(text)) return 'web_search'
  if (/create\s*image|image\s*gen|^image$|生成图|创建图|图像生成|生图|画图|ai生图/.test(text)) return 'image'
  if (/video|视频|ai生视频/.test(text)) return 'video'
  if (/canvas|artifacts|画布/.test(text)) return 'canvas'
  if (/temp|temporary|临时|无痕|incognito|private/.test(text)) return 'temp_chat'
  if (/^code$|code\s*mode|编程|代码/.test(text)) return 'code'
  if (/study|learn|学习/.test(text)) return 'study'
  if (/translate|翻译/.test(text)) return 'translate'
  if (/^write$|writing|ai写作|写作/.test(text)) return 'writing'
  if (/slides|powerpoint|^ppt$|ppt创作/.test(text)) return 'ppt'
  if (/word|docx/.test(text)) return 'docx'
  if (/excel|xlsx/.test(text)) return 'xlsx'
  if (/^gems$/.test(text)) return 'gems'
  if (/connectors|连接器/.test(text)) return 'connectors'
  if (/^projects$|项目空间/.test(text)) return 'projects'
  return null
}
