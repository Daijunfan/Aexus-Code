import { createHash, randomUUID } from 'node:crypto'
import type { ChatComposerChoice } from '../../shared/bot-skills'
import type { BotBinding, BotFile } from '../../shared/bot-workers'
import { readUploadBuffer } from './transfer-helpers'
import type {
  BotTransportAgentLiveStatus,
  BotTransportControlAction,
  BotTransportDirectoryItem,
  BotTransportUploadSource,
} from './transport'

export type GrokBotAgentRaw = {
  id?: string
  agentId?: string
  legacyAgentId?: string
  name?: string
  description?: string
  title?: string
  avatarShape?: string
  avatarColor?: string
  avatarUrl?: string
  avatarImageUrl?: string
  profileImageUrl?: string
  avatar?: { shape?: string; color?: string; url?: string; imageUrl?: string }
  role?: string
  isMain?: boolean
  kind?: string | number
  memberAgentIds?: string[]
  viewerIsOwner?: boolean
  viewerCanManage?: boolean
  updatedAtMs?: number | string
}

export interface GrokBotOpsContext {
  rpc<T = any>(method: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T>
  resolveAgentId(binding: BotBinding): Promise<string>
  directory(fresh?: boolean): Promise<BotTransportDirectoryItem[]>
  stop(binding: BotBinding): Promise<{ stopped: boolean }>
  getFetchImpl(): typeof fetch
  invalidateAgentsCache(): void
  rememberCreated(id: string, item: BotTransportDirectoryItem, ttlMs: number): void
  readonly skillsCacheByAgent: Map<string, { at: number; items: ChatComposerChoice[] }>
}

const DEFAULT_GROK_BOT_CONNECTORS: ChatComposerChoice[] = []

export function mapGrokAgentToDirectoryItem(a: GrokBotAgentRaw): BotTransportDirectoryItem | null {
  if (!a) return null
  const id = (a.agentId || a.legacyAgentId || a.id || '').trim()
  if (!id) return null
  const isRoom =
    a.kind === 'GROK_BOT_AGENT_KIND_ROOM' ||
    a.kind === 'ROOM' ||
    a.kind === 2
  const members =
    isRoom && Array.isArray(a.memberAgentIds)
      ? [...new Set(a.memberAgentIds.map((m) => String(m || '').trim()).filter(Boolean))]
      : []
  const updatedAtMs = Number(a.updatedAtMs)
  const resolvedShape =
    (typeof a.avatarShape === 'string' && a.avatarShape.trim()) ||
    (typeof a.avatar?.shape === 'string' && a.avatar.shape.trim()) ||
    ''
  const resolvedColor =
    (typeof a.avatarColor === 'string' && a.avatarColor.trim()) ||
    (typeof a.avatar?.color === 'string' && a.avatar.color.trim()) ||
    ''
  const resolvedAvatarUrl =
    (typeof a.avatarUrl === 'string' && a.avatarUrl.trim()) ||
    (typeof a.avatarImageUrl === 'string' && a.avatarImageUrl.trim()) ||
    (typeof a.profileImageUrl === 'string' && a.profileImageUrl.trim()) ||
    (typeof a.avatar?.url === 'string' && a.avatar.url.trim()) ||
    (typeof a.avatar?.imageUrl === 'string' && a.avatar.imageUrl.trim()) ||
    ''
  return {
    nativeId: id,
    messagingId: id,
    name: a.name?.trim() || (isRoom ? 'Grok Group' : 'Unnamed Agent'),
    kind: isRoom ? 'group' : 'private',
    url: `https://grok.com/?agent=${encodeURIComponent(id)}`,
    ...(typeof a.description === 'string' && a.description ? { description: a.description } : {}),
    ...(typeof a.title === 'string' && a.title.trim() ? { title: a.title.trim() } : {}),
    ...(resolvedShape ? { grokShape: resolvedShape } : {}),
    ...(resolvedColor ? { grokColor: resolvedColor } : {}),
    ...(resolvedAvatarUrl ? { avatarUrl: resolvedAvatarUrl } : {}),
    ...(isRoom ? { members } : {}),
    ...(a.role === 'main' || a.isMain ? { primary: true } : {}),
    canManage: a.viewerCanManage !== false && a.viewerIsOwner !== false,
    ...(Number.isFinite(updatedAtMs) && updatedAtMs > 0 ? { updatedAtMs } : {}),
  }
}

export async function fetchGrokAgentStatuses(
  ctx: GrokBotOpsContext,
  agentIds: string[],
): Promise<BotTransportAgentLiveStatus[]> {
  try {
    const data = await ctx.rpc<{
      statuses?: Array<{
        agentId?: string
        isRunning?: boolean
        live?: {
          agentId?: string
          isRunning?: boolean
          isComposingMessage?: boolean
          activeGroupMemberId?: string
          activity?: { kind?: string; tool?: string; detail?: string }
          updatedAtMs?: number | string
        }
      }>
    }>('ListGrokBotAgentStatuses', { agentIds }, 10_000)
    const list = Array.isArray(data?.statuses) ? data.statuses : []
    const out: BotTransportAgentLiveStatus[] = []
    for (const row of list) {
      const agentId = String(row.agentId || row.live?.agentId || '').trim()
      if (!agentId) continue
      const live = row.live
      const act = live?.activity
      const activityText = [act?.detail, act?.tool, act?.kind].find((v) => typeof v === 'string' && v.trim())?.trim()
      const isRunning = Boolean(row.isRunning || live?.isRunning)
      const isComposingMessage = Boolean(live?.isComposingMessage)
      const kindNorm = String(act?.kind || '').trim().toLowerCase()
      const toolNorm = String(act?.tool || '').trim().toLowerCase()
      const detailNorm = String(act?.detail || '').trim().toLowerCase()
      const isSearchActivity =
        kindNorm === 'searching' ||
        /search|weather|flight|hotel|restaurant|places/i.test(toolNorm) ||
        /\bsearch(?:ing)?\b|搜索/i.test(detailNorm)
      const isWorkingTool =
        !isSearchActivity &&
        ((toolNorm.length > 0 && kindNorm !== 'thinking') ||
          /^(working|reading|browsing|coding|running|computing|controlling|writing|generating|running-commands|on-its-computer|on-your-computer)$/i.test(
            kindNorm,
          ))
      const liveState = !isRunning
        ? 'idle'
        : isComposingMessage
          ? 'streaming'
          : isSearchActivity
            ? 'searching'
            : isWorkingTool
              ? 'working'
              : 'thinking'
      const updatedAtMs = Number(live?.updatedAtMs)
      out.push({
        agentId,
        isRunning,
        isComposingMessage,
        liveState,
        ...(live?.activeGroupMemberId ? { activeGroupMemberId: String(live.activeGroupMemberId).trim() } : {}),
        ...(activityText ? { activity: activityText } : {}),
        ...(Number.isFinite(updatedAtMs) && updatedAtMs > 0 ? { updatedAtMs } : {}),
      })
    }
    return out
  } catch {
    return []
  }
}

export async function uploadGrokBotAttachment(
  ctx: GrokBotOpsContext,
  binding: BotBinding,
  source: BotTransportUploadSource,
): Promise<string> {
  const agentId = await ctx.resolveAgentId(binding)
  const bytes = await readUploadBuffer(source)
  const sha256Hex = createHash('sha256').update(bytes).digest('hex')

  const begin = await ctx.rpc<{
    mode?: string | number
    uploadToken?: string
    refusal?: string | number
    put?: { url?: string; headers?: Record<string, string> }
  }>('BeginGrokBotAttachmentUpload', {
    agentId,
    sessionId: '',
    fileName: source.name,
    sizeBytes: String(bytes.length),
    supportsStoreAttachmentRefs: true,
    supportsMultipart: false,
    sha256Hex,
  })

  if (begin?.put?.url) {
    const fetchFn = ctx.getFetchImpl()
    const putRes = await fetchFn(begin.put.url, {
      method: 'PUT',
      headers: {
        'content-type': source.mimeType || 'application/octet-stream',
        ...(begin.put.headers ?? {}),
      },
      body: new Uint8Array(bytes),
    })
    if (!putRes.ok) {
      throw new Error(`Grok Bot attachment PUT failed (HTTP ${putRes.status})`)
    }
  } else {
    const uploadId = begin?.uploadToken || randomUUID()
    const chunkSize = 512 * 1024
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize))
      await ctx.rpc('UploadGrokBotAgentAttachmentChunk', {
        agentId,
        uploadId,
        fileName: source.name,
        offset: String(offset),
        totalSize: String(bytes.length),
        data: slice.toString('base64'),
        ...(offset + slice.length >= bytes.length ? { sha256Hex } : {}),
        sessionId: '',
      })
    }
  }

  if (begin?.uploadToken) {
    const completed = await ctx.rpc<{ alias?: string; fileName?: string }>(
      'CompleteGrokBotAttachmentUpload',
      { uploadToken: begin.uploadToken },
    )
    if (completed?.alias) return completed.alias
  }
  return source.name
}

export async function readGrokBotAttachment(
  ctx: GrokBotOpsContext,
  file: BotFile,
): Promise<{ bytes: Buffer; mimeType?: string; name?: string }> {
  const remotePath = String(file.remotePath || '').trim()
  if (!remotePath) {
    throw new Error('Grok Bot attachment has no readable remote path.')
  }
  const chunks: Buffer[] = []
  let offset = 0
  const pageLen = 512 * 1024
  let totalSize = Infinity
  for (let i = 0; i < 64 && offset < totalSize; i++) {
    const res = await ctx.rpc<{ data?: string; totalSize?: string | number }>(
      'ReadGrokBotAgentAttachmentChunk',
      { path: remotePath, offset: String(offset), length: pageLen, sessionId: '' },
    )
    const buf = res?.data ? Buffer.from(res.data, 'base64') : Buffer.alloc(0)
    if (typeof res?.totalSize === 'number' || typeof res?.totalSize === 'string') {
      const parsed = Number(res.totalSize)
      if (Number.isFinite(parsed) && parsed >= 0) totalSize = parsed
    }
    if (buf.length === 0) break
    chunks.push(buf)
    offset += buf.length
    if (buf.length < pageLen) break
  }
  return {
    bytes: Buffer.concat(chunks),
    mimeType: file.mimeType,
    name: file.name,
  }
}

export async function listGrokBotComposerOptions(
  ctx: GrokBotOpsContext,
  binding: BotBinding,
  trigger: '@' | '/',
  query = '',
  refresh?: boolean,
): Promise<ChatComposerChoice[]> {
  const q = query.trim().toLowerCase()
  if (trigger === '/') {
    try {
      const agentId = await ctx.resolveAgentId(binding)
      const cached = !refresh ? ctx.skillsCacheByAgent.get(agentId) : undefined
      let skills: ChatComposerChoice[]
      if (cached && Date.now() - cached.at < 60_000) {
        skills = cached.items
      } else {
        const res = await ctx.rpc<{
          skills?: Array<{ id?: string; name?: string; description?: string }>
        }>('ListGrokBotAgentSkills', { agentId })
        skills = (res?.skills ?? [])
          .map((s) => ({
            trigger: '/' as const,
            label: String(s.name || s.id || '').trim(),
            kind: 'skill' as const,
            description: String(s.description || 'Grok Bot skill').trim(),
            query: '',
          }))
          .filter((s) => Boolean(s.label))
        ctx.skillsCacheByAgent.set(agentId, { at: Date.now(), items: skills })
      }
      return q
        ? skills.filter(
            (s) => s.label.toLowerCase().includes(q) || (s.description ?? '').toLowerCase().includes(q),
          )
        : skills
    } catch {
      return []
    }
  }
  const items: ChatComposerChoice[] = []
  if (binding.kind === 'group') {
    try {
      const dir = await ctx.directory()
      const room = dir.find((d) => d.nativeId === (binding.nativeId || binding.remoteId))
      const memberIds = binding.participantIds?.length ? binding.participantIds : (room?.members ?? [])
      for (const mid of memberIds) {
        const member = dir.find((d) => d.nativeId === mid && d.kind === 'private')
        if (!member || !member.name) continue
        if (items.some((item) => item.label.toLowerCase() === member.name.toLowerCase())) continue
        items.push({
          trigger: '@',
          label: member.name,
          kind: 'app',
          description: member.title || member.description?.slice(0, 100) || 'Grok Bot member',
          query: '',
        })
      }
    } catch {
      // Non-fatal: still include default connectors below.
    }
  }
  for (const def of DEFAULT_GROK_BOT_CONNECTORS) {
    if (!items.some((item) => item.label.toLowerCase() === def.label.toLowerCase())) {
      items.push(def)
    }
  }
  for (const conn of binding.connectors ?? []) {
    const trimmed = conn.trim()
    if (!trimmed) continue
    if (items.some((item) => item.label.toLowerCase() === trimmed.toLowerCase())) continue
    items.push({
      trigger: '@',
      label: trimmed,
      kind: 'app',
      description: `Grok Bot connector (${trimmed})`,
      query: '',
    })
  }
  if (!q) return items
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      item.label.toLowerCase().replace(/[-_]/g, '').includes(q.replace(/[-_]/g, '')) ||
      (item.description ?? '').toLowerCase().includes(q),
  )
}

export async function createGrokBotEntity(
  ctx: GrokBotOpsContext,
  input: {
    name: string
    description: string
    kind: 'private' | 'group'
    members: string[]
    requestId: string
    title?: string
    grokShape?: string
    grokColor?: string
  },
): Promise<BotTransportDirectoryItem> {
  const newId = input.requestId?.trim() || randomUUID()
  if (input.kind === 'group') {
    const res = await ctx.rpc<{ agent?: GrokBotAgentRaw }>('CreateGrokBotRoom', {
      agentId: newId,
      name: input.name,
      description: input.description,
      memberAgentIds: input.members,
      humanMemberUserIds: [],
    })
    ctx.invalidateAgentsCache()
    const mapped = res?.agent ? mapGrokAgentToDirectoryItem(res.agent) : null
    const id = mapped?.nativeId || (res?.agent?.agentId || newId).trim()
    const created: BotTransportDirectoryItem = {
      nativeId: id,
      messagingId: id,
      name: mapped?.name || input.name,
      kind: 'group',
      url: `https://grok.com/?agent=${encodeURIComponent(id)}`,
      description: mapped?.description ?? input.description,
      members: mapped?.members?.length ? mapped.members : [...input.members],
      canManage: true,
    }
    ctx.rememberCreated(id, created, 30_000)
    return created
  }

  const basePayload = {
    agentId: newId,
    name: input.name,
    description: input.description,
    ...(input.title ? { title: input.title } : {}),
    ...(input.grokShape ? { avatarShape: input.grokShape } : {}),
    ...(input.grokColor ? { avatarColor: input.grokColor } : {}),
  }
  let res: { agent?: GrokBotAgentRaw }
  try {
    res = await ctx.rpc<{ agent?: GrokBotAgentRaw }>('CreateGrokBotAgent', basePayload)
  } catch (err) {
    const status = (err as { status?: number })?.status
    const msg = err instanceof Error ? err.message : ''
    if (status === 404 || /unimplemented|not found/i.test(msg)) {
      res = await ctx.rpc<{ agent?: GrokBotAgentRaw }>('CreateGrokBotTemporalAgent', {
        ...basePayload,
        harness: 'GROK_BOT_AGENT_HARNESS_KIND_TEMPORAL',
        introductionSuppressed: true,
        kickstartRequested: false,
      })
    } else {
      throw err
    }
  }
  ctx.invalidateAgentsCache()
  const mapped = res?.agent ? mapGrokAgentToDirectoryItem(res.agent) : null
  const id = mapped?.nativeId || (res?.agent?.agentId || newId).trim()
  const created: BotTransportDirectoryItem = {
    nativeId: id,
    messagingId: id,
    name: mapped?.name || input.name,
    kind: 'private',
    url: `https://grok.com/?agent=${encodeURIComponent(id)}`,
    description: mapped?.description ?? input.description,
    ...(mapped?.title || input.title ? { title: mapped?.title || input.title } : {}),
    ...(mapped?.grokShape || input.grokShape ? { grokShape: mapped?.grokShape || input.grokShape } : {}),
    ...(mapped?.grokColor || input.grokColor ? { grokColor: mapped?.grokColor || input.grokColor } : {}),
    ...(mapped?.avatarUrl ? { avatarUrl: mapped.avatarUrl } : {}),
    canManage: true,
  }
  ctx.rememberCreated(id, created, 30_000)
  return created
}

export async function controlGrokBotEntity(
  ctx: GrokBotOpsContext,
  binding: BotBinding,
  action: BotTransportControlAction,
): Promise<BotTransportDirectoryItem | void> {
  const agentId = await ctx.resolveAgentId(binding)
  if (action === 'interrupt') {
    await ctx.stop(binding)
    return
  }
  if (action === 'primary') {
    await ctx.rpc('SetGrokBotMainAgent', { agentId })
    ctx.invalidateAgentsCache()
    return
  }
  if (action === 'new-conversation') {
    await ctx.rpc('StartFreshGrokBotConversation', { agentId, sessionId: '' })
    return
  }
  if (action === 'duplicate') {
    const newId = randomUUID()
    const res = await ctx.rpc<{ agent?: GrokBotAgentRaw }>('DuplicateGrokBotAgent', {
      sourceAgentId: agentId,
      agentId: newId,
    })
    ctx.invalidateAgentsCache()
    const id = (res?.agent?.agentId || newId).trim()
    return {
      nativeId: id,
      messagingId: id,
      name: res?.agent?.name?.trim() || `${binding.displayName || 'Bot'} Copy`,
      kind: 'private',
      url: `https://cursor.com/bot/onboarding?agent=${encodeURIComponent(id)}`,
    }
  }
  throw new Error(`Grok Bot Connect RPC does not support action: ${action}`)
}
