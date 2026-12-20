import type {
  ChatCitation,
  ChatProviderModelOption,
} from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import { withProviderSend } from '../../bot-bridge/provider-send'
import {
  createMetricsTracker,
  createSseParser,
  type NativeConversationMessage,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import {
  appendStagedNativeImages,
  applySlashSelectionsToTools,
  applyToolsInNativeView,
  clickStopInNativeView,
  createWakeSignal,
  detectInteractiveButtonsInNativeView,
  selectModelInNativeView,
  snapshotNativeViewResponse,
  submitPromptInNativeView,
  uploadAttachmentsInNativeView,
  waitForNativeSelector,
} from './webview-helper'

export const CLAUDE_ORIGIN = 'https://claude.ai'
export const CLAUDE_AUTH_REQUIRED_MSG = 'Claude sign-in required. Sign in inside the app first.'

export const CLAUDE_DEFAULT_MODELS: ChatProviderModelOption[] = [
  {
    id: 'claude-opus-4-5-20251101',
    name: 'Claude Opus 4.5',
    description: 'Most capable model for deep reasoning & code',
    selected: true,
  },
  {
    id: 'claude-sonnet-4-5-20250929',
    name: 'Claude Sonnet 4.5',
    description: 'Balanced intelligence & speed',
    selected: false,
  },
  {
    id: 'claude-haiku-4-5-20251001',
    name: 'Claude Haiku 4.5',
    description: 'Fastest everyday model',
    selected: false,
  },
]

export const CLAUDE_TOOLS = [
  { id: 'think', name: 'Deep Think', icon: 'brain' },
  { id: 'web_search', name: 'Web Search', icon: 'globe' },
  { id: 'deep_research', name: 'Deep Research', icon: 'doc.text.magnifyingglass', inMenu: true },
  { id: 'canvas', name: 'Canvas', icon: 'rectangle.and.pencil.and.ellipsis', inMenu: true },
] as const

export const CLAUDE_TOOL_LABELS: Record<string, readonly string[]> = {
  think: ['Extended thinking', '深度思考'],
  web_search: ['Web search', '联网搜索'],
  deep_research: ['Research', 'Deep Research', '深度研究'],
  canvas: ['Artifacts', 'Canvas'],
}

export const CLAUDE_INPUT_SELECTORS = [
  'div.ProseMirror[contenteditable="true"]',
  'fieldset div[contenteditable="true"]',
]

export const CLAUDE_SEND_SELECTORS = [
  'button[aria-label="Send Message"]:not([disabled])',
  'button[aria-label="Send message"]:not([disabled])',
]

export const CLAUDE_STOP_SELECTORS = [
  'button[aria-label="Stop Response"]',
  'button[aria-label="Stop response"]',
  'button[data-testid="stop-button"]',
]

export const CLAUDE_STREAMING_SELECTORS = ['[data-is-streaming="true"]', '[data-streaming="true"]']

export const CLAUDE_RESPONSE_SELECTORS = [
  '.font-claude-response',
  '.font-claude-message',
  '[data-testid="chat-message-text"]',
]

export function isClaudeCloudflareChallenge(
  status: number,
  headers: Record<string, string>,
  bodyText: string,
): boolean {
  const mitigated = Object.entries(headers || {}).find(([k]) => k.toLowerCase() === 'cf-mitigated')?.[1]
  if (mitigated && /challenge/i.test(mitigated)) return true
  return status === 403 && /just a moment|cf-challenge|challenge-platform|turnstile/i.test(bodyText || '')
}

export function extractClaudeConversationId(url?: string | null): string | undefined {
  if (!url) return undefined
  const m = url.match(/\/chat\/([a-f0-9-]{8,64})/i)
  return m?.[1]
}

export function buildClaudeUrl(conversationId?: string): string {
  return conversationId ? `${CLAUDE_ORIGIN}/chat/${encodeURIComponent(conversationId)}` : `${CLAUDE_ORIGIN}/new`
}

export function claudeHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    Accept: 'application/json, text/event-stream',
    Origin: CLAUDE_ORIGIN,
    Referer: `${CLAUDE_ORIGIN}/`,
    ...extra,
  }
}

export function resolveClaudeModelSlug(requested?: string): string {
  const q = (requested || '').trim().toLowerCase()
  if (!q) return CLAUDE_DEFAULT_MODELS[0].id
  const match = CLAUDE_DEFAULT_MODELS.find(
    (m) => m.id.toLowerCase() === q || m.name.toLowerCase() === q || m.name.toLowerCase().includes(q),
  )
  if (match) return match.id
  if (/haiku/i.test(q)) return 'claude-haiku-4-5-20251001'
  if (/sonnet/i.test(q)) return 'claude-sonnet-4-5-20250929'
  return 'claude-opus-4-5-20251101'
}

export function parseClaudeConversationMessages(
  rawMessages: Array<{
    uuid?: string
    sender?: string
    text?: string
    content?: Array<{ type?: string; text?: string; thinking?: string }>
    created_at?: string
  }>,
): NativeConversationMessage[] {
  return rawMessages.map((m) => {
    const textParts = Array.isArray(m.content)
      ? m.content.filter((b) => b.type === 'text' && b.text).map((b) => b.text!)
      : []
    const thinkParts = Array.isArray(m.content)
      ? m.content.filter((b) => b.type === 'thinking' && b.thinking).map((b) => b.thinking!)
      : []
    return {
      role: m.sender === 'human' ? 'user' : 'assistant',
      text: textParts.join('\n') || m.text || '',
      created: m.created_at ? Date.parse(m.created_at) : undefined,
      ...(thinkParts.length > 0 ? { thinkingText: thinkParts.join('\n') } : {}),
    }
  })
}

/**
 * Parse a single Claude.ai `/completion` SSE JSON event (`content_block_delta`, `completion`, `message_stop`, etc.).
 */
export function parseClaudeSsePayload(
  rawData: string,
  state: {
    text: string
    thinking: string
    citations: Map<string, ChatCitation>
    done: boolean
  },
): { textDelta: string; thinkingDelta: string } {
  const trimmed = rawData.trim()
  if (!trimmed || trimmed === '[DONE]') {
    if (trimmed === '[DONE]') state.done = true
    return { textDelta: '', thinkingDelta: '' }
  }
  let ev: Record<string, any>
  try {
    ev = JSON.parse(trimmed)
  } catch {
    return { textDelta: '', thinkingDelta: '' }
  }

  let textDelta = ''
  let thinkingDelta = ''

  if (ev.type === 'message_stop' || ev.stop_reason) {
    state.done = true
  }

  if (typeof ev.completion === 'string' && ev.completion) {
    state.text += ev.completion
    textDelta += ev.completion
  }

  if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
    if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') {
      state.text += ev.delta.text
      textDelta += ev.delta.text
    } else if (ev.delta.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
      state.thinking += ev.delta.thinking
      thinkingDelta += ev.delta.thinking
    } else if (ev.delta.type === 'citation_delta' && ev.delta.citation?.url) {
      const url = String(ev.delta.citation.url).trim()
      if (/^https?:\/\//i.test(url) && !state.citations.has(url)) {
        state.citations.set(url, {
          title: String(ev.delta.citation.title || url).trim(),
          url,
        })
      }
    }
  }

  return { textDelta, thinkingDelta }
}

export async function sendClaudeViaWebViewFallback(opts: {
  host: NativeWebHost
  key: string
  req: NativeSendRequest
  callbacks: NativeSendCallbacks
  tracker: ReturnType<typeof createMetricsTracker>
  targetUrl: string
  conversationId?: string
}): Promise<NativeSendResult> {
  const { host, key, req, callbacks, tracker, targetUrl, conversationId } = opts
  await host.ensureView(key, 'claude', targetUrl)
  const ready = await waitForNativeSelector(host, key, CLAUDE_INPUT_SELECTORS, 15_000)
  if (!ready) throw new Error('Claude web view is not ready. Sign in or complete verification inside the app first.')
  const beforeSnap = await snapshotNativeViewResponse(host, key, {
    responseSelectors: CLAUDE_RESPONSE_SELECTORS,
    streamingSelectors: CLAUDE_STREAMING_SELECTORS,
    stopSelectors: CLAUDE_STOP_SELECTORS,
  })
  if (req.model) {
    const slug = resolveClaudeModelSlug(req.model)
    const matched = CLAUDE_DEFAULT_MODELS.find((m) => m.id === slug)
    const aliases: string[] = [req.model]
    if (matched) aliases.push(matched.name)
    if (/opus/i.test(`${req.model} ${slug}`)) aliases.push('Opus 4.5', 'Opus')
    else if (/sonnet/i.test(`${req.model} ${slug}`)) aliases.push('Sonnet 4.5', 'Sonnet')
    else if (/haiku/i.test(`${req.model} ${slug}`)) aliases.push('Haiku 4.5', 'Haiku')
    await selectModelInNativeView(host, key, req.model, {
      triggerSelectors: [
        'button[data-testid="model-selector-dropdown"]',
        'button[data-testid*="model" i]',
        'button[aria-label*="model" i]',
        'fieldset button[aria-haspopup="menu"]',
        'form button[aria-haspopup="menu"]',
      ],
      labelAliases: aliases,
    })
  }
  await applyToolsInNativeView(
    host,
    key,
    applySlashSelectionsToTools(req.tools, req.composerSelections),
    CLAUDE_TOOL_LABELS,
    {
      inputSelectors: CLAUDE_INPUT_SELECTORS,
      menuTriggerSelectors: [
        'button[data-testid="input-menu-plus"]',
        'button[data-testid*="plus" i]',
        'button[aria-label*="Open menu" i]',
        'button[aria-label*="Tools" i]',
        'fieldset button[aria-haspopup="menu"]',
      ],
    },
  )
  if (req.attachments.length > 0) {
    await uploadAttachmentsInNativeView(host, key, req.attachments, ['button[data-testid="file-upload-button"]'])
  }
  const streamState = { text: '', thinking: '', citations: new Map<string, ChatCitation>(), done: false }
  let lastWireChunkAt = 0
  const wake = createWakeSignal()
  const sseParser = createSseParser((data) => {
    const { textDelta } = parseClaudeSsePayload(data, streamState)
    if (textDelta) {
      lastWireChunkAt = Date.now()
      tracker.markChunk()
      callbacks.onChunk(textDelta, streamState.text, streamState.thinking ? { thinkingText: streamState.thinking } : undefined)
    }
    if (streamState.done) wake.wake()
  })
  const disposeTap = await host.installNetworkTap(key, { urlPatterns: ['/completion'], methods: ['POST'] }, (ev) => {
    if (ev.kind === 'chunk' && ev.chunk) {
      lastWireChunkAt = Date.now()
      sseParser.push(ev.chunk)
    }
    if (ev.kind === 'finished') {
      sseParser.end()
      wake.wake()
    }
  })
  try {
    const submit = await withProviderSend(
      'claude',
      () =>
        submitPromptInNativeView(host, key, req.prompt, {
          inputSelectors: CLAUDE_INPUT_SELECTORS,
          sendSelectors: CLAUDE_SEND_SELECTORS,
          submitMode: 'button_or_enter',
        }),
      req.signal,
    )
    if (!submit.ok) {
      throw new Error(submit.reason || 'Claude web view submission failed.')
    }
    const deadline = Date.now() + 180_000
    const noActivityDeadline = Date.now() + 35_000
    let lastDom = ''
    let stable = 0
    while (Date.now() < deadline) {
      if (req.signal.aborted) {
        await clickStopInNativeView(host, key, CLAUDE_STOP_SELECTORS).catch(() => {})
        throw new Error('Stopped by user')
      }
      if (streamState.done && streamState.text.trim()) break
      if (streamState.text.length > 0 && Date.now() - lastWireChunkAt < 2_500) {
        await wake.wait(350, req.signal)
        continue
      }
      const snap = await snapshotNativeViewResponse(host, key, {
        responseSelectors: CLAUDE_RESPONSE_SELECTORS,
        streamingSelectors: CLAUDE_STREAMING_SELECTORS,
        stopSelectors: CLAUDE_STOP_SELECTORS,
      })
      const isNew = snap.count > beforeSnap.count || (snap.text && snap.text !== beforeSnap.text)
      if (!streamState.text && isNew && snap.text !== lastDom) {
        const delta = snap.text.startsWith(lastDom) ? snap.text.slice(lastDom.length) : snap.text
        lastDom = snap.text
        callbacks.onChunk(delta, snap.text)
        stable = 0
      } else if (!snap.streaming && (streamState.text.trim() || lastDom.trim())) {
        stable += 1
        if (stable >= 3) break
      } else if (!snap.streaming && !streamState.text.trim() && !lastDom.trim() && Date.now() > noActivityDeadline) {
        break
      }
      await wake.wait(280, req.signal)
    }
    if (req.signal.aborted) {
      await clickStopInNativeView(host, key, CLAUDE_STOP_SELECTORS).catch(() => {})
      throw new Error('Stopped by user')
    }
    let fullText = streamState.text.trim() || lastDom.trim()
    const finalSnap = await snapshotNativeViewResponse(host, key, {
      responseSelectors: CLAUDE_RESPONSE_SELECTORS,
      streamingSelectors: CLAUDE_STREAMING_SELECTORS,
      stopSelectors: CLAUDE_STOP_SELECTORS,
    })
    if (finalSnap.imageUrls.length > 0) {
      fullText = await appendStagedNativeImages(host, 'claude', fullText, finalSnap.imageUrls)
    }
    if (!fullText) throw new Error('Claude returned an empty reply.')
    const interactiveActions = await detectInteractiveButtonsInNativeView(host, key, {
      turnSelectors: CLAUDE_RESPONSE_SELECTORS,
    }).catch(() => [])
    const metrics = tracker.finish()
    return {
      fullText,
      currentUrl: finalSnap.url || targetUrl,
      remoteConversationId: conversationId,
      ...(streamState.thinking ? { thinkingText: streamState.thinking } : {}),
      ...(interactiveActions.length ? { interactiveActions } : {}),
      protocolMetrics: metrics,
    }
  } finally {
    disposeTap()
  }
}
