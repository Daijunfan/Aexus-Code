import type {
  ChatChromeConversation,
  ChatCitation,
  ChatProviderModelOption,
} from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'

export const QWEN_ORIGIN = 'https://www.qianwen.com'
export const QWEN_API_ORIGIN = 'https://chat2-api.qianwen.com'
export const QWEN_CHALLENGE_TTL_MS = 10 * 60 * 1000
export const QWEN_AUTH_CACHE_TTL_MS = 20_000
export const QWEN_AUTH_REQUIRED_MSG = 'Qwen sign-in required. Sign in inside the app first.'

export const QWEN_INPUT_SELECTORS = [
  'div[role="textbox"][contenteditable="true"][data-placeholder*="千问"]',
  'div[role="textbox"][contenteditable="true"]',
  'textarea',
]

export const QWEN_SEND_SELECTORS = [
  'button[aria-label="发送消息"]:not([disabled])',
  'button[aria-label*="发送"]:not([disabled])',
  '[class*="operateBtn"]:not([class*="disabled"])',
  'button[type="submit"]:not([disabled])',
]

export const QWEN_STOP_SELECTORS = [
  'button[aria-label*="停止生成"]',
  'button[aria-label*="停止"]',
  '[class*="stopBtn"]',
  '[class*="stop-btn"]',
]

export const QWEN_STREAMING_SELECTORS = [
  '.qk-markdown[class*="typing"]',
  '[class*="answerItem"][class*="generating"]',
  '[class*="answer"][class*="streaming"]',
  '[data-streaming="true"]',
]

export const QWEN_RESPONSE_SELECTORS = [
  '.message-card-wrap.answer .qk-markdown',
  '.message-card-wrap.answer .markdown-body',
  '.qk-markdown',
  '[class*="answerItem"] [class*="markdown"]',
  '.tongyi-markdown',
  '.markdown-body',
]

export const QWEN_USER_SELECTORS = ['[class*="questionItem"]', '[class*="userMessage"]']

export const QWEN_UPLOAD_TRIGGERS = ['button[aria-label="添加附件"]', 'button[aria-label*="上传"]']

export const QWEN_DEFAULT_MODELS: ChatProviderModelOption[] = [
  { id: 'qwen-fast', name: 'Qwen Fast', description: 'Fast everyday responses', selected: true },
  { id: 'qwen-think', name: 'Qwen Think', description: 'Deep step-by-step reasoning', selected: false },
  { id: 'qwen-max', name: 'Qwen Max', description: 'Flagship general model', selected: false },
]

export const QWEN_TOOLS = [
  { id: 'think', name: 'Deep Think', icon: 'brain' },
  { id: 'web_search', name: 'Web Search', icon: 'globe' },
  { id: 'deep_research', name: 'Deep Research', icon: 'doc.text.magnifyingglass', inMenu: true },
  { id: 'image', name: 'Image Gen', icon: 'photo', inMenu: true },
  { id: 'code', name: 'Code Mode', icon: 'chevron.left.forwardslash.chevron.right', inMenu: true },
  { id: 'translate', name: 'Translate', icon: 'character.book.closed', inMenu: true },
  { id: 'writing', name: 'AI Writing', icon: 'pencil.and.outline', inMenu: true },
  { id: 'ppt', name: 'Slides / PPT', icon: 'rectangle.on.rectangle', inMenu: true },
] as const

export const QWEN_TOOL_LABELS: Record<string, readonly string[]> = {
  think: ['思考研究', '深度思考'],
  web_search: ['联网搜索', '搜索'],
  deep_research: ['深度研究', '深入研究', 'Deep Research'],
  image: ['AI生图', '图像生成'],
  code: ['代码', '编程'],
  translate: ['翻译'],
  writing: ['AI写作', '写作'],
  ppt: ['PPT创作'],
}

export const QWEN_MODEL_TRIGGER_SELECTORS = [
  '[data-testid*="model" i] button',
  'button[data-testid*="model" i]',
  '[class*="modelSelect" i]',
  '[class*="model-select" i]',
  '[class*="modelSwitch" i]',
  '[class*="model-switch" i]',
  'button[class*="model" i]',
  'header button[aria-haspopup]',
]

export function resolveQwenModelAliases(
  requestedModel: string,
  cachedModels?: readonly ChatProviderModelOption[],
): string[] {
  const normM = requestedModel.trim().toLowerCase()
  const matchedCached = cachedModels?.find(
    (m) => m.id.toLowerCase() === normM || m.name.toLowerCase() === normM,
  )
  const aliases: string[] = [requestedModel]
  if (matchedCached) aliases.push(matchedCached.name, matchedCached.id)
  if (/fast|快速/.test(normM)) aliases.push('Qwen-快速', '快速', 'Qwen-Fast')
  else if (/think|思考/.test(normM)) aliases.push('Qwen-思考', '思考', '思考研究')
  else if (/max|旗舰/.test(normM)) aliases.push('Qwen-Max', 'Qwen3-Max', 'Max')
  return aliases
}

export function extractQwenSessionId(url?: string | null): string | undefined {
  if (!url) return undefined
  const m = url.match(/\/chat\/([a-zA-Z0-9_-]{8,64})/)
  return m?.[1]
}

export function buildQwenUrl(sessionId?: string): string {
  return sessionId ? `${QWEN_ORIGIN}/chat/${encodeURIComponent(sessionId)}` : `${QWEN_ORIGIN}/`
}

export async function resolveQwenUtCookie(host: NativeWebHost, fallbackUt: string): Promise<string> {
  try {
    const cookies = await host.getCookies('qwen', `${QWEN_ORIGIN}/`)
    const cna = cookies.find((c) => (c.name === 'cna' || c.name === 'utdid' || c.name === 'ut') && c.value)?.value
    if (cna && cna.length >= 8) return cna
  } catch {
    // ignore
  }
  return fallbackUt
}

export async function buildQwenApiUrlWithUt(
  host: NativeWebHost,
  apiPath: string,
  fallbackUt: string,
): Promise<string> {
  const ut = await resolveQwenUtCookie(host, fallbackUt)
  const qs = new URLSearchParams({
    biz_id: 'ai_qwen',
    chat_client: 'h5',
    device: 'pc',
    fr: 'pc',
    pr: 'qwen',
    ut,
    la: 'zh-CN',
    tz: 'Asia/Shanghai',
    wv: '4.17.0',
    tq: 'SD',
    ve: '4.17.0',
  })
  return `${QWEN_API_ORIGIN}${apiPath}?${qs.toString()}`
}

export async function buildQwenApiHeaders(
  host: NativeWebHost,
  withJson = false,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    Origin: QWEN_ORIGIN,
    Referer: `${QWEN_ORIGIN}/`,
    ...(withJson ? { 'Content-Type': 'application/json' } : {}),
  }
  try {
    const cookies = await host.getCookies('qwen', `${QWEN_API_ORIGIN}/`)
    const xsrf = cookies.find((c) => c.name === 'XSRF-TOKEN' && c.value)?.value
    if (xsrf) headers['X-XSRF-TOKEN'] = decodeURIComponent(xsrf)
  } catch {
    // ignore
  }
  return headers
}

export function parseQwenLiveModels(bodyText: string): ChatProviderModelOption[] {
  const parsed = JSON.parse(bodyText || '{}') as {
    data?: Array<Record<string, any>> | { list?: Array<Record<string, any>> }
  }
  const list = Array.isArray(parsed?.data)
    ? parsed.data
    : Array.isArray((parsed?.data as any)?.list)
      ? (parsed.data as any).list
      : []
  return list
    .map((item: Record<string, any>, idx: number) => {
      const id = String(item.modelCode || item.model || item.id || '').trim()
      const name = String(item.modelName || item.name || item.title || id).trim()
      if (!id || !name) return null
      return {
        id,
        name,
        description: typeof item.description === 'string' ? item.description : '',
        selected: idx === 0,
      }
    })
    .filter((x: ChatProviderModelOption | null): x is ChatProviderModelOption => Boolean(x))
}

export function parseQwenSessionPageItems(bodyText: string): ChatChromeConversation[] | null {
  const parsed = JSON.parse(bodyText || '{}') as {
    data?: { list?: Array<Record<string, any>>; items?: Array<Record<string, any>> } | Array<Record<string, any>>
  }
  const list = Array.isArray(parsed?.data)
    ? parsed.data
    : parsed?.data?.list || parsed?.data?.items || []
  if (!Array.isArray(list) || list.length === 0) return null
  return list
    .map((item) => {
      const id = String(item.session_id || item.sessionId || item.id || '').trim()
      const title = String(item.title || item.summary || 'Qwen Chat').trim()
      if (!id) return null
      const ts = Number(item.last_req_timestamp || item.update_time || item.created_at || 0)
      return {
        id,
        title,
        url: buildQwenUrl(id),
        active: false,
        updatedAt: ts > 0 ? new Date(ts > 1e12 ? ts : ts * 1000).toISOString() : undefined,
      }
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
}

/**
 * Parse a Qwen (`chat2-api.qianwen.com/api/v2/chat` or `/dialog/conversation`) SSE JSON frame.
 */
export function parseQwenSsePayload(
  rawData: string,
  state: {
    text: string
    thinking: string
    sessionId?: string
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
  let payload: Record<string, any>
  try {
    payload = JSON.parse(trimmed)
  } catch {
    return { textDelta: '', thinkingDelta: '' }
  }

  const data = payload.data && typeof payload.data === 'object' ? payload.data : payload
  const sid = data.sessionId || data.session_id || payload.sessionId
  if (typeof sid === 'string' && sid.length >= 8) state.sessionId = sid

  const status = String(data.msgStatus || payload.msgStatus || '').toLowerCase()
  if (status === 'finished' || status === 'done' || status === 'stop' || data.finished === true) {
    state.done = true
  }

  let textDelta = ''
  let thinkingDelta = ''

  const updateFullText = (full: string) => {
    if (!full) return
    if (full.startsWith(state.text)) {
      const d = full.slice(state.text.length)
      if (d) {
        state.text = full
        textDelta += d
      }
    } else if (full.length > state.text.length) {
      state.text = full
      textDelta = full
    }
  }

  const updateThinking = (full: string) => {
    if (!full) return
    if (full.startsWith(state.thinking)) {
      const d = full.slice(state.thinking.length)
      if (d) {
        state.thinking = full
        thinkingDelta += d
      }
    } else if (full.length > state.thinking.length) {
      state.thinking = full
      thinkingDelta = full
    }
  }

  const absorbSearch = (list: unknown) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const url = String((item as any).url || (item as any).link || '').trim()
      if (!/^https?:\/\//i.test(url) || state.citations.has(url)) continue
      let domain: string | undefined
      try {
        domain = new URL(url).hostname
      } catch {
        // ignore
      }
      state.citations.set(url, {
        title: String((item as any).title || (item as any).hostname || domain || url).trim(),
        url,
        snippet: typeof (item as any).snippet === 'string' ? (item as any).snippet : undefined,
        domain,
      })
    }
  }

  const contents = Array.isArray(data.contents) ? data.contents : Array.isArray(payload.contents) ? payload.contents : []
  let assembledText = ''
  let assembledThink = ''
  for (const part of contents) {
    if (!part || typeof part !== 'object') continue
    const ct = String(part.contentType || part.type || '').toLowerCase()
    const raw = typeof part.content === 'string' ? part.content : ''
    if (ct === 'think' || ct === 'thinking' || ct === 'deep_thinking' || ct === 'reasoning') {
      if (raw.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(raw)
          assembledThink += String(parsed.thought || parsed.content || parsed.text || '')
        } catch {
          assembledThink += raw
        }
      } else {
        assembledThink += raw
      }
    } else if (ct === 'search' || ct === 'web_search' || ct === 'search_info') {
      if (raw.trim().startsWith('{') || raw.trim().startsWith('[')) {
        try {
          const parsed = JSON.parse(raw)
          absorbSearch(Array.isArray(parsed) ? parsed : parsed.list || parsed.results || parsed.web_search)
        } catch {
          // ignore
        }
      }
    } else if (ct === 'image' || ct === 't2i') {
      if (raw.trim().startsWith('{') || raw.trim().startsWith('[')) {
        try {
          const parsed = JSON.parse(raw)
          const arr = Array.isArray(parsed) ? parsed : parsed.images || parsed.list || [parsed]
          for (const img of arr) {
            const u = img?.url || img?.imageUrl || img?.imgUrl
            if (typeof u === 'string' && /^https?:\/\//i.test(u)) state.imageUrls.add(u)
          }
        } catch {
          // ignore
        }
      }
    } else if (raw) {
      assembledText += raw
    }
  }

  if (assembledThink) updateThinking(assembledThink)
  if (assembledText) updateFullText(assembledText)

  if (!contents.length) {
    if (typeof data.reasoning_content === 'string' && data.reasoning_content) {
      state.thinking += data.reasoning_content
      thinkingDelta += data.reasoning_content
    }
    if (typeof data.content === 'string' && data.content) {
      updateFullText(data.content)
    } else if (typeof data.delta === 'string' && data.delta) {
      state.text += data.delta
      textDelta += data.delta
    }
  }

  if (data.search_info?.search_results) absorbSearch(data.search_info.search_results)

  return { textDelta, thinkingDelta }
}
