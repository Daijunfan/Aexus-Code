import type {
  ChatComposerChoice,
  ChatReplyDocument,
} from '../../../shared/chats'
import type { NativeConversationMessage } from './types'

export const DEFAULT_PORTAL_ORIGIN = 'http://127.0.0.1:8766'

export const CLAUDE_CODE_TOOLS = [
  { id: 'docx', name: 'Word 文档', icon: 'doc.text', inMenu: true },
  { id: 'xlsx', name: 'Excel 工作簿', icon: 'tablecells', inMenu: true },
  { id: 'pptx', name: 'PPT 演示', icon: 'rectangle.on.rectangle', inMenu: true },
] as const

export type PortalPool = {
  id: string
  label?: string
  email?: string
  connected?: boolean
  office_credentials?: boolean
  connection_state?: string
  connection_hint?: string
}

export type PortalModel = {
  id: string
  name: string
  available?: boolean
  transport?: string
}

export type PortalStatusResponse = {
  pools?: PortalPool[]
  models?: PortalModel[]
}

export type PortalChatRecord = {
  id: string
  title?: string
  pool?: string
  model?: string
  created?: number
  updated?: number
  deleted?: number
}

export type PortalFileRecord = {
  id: string
  name: string
  kind?: string
  size?: number
  created?: number
  generated?: boolean | number
  parent_id?: string | null
}

export type PortalMessageRecord = {
  id: number
  chat: string
  role: 'user' | 'assistant'
  content: string
  pool?: string
  model?: string
  error?: string | null
  created?: number
  reasoning?: string
  artifacts?: PortalFileRecord[]
  reference_ids?: string[]
}

export type PortalChatDetail = PortalChatRecord & {
  messages?: PortalMessageRecord[]
  files?: PortalFileRecord[]
  generation?: number | null
}

export function getPortalOrigin(): string {
  const custom = process.env.AEXUS_BOT_CLAUDE_CODE_URL?.trim()
  if (custom) return custom.replace(/\/+$/, '')
  return DEFAULT_PORTAL_ORIGIN
}

export function extractChatIdFromUrl(url?: string | null): string | undefined {
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    const q = parsed.searchParams.get('chat')?.trim()
    if (q) return q
  } catch {
    // ignore
  }
  const m = url.match(/[?&]chat=([a-f0-9-]{8,64})/i)
  return m?.[1]
}

export function buildChatUrl(origin: string, chatId: string): string {
  return `${origin}/?chat=${encodeURIComponent(chatId)}`
}

export function toReplyDocument(_origin: string, file: PortalFileRecord): ChatReplyDocument {
  return {
    id: file.id,
    name: file.name,
  }
}

export function parsePortalConversationMessages(
  origin: string,
  messages: readonly PortalMessageRecord[],
): NativeConversationMessage[] {
  return messages.map((m) => ({
    role: m.role === 'user' ? 'user' : 'assistant',
    text: m.content || '',
    created: m.created ? Math.round(m.created * 1000) : undefined,
    modelId: m.model,
    ...(m.reasoning ? { thinkingText: m.reasoning } : {}),
    ...(Array.isArray(m.artifacts) && m.artifacts.length > 0
      ? { documents: m.artifacts.map((a) => toReplyDocument(origin, a)) }
      : {}),
    ...(m.error ? { error: m.error } : {}),
  }))
}

export function resolveClaudeCodeOutputFormat(
  tools?: readonly string[],
  composerSelections?: readonly ChatComposerChoice[],
): 'chat' | 'docx' | 'xlsx' | 'pptx' {
  const requestedTools = new Set((tools ?? []).map((t) => t.toLowerCase()))
  for (const sel of composerSelections ?? []) {
    if (sel.trigger === '/') {
      const norm = `${sel.label || ''} ${sel.query || ''}`.toLowerCase()
      if (norm.includes('docx') || norm.includes('word')) requestedTools.add('docx')
      else if (norm.includes('xlsx') || norm.includes('excel')) requestedTools.add('xlsx')
      else if (norm.includes('pptx') || norm.includes('ppt')) requestedTools.add('pptx')
    }
  }
  return requestedTools.has('docx')
    ? 'docx'
    : requestedTools.has('xlsx')
      ? 'xlsx'
      : requestedTools.has('pptx')
        ? 'pptx'
        : 'chat'
}
