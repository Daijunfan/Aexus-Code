import pinyin from 'tiny-pinyin'

/** Top-level container names under a workspaces root reserved for entity buckets. */
export const RESERVED_WORKSPACE_CONTAINERS = [
  'groups',
  'bot-channels',
  'channels',
  'employees',
  'shared',
  'backups',
  'tmp',
] as const

export const RESERVED_WORKSPACE_CONTAINER_SET: ReadonlySet<string> = new Set(RESERVED_WORKSPACE_CONTAINERS)

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * Curated Chinese-to-English glossary applied longest-match-first before pinyin fallback.
 * Produces clean, readable, deterministic ASCII folder slugs for common Aexus Bot entities.
 */
const CHINESE_DOMAIN_GLOSSARY: ReadonlyArray<readonly [string, string]> = [
  ['16点观点文章写作员', '16h-opinion-writer'],
  ['观点撰稿人沟通群', 'opinion-writers-group'],
  ['观点文章写作员', 'opinion-writer'],
  ['全能新闻总结员', 'all-in-one-news-summarizer'],
  ['金融行业分析师', 'finance-analyst'],
  ['每日新闻汇报员', 'daily-news-reporter'],
  ['每日新闻简报', 'daily-news-briefing'],
  ['金融投研简报', 'finance-research-briefing'],
  ['16点观点文章', '16h-opinion-articles'],
  ['16点时事文章', '16h-opinion-articles'],
  ['微信公众号', 'wechat'],
  ['金融分析师', 'financial-analyst'],
  ['观点撰稿员', 'opinion-writer'],
  ['代码架构师', 'code-architect'],
  ['按需助手', 'on-demand-assistant'],
  ['科研专家', 'research-expert'],
  ['论文精读', 'paper-reading'],
  ['观点文章', 'opinion-articles'],
  ['时事文章', 'current-affairs-articles'],
  ['新闻频道', 'news-channel'],
  ['哔哩哔哩', 'bilibili'],
  ['小红书', 'xiaohongshu'],
  ['架构师', 'architect'],
  ['总结员', 'summarizer'],
  ['写作员', 'writer'],
  ['研究员', 'researcher'],
  ['分析师', 'analyst'],
  ['汇报员', 'reporter'],
  ['撰稿员', 'writer'],
  ['撰稿人', 'writer'],
  ['沟通群', 'group'],
  ['讨论组', 'discussion-group'],
  ['讨论群', 'group'],
  ['工作区', 'workspace'],
  ['大师', 'master'],
  ['专家', 'expert'],
  ['首席', 'chief'],
  ['高级', 'senior'],
  ['实习', 'intern'],
  ['专栏', 'column'],
  ['讨论', 'discussion'],
  ['科研', 'research'],
  ['代码', 'code'],
  ['论文', 'paper'],
  ['项目', 'project'],
  ['文档', 'docs'],
  ['资料', 'materials'],
  ['全能', 'all-in-one'],
  ['精读', 'reading'],
  ['知乎', 'zhihu'],
  ['微博', 'weibo'],
  ['微信', 'wechat'],
  ['推特', 'x'],
  ['油管', 'youtube'],
  ['领英', 'linkedin'],
  ['电报', 'telegram'],
  ['投研', 'investment-research'],
  ['研报', 'research-report'],
  ['简报', 'briefing'],
  ['日报', 'daily-report'],
  ['周报', 'weekly-report'],
  ['月报', 'monthly-report'],
  ['早报', 'morning-brief'],
  ['晚报', 'evening-brief'],
  ['新闻', 'news'],
  ['资讯', 'news'],
  ['金融', 'finance'],
  ['财经', 'finance'],
  ['宏观', 'macro'],
  ['科技', 'tech'],
  ['美股', 'us-stocks'],
  ['港股', 'hk-stocks'],
  ['A股', 'a-shares'],
  ['观点', 'opinion'],
  ['文章', 'articles'],
  ['频道', 'channel'],
  ['群组', 'group'],
  ['团队', 'team'],
  ['研发', 'engineering'],
  ['产品', 'product'],
  ['设计', 'design'],
  ['运营', 'ops'],
  ['秘书', 'secretary'],
  ['助手', 'assistant'],
  ['编辑', 'editor'],
  ['每日', 'daily'],
  ['实时', 'live'],
  ['汇总', 'digest'],
  ['摘要', 'summary'],
  ['群', 'group'],
]

function fnv1a32(input: string): string {
  let hash = 2166136261
  for (const ch of input) {
    hash = Math.imul(hash ^ ch.codePointAt(0)!, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function cleanFallback(fallback: string): string {
  const cleaned = String(fallback || 'workspace')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return cleaned || 'workspace'
}

/**
 * Canonical English/ASCII folder slugifier used across Employees, Groups, Bot Channels,
 * and News Channels. Always matches `/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/`
 * (zero spaces, zero uppercase, zero special symbols, deterministic).
 */
export function normalizeFolderSlug(value: string, fallback = 'workspace', maxLength = 64): string {
  const limit = Math.max(8, Math.min(64, Math.floor(maxLength || 64)))
  const safeFallback = cleanFallback(fallback)
  const raw = String(value ?? '').trim()
  let text = raw.normalize('NFKC')

  // Apply longest-match semantic English replacements for common Chinese domain phrases.
  for (const [zh, en] of CHINESE_DOMAIN_GLOSSARY) {
    if (text.includes(zh)) {
      text = text.split(zh).join(`-${en}-`)
    }
  }

  // Convert Chinese hour notations like "16点" -> "16h".
  text = text.replace(/(\d{1,2})点/g, '-$1h-')

  // Strip diacritics and romanize any remaining Han characters with tiny-pinyin.
  const roman = text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/\p{Script=Han}+/gu, (han) => '-' + pinyin.convertToPinyin(han, '-', true) + '-')

  let slug = roman
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, limit)
    .replace(/-+$/g, '')

  if (!slug) {
    slug = `${safeFallback}-${fnv1a32(raw || safeFallback)}`
  }
  if (WINDOWS_RESERVED_RE.test(slug)) {
    slug = `${safeFallback}-${slug}`
  }
  if (slug.length > limit) {
    slug = slug.slice(0, limit).replace(/-+$/g, '') || safeFallback
  }
  return slug
}

/** Generate a top-level employee folder slug that never collides with reserved entity containers. */
export function employeeFolderSlug(title: string): string {
  const slug = normalizeFolderSlug(title, 'employee', 64)
  return RESERVED_WORKSPACE_CONTAINER_SET.has(slug) ? `employee-${slug}`.slice(0, 64).replace(/-+$/g, '') : slug
}

/** Collision-safe synchronous slug allocation (`slug`, `slug-2`..`slug-99`, then short hash). */
export function allocateUniqueSlugSync(
  baseSlug: string,
  isTaken: (candidate: string) => boolean,
  idHint?: string,
): string {
  const base = normalizeFolderSlug(baseSlug, 'workspace', 64)
  if (!isTaken(base)) return base
  const stem = base.slice(0, 56).replace(/-+$/g, '') || 'workspace'
  for (let n = 2; n <= 99; n++) {
    const candidate = `${stem}-${n}`
    if (!isTaken(candidate)) return candidate
  }
  const hashBase = fnv1a32(`${base}:${idHint ?? Date.now()}`)
  for (let n = 0; n < 1000; n++) {
    const suffix = n === 0 ? hashBase : `${hashBase}-${n + 1}`
    const candidate = `${stem.slice(0, Math.max(8, 63 - suffix.length)).replace(/-+$/g, '')}-${suffix}`
    if (!isTaken(candidate)) return candidate
  }
  return `${stem.slice(0, 48)}-${Date.now().toString(36)}`
}

/** Collision-safe async slug allocation (`slug`, `slug-2`..`slug-99`, then short hash). */
export async function allocateUniqueSlug(
  baseSlug: string,
  isTaken: (candidate: string) => boolean | Promise<boolean>,
  idHint?: string,
): Promise<string> {
  const base = normalizeFolderSlug(baseSlug, 'workspace', 64)
  if (!(await isTaken(base))) return base
  const stem = base.slice(0, 56).replace(/-+$/g, '') || 'workspace'
  for (let n = 2; n <= 99; n++) {
    const candidate = `${stem}-${n}`
    if (!(await isTaken(candidate))) return candidate
  }
  const hashBase = fnv1a32(`${base}:${idHint ?? Date.now()}`)
  for (let n = 0; n < 1000; n++) {
    const suffix = n === 0 ? hashBase : `${hashBase}-${n + 1}`
    const candidate = `${stem.slice(0, Math.max(8, 63 - suffix.length)).replace(/-+$/g, '')}-${suffix}`
    if (!(await isTaken(candidate))) return candidate
  }
  return `${stem.slice(0, 48)}-${Date.now().toString(36)}`
}

/** Files retain their original names; generated directory components are portable ASCII. */
export function directoryName(value: string, fallback = 'folder'): string {
  return normalizeFolderSlug(value, fallback, 64)
}

export const portableDirectory = (name: string) =>
  /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) && !WINDOWS_RESERVED_RE.test(name)

/** Tool-owned ASCII names remain compatible with their documented directory formats. */
export function needsDirectoryName(name: string, filename: string) {
  return (
    !portableDirectory(name) &&
    !/^[@._][a-zA-Z0-9_.@+-]+$/.test(name) &&
    !(/(?:^|[/\\])(?:node_modules|\.git|\.venv|vendor)(?:[/\\]|$)/.test(filename) && /^[\x21-\x7e]+$/.test(name))
  )
}
