import type {
  ChatCitation,
  ChatImageGenState,
  ChatProviderEffortOption,
  ChatToolCall,
  ChatToolState,
} from '../../../shared/chats'
import { extractDomain } from './types'

export const CHATGPT_STOP_SELECTORS = [
  'button[data-testid="stop-button"]',
  'button[aria-label*="Stop" i]',
  'button[aria-label*="停止" i]',
] as const

export const CHATGPT_ORIGIN = 'https://chatgpt.com'
export const CHATGPT_BACKEND = `${CHATGPT_ORIGIN}/backend-api`
export const CHATGPT_AUTH_REQUIRED_MSG = 'ChatGPT sign-in required. Sign in inside the app first.'
export const SENTINEL_FALLBACK_STATUSES = new Set([400, 403, 404, 418, 422, 429])
export const CHATGPT_INPUT_SELECTORS = [
  'div.ProseMirror[role="textbox"][contenteditable="true"]',
  '#prompt-textarea[contenteditable="true"]',
  'div.ProseMirror[contenteditable="true"]',
  '#prompt-textarea',
  'textarea[data-id="root"]',
] as const
export const CHATGPT_TURN_SELECTORS = [
  'article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"]',
  '[data-message-author-role="assistant"]',
  '[data-turn="assistant"]',
] as const

export const DEFAULT_CHATGPT_TOOLS: ChatToolState[] = [
  { id: 'web_search', name: 'Web Search', icon: 'globe', active: false, inMenu: true },
  { id: 'deep_research', name: 'Deep Research', icon: 'doc.text.magnifyingglass', active: false, inMenu: true },
  { id: 'image', name: 'Image Gen', icon: 'photo', active: false, inMenu: true },
  { id: 'canvas', name: 'Canvas', icon: 'rectangle.and.pencil.and.ellipsis', active: false, inMenu: true },
  { id: 'temp_chat', name: 'Temp Chat', icon: 'eye.slash', active: false },
]

export const DEFAULT_CHATGPT_EFFORTS: ChatProviderEffortOption[] = [
  { id: 'instant', name: 'Instant', description: 'Fast responses without extended thinking', selected: false },
  { id: 'medium', name: 'Medium', description: 'Balanced reasoning and speed', selected: true },
  { id: 'high', name: 'High', description: 'Deep reasoning for complex analysis', selected: false },
  { id: 'extra_high', name: 'Extra High', description: 'Maximum reasoning effort for hard problems', selected: false },
]

export function isImageGenToolName(name: string): boolean {
  return /image_gen|dalle|text2im|\bt2i\b|t2uay3k\.sj1|picture_v2|create_image|image_generation/i.test(name)
}

export function extractImageGenPromptFromInput(raw: string): string | undefined {
  const promptMatch = /"prompt"\s*:\s*"((?:\\.|[^"\\]){4,240})"/.exec(raw)
  if (!promptMatch) return undefined
  try {
    const parsedPrompt = JSON.parse(`"${promptMatch[1]}"`)
    if (typeof parsedPrompt === 'string' && parsedPrompt.trim()) return parsedPrompt.trim()
  } catch {
    // Partial JSON string; wait for more tokens.
  }
  return undefined
}

export type ChatGptSessionCache = {
  accessToken: string
  accountId?: string
  email?: string
  expiresAt: number
}

export function extractChatGptConversationId(url?: string | null): string | undefined {
  if (!url) return undefined
  const match = /\/c\/([a-f0-9-]{8,})/i.exec(url)
  return match?.[1]
}

export function buildChatGptUrl(conversationId?: string): string {
  return conversationId ? `${CHATGPT_ORIGIN}/c/${conversationId}` : `${CHATGPT_ORIGIN}/`
}

export function extractCitationsFromMetadata(metadata: Record<string, any> | undefined): ChatCitation[] {
  if (!metadata || typeof metadata !== 'object') return []
  const out: ChatCitation[] = []
  const seen = new Set<string>()
  const push = (title: string, url: string, snippet?: string) => {
    const cleanUrl = String(url || '').trim()
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl) || seen.has(cleanUrl)) return
    seen.add(cleanUrl)
    out.push({
      title: String(title || extractDomain(cleanUrl) || cleanUrl).trim().slice(0, 160),
      url: cleanUrl,
      domain: extractDomain(cleanUrl),
      ...(snippet ? { snippet: String(snippet).trim().slice(0, 240) } : {}),
    })
  }

  const refs = Array.isArray(metadata.content_references) ? metadata.content_references : []
  for (const ref of refs) {
    if (Array.isArray(ref?.items)) {
      for (const item of ref.items) {
        push(item?.title || item?.attribution || item?.name, item?.url, item?.snippet)
      }
    }
    if (ref?.url) push(ref.title || ref.attribution, ref.url, ref.snippet)
  }

  const citations = Array.isArray(metadata.citations) ? metadata.citations : []
  for (const cite of citations) {
    const meta = cite?.metadata || cite
    push(meta?.title || meta?.name, meta?.url, meta?.text || meta?.snippet)
  }
  return out
}

export function extractTextFromChatGptContent(content: Record<string, any> | undefined): {
  text: string
  thinking?: string
} {
  if (!content || typeof content !== 'object') return { text: '' }
  if (content.content_type === 'thoughts' && Array.isArray(content.thoughts)) {
    const thinking = content.thoughts
      .map((t: any) => [t?.summary, t?.content].filter(Boolean).join('\n'))
      .filter(Boolean)
      .join('\n\n')
      .trim()
    return { text: '', ...(thinking ? { thinking } : {}) }
  }
  if (content.content_type === 'reasoning_recap' && typeof content.content === 'string') {
    return { text: '', thinking: content.content.trim() }
  }
  if (typeof content.text === 'string') {
    return { text: content.text }
  }
  if (Array.isArray(content.parts)) {
    const parts: string[] = []
    for (const part of content.parts) {
      if (typeof part === 'string') {
        parts.push(part)
      } else if (part && typeof part === 'object') {
        if (typeof part.text === 'string') parts.push(part.text)
        else if (part.content_type === 'image_asset_pointer' && typeof part.asset_pointer === 'string') {
          parts.push(`![image](${part.asset_pointer})`)
        }
      }
    }
    return { text: parts.join('\n') }
  }
  return { text: '' }
}

export type ChatGptOfficialViewSink = {
  onText: (text: string) => void
  onThinking?: (thinking: string) => void
  onToolCalls?: (tools: ChatToolCall[]) => void
  onUrl: (url: string) => void
  onStatus?: (status: number) => void
  onImageGen?: (patch: Partial<ChatImageGenState>) => void
  onLiveDomImage?: (src: string, isPartial: boolean) => void
  hasText: () => boolean
  hasImage?: () => boolean
  getTextLength: () => number
}
