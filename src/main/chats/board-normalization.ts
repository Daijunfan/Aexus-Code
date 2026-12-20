import {
  CHAT_PROVIDER_IDS,
  isRetiredChatProvider,
  type ChatAccess,
  type ChatAccessLevel,
  type ChatBoardAccentId,
  type ChatBoardDefinition,
  type ChatBoardGridCols,
  type ChatBoardIconId,
  type ChatBoardQuickSlot,
  type ChatBoardQuotedRef,
  type ChatBoardTargetResult,
  type ChatProviderId,
  type ChatSkillRef,
} from '../../shared/chats'
import { resolveProviderMode } from '../../shared/chats-capabilities'

export const EMPTY_ACCESS: ChatAccess = { revision: 0, grants: [] }
export const SAFE_BOARD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,79}$/
export const VALID_ICONS = new Set<ChatBoardIconId>([
  'broadcast', 'lightbulb', 'sparkle', 'layers', 'graph', 'code', 'book', 'zap', 'target', 'globe', 'robot',
])
export const VALID_ACCENTS = new Set<ChatBoardAccentId>([
  'indigo', 'blue', 'emerald', 'amber', 'rose', 'violet', 'teal', 'slate',
])
export const VALID_COLS = new Set<ChatBoardGridCols>(['auto', '1', '2', '3'])
export const VALID_PROVIDERS = new Set<string>(CHAT_PROVIDER_IDS)
export const MAX_TURNS_PER_BOARD = 200

export function isBusy(status: ChatBoardTargetResult['status']): boolean {
  return status === 'sending' || status === 'streaming'
}

export function validBoardTargetStatus(s: unknown): ChatBoardTargetResult['status'] {
  return s === 'idle' || s === 'sending' || s === 'streaming' || s === 'done' || s === 'error' || s === 'stopped'
    ? s
    : 'idle'
}

export function sanitizeQuotedRef(raw: unknown): ChatBoardQuotedRef | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const q = raw as Partial<ChatBoardQuotedRef>
  if (typeof q.sourceKey !== 'string' || !q.sourceKey || typeof q.sourceName !== 'string' || typeof q.turnId !== 'string') {
    return undefined
  }
  return {
    sourceKey: q.sourceKey,
    sourceName: q.sourceName,
    ...(typeof q.sourceVendor === 'string' && q.sourceVendor ? { sourceVendor: q.sourceVendor } : {}),
    turnId: q.turnId,
    turnNum: typeof q.turnNum === 'number' && Number.isFinite(q.turnNum) ? q.turnNum : 1,
    excerpt: typeof q.excerpt === 'string' ? q.excerpt.slice(0, 400) : '',
    fullText: typeof q.fullText === 'string' ? q.fullText.slice(0, 40000) : '',
    ...(q.intent === 'build' || q.intent === 'critique' || q.intent === 'verify' ? { intent: q.intent } : {}),
  }
}

export function sanitizeSkills(raw: unknown): ChatSkillRef[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const clean: ChatSkillRef[] = []
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue
    const s = item as Partial<ChatSkillRef>
    const slug = typeof s.slug === 'string' ? s.slug.trim().slice(0, 120) : ''
    const name = typeof s.name === 'string' ? s.name.trim().slice(0, 120) : ''
    const id = typeof s.id === 'string' && s.id.trim() ? s.id.trim().slice(0, 120) : slug
    if (!id || !slug || !name) continue
    clean.push({
      id,
      slug,
      name,
      ...(typeof s.icon === 'string' && s.icon ? { icon: s.icon as ChatSkillRef['icon'] } : {}),
      ...(typeof s.accent === 'string' && s.accent ? { accent: s.accent as ChatSkillRef['accent'] } : {}),
      ...(typeof s.description === 'string' && s.description ? { description: s.description.slice(0, 500) } : {}),
      ...(typeof s.instructions === 'string' && s.instructions ? { instructions: s.instructions.slice(0, 20000) } : {}),
    })
  }
  return clean.length > 0 ? clean : undefined
}

export function normalizeDefaultSlots(raw: unknown): ChatBoardQuickSlot[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ChatBoardQuickSlot[] = []
  let total = 0
  for (const item of raw.slice(0, 16)) {
    if (!item || typeof item !== 'object') continue
    const s = item as Partial<ChatBoardQuickSlot>
    if (typeof s.providerId !== 'string' || !VALID_PROVIDERS.has(s.providerId) || isRetiredChatProvider(s.providerId)) continue
    const count = Number(s.count)
    if (!Number.isInteger(count) || count < 1 || count > 12) continue
    if (total + count > 24) continue
    const pid = s.providerId as ChatProviderId
    const resolvedMode = resolveProviderMode(pid, s.mode) ?? resolveProviderMode(pid, 'chat')
    const modeId = pid === 'chatgpt' && (s.mode === 'work' || s.mode === 'task') ? 'chat' : (resolvedMode?.id ?? 'chat')
    const tools = Array.isArray(s.tools)
      ? Array.from(new Set(s.tools.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim())))
      : undefined
    out.push({
      providerId: pid,
      mode: modeId,
      count,
      ...(typeof s.model === 'string' && s.model.trim() ? { model: s.model.trim() } : {}),
      ...(typeof s.effort === 'string' && s.effort.trim() ? { effort: s.effort.trim() } : {}),
      ...(tools?.length ? { tools } : {}),
      ...(typeof s.namePrefix === 'string' && s.namePrefix.trim() ? { namePrefix: s.namePrefix.trim().slice(0, 40) } : {}),
    })
    total += count
  }
  return out
}

export function normalizeBoardRecord(raw: unknown): ChatBoardDefinition | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<ChatBoardDefinition>
  if (typeof item.id !== 'string' || !SAFE_BOARD_ID_RE.test(item.id) || typeof item.name !== 'string') return null
  const now = Date.now()
  const createdAt = typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : now
  const targetKeys = Array.isArray(item.targetKeys)
    ? Array.from(new Set(item.targetKeys.filter((k): k is string => typeof k === 'string' && /^(web|bot):\S+$/.test(k))))
    : []
  const targetSet = new Set(targetKeys)
  const mutedKeys = Array.isArray(item.mutedKeys)
    ? Array.from(new Set(item.mutedKeys.filter((k): k is string => typeof k === 'string' && targetSet.has(k))))
    : []
  const access: ChatAccess | undefined =
    item.access && typeof item.access === 'object' && Number.isSafeInteger(item.access.revision) && Array.isArray(item.access.grants)
      ? {
          revision: Math.max(0, item.access.revision),
          grants: item.access.grants.filter(
            (g): g is { employeeId: string; level: ChatAccessLevel } =>
              Boolean(g && typeof g.employeeId === 'string' && g.employeeId && (g.level === 'read' || g.level === 'send')),
          ),
        }
      : undefined
  const defaultSlots = normalizeDefaultSlots(item.defaultSlots)
  return {
    id: item.id,
    name: item.name.trim() || 'Untitled Board',
    description: typeof item.description === 'string' ? item.description.trim() : '',
    icon: typeof item.icon === 'string' && VALID_ICONS.has(item.icon as ChatBoardIconId) ? (item.icon as ChatBoardIconId) : 'broadcast',
    accent: typeof item.accent === 'string' && VALID_ACCENTS.has(item.accent as ChatBoardAccentId) ? (item.accent as ChatBoardAccentId) : 'indigo',
    targetKeys,
    mutedKeys,
    ...(defaultSlots !== undefined ? { defaultSlots } : {}),
    ...(item.freshPerSend !== undefined ? { freshPerSend: Boolean(item.freshPerSend) } : {}),
    columns: typeof item.columns === 'string' && VALID_COLS.has(item.columns as ChatBoardGridCols) ? (item.columns as ChatBoardGridCols) : 'auto',
    systemPrefix: typeof item.systemPrefix === 'string' ? item.systemPrefix.trim() : '',
    pinned: Boolean(item.pinned),
    revision: typeof item.revision === 'number' && Number.isSafeInteger(item.revision) && item.revision >= 1 ? item.revision : 1,
    ...(access ? { access } : {}),
    createdAt,
    updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : createdAt,
  }
}
