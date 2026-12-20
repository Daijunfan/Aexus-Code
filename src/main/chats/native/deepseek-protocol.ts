import type {
  ChatCitation,
  ChatProviderModelOption,
  ChatToolState,
} from '../../../shared/chats'
import {
  extractDomain,
  type NativeConversationMessage,
} from './types'
import { buildStaticToolList } from './webview-helper'

export const DEEPSEEK_ORIGIN = 'https://chat.deepseek.com'
export const DEEPSEEK_API = `${DEEPSEEK_ORIGIN}/api/v0`
export const DEEPSEEK_AUTH_REQUIRED_MSG = 'DeepSeek sign-in required. Sign in inside the app first.'

export const DEEPSEEK_INPUT_SELECTORS = [
  'textarea[placeholder*="DeepSeek"]',
  'textarea[placeholder*="Message"]',
  'textarea#chat-input',
  'textarea',
] as const

export const DEEPSEEK_SEND_SELECTORS = [
  'div[role="button"].ds-button--primary.ds-button--circle:not(.ds-button--disabled)',
  'div[role="button"][aria-disabled="false"].ds-button--primary',
  'div[role="button"][class*="send"]:not([aria-disabled="true"])',
  'button[type="submit"]:not([disabled])',
] as const

export const DEEPSEEK_STOP_SELECTORS = [
  'div[role="button"][aria-label*="Stop" i]',
  'div[role="button"][aria-label*="Cancel" i]',
  'div[role="button"][aria-label*="停止生成"]',
  'div[role="button"][aria-label*="停止"]',
  'button[aria-label*="Stop" i]',
  'button[aria-label*="停止"]',
  'div[role="button"].ds-button--stop',
] as const

export const DEEPSEEK_STREAMING_SELECTORS = [
  '.ds-markdown--generating',
  '.ds-message--generating',
  '[data-streaming="true"]',
  '[data-is-streaming="true"]',
  '.ds-thinking-content[data-streaming="true"]',
  '.ds-loading',
] as const

export const DEEPSEEK_RESPONSE_SELECTORS = [
  '.ds-markdown.ds-assistant-message-main-content',
  '.ds-markdown',
  '[data-role="assistant"] .ds-markdown',
] as const

export const DEEPSEEK_USER_SELECTORS = [
  '[class*="user-message"]',
  '[data-role="user"]',
  '.fbb737a4',
] as const

export const DEEPSEEK_UPLOAD_TRIGGERS = [
  'div[role="button"][aria-label*="上传"]',
  'div[role="button"][aria-label*="Attach" i]',
  'button[aria-label*="上传"]',
] as const

export const DEFAULT_DEEPSEEK_MODELS: ChatProviderModelOption[] = [
  { id: 'deepseek-chat', name: 'DeepSeek V3', description: 'Default chat model', selected: true },
  { id: 'deepseek-reasoner', name: 'DeepSeek R1', description: 'Step-by-step deep reasoning', selected: false },
]

export const DEFAULT_DEEPSEEK_TOOLS: ChatToolState[] = buildStaticToolList([
  { id: 'think', name: 'DeepThink (R1)', icon: 'brain', inMenu: true },
  { id: 'web_search', name: 'Web Search', icon: 'globe', inMenu: true },
])

export function extractDeepSeekSessionId(url?: string | null): string | undefined {
  if (!url) return undefined
  const match = /\/a\/chat\/s\/([a-zA-Z0-9_-]{8,})/.exec(url) || /\/chat\/([a-zA-Z0-9_-]{8,})/.exec(url)
  return match?.[1]
}

export function buildDeepSeekUrl(sessionId?: string): string {
  return sessionId ? `${DEEPSEEK_ORIGIN}/a/chat/s/${sessionId}` : `${DEEPSEEK_ORIGIN}/`
}

export function deepSeekApiHeaders(token: string | null, extra: Record<string, string> = {}): Record<string, string> {
  return {
    accept: 'application/json',
    origin: DEEPSEEK_ORIGIN,
    referer: `${DEEPSEEK_ORIGIN}/`,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  }
}

export function parseDeepSeekUserToken(raw: string | null | undefined): string | null {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { value?: unknown; token?: unknown }
      const val =
        typeof parsed?.value === 'string'
          ? parsed.value.trim()
          : typeof parsed?.token === 'string'
            ? parsed.token.trim()
            : ''
      return val || null
    } catch {
      return null
    }
  }
  return trimmed.replace(/^"+|"+$/g, '') || null
}

/**
 * Stateful parser for DeepSeek `/api/v0/chat/completion` SSE frames.
 * Supports both DeepSeek's JSON-patch v2 format (`{ p, o, v }` + `fragments`)
 * and classic OpenAI-compatible `choices[0].delta.{content, reasoning_content}` format.
 */
export function createDeepSeekSseStateParser(handlers: {
  onAnswerDelta: (delta: string) => void
  onThinkingDelta: (delta: string) => void
  onCitations: (citations: ChatCitation[]) => void
  onSessionId?: (sessionId: string) => void
  onMessageId?: (messageId: string) => void
}) {
  let activePath = ''
  let activeFragmentType: 'RESPONSE' | 'THINK' | 'SEARCH' | '' = ''
  const fragmentTypes = new Map<number, string>()

  const absorbSearchResults = (list: unknown) => {
    if (!Array.isArray(list)) return
    const cites: ChatCitation[] = []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const url = String((item as any).url || (item as any).link || '').trim()
      if (!url || !/^https?:\/\//i.test(url)) continue
      cites.push({
        title: String((item as any).title || extractDomain(url) || url).slice(0, 160),
        url,
        domain: extractDomain(url),
        ...((item as any).snippet ? { snippet: String((item as any).snippet).slice(0, 220) } : {}),
      })
    }
    if (cites.length) handlers.onCitations(cites)
  }

  const applyPatch = (p: string | undefined, _o: string | undefined, v: unknown) => {
    const path = p !== undefined ? p : activePath
    if (p !== undefined) activePath = p

    if (path === 'response/fragments' && Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const frag = v[i]
        if (!frag || typeof frag !== 'object') continue
        const fType = String((frag as any).type || '').toUpperCase()
        const idx = typeof (frag as any).id === 'number' ? (frag as any).id : fragmentTypes.size
        if (fType) {
          fragmentTypes.set(idx, fType)
          if (fType === 'THINK' || fType === 'RESPONSE' || fType === 'SEARCH') {
            activeFragmentType = fType
          }
        }
        if (typeof (frag as any).content === 'string' && (frag as any).content) {
          if (fType === 'THINK') handlers.onThinkingDelta((frag as any).content)
          else if (fType === 'RESPONSE' || !fType) handlers.onAnswerDelta((frag as any).content)
        }
        if (Array.isArray((frag as any).results)) absorbSearchResults((frag as any).results)
      }
      return
    }

    const fragMatch = /^response\/fragments\/(\d+)\/(content|results|type)$/.exec(path)
    if (fragMatch) {
      const idx = Number(fragMatch[1])
      const field = fragMatch[2]
      if (field === 'type' && typeof v === 'string') {
        const upper = v.toUpperCase()
        fragmentTypes.set(idx, upper)
        if (upper === 'THINK' || upper === 'RESPONSE' || upper === 'SEARCH') activeFragmentType = upper
        return
      }
      if (field === 'results') {
        absorbSearchResults(v)
        return
      }
      if (field === 'content' && typeof v === 'string' && v) {
        const fType = fragmentTypes.get(idx) || activeFragmentType || 'RESPONSE'
        if (fType === 'THINK') handlers.onThinkingDelta(v)
        else handlers.onAnswerDelta(v)
        return
      }
    }

    if (path.includes('thinking_content') || path.includes('reasoning_content')) {
      if (typeof v === 'string' && v) handlers.onThinkingDelta(v)
      return
    }
    if (path === 'response/content' || path === 'content') {
      if (typeof v === 'string' && v) handlers.onAnswerDelta(v)
      return
    }
    if (path.includes('search_results') || path.includes('results')) {
      absorbSearchResults(v)
      return
    }
    if (typeof v === 'string' && v) {
      if (path.includes('think') || (!path && activeFragmentType === 'THINK')) {
        handlers.onThinkingDelta(v)
      } else if (path.includes('content') || path.includes('fragments') || activeFragmentType === 'RESPONSE') {
        handlers.onAnswerDelta(v)
      }
    }
  }

  return {
    pushPayload(raw: string): void {
      if (!raw || raw === '[DONE]') return
      let obj: Record<string, any>
      try {
        obj = JSON.parse(raw)
      } catch {
        return
      }
      if (!obj || typeof obj !== 'object') return

      if (typeof obj.chat_session_id === 'string' && obj.chat_session_id) {
        handlers.onSessionId?.(obj.chat_session_id)
      }
      if (typeof obj.response_message_id === 'number' || typeof obj.response_message_id === 'string') {
        handlers.onMessageId?.(String(obj.response_message_id))
      }

      if (obj.v && typeof obj.v === 'object' && !Array.isArray(obj.v) && (obj.v as any).response) {
        const resp = (obj.v as any).response
        if (resp.message_id !== undefined) handlers.onMessageId?.(String(resp.message_id))
        if (Array.isArray(resp.fragments)) applyPatch('response/fragments', 'SET', resp.fragments)
        if (typeof resp.thinking_content === 'string' && resp.thinking_content) {
          handlers.onThinkingDelta(resp.thinking_content)
        }
        if (typeof resp.content === 'string' && resp.content) {
          handlers.onAnswerDelta(resp.content)
        }
        return
      }

      if (obj.o === 'BATCH' && Array.isArray(obj.v)) {
        for (const item of obj.v) {
          if (item && typeof item === 'object') {
            applyPatch(typeof item.p === 'string' ? item.p : undefined, typeof item.o === 'string' ? item.o : undefined, item.v)
          }
        }
        return
      }
      if ('v' in obj && !('choices' in obj)) {
        if (Array.isArray(obj.v) && obj.p === undefined) {
          for (const item of obj.v) {
            if (item && typeof item === 'object') {
              applyPatch(typeof item.p === 'string' ? item.p : undefined, typeof item.o === 'string' ? item.o : undefined, item.v)
            }
          }
          return
        }
        applyPatch(typeof obj.p === 'string' ? obj.p : undefined, typeof obj.o === 'string' ? obj.o : undefined, obj.v)
        return
      }

      const delta = obj?.choices?.[0]?.delta
      if (delta && typeof delta === 'object') {
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          handlers.onThinkingDelta(delta.reasoning_content)
        }
        if (typeof delta.content === 'string' && delta.content) {
          handlers.onAnswerDelta(delta.content)
        }
      }
      if (Array.isArray(obj.search_results)) absorbSearchResults(obj.search_results)
    },
  }
}

export function parseDeepSeekHistoryMessages(rawMsgs: unknown[]): NativeConversationMessage[] {
  const messages: NativeConversationMessage[] = []
  for (const m of rawMsgs as Array<Record<string, any>>) {
    const roleRaw = String(m?.role || '').toUpperCase()
    const role: 'user' | 'assistant' = roleRaw === 'USER' ? 'user' : 'assistant'
    let text = typeof m?.content === 'string' ? m.content.trim() : ''
    let thinkingText =
      typeof m?.reasoning_content === 'string' && m.reasoning_content.trim()
        ? m.reasoning_content.trim()
        : typeof m?.thinking_content === 'string' && m.thinking_content.trim()
          ? m.thinking_content.trim()
          : ''
    const citations: ChatCitation[] = []

    if (Array.isArray(m?.fragments)) {
      const respParts: string[] = []
      const thinkParts: string[] = []
      for (const frag of m.fragments) {
        const fType = String(frag?.type || '').toUpperCase()
        if (fType === 'THINK' && typeof frag?.content === 'string') thinkParts.push(frag.content)
        else if (fType === 'SEARCH' && Array.isArray(frag?.results)) {
          for (const item of frag.results) {
            const u = String(item?.url || '').trim()
            if (u && /^https?:\/\//i.test(u)) {
              citations.push({
                title: String(item?.title || extractDomain(u) || u).slice(0, 160),
                url: u,
                domain: extractDomain(u),
                ...(item?.snippet ? { snippet: String(item.snippet).slice(0, 220) } : {}),
              })
            }
          }
        } else if (typeof frag?.content === 'string' && frag.content) {
          respParts.push(frag.content)
        }
      }
      if (!text && respParts.length) text = respParts.join('\n\n').trim()
      if (!thinkingText && thinkParts.length) thinkingText = thinkParts.join('\n\n').trim()
    }

    if (Array.isArray(m?.search_results)) {
      for (const item of m.search_results) {
        const u = String(item?.url || '').trim()
        if (u && /^https?:\/\//i.test(u)) {
          citations.push({
            title: String(item?.title || extractDomain(u) || u).slice(0, 160),
            url: u,
            domain: extractDomain(u),
            ...(item?.snippet ? { snippet: String(item.snippet).slice(0, 220) } : {}),
          })
        }
      }
    }

    if (!text) continue
    messages.push({
      role,
      text,
      ...(typeof m?.inserted_at === 'number' ? { created: Math.floor(m.inserted_at) } : {}),
      ...(thinkingText ? { thinkingText } : {}),
      ...(citations.length ? { citations } : {}),
    })
  }
  return messages
}
