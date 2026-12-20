import type {
  ChatCitation,
  ChatProviderModelOption,
} from '../../../shared/chats'

export const DOUBAO_ORIGIN = 'https://www.doubao.com'
export const DOUBAO_CHAT_URL = `${DOUBAO_ORIGIN}/chat/`
export const DOUBAO_AUTH_REQUIRED_MSG = 'Doubao sign-in required. Sign in inside the app first.'

export const DOUBAO_INPUT_SELECTORS = [
  'textarea[data-testid="chat_input_input"]',
  'div.tiptap.ProseMirror[contenteditable="true"]',
  'textarea[placeholder*="发消息"]',
  'textarea',
]

export const DOUBAO_SEND_SELECTORS = [
  'button[data-testid="chat_input_send_button"]:not([disabled])',
  'button[aria-label="发送"]:not([disabled])',
  'button#flow-end-msg-send:not([disabled])',
]

export const DOUBAO_STOP_SELECTORS = [
  'button[data-testid="chat_input_stop_button"]',
  'button[data-testid="chat_input_local_break_button"]',
  'button[aria-label*="停止生成"]',
  'button[aria-label*="停止"]',
]

export const DOUBAO_STREAMING_SELECTORS = [
  '[data-testid="receive_message"][data-status="streaming"]',
  '[data-testid="receive_message"][data-is-streaming="true"]',
  '[data-testid="receive_message"] [class*="typing"]',
  '[data-streaming="true"]',
]

export const DOUBAO_RESPONSE_SELECTORS = [
  '[data-testid="receive_message"] [data-testid="message_text_content"]',
  '[data-testid="receive_message"] .markdown-body',
  '[class*="message-block-container"] .markdown-body',
]

export const DOUBAO_USER_SELECTORS = [
  '[data-testid="send_message"] [data-testid="message_text_content"]',
  '[data-testid="send_message"]',
]

export const DOUBAO_UPLOAD_TRIGGERS = [
  'button[data-testid="upload_file_button"]',
  'button[aria-label*="上传"]',
]

export const DOUBAO_DEFAULT_MODELS: ChatProviderModelOption[] = [
  { id: 'fast', name: 'Fast', description: 'Fast everyday responses', selected: true },
  { id: 'think', name: 'Think', description: 'Deep step-by-step reasoning', selected: false },
  { id: 'auto', name: 'Auto', description: 'Adaptive thinking depth', selected: false },
]

export const DOUBAO_TOOLS = [
  { id: 'think', name: 'Deep Think', icon: 'brain' },
  { id: 'web_search', name: 'Web Search', icon: 'globe' },
  { id: 'deep_research', name: 'Deep Research', icon: 'doc.text.magnifyingglass', inMenu: true },
  { id: 'image', name: 'Image Gen', icon: 'photo', inMenu: true },
  { id: 'code', name: 'Code Mode', icon: 'chevron.left.forwardslash.chevron.right', inMenu: true },
] as const

export const DOUBAO_TOOL_LABELS: Record<string, readonly string[]> = {
  think: ['深度思考', '思考模式', '思考'],
  web_search: ['联网搜索', '搜索'],
  deep_research: ['深度研究', '深入研究', 'Deep Research'],
  image: ['图像生成', '生成图片', 'AI生图'],
  code: ['编程', '代码'],
}

export function extractDoubaoConversationId(url?: string | null): string | undefined {
  if (!url) return undefined
  const m = url.match(/\/chat\/(\d{6,30})/)
  return m?.[1]
}

export function buildDoubaoUrl(conversationId?: string): string {
  return conversationId ? `${DOUBAO_ORIGIN}/chat/${encodeURIComponent(conversationId)}` : DOUBAO_CHAT_URL
}

/**
 * Parse a single Doubao SSE event payload (`/samantha/chat/completion` or `/chat/completion`).
 * Handles both Samantha v1 (`event_type: 2001/2002/2003`, `event_data` JSON string) and direct patch_op payloads.
 */
export function parseDoubaoSsePayload(
  rawData: string,
  state: {
    text: string
    thinking: string
    conversationId?: string
    citations: Map<string, ChatCitation>
    imageUrls: Set<string>
    done: boolean
  },
): { textDelta: string; thinkingDelta: string } {
  const trimmed = rawData.trim()
  if (!trimmed || trimmed === '[DONE]') {
    if (trimmed === '[DONE]') state.done = true
    return { textDelta: '', thinkingDelta: '' }
  }
  let outer: Record<string, any>
  try {
    outer = JSON.parse(trimmed)
  } catch {
    return { textDelta: '', thinkingDelta: '' }
  }

  let payload: Record<string, any> = outer
  if (typeof outer.event_data === 'string' && outer.event_data.trim().startsWith('{')) {
    try {
      payload = JSON.parse(outer.event_data)
    } catch {
      payload = outer
    }
  } else if (outer.event_data && typeof outer.event_data === 'object') {
    payload = outer.event_data
  }

  if (outer.event_type === 2003 || payload.is_finish === true || payload.finish === true || outer.type === 'finish') {
    state.done = true
  }

  const cid =
    payload.conversation_id ||
    payload.message?.conversation_id ||
    outer.conversation_id
  if (typeof cid === 'string' && /^\d{6,30}$/.test(cid)) {
    state.conversationId = cid
  }

  let textDelta = ''
  let thinkingDelta = ''

  const absorbText = (chunk: string, isReplace = false) => {
    if (!chunk) return
    if (isReplace) {
      if (chunk.length > state.text.length && chunk.startsWith(state.text)) {
        const d = chunk.slice(state.text.length)
        state.text = chunk
        textDelta += d
      } else if (chunk.length > state.text.length) {
        state.text = chunk
        textDelta = chunk
      }
    } else {
      state.text += chunk
      textDelta += chunk
    }
  }

  const absorbThinking = (chunk: string) => {
    if (!chunk) return
    state.thinking += chunk
    thinkingDelta += chunk
  }

  const absorbCitations = (items: unknown) => {
    if (!Array.isArray(items)) return
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const url = String((item as any).url || (item as any).link || (item as any).sitename_url || '').trim()
      if (!/^https?:\/\//i.test(url) || state.citations.has(url)) continue
      let domain: string | undefined
      try {
        domain = new URL(url).hostname
      } catch {
        // ignore
      }
      state.citations.set(url, {
        title: String((item as any).title || (item as any).site_name || domain || url).trim(),
        url,
        snippet: typeof (item as any).summary === 'string' ? (item as any).summary : undefined,
        domain,
      })
    }
  }

  const absorbImageUrls = (obj: unknown) => {
    if (!obj || typeof obj !== 'object') return
    const rec = obj as Record<string, any>
    for (const key of ['image_ori', 'image_ori_raw', 'image_thumb', 'image_preview']) {
      const url = rec[key]?.url
      if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
        state.imageUrls.add(url)
        return
      }
    }
    if (Array.isArray(rec.data)) {
      for (const item of rec.data) absorbImageUrls(item)
    }
    if (Array.isArray(rec.creations)) {
      for (const item of rec.creations) absorbImageUrls(item?.image || item)
    }
  }

  const absorbContentObj = (contentObj: Record<string, any>) => {
    if (typeof contentObj.text === 'string' && contentObj.text) {
      absorbText(contentObj.text)
    }
    if (typeof contentObj.thinking === 'string' && contentObj.thinking) {
      absorbThinking(contentObj.thinking)
    }
    if (typeof contentObj.thought === 'string' && contentObj.thought) {
      absorbThinking(contentObj.thought)
    }
    if (Array.isArray(contentObj.blocks)) {
      for (const block of contentObj.blocks) {
        if (!block || typeof block !== 'object') continue
        const content = block.content || {}
        if (block.block_type === 10000 || block.block_type === 'text' || content.text_block?.text) {
          absorbText(String(content.text_block?.text || content.text || ''))
        } else if (block.block_type === 10040 || content.thinking_block?.text) {
          absorbThinking(String(content.thinking_block?.text || content.text || ''))
        } else if (content.search_query_result_block?.results) {
          absorbCitations(content.search_query_result_block.results)
        } else if (content.creation_block) {
          absorbImageUrls(content.creation_block)
        }
      }
    }
    if (contentObj.search_query_result_block?.results) {
      absorbCitations(contentObj.search_query_result_block.results)
    }
    if (Array.isArray(contentObj.results)) {
      absorbCitations(contentObj.results)
    }
    absorbImageUrls(contentObj)
  }

  const msg = payload.message
  if (msg && typeof msg === 'object') {
    const contentType = Number(msg.content_type)
    const rawContent = msg.content
    if (typeof rawContent === 'string' && rawContent.trim()) {
      if (rawContent.trim().startsWith('{')) {
        try {
          const parsedContent = JSON.parse(rawContent) as Record<string, any>
          absorbContentObj(parsedContent)
        } catch {
          if (contentType === 2001 || !contentType) absorbText(rawContent)
        }
      } else if (contentType === 2001 || !contentType) {
        absorbText(rawContent)
      }
    } else if (rawContent && typeof rawContent === 'object') {
      absorbContentObj(rawContent)
    }
  }

  if (Array.isArray(payload.patch_op)) {
    for (const op of payload.patch_op) {
      if (!op || typeof op !== 'object') continue
      const val = op.patch_value
      if (!val || typeof val !== 'object') continue
      if (typeof val.text_block?.text === 'string' && val.text_block.text) {
        absorbText(val.text_block.text)
      }
      if (typeof val.thinking_block?.text === 'string' && val.thinking_block.text) {
        absorbThinking(val.thinking_block.text)
      }
      if (Array.isArray(val.content_block)) {
        for (const blk of val.content_block) {
          if (!blk || typeof blk !== 'object') continue
          let c: Record<string, any> = {}
          if (typeof blk.content === 'string' && blk.content.trim().startsWith('{')) {
            try {
              c = JSON.parse(blk.content) as Record<string, any>
            } catch {
              absorbText(blk.content)
            }
          } else if (blk.content && typeof blk.content === 'object') {
            c = blk.content as Record<string, any>
          }
          if (typeof c.text_block?.text === 'string' && c.text_block.text) absorbText(c.text_block.text)
          else if (typeof c.text === 'string' && c.text) absorbText(c.text)
          if (typeof c.thinking_block?.text === 'string' && c.thinking_block.text) absorbThinking(c.thinking_block.text)
          if (c.search_query_result_block?.results) absorbCitations(c.search_query_result_block.results)
          if (c.creation_block) absorbImageUrls(c.creation_block)
        }
      }
    }
  }

  if (typeof payload.delta === 'string' && payload.delta) absorbText(payload.delta)
  if (typeof payload.text === 'string' && payload.text && !msg) absorbText(payload.text)

  return { textDelta, thinkingDelta }
}
