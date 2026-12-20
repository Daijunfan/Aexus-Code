import type {
  ChatProviderModelOption,
  ChatToolState,
} from '../../../shared/chats'
import { DOM_IS_VISIBLE_SNIPPET } from './dom-snippets'

export const GEMINI_ORIGIN = 'https://gemini.google.com'
export const GEMINI_APP_URL = `${GEMINI_ORIGIN}/app`
export const GEMINI_STREAM_ENDPOINT = '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate'

export const GEMINI_INPUT_SELECTORS = [
  'div.ql-editor[role="textbox"][contenteditable="true"]',
  'rich-textarea .ql-editor[contenteditable="true"]',
  'div[contenteditable="true"][role="textbox"]',
] as const

export const GEMINI_TURN_SELECTORS = ['model-response'] as const

export const GEMINI_SEND_BUTTON_SELECTORS = [
  ':is(button, [role="button"])[aria-label="发送"]',
  ':is(button, [role="button"])[aria-label="发送消息"]',
  ':is(button, [role="button"])[aria-label="提交"]',
  ':is(button, [role="button"])[aria-label="开始任务"]',
  ':is(button, [role="button"])[aria-label="开始执行"]',
  ':is(button, [role="button"])[aria-label="Send" i]',
  ':is(button, [role="button"])[aria-label="Send message" i]',
  ':is(button, [role="button"])[aria-label="Send prompt" i]',
  ':is(button, [role="button"])[aria-label="Submit" i]',
  ':is(button, [role="button"])[aria-label="Start task" i]',
  ':is(button, [role="button"])[aria-label*="Send" i]:not([aria-label*="Stop" i])',
  ':is(button, [role="button"])[aria-label*="发送"]:not([aria-label*="停止"])',
  ':is(button, [role="button"])[aria-label*="开始"]:not([aria-label*="停止"]):not([aria-label*="新对话"]):not([aria-label*="临时"])',
  'button.send-button:not([disabled]):not(.stop)',
  'button.submit:not([disabled])',
  'button[data-test-id="send-button"]:not([disabled])',
  '.send-button-container button:not([disabled]):not(.stop-button)',
  'button:has(mat-icon[fonticon="send"]):not([disabled])',
  'button:has(mat-icon[data-mat-icon-name="send"]):not([disabled])',
  'button:has(mat-icon[fonticon="arrow_upward"]):not([disabled])',
  'button:has(mat-icon[data-mat-icon-name="arrow_upward"]):not([disabled])',
  'button:has(mat-icon[fonticon="play_arrow"]):not([disabled])',
] as const

export const GEMINI_STOP_SELECTORS_LIST = [
  'button[aria-label="Stop response" i]',
  'button[aria-label="Stop generating" i]',
  'button[aria-label="停止生成"]',
  'button[aria-label="停止回答"]',
  'button[aria-label="停止回复"]',
  '.send-button-container button[aria-label="Stop" i]',
  '.send-button-container button[aria-label="停止"]',
  '.send-button-container button.stop-button',
] as const

export const GEMINI_STOP_BUTTON_SELECTORS = GEMINI_STOP_SELECTORS_LIST.join(', ')

export const GEMINI_SLOT_MAX_HOLD_MS = 18000

export const GEMINI_AUTH_REQUIRED_MSG = 'Gemini sign-in required. Sign in inside the app first.'

export const DEFAULT_GEMINI_MODELS: ChatProviderModelOption[] = [
  { id: 'fast', name: 'Fast', description: 'Answers quickly', selected: true },
  { id: 'thinking', name: 'Thinking', description: 'Solves complex problems', selected: false },
  { id: 'pro', name: 'Pro', description: 'Advanced math and code', selected: false },
]

export const DEFAULT_GEMINI_TOOLS: ChatToolState[] = [
  { id: 'task', name: 'Task Mode', icon: 'checklist', active: false, inMenu: true },
  { id: 'deep_research', name: 'Deep Research', icon: 'doc.text.magnifyingglass', active: false, inMenu: true },
  { id: 'canvas', name: 'Canvas', icon: 'rectangle.and.pencil.and.ellipsis', active: false, inMenu: true },
  { id: 'image', name: 'Create Image', icon: 'photo', active: false, inMenu: true },
  { id: 'temp_chat', name: 'Temporary Chat', icon: 'eye.slash', active: false },
]

export function extractGeminiConversationId(url?: string | null): string | undefined {
  if (!url) return undefined
  const match = /\/app\/([a-zA-Z0-9_-]{8,})/.exec(url)
  return match?.[1]
}

export function buildGeminiUrl(conversationId?: string): string {
  return conversationId ? `${GEMINI_APP_URL}/${conversationId}` : GEMINI_APP_URL
}

const GEMINI_RPC_IMAGE_URL_RE =
  /^https:\/\/(?:lh\d*\.googleusercontent\.com\/(?:gg|rd-gg|gg-dl|rd-gg-dl|proxy|image|fife)|generativelanguage\.googleapis\.com\/)/i

export function isGeminiGeneratedImageUrl(url: string): boolean {
  if (!GEMINI_RPC_IMAGE_URL_RE.test(url)) return false
  if (/googleusercontent\.com\/a[-/]/i.test(url)) return false
  if (/[=?&]s(?:16|24|32|48|64)(?:[&=-]|$)/i.test(url)) return false
  return true
}

export function extractGeminiCandidateImageUrls(candidate: unknown[]): string[] {
  const urls: string[] = []
  const seen = new Set<string>()
  let visited = 0
  const walk = (node: unknown, depth: number) => {
    if (depth > 8 || visited > 450 || node == null) return
    visited += 1
    if (typeof node === 'string') {
      const trimmed = node.trim()
      if (trimmed.length >= 24 && trimmed.length <= 2048 && isGeminiGeneratedImageUrl(trimmed) && !seen.has(trimmed)) {
        seen.add(trimmed)
        urls.push(trimmed)
      }
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (visited > 450) break
        walk(item, depth + 1)
      }
    }
  }
  for (let i = 0; i < candidate.length; i++) {
    // Skip plain text parts [1] and thinking trace [37]; scan media/attachment slots (e.g. [12])
    if (i === 1 || i === 37) continue
    walk(candidate[i], 0)
  }
  return urls
}

/**
 * Incremental parser for Google Gemini `StreamGenerate` `)]}'` length-prefixed framing.
 * Extracts candidate Markdown text, thinking traces, and generated image URLs directly from raw RPC chunks.
 */
export function createGeminiStreamGenerateParser(
  onUpdate: (update: { text?: string; thinking?: string; imageUrls?: string[] }) => void,
) {
  let buffer = ''
  let strippedPrefix = false

  const extractFromWrbFrame = (frame: unknown) => {
    if (!Array.isArray(frame)) return
    for (const entry of frame) {
      if (!Array.isArray(entry) || entry[0] !== 'wrb.fr' || typeof entry[2] !== 'string') continue
      let inner: any
      try {
        inner = JSON.parse(entry[2])
      } catch {
        continue
      }
      if (!Array.isArray(inner)) continue
      const candidates = inner[4]
      if (!Array.isArray(candidates) || !Array.isArray(candidates[0])) continue
      const firstCandidate = candidates[0]
      const textParts = Array.isArray(firstCandidate[1]) ? firstCandidate[1] : []
      const text = textParts.filter((p: unknown) => typeof p === 'string').join('\n').trim()
      // Thinking trace typically resides in candidate[37]?.[0]?.[0]
      const thinking =
        typeof firstCandidate?.[37]?.[0]?.[0] === 'string' ? firstCandidate[37][0][0].trim() : undefined
      const imageUrls = extractGeminiCandidateImageUrls(firstCandidate)
      if (text || thinking || imageUrls.length > 0) {
        onUpdate({
          ...(text ? { text } : {}),
          ...(thinking ? { thinking } : {}),
          ...(imageUrls.length > 0 ? { imageUrls } : {}),
        })
      }
    }
  }

  const drain = () => {
    if (!strippedPrefix) {
      if (buffer.startsWith(")]}'\n")) {
        buffer = buffer.slice(5)
        strippedPrefix = true
      } else if (buffer.startsWith(")]}'\r\n")) {
        buffer = buffer.slice(6)
        strippedPrefix = true
      }
    }
    for (;;) {
      buffer = buffer.replace(/^\s+/, '')
      if (!buffer) break
      const nl = buffer.indexOf('\n')
      if (nl === -1) break
      const firstLine = buffer.slice(0, nl).trim()
      if (/^\d+$/.test(firstLine)) {
        const expectedLen = Number(firstLine)
        const rest = buffer.slice(nl + 1)
        const restBytes = Buffer.from(rest, 'utf8')
        let consumed = false
        if (restBytes.byteLength >= expectedLen) {
          const byBytes = restBytes.subarray(0, expectedLen).toString('utf8')
          try {
            extractFromWrbFrame(JSON.parse(byBytes))
            buffer = restBytes.subarray(expectedLen).toString('utf8')
            consumed = true
          } catch {
            // Try UTF-16 character length next.
          }
        }
        if (!consumed && rest.length >= expectedLen) {
          const byChars = rest.slice(0, expectedLen)
          try {
            extractFromWrbFrame(JSON.parse(byChars))
            buffer = rest.slice(expectedLen)
            consumed = true
          } catch {
            // Try newline-terminated JSON array line next.
          }
        }
        if (!consumed) {
          const nextNl = rest.indexOf('\n')
          if (nextNl !== -1) {
            const candidateLine = rest.slice(0, nextNl).trim()
            if (candidateLine.startsWith('[')) {
              try {
                extractFromWrbFrame(JSON.parse(candidateLine))
                buffer = rest.slice(nextNl + 1)
                consumed = true
              } catch {
                // Incomplete JSON line — wait for more chunks.
              }
            }
          }
        }
        if (!consumed) break
        continue
      }
      if (firstLine.startsWith('[')) {
        buffer = buffer.slice(nl + 1)
        try {
          extractFromWrbFrame(JSON.parse(firstLine))
        } catch {
          // Ignore partial line.
        }
        continue
      }
      buffer = buffer.slice(nl + 1)
    }
  }

  return {
    push(chunk: string): void {
      buffer += chunk
      drain()
    },
    end(): void {
      drain()
    },
  }
}

export const GEMINI_SIGNED_OUT_JS = `(() => {
  if (document.querySelector('[data-test-id="sign-out-banner"], [data-test-id="mode-picker-sign-in-button"]')) return true;
  const hasGoogleAccount = Boolean(document.querySelector('a[aria-label*="Google Account"], a[aria-label*="Google 账号"], a[aria-label*="Google 账户"], img[alt*="Google Account"], a[href*="SignOutOptions"]'));
  if (hasGoogleAccount) return false;
  const isVis = ${DOM_IS_VISIBLE_SNIPPET};
  if ([...document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"], a[href*="accounts.google.com/signin"], a[href*="accounts.google.com/InteractiveLogin"]')].some(isVis)) return true;
  if ([...document.querySelectorAll('header a, header button, nav a, nav button, [role="navigation"] a, [role="navigation"] button, side-navigation-v2 a, side-navigation-v2 button')].some((el) => isVis(el) && /^(?:sign\\s*in|log\\s*in|登录|登入)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()))) return true;
  return /Sign in to save activity|登录即可保存活动记录/i.test((document.body?.innerText || '').slice(0, 1200));
})()`
