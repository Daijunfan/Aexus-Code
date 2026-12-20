import type {
  ChatChromeConversation,
  ChatCitation,
  ChatProviderModelOption,
} from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import { beginVendorSendSlot } from '../../bot-bridge/provider-send'
import {
  createMetricsTracker,
  createSseParser,
  type NativeSendCallbacks,
  type NativeSendResult,
} from './types'

export const KIMI_ORIGIN = 'https://www.kimi.com'
export const KIMI_AUTH_CACHE_TTL_MS = 20_000
export const KIMI_AUTH_REQUIRED_MSG = 'Kimi sign-in required. Sign in inside the app first.'

export const KIMI_INPUT_SELECTORS = [
  'div.chat-input-editor[role="textbox"][contenteditable="true"]',
  'div.chat-input-editor[contenteditable="true"]',
  'div[role="textbox"][contenteditable="true"]',
  'textarea',
]

export const KIMI_SEND_SELECTORS = [
  'div.send-button-container:not(.disabled) .send-button',
  'div.send-button-container:not(.disabled) button:not([disabled])',
  'div.send-button-container:not(.disabled)',
  'button[class*="send"]:not([disabled])',
  'button[aria-label*="发送"]:not([disabled])',
]

export const KIMI_STOP_SELECTORS = [
  'div.stop-message-btn',
  'button[aria-label*="停止生成"]',
  'button[aria-label*="停止"]',
  '[class*="stop-btn"]',
  '[class*="stopBtn"]',
]

export const KIMI_STREAMING_SELECTORS = [
  '[class*="segment-generating"]',
  '[class*="message-generating"]',
  '[class*="streaming"]',
  '[data-streaming="true"]',
]

export const KIMI_RESPONSE_SELECTORS = [
  '.segment-content-box .markdown',
  '[class*="markdown-container"]',
  '.markdown',
]

export const KIMI_USER_SELECTORS = ['[class*="segment-user"]', '[class*="user-content"]', '[data-role="user"]']

export const KIMI_UPLOAD_TRIGGERS = ['button[aria-label*="上传"]', 'button[class*="attach"]', 'label[class*="upload"]']

export const KIMI_DEFAULT_MODELS: ChatProviderModelOption[] = [
  { id: 'k2', name: 'Kimi K2', description: 'Flagship general & coding model', selected: true },
  { id: 'k1.5', name: 'K1.5 Thinking', description: 'Deep step-by-step reasoning', selected: false },
]

export const KIMI_TOOLS = [
  { id: 'think', name: 'Deep Think', icon: 'brain' },
  { id: 'web_search', name: 'Web Search', icon: 'globe' },
  { id: 'deep_research', name: 'Deep Research', icon: 'doc.text.magnifyingglass', inMenu: true },
] as const

export const KIMI_TOOL_LABELS: Record<string, readonly string[]> = {
  think: ['长思考', '深度思考', 'K1.5', 'Thinking'],
  web_search: ['联网搜索', '搜索', 'Search'],
  deep_research: ['深度研究', '深入研究', '研究', 'Deep Research'],
}

export function extractKimiChatId(url?: string | null): string | undefined {
  if (!url) return undefined
  const m = url.match(/\/chat\/([a-zA-Z0-9_-]{8,64})/)
  return m?.[1]
}

export function buildKimiUrl(chatId?: string): string {
  return chatId ? `${KIMI_ORIGIN}/chat/${encodeURIComponent(chatId)}` : `${KIMI_ORIGIN}/`
}

export function parseKimiChatListResponse(bodyText: string): ChatChromeConversation[] | null {
  const parsed = JSON.parse(bodyText || '{}') as { items?: Array<Record<string, any>> }
  if (!Array.isArray(parsed?.items)) return null
  return parsed.items
    .map((item) => {
      const id = String(item.id || '').trim()
      const title = String(item.name || item.title || 'Kimi Chat').trim()
      if (!id) return null
      return {
        id,
        title,
        url: buildKimiUrl(id),
        active: false,
        updatedAt: typeof item.updated_at === 'string' ? item.updated_at : undefined,
      }
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
}

export type KimiStreamState = {
  text: string
  thinking: string
  chatId?: string
  citations: Map<string, ChatCitation>
  imageUrls: Set<string>
  done: boolean
}

/**
 * Parse Kimi SSE (`event: cmpl` / `k1` / `search_plus` / `all_done`) or Connect/gRPC-Web JSON frames
 * (`/apiv2/kimi.gateway.chat.v1.ChatService/Chat` & `/api/chat/{id}/completion/stream`).
 */
export function parseKimiStreamPayload(
  rawData: string,
  state: KimiStreamState,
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
    const jsonStart = trimmed.indexOf('{')
    if (jsonStart > 0) {
      try {
        payload = JSON.parse(trimmed.slice(jsonStart))
      } catch {
        return { textDelta: '', thinkingDelta: '' }
      }
    } else {
      return { textDelta: '', thinkingDelta: '' }
    }
  }

  const cid = payload.chat?.id || payload.chat_id || payload.chatId
  if (typeof cid === 'string' && cid.length >= 8) state.chatId = cid

  const ev = String(payload.event || '').toLowerCase()
  if (ev === 'all_done' || ev === 'done' || payload.done === true || payload.event === 'error') {
    state.done = true
  }

  let textDelta = ''
  let thinkingDelta = ''

  if (ev === 'cmpl' && typeof payload.text === 'string' && payload.text) {
    state.text += payload.text
    textDelta += payload.text
  } else if ((ev === 'k1' || ev === 'think') && typeof payload.text === 'string' && payload.text) {
    state.thinking += payload.text
    thinkingDelta += payload.text
  } else if (ev === 'search_plus' && payload.msg && typeof payload.msg === 'object') {
    const url = String(payload.msg.url || '').trim()
    if (/^https?:\/\//i.test(url) && !state.citations.has(url)) {
      let domain: string | undefined
      try {
        domain = new URL(url).hostname
      } catch {
        // ignore
      }
      state.citations.set(url, {
        title: String(payload.msg.title || payload.msg.site_name || domain || url).trim(),
        url,
        domain,
      })
    }
  }

  const block = payload.block
  if (block && typeof block === 'object') {
    if (typeof block.text?.content === 'string' && block.text.content) {
      const piece = block.text.content
      if (payload.op === 'set' && piece.length >= state.text.length) {
        const d = piece.startsWith(state.text) ? piece.slice(state.text.length) : piece
        state.text = piece
        textDelta += d
      } else {
        state.text += piece
        textDelta += piece
      }
    }
    if (typeof block.think?.content === 'string' && block.think.content) {
      const piece = block.think.content
      state.thinking += piece
      thinkingDelta += piece
    }
    if (Array.isArray(block.webSearch?.items)) {
      for (const item of block.webSearch.items) {
        const url = String(item?.url || '').trim()
        if (!/^https?:\/\//i.test(url) || state.citations.has(url)) continue
        let domain: string | undefined
        try {
          domain = new URL(url).hostname
        } catch {
          // ignore
        }
        state.citations.set(url, {
          title: String(item?.title || domain || url).trim(),
          url,
          snippet: typeof item?.snippet === 'string' ? item.snippet : undefined,
          domain,
        })
      }
    }
  }

  return { textDelta, thinkingDelta }
}

export async function tryKimiDirectHttpStream(opts: {
  host: NativeWebHost
  bearer: string
  prompt: string
  requestedTools: readonly string[]
  streamState: KimiStreamState
  emitParsed: (data: string) => void
  callbacks: NativeSendCallbacks
  tracker: ReturnType<typeof createMetricsTracker>
  signal: AbortSignal
  onAuthInvalid: () => void
}): Promise<NativeSendResult | null> {
  const { host, bearer, prompt, requestedTools, streamState, emitParsed, callbacks, tracker, signal, onAuthInvalid } = opts
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${bearer}`,
    Origin: KIMI_ORIGIN,
    Referer: `${KIMI_ORIGIN}/`,
  }
  let directChatId = streamState.chatId
  if (!directChatId) {
    callbacks.onStatus('Preparing…')
    const createRes = await host.fetchInSession('kimi', `${KIMI_ORIGIN}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'New Chat', is_example: false, kimiplus_id: 'kimi' }),
      timeoutMs: 8000,
    })
    if (createRes.status === 401 || createRes.status === 403) {
      onAuthInvalid()
      throw Object.assign(new Error(KIMI_AUTH_REQUIRED_MSG), { code: 'NATIVE_AUTH_REQUIRED', status: 401 })
    }
    if (createRes.ok) {
      const parsed = JSON.parse(createRes.bodyText || '{}') as { id?: string }
      if (parsed?.id) {
        directChatId = parsed.id
        streamState.chatId = parsed.id
        callbacks.onConversationUrl?.(buildKimiUrl(parsed.id), parsed.id)
      }
    }
  }
  if (!directChatId) return null

  callbacks.onStatus('Sending message…')
  const directParser = createSseParser((data) => emitParsed(data))
  const slot = await beginVendorSendSlot('kimi', signal)
  let meta: Awaited<ReturnType<NativeWebHost['streamFetchInSession']>>
  try {
    meta = await host.streamFetchInSession(
      'kimi',
      `${KIMI_ORIGIN}/api/chat/${encodeURIComponent(directChatId)}/completion/stream`,
      {
        method: 'POST',
        headers: { ...headers, Accept: 'text/event-stream' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: prompt }],
          refs: [],
          use_search: requestedTools.includes('web_search'),
          model: requestedTools.includes('think') ? 'k1.5' : 'kimi',
          kimiplus_id: 'kimi',
        }),
        timeoutMs: 180_000,
        onResponseHeaders: () => slot.release(),
      },
      (chunk) => {
        slot.release()
        directParser.push(chunk)
      },
      signal,
    )
  } finally {
    slot.release()
  }
  directParser.end()
  tracker.setStatus(meta.status)
  if (signal.aborted) {
    throw new Error('Stopped by user')
  }
  if (meta.status === 401 || meta.status === 403) {
    onAuthInvalid()
    throw Object.assign(new Error(KIMI_AUTH_REQUIRED_MSG), { code: 'NATIVE_AUTH_REQUIRED', status: 401 })
  }
  if (meta.ok && streamState.text.trim()) {
    const citations = streamState.citations.size > 0 ? [...streamState.citations.values()] : undefined
    const metrics = tracker.finish()
    return {
      fullText: streamState.text.trim(),
      currentUrl: buildKimiUrl(directChatId),
      remoteConversationId: directChatId,
      ...(streamState.thinking ? { thinkingText: streamState.thinking } : {}),
      ...(citations ? { citations } : {}),
      protocolMetrics: metrics,
    }
  }
  return null
}
