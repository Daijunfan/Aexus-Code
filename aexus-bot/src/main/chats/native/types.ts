import path from 'node:path'
import type {
  ChatAttachmentDescriptor,
  ChatChromeConversation,
  ChatCitation,
  ChatComposerChoice,
  ChatComposerTrigger,
  ChatConnectorItem,
  ChatImageGenState,
  ChatInteractiveAction,
  ChatProtocolMetrics,
  ChatProviderEffortOption,
  ChatProviderModelOption,
  ChatReplyDocument,
  ChatsResearchState,
  ChatToolCall,
  ChatToolState,
} from '../../../shared/chats'
import { normalizeConnectorKey } from '../../../shared/chats-capabilities'
import { stageAttachment } from '../attachments'
import { getChatsConfig } from '../config'
import type { NativeAuthStatus, NativeWebHost } from '../../bot-bridge/native-host'
export { assertSafeEvalScript, buildViewIife, safeJsInt, serializeJsArg } from './js-eval'

export type NativeProviderId =
  | 'gemini'
  | 'chatgpt'
  | 'grok'
  | 'claude_code'
  | 'doubao'
  | 'qwen'
  | 'kimi'
  | 'claude'
  | 'deepseek'

export type NativeConversationMessage = {
  role: 'user' | 'assistant'
  text: string
  created?: number
  modelId?: string
  thinkingText?: string
  researchState?: ChatsResearchState
  interactiveActions?: ChatInteractiveAction[]
  toolCalls?: ChatToolCall[]
  citations?: ChatCitation[]
  documents?: ChatReplyDocument[]
  error?: string
}

export type NativeConversationHistory = {
  providerId: NativeProviderId
  title: string
  url: string
  remoteConversationId?: string
  currentModel?: string
  messages: NativeConversationMessage[]
}

export type NativeMetaAndModels = {
  providerId: NativeProviderId
  currentModel: string
  models: ChatProviderModelOption[]
  currentEffort?: string
  efforts?: ChatProviderEffortOption[]
  tools: ChatToolState[]
  toolsVerified: boolean
  connectors?: ChatConnectorItem[]
  supportsUpload: boolean
  supportsTempChat: boolean
  currentUrl: string
}

export type NativeSendRequest = {
  characterId: string
  prompt: string
  attachments: ChatAttachmentDescriptor[]
  sessionUrl?: string | null
  remoteConversationId?: string
  newChat?: boolean
  accountId?: string
  model?: string
  effort?: string
  providerMode?: string
  tools?: string[]
  connectors?: string[]
  composerSelections?: ChatComposerChoice[]
  /** In-place branch action for chats.regenerate / chats.round-edit. */
  branchAction?: 'regenerate' | 'edit'
  /** Zero-based index of the target round in the conversation (for upstream message-tree lookup). */
  sourceRoundIndex?: number
  /** Original prompt text of the target round (helps match exact upstream user turn). */
  sourcePrompt?: string
  signal: AbortSignal
}

export type NativeSendCallbacks = {
  onStatus: (
    phase: string,
    extra?: {
      thinkingText?: string
      researchState?: ChatsResearchState
      imageGen?: ChatImageGenState
    },
  ) => void
  onChunk: (
    delta: string,
    fullText: string,
    extra?: {
      thinkingText?: string
      researchState?: ChatsResearchState
      imageGen?: ChatImageGenState
      interactiveActions?: ChatInteractiveAction[]
      toolCalls?: ChatToolCall[]
      citations?: ChatCitation[]
    },
  ) => void
  onToolCall?: (toolCalls: ChatToolCall[]) => void
  onCitations?: (citations: ChatCitation[]) => void
  onConversationUrl?: (url: string, remoteConversationId?: string) => void
}

export type NativeSendResult = {
  fullText: string
  currentUrl: string
  remoteConversationId?: string
  thinkingText?: string
  researchState?: ChatsResearchState
  interactiveActions?: ChatInteractiveAction[]
  nativeSelections?: string[]
  toolCalls?: ChatToolCall[]
  citations?: ChatCitation[]
  replyDocuments?: ChatReplyDocument[]
  protocolMetrics: ChatProtocolMetrics
}

export type NativeProtocolDiagnostics = {
  providerId: NativeProviderId
  transport: 'native_webview'
  available: boolean
  lastMetrics?: ChatProtocolMetrics
  lastUpdatedAt?: string
  activeStreams: number
}

export interface NativeProviderDriver {
  readonly providerId: NativeProviderId
  clearAuthCache?(): void
  checkAuth(host: NativeWebHost, opts?: { force?: boolean }): Promise<NativeAuthStatus>
  hasRecentChallenge?(): boolean
  getMetaAndModels(
    host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; fresh?: boolean },
  ): Promise<NativeMetaAndModels>
  getConnectors(
    host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; activeIds?: readonly string[]; fresh?: boolean },
  ): Promise<ChatConnectorItem[]>
  getComposerOptions(
    host: NativeWebHost,
    opts: {
      characterId: string
      sessionUrl?: string | null
      trigger: ChatComposerTrigger
      query: string
      refresh?: boolean
    },
  ): Promise<ChatComposerChoice[]>
  listConversations(
    host: NativeWebHost,
    opts?: { limit?: number; offset?: number; query?: string },
  ): Promise<ChatChromeConversation[]>
  readConversation(
    host: NativeWebHost,
    opts: { url?: string; remoteConversationId?: string; title?: string },
  ): Promise<NativeConversationHistory>
  sendPrompt(
    host: NativeWebHost,
    req: NativeSendRequest,
    callbacks: NativeSendCallbacks,
  ): Promise<NativeSendResult>
  confirmResearch?(
    host: NativeWebHost,
    opts: { characterId: string; sessionUrl?: string | null; signal: AbortSignal },
    callbacks: NativeSendCallbacks,
  ): Promise<{ confirmed: boolean; result?: NativeSendResult; error?: string }>
  triggerInteractiveAction?(
    host: NativeWebHost,
    opts: {
      characterId: string
      sessionUrl?: string | null
      action: ChatInteractiveAction
      signal: AbortSignal
    },
    callbacks: NativeSendCallbacks,
  ): Promise<{ triggered: boolean; result?: NativeSendResult; error?: string }>
  stop(host: NativeWebHost, opts: { characterId: string; sessionUrl?: string | null; remoteConversationId?: string }): Promise<void>
  fetchReplyDocument?(
    host: NativeWebHost,
    opts: { url: string; fileId: string; name: string; prompt?: string },
  ): Promise<{ name: string; dataBase64: string } | null>
  getProtocolDiagnostics(host: NativeWebHost | null): NativeProtocolDiagnostics
}

/** Normalize and deduplicate connector IDs (handling djf-mac/djf_mac and djf-GPU/djf_gpu). */
export function normalizeConnectorIds(ids?: readonly string[]): string[] {
  if (!Array.isArray(ids)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of ids) {
    const norm = normalizeConnectorKey(raw)
    if (!norm) continue
    const key = norm.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(norm)
  }
  return out
}

/** Strip Aexus local universal skill blocks before scanning a prompt for cloud-native `@connector` mentions. */
function stripPackedAexusSkillBlocks(prompt: string): string {
  return String(prompt || '')
    .replace(/\[Aexus Skill:[^\]]*\][\s\S]*?\[End Skill\]/gi, ' ')
    .replace(/\[Aexus Skill:[^\]]*\]/gi, ' ')
}

/** Extract `@connector` mentions from a prompt and merge with explicitly selected connectors & `@` composer selections. */
export function resolveRequestedConnectors(
  prompt: string,
  explicit?: readonly string[],
  composerSelections?: readonly ChatComposerChoice[],
): string[] {
  const collected: string[] = [...(explicit ?? [])]
  if (Array.isArray(composerSelections)) {
    for (const sel of composerSelections) {
      if (sel?.trigger === '@' && sel.kind !== 'skill' && typeof sel.label === 'string' && sel.label.trim()) {
        collected.push(sel.label.trim())
      }
    }
  }
  const scanPrompt = stripPackedAexusSkillBlocks(prompt)
  const mentionRe = /(?:^|[\s(（])@([a-zA-Z0-9][a-zA-Z0-9_-]{1,48})/g
  let match: RegExpExecArray | null
  while ((match = mentionRe.exec(scanPrompt)) !== null) {
    const tokenLower = match[1].toLowerCase()
    if (tokenLower === 'gpu') {
      collected.push('djf-GPU')
      continue
    }
    const norm = normalizeConnectorKey(match[1])
    if (norm === 'djf-mac' || norm === 'djf-GPU') {
      collected.push(norm)
    }
  }
  return normalizeConnectorIds(collected)
}

/**
 * Strip literal `@connector` tokens from a prompt once those connectors have been genuinely
 * bound via a provider's live `@` mention picker, avoiding duplicate raw text after bound chips.
 */
export function stripRequestedConnectorMentions(prompt: string, boundHandles: readonly string[]): string {
  if (!prompt || !boundHandles.length) return prompt
  const boundKeys = new Set<string>()
  for (const h of boundHandles) {
    const clean = String(h || '').trim().replace(/^@+/, '')
    if (!clean) continue
    boundKeys.add(clean.toLowerCase().replace(/[-_\s]+/g, ''))
    const norm = normalizeConnectorKey(clean)
    if (norm) boundKeys.add(norm.toLowerCase().replace(/[-_\s]+/g, ''))
    if (norm === 'djf-GPU') boundKeys.add('gpu')
  }
  if (boundKeys.size === 0) return prompt
  return prompt
    .replace(/(^|[\s(（])@([a-zA-Z0-9][a-zA-Z0-9_-]{1,48})(?=$|[\s)）,，。！？!?.;:])/g, (full, lead: string, token: string) => {
      const key = token.toLowerCase().replace(/[-_\s]+/g, '')
      return boundKeys.has(key) ? lead : full
    })
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

/** Incrementally parse SSE `data:` payloads from arbitrary UTF-8 stream chunks (multi-byte safe). */
export function createSseParser(onData: (data: string, eventName?: string) => void) {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let currentEvent = ''
  let dataLines: string[] = []

  const flushEvent = () => {
    if (dataLines.length > 0) {
      const payload = dataLines.join('\n')
      const ev = currentEvent || undefined
      dataLines = []
      currentEvent = ''
      try {
        onData(payload, ev)
      } catch {
        // Isolate malformed/unexpected SSE event errors so subsequent chunks and [DONE] are never dropped.
      }
    } else {
      currentEvent = ''
    }
  }

  const drainLines = () => {
    let nlIndex: number
    while ((nlIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIndex).replace(/\r$/, '')
      buffer = buffer.slice(nlIndex + 1)
      if (line === '') {
        flushEvent()
      } else if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        const val = line.slice(5)
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val)
      }
    }
  }

  return {
    push(chunk: string | Uint8Array): void {
      const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      buffer += text
      drainLines()
    },
    end(): void {
      const tail = decoder.decode()
      if (tail) {
        buffer += tail
      }
      drainLines()
      if (buffer.trim()) {
        const line = buffer.replace(/\r$/, '')
        buffer = ''
        if (line.startsWith('data:')) {
          const val = line.slice(5)
          dataLines.push(val.startsWith(' ') ? val.slice(1) : val)
        }
      }
      flushEvent()
    },
  }
}

/** Incrementally parse NDJSON (newline-delimited JSON) stream chunks (multi-byte safe). */
export function createNdjsonParser(onObject: (obj: Record<string, any>) => void) {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''

  const tryEmit = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const cleaned = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
    if (!cleaned || cleaned === '[DONE]') return
    try {
      const parsed = JSON.parse(cleaned)
      if (parsed && typeof parsed === 'object') onObject(parsed as Record<string, any>)
    } catch {
      // Ignore partial or non-JSON keepalive frames.
    }
  }

  const drainLines = () => {
    let nlIndex: number
    while ((nlIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIndex)
      buffer = buffer.slice(nlIndex + 1)
      tryEmit(line)
    }
  }

  return {
    push(chunk: string | Uint8Array): void {
      const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      buffer += text
      drainLines()
    },
    end(): void {
      const tail = decoder.decode()
      if (tail) {
        buffer += tail
        drainLines()
      }
      if (buffer.trim()) {
        tryEmit(buffer)
        buffer = ''
      }
    },
  }
}

export function extractDomain(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return undefined
  }
}

export function createMetricsTracker(protocol: string, endpoint: string) {
  const startedAt = Date.now()
  let firstChunkAt: number | undefined
  let chunks = 0
  let statusCode: number | undefined
  let fallbackUsed = false
  let errorCode: string | undefined

  return {
    setStatus(code: number) {
      statusCode = code
    },
    markFallback() {
      fallbackUsed = true
    },
    setError(code: string) {
      errorCode = code
    },
    markChunk() {
      chunks += 1
      if (firstChunkAt === undefined) firstChunkAt = Date.now()
    },
    finish(): ChatProtocolMetrics {
      const totalMs = Math.max(0, Date.now() - startedAt)
      return {
        transport: 'native_webview',
        protocol,
        endpoint,
        ...(firstChunkAt !== undefined ? { ttftMs: Math.max(0, firstChunkAt - startedAt) } : {}),
        totalMs,
        ...(statusCode !== undefined ? { statusCode } : {}),
        chunks,
        ...(fallbackUsed ? { fallbackUsed: true } : {}),
        ...(errorCode ? { errorCode } : {}),
      }
    },
  }
}

/** Download an authenticated provider-generated image into local staged attachments so WebAiMarkdown renders it safely. */
export async function stageNativeGeneratedImage(
  host: NativeWebHost,
  providerId: string,
  imageUrl: string,
  headers?: Record<string, string>,
): Promise<string | null> {
  const url = String(imageUrl || '').trim()
  if (!url || !/^https?:\/\//i.test(url)) return null
  if (typeof host.fetchBinaryInSession !== 'function') return null
  try {
    const res = await host.fetchBinaryInSession(providerId, url, {
      method: 'GET',
      ...(headers ? { headers } : {}),
      timeoutMs: 25_000,
    })
    if (!res.ok || !res.data || res.data.byteLength < 64) return null
    const rawMime = (res.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase()
    const mime = rawMime.startsWith('image/') ? rawMime : 'image/png'
    const ext =
      mime === 'image/jpeg'
        ? 'jpg'
        : mime === 'image/webp'
          ? 'webp'
          : mime === 'image/gif'
            ? 'gif'
            : mime === 'image/avif'
              ? 'avif'
              : 'png'
    const cfg = getChatsConfig()
    const attachmentsDir = path.join(cfg.chatsRootDir, 'attachments')
    const staged = stageAttachment(
      {
        name: `${providerId}-generated.${ext}`,
        mimeType: mime,
        dataBase64: Buffer.from(res.data).toString('base64'),
      },
      attachmentsDir,
    )
    return staged.url
  } catch {
    return null
  }
}

/** Stage a base64 or data-URL image (partial or final) directly into local attachments for instant rendering. */
export function stageNativeGeneratedImageData(
  providerId: string,
  base64OrDataUrl: string,
  mimeType?: string,
): string | null {
  const raw = String(base64OrDataUrl || '').trim()
  if (!raw) return null
  let payload = raw
  let inferredMime = String(mimeType || '').split(';')[0].trim().toLowerCase()
  if (/^data:/i.test(payload)) {
    const match = /^data:([^,;\s]*)(?:;[^,\s]*)*;base64,(.*)$/is.exec(payload)
    if (!match) return null
    if (!inferredMime && match[1]) inferredMime = match[1].trim().toLowerCase()
    payload = match[2]
  }
  payload = payload.replace(/\s+/g, '')
  if (payload.length < 64) return null
  if (payload.length % 4 !== 0) {
    payload = payload + '='.repeat((4 - (payload.length % 4)) % 4)
  }
  if (!inferredMime || !inferredMime.startsWith('image/')) {
    if (payload.startsWith('/9j/')) inferredMime = 'image/jpeg'
    else if (payload.startsWith('iVBOR')) inferredMime = 'image/png'
    else if (payload.startsWith('UklGR')) inferredMime = 'image/webp'
    else if (payload.startsWith('R0lGOD')) inferredMime = 'image/gif'
    else inferredMime = 'image/png'
  }
  const ext =
    inferredMime === 'image/jpeg' || inferredMime === 'image/jpg'
      ? 'jpg'
      : inferredMime === 'image/webp'
        ? 'webp'
        : inferredMime === 'image/gif'
          ? 'gif'
          : inferredMime === 'image/avif'
            ? 'avif'
            : 'png'
  try {
    const cfg = getChatsConfig()
    const attachmentsDir = path.join(cfg.chatsRootDir, 'attachments')
    const staged = stageAttachment(
      {
        name: `${providerId}-generated.${ext}`,
        mimeType: inferredMime,
        dataBase64: payload,
      },
      attachmentsDir,
    )
    return staged.url
  } catch {
    return null
  }
}
