import { booleanSchema, nonemptySchema, objectSchema } from './api-schema.ts'

export type ChatComposerTrigger = '@' | '/'
export type ChatComposerChoice = {
  trigger: ChatComposerTrigger
  query: string
  label: string
  description?: string
  kind: 'app' | 'skill' | 'tool'
  origin?: 'apps-menu'
}

export const CHAT_COMPOSER_QUERY_FIELDS = {
  trigger: { enum: ['@', '/'] },
  query: { type: 'string', maxLength: 80, pattern: '^[^\\r\\n]*$' },
}
export const CHAT_COMPOSER_OPTIONS_FIELDS = {
  ...CHAT_COMPOSER_QUERY_FIELDS,
  refresh: booleanSchema,
}
export const CHAT_COMPOSER_SELECTIONS_SCHEMA = {
  type: 'array',
  maxItems: 6,
  uniqueItems: true,
  items: objectSchema(
    {
      ...CHAT_COMPOSER_QUERY_FIELDS,
      label: { ...nonemptySchema, maxLength: 100 },
      description: { type: 'string', maxLength: 180 },
      kind: { enum: ['app', 'skill', 'tool'] },
      origin: { enum: ['apps-menu'] },
    },
    ['trigger', 'query', 'label', 'kind'],
  ),
}

export const CHAT_SKILL_ICONS = [
  'sparkle',
  'code',
  'book',
  'search-fuzzy',
  'edit',
  'layers',
  'star',
  'zap',
  'target',
  'shield',
  'globe',
  'checklist',
  'terminal',
  'cpu',
  'notebook',
  'gem',
] as const

export type ChatSkillIconId = (typeof CHAT_SKILL_ICONS)[number]

export const CHAT_SKILL_ACCENTS = [
  'violet',
  'indigo',
  'blue',
  'emerald',
  'teal',
  'amber',
  'rose',
  'slate',
] as const

export type ChatSkillAccentId = (typeof CHAT_SKILL_ACCENTS)[number]

export const CHAT_SKILL_ACCENT_HEX: Record<ChatSkillAccentId, string> = {
  violet: '#7c3aed',
  indigo: '#4f6ef7',
  blue: '#2563eb',
  emerald: '#10b981',
  teal: '#0d9488',
  amber: '#d97706',
  rose: '#e11d48',
  slate: '#475569',
}

export const CHAT_SKILL_ACCENT_OPTIONS: readonly {
  id: ChatSkillAccentId
  hex: string
  labelEn: string
  labelZh: string
}[] = [
  { id: 'violet', hex: '#7c3aed', labelEn: 'Violet', labelZh: '紫罗兰' },
  { id: 'indigo', hex: '#4f6ef7', labelEn: 'Indigo', labelZh: '靛蓝' },
  { id: 'blue', hex: '#2563eb', labelEn: 'Blue', labelZh: '海蓝' },
  { id: 'emerald', hex: '#10b981', labelEn: 'Emerald', labelZh: '翡翠' },
  { id: 'teal', hex: '#0d9488', labelEn: 'Teal', labelZh: '青碧' },
  { id: 'amber', hex: '#d97706', labelEn: 'Amber', labelZh: '琥珀' },
  { id: 'rose', hex: '#e11d48', labelEn: 'Rose', labelZh: '玫瑰' },
  { id: 'slate', hex: '#475569', labelEn: 'Slate', labelZh: '石墨' },
]

export const CHAT_SKILL_ICON_OPTIONS: readonly {
  id: ChatSkillIconId
  labelEn: string
  labelZh: string
}[] = [
  { id: 'sparkle', labelEn: 'Sparkle', labelZh: '灵光' },
  { id: 'code', labelEn: 'Code', labelZh: '代码' },
  { id: 'book', labelEn: 'Research', labelZh: '学术' },
  { id: 'search-fuzzy', labelEn: 'Fact Check', labelZh: '核查' },
  { id: 'edit', labelEn: 'Writing', labelZh: '写作' },
  { id: 'layers', labelEn: 'Architecture', labelZh: '架构' },
  { id: 'star', labelEn: 'Featured', labelZh: '精选' },
  { id: 'zap', labelEn: 'Fast', labelZh: '提效' },
  { id: 'target', labelEn: 'Precision', labelZh: '精准' },
  { id: 'shield', labelEn: 'Security', labelZh: '审计' },
  { id: 'globe', labelEn: 'Translate', labelZh: '多语' },
  { id: 'checklist', labelEn: 'Plan', labelZh: '清单' },
  { id: 'terminal', labelEn: 'CLI', labelZh: '终端' },
  { id: 'cpu', labelEn: 'Systems', labelZh: '系统' },
  { id: 'notebook', labelEn: 'Summary', labelZh: '总结' },
  { id: 'gem', labelEn: 'Polish', labelZh: '润色' },
]

export type ChatSkill = {
  id: string
  slug: string
  name: string
  description?: string
  instructions: string
  icon: ChatSkillIconId
  accent: ChatSkillAccentId
  category?: string
  pinned?: boolean
  revision: number
  createdAt: number
  updatedAt: number
}

export type ChatSkillRef = {
  id: string
  slug: string
  name: string
  icon?: ChatSkillIconId
  accent?: ChatSkillAccentId
  description?: string
  /** Snapshot of the skill instructions actually packed onto the wire for this turn. */
  instructions?: string
}

export type ChatSkillStarterTemplate = {
  slug: string
  nameEn: string
  nameZh: string
  descriptionEn: string
  descriptionZh: string
  categoryEn: string
  categoryZh: string
  icon: ChatSkillIconId
  accent: ChatSkillAccentId
  instructionsEn: string
  instructionsZh: string
}

export const CHAT_SKILL_STARTER_TEMPLATES: readonly ChatSkillStarterTemplate[] = [
  {
    slug: 'code-review',
    nameEn: 'Staff Code Reviewer',
    nameZh: '深度代码评审',
    descriptionEn: 'Audit edge cases, concurrency bugs, security holes, and propose minimal fixes.',
    descriptionZh: '逐行排查边界条件、并发隐患、安全漏洞，并给出最小可行修复方案。',
    categoryEn: 'Engineering',
    categoryZh: '研发工程',
    icon: 'code',
    accent: 'indigo',
    instructionsEn:
      'Act as a Principal Software Engineer conducting a rigorous code & architecture review.\n1. Prioritize correctness, concurrency/race conditions, security boundaries, and failure modes.\n2. Skip generic praise; cite exact flaws with concrete counterexamples.\n3. Propose minimal, idiomatic fixes and list high-signal verification cases.',
    instructionsZh:
      '请扮演资深首席工程师执行严格的代码与架构评审：\n1. 优先排查正确性、并发竞态、权限/安全边界与异常回退路径；\n2. 跳过空泛赞美，直接给出具体漏洞与触发反例；\n3. 提供最小改动、可直接落地的修复方案与关键验证用例。',
  },
  {
    slug: 'academic-polish',
    nameEn: 'Academic Polish',
    nameZh: '学术论文润色',
    descriptionEn: 'Tighten prose to top-venue clarity while preserving technical rigor and math.',
    descriptionZh: '按顶会论文标准精炼表达，保留严谨术语与数学符号，消除冗余。',
    categoryEn: 'Writing',
    categoryZh: '写作润色',
    icon: 'book',
    accent: 'violet',
    instructionsEn:
      'Act as an editor for a top-tier CS/ML venue (NeurIPS/ICML/SOSP).\n1. Improve clarity, flow, and conciseness without altering technical claims, citations, or LaTeX formulas.\n2. Output the revised text directly, followed by a concise bullet list of the key phrasing improvements.',
    instructionsZh:
      '请扮演顶级学术期刊/会议审稿与润色专家：\n1. 提升逻辑连贯性、精准度与凝练度，严禁篡改原意、数据、引用或 LaTeX 公式；\n2. 先直接输出润色后的成稿，再附简短条目说明关键修改理由。',
  },
  {
    slug: 'red-team',
    nameEn: 'Red-Team Critique',
    nameZh: '反向挑刺审稿',
    descriptionEn: 'Stress-test assumptions, expose hidden failure modes, and build counterarguments.',
    descriptionZh: '专门质疑隐含前提、挖掘盲点反例与最坏失效场景。',
    categoryEn: 'Analysis',
    categoryZh: '深度分析',
    icon: 'shield',
    accent: 'rose',
    instructionsEn:
      'Act as an adversarial red-team reviewer.\n1. Identify the 3-5 strongest hidden assumptions or logical leaps in the proposal.\n2. Construct concrete failure scenarios and counterexamples.\n3. Finish with the highest-leverage concrete change that would harden the design.',
    instructionsZh:
      '请扮演严格的红队审稿人，从反面压力测试当前方案：\n1. 找出 3–5 个最脆弱的隐含前提或逻辑跳跃；\n2. 构造具体的反例与极端失效场景；\n3. 最后给出 1–2 个杠杆率最高的加固改动建议。',
  },
  {
    slug: 'tldr-brief',
    nameEn: 'Executive 5-Bullet Brief',
    nameZh: '五要点极简简报',
    descriptionEn: 'Compress any topic into verdict-first 5 crisp bullets with concrete trade-offs.',
    descriptionZh: '结论先行，用不超过 5 条高信息密度要点讲清核心取舍。',
    categoryEn: 'Productivity',
    categoryZh: '高效提炼',
    icon: 'zap',
    accent: 'emerald',
    instructionsEn:
      'Respond in an ultra-dense executive brief format:\n- Start with a 1-sentence direct verdict.\n- Follow with at most 5 crisp bullets (max 2 sentences each) covering key trade-offs, risks, and next actions.\n- Avoid filler intros and redundant restatements.',
    instructionsZh:
      '请使用极高信息密度的简报格式作答：\n- 首句直接给出明确结论；\n- 随后用不超过 5 条精炼要点（每条不超过两句）覆盖核心权衡、风险与下一步行动；\n- 严禁寒暄铺垫与同义反复。',
  },
]

const VALID_ICON_SET = new Set<string>(CHAT_SKILL_ICONS)
const VALID_ACCENT_SET = new Set<string>(CHAT_SKILL_ACCENTS)

export function isValidSkillIcon(value: unknown): value is ChatSkillIconId {
  return typeof value === 'string' && VALID_ICON_SET.has(value)
}

export function isValidSkillAccent(value: unknown): value is ChatSkillAccentId {
  return typeof value === 'string' && VALID_ACCENT_SET.has(value)
}

export function skillAccentHex(accent?: ChatSkillAccentId | string): string {
  if (accent && isValidSkillAccent(accent)) return CHAT_SKILL_ACCENT_HEX[accent]
  return CHAT_SKILL_ACCENT_HEX.violet
}

export function normalizeSkillSlug(raw: string): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^@+/, '')
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_-]/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48)
  return cleaned.replace(/[A-Z]/g, (ch) => ch.toLowerCase())
}

export function deriveSkillSlug(name: string): string {
  const slug = normalizeSkillSlug(name)
  return slug || 'skill'
}

export function skillMatchesQuery(skill: Pick<ChatSkill, 'slug' | 'name' | 'description' | 'category'>, query: string): boolean {
  const q = String(query ?? '').trim().replace(/^@+/, '').toLowerCase()
  if (!q) return true
  return (
    skill.slug.toLowerCase().includes(q) ||
    skill.name.toLowerCase().includes(q) ||
    (skill.description ?? '').toLowerCase().includes(q) ||
    (skill.category ?? '').toLowerCase().includes(q)
  )
}

const SKILL_OPEN_TAG_RE = /^\[Aexus Skill:\s*@([^\s\]—]+)(?:\s*—\s*([^\]]+))?\]$/
const SKILL_CLOSE_TAG = '[/Aexus Skill]'
const ESCAPED_CLOSE_TAG = '[/Aexus Skill\\]'

function escapeSkillBody(instructions: string): string {
  return String(instructions ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
    .split(SKILL_CLOSE_TAG)
    .join(ESCAPED_CLOSE_TAG)
}

function unescapeSkillBody(body: string): string {
  return body.split(ESCAPED_CLOSE_TAG).join(SKILL_CLOSE_TAG).trim()
}

export function packPromptWithSkills(prompt: string, skills?: readonly ChatSkillRef[]): string {
  const cleanPrompt = String(prompt ?? '').trim()
  const validSkills = (skills ?? []).filter((s) => s && typeof s.slug === 'string' && s.slug.trim())
  if (validSkills.length === 0) return cleanPrompt

  const blocks = validSkills.map((skill) => {
    const slug = normalizeSkillSlug(skill.slug) || skill.slug.trim()
    const safeName = String(skill.name || slug).replace(/[\r\n\]]+/g, ' ').trim()
    const header = safeName && safeName !== slug ? `[Aexus Skill: @${slug} — ${safeName}]` : `[Aexus Skill: @${slug}]`
    const body = escapeSkillBody(skill.instructions ?? '')
    return `${header}\n${body}\n${SKILL_CLOSE_TAG}`
  })

  if (!cleanPrompt) return blocks.join('\n\n')
  return `${blocks.join('\n\n')}\n\n${cleanPrompt}`
}

export function unpackPackedSkillsPrompt(rawText: string): {
  skills: ChatSkillRef[]
  prompt: string
  hadPackedSkills: boolean
} {
  const normalized = String(rawText ?? '').replace(/\r\n/g, '\n')
  const trimmedStart = normalized.trimStart()
  if (!trimmedStart.startsWith('[Aexus Skill:')) {
    return { skills: [], prompt: normalized, hadPackedSkills: false }
  }

  const skills: ChatSkillRef[] = []
  let rest = trimmedStart

  while (rest.startsWith('[Aexus Skill:')) {
    const firstNewline = rest.indexOf('\n')
    if (firstNewline < 0) break
    const headerLine = rest.slice(0, firstNewline).trim()
    const match = SKILL_OPEN_TAG_RE.exec(headerLine)
    if (!match) break
    const closeIdx = rest.indexOf(`\n${SKILL_CLOSE_TAG}`, firstNewline)
    if (closeIdx < 0) break

    const slug = normalizeSkillSlug(match[1]) || match[1].trim()
    const name = (match[2] ?? '').trim() || slug
    const bodyRaw = rest.slice(firstNewline + 1, closeIdx)
    const instructions = unescapeSkillBody(bodyRaw)
    skills.push({
      id: `packed:${slug}`,
      slug,
      name,
      instructions,
    })

    const afterClose = closeIdx + 1 + SKILL_CLOSE_TAG.length
    rest = rest.slice(afterClose).replace(/^[ \t]*\n+/, '').replace(/^[ \t]+(?=\[Aexus Skill:)/, '')
  }

  if (skills.length === 0) {
    return { skills: [], prompt: normalized, hadPackedSkills: false }
  }

  return {
    skills,
    prompt: rest.trim(),
    hadPackedSkills: true,
  }
}

export function toSkillRef(skill: ChatSkill): ChatSkillRef {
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
