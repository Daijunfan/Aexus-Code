import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import type {
  ChatCitation,
  ChatImageGenState,
  ChatProviderEffortOption,
  ChatProviderModelOption,
  ChatReplyDocument,
  ChatsResearchState,
  ChatToolCall,
  ChatToolState,
} from '../../../shared/chats'
import { normalizeConnectorKey } from '../../../shared/chats-capabilities'
import { computeDelta } from '../adapters/base'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import {
  createMetricsTracker,
  extractDomain,
  stageNativeGeneratedImage,
  stageNativeGeneratedImageData,
  type NativeConversationMessage,
  type NativeSendCallbacks,
  type NativeSendRequest,
} from './types'

export const GROK_ORIGIN = 'https://grok.com'
export const GROK_REST = `${GROK_ORIGIN}/rest`

export const GROK_INPUT_SELECTORS = [
  'div.ProseMirror[contenteditable="true"]',
  'div.tiptap.ProseMirror[contenteditable="true"]',
  'textarea[aria-label*="Ask Grok" i]',
  'textarea',
] as const

export const GROK_TURN_SELECTORS = [
  '[data-testid="assistant-message"]',
  '.response-content-markdown',
] as const

export const GROK_STOP_SELECTORS = [
  'button[data-testid="stop-button"]',
  'button[aria-label*="Stop" i]',
  'button[aria-label*="停止" i]',
] as const

export const DEFAULT_GROK_MODELS: ChatProviderModelOption[] = [
  { id: 'grok-3', name: 'Auto', description: 'Automatic model routing', selected: true },
  { id: 'grok-3-fast', name: 'Fast', description: 'Fast everyday responses', selected: false },
  { id: 'grok-3-reasoning', name: 'Expert', description: 'Deep reasoning & complex tasks', selected: false },
  { id: 'grok-3-heavy', name: 'Heavy', description: 'Maximum capability', selected: false },
]

export const DEFAULT_GROK_EFFORTS: ChatProviderEffortOption[] = [
  { id: 'auto', name: 'Standard', description: 'Balanced response speed', selected: true },
  { id: 'think', name: 'Think', description: 'Step-by-step Grok reasoning', selected: false },
  { id: 'deep_search', name: 'DeepSearch', description: 'Multi-step web search & synthesis', selected: false },
  { id: 'deeper_search', name: 'DeeperSearch', description: 'Extended deep web investigation', selected: false },
]

export const GROK_AUTH_REQUIRED_MSG = 'Grok sign-in required. Sign in inside the app first.'

export const DEFAULT_GROK_TOOLS: ChatToolState[] = [
  { id: 'think', name: 'Think', icon: 'brain', active: false, inMenu: true },
  { id: 'deep_research', name: 'DeepSearch', icon: 'doc.text.magnifyingglass', active: false, inMenu: true },
  { id: 'image', name: 'Image Gen', icon: 'photo', active: false, inMenu: true },
  { id: 'temp_chat', name: 'Temp Chat', icon: 'eye.slash', active: false },
]

export const GROK_CHALLENGE_MESSAGE =
  'Grok security verification required. Click "Verify in App" to complete it in the Aexus Bot web tab.'

const CLOUDFLARE_CHALLENGE_BODY_RE =
  /Just a moment|Performing security verification|cf-browser-verification|challenges\.cloudflare\.com/i

export function extractGrokConversationId(url?: string | null): string | undefined {
  if (!url) return undefined
  const match = /\/c\/([a-zA-Z0-9_-]{8,})/.exec(url)
  return match?.[1]
}

export function buildGrokUrl(conversationId?: string): string {
  return conversationId ? `${GROK_ORIGIN}/c/${conversationId}` : `${GROK_ORIGIN}/`
}

export function grokHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    origin: GROK_ORIGIN,
    referer: `${GROK_ORIGIN}/`,
    accept: 'application/json',
    ...extra,
  }
}

export function resolveGrokImgUrl(imgStr: string): string {
  return /^https?:\/\//i.test(imgStr)
    ? imgStr
    : imgStr.startsWith('/')
      ? `${GROK_ORIGIN}${imgStr}`
      : `https://assets.grok.com/${imgStr.replace(/^\/+/, '')}`
}

export function isCloudflareChallengeResponse(
  status: number,
  headers?: Record<string, string>,
  body?: string,
): boolean {
  if (status !== 403 && status !== 503) return false
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'cf-mitigated' && /challenge/i.test(String(v || ''))) {
        return true
      }
    }
  }
  if (typeof body === 'string' && CLOUDFLARE_CHALLENGE_BODY_RE.test(body)) {
    return true
  }
  return false
}

export function createGrokChallengeError(): Error & { code: string; status: number } {
  return Object.assign(new Error(`NATIVE_CHALLENGE_REQUIRED: ${GROK_CHALLENGE_MESSAGE}`), {
    code: 'NATIVE_CHALLENGE_REQUIRED',
    status: 403,
  })
}

export async function parseGrokConversationResponses(
  host: NativeWebHost,
  conversationId: string,
  responses: unknown[],
  documentDownloadUrls: Map<string, string>,
): Promise<{ messages: NativeConversationMessage[]; currentModel: string }> {
  const messages: NativeConversationMessage[] = []
  let currentModel = ''
  for (const r of responses as Array<Record<string, any>>) {
    const sender = String(r?.sender || '').toLowerCase()
    const role: 'user' | 'assistant' = sender === 'human' || sender === 'user' ? 'user' : 'assistant'
    let text = String(r?.message || r?.text || '').trim()
    const rawImgs: unknown[] = Array.isArray(r?.generatedImageUrls) ? r.generatedImageUrls : []
    if (role === 'assistant' && rawImgs.length > 0) {
      const imgMd: string[] = []
      for (const rawImg of rawImgs.slice(0, 6)) {
        const imgStr = typeof rawImg === 'string' ? rawImg.trim() : ''
        if (!imgStr) continue
        const resolved = resolveGrokImgUrl(imgStr)
        const staged = await stageNativeGeneratedImage(host, 'grok', resolved, grokHeaders({ accept: 'image/*,*/*' }))
        if (staged) imgMd.push(`![image](${staged})`)
      }
      if (imgMd.length) text = `${text ? `${text}\n\n` : ''}${imgMd.join('\n\n')}`
    }
    if (!text) continue
    const thinkingText = typeof r?.thinkingTrace === 'string' && r.thinkingTrace.trim() ? r.thinkingTrace.trim() : undefined
    const citations: ChatCitation[] = []
    if (Array.isArray(r?.webSearchResults)) {
      for (const item of r.webSearchResults) {
        const url = String(item?.url || '').trim()
        if (!url) continue
        citations.push({
          title: String(item?.title || extractDomain(url) || url),
          url,
          domain: extractDomain(url),
          ...(item?.preview ? { snippet: String(item.preview).slice(0, 220) } : {}),
        })
      }
    }
    const documents: ChatReplyDocument[] = []
    const histDocs = Array.isArray(r?.fileAttachments) ? r.fileAttachments : []
    for (const art of histDocs) {
      const name = String(art?.fileName || art?.name || '').trim()
      const id = String(art?.fileId || art?.id || name).trim()
      if (name && id && !documents.some((d) => d.id === id)) {
        if (typeof art?.downloadUrl === 'string' && art.downloadUrl.startsWith('https://')) {
          documentDownloadUrls.set(`${conversationId}:${id}`, art.downloadUrl)
        }
        documents.push({ id, name })
      }
    }
    if (typeof r?.model === 'string' && r.model) currentModel = r.model
    const created = r?.createTime ? Math.floor(Date.parse(String(r.createTime)) / 1000) : undefined
    messages.push({
      role,
      text,
      ...(Number.isFinite(created) ? { created } : {}),
      ...(typeof r?.model === 'string' ? { modelId: r.model } : {}),
      ...(thinkingText ? { thinkingText } : {}),
      ...(citations.length ? { citations } : {}),
      ...(documents.length ? { documents } : {}),
    })
  }
  return { messages, currentModel }
}

export async function uploadGrokAttachments(
  host: NativeWebHost,
  attachments: NativeSendRequest['attachments'],
  hooks: { onChallenge: () => void; onClearChallenge: () => void },
): Promise<{ fileAttachmentIds: string[]; imageAttachmentIds: string[] }> {
  const fileAttachmentIds: string[] = []
  const imageAttachmentIds: string[] = []
  for (const item of attachments) {
    const buf = await fs.readFile(item.path)
    const res = await host.fetchInSession('grok', `${GROK_REST}/app-chat/upload-file`, {
      method: 'POST',
      headers: grokHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        fileName: item.name,
        fileMimeType: item.mimeType || 'application/octet-stream',
        content: buf.toString('base64'),
      }),
      timeoutMs: 25000,
    })
    if (isCloudflareChallengeResponse(res.status, res.headers, res.bodyText)) {
      hooks.onChallenge()
      throw createGrokChallengeError()
    }
    if (!res.ok) {
      throw new Error(`Grok attachment upload failed (HTTP ${res.status})`)
    }
    hooks.onClearChallenge()
    const data = JSON.parse(res.bodyText || '{}') as { fileMetadataId?: string; id?: string }
    const id = String(data.fileMetadataId || data.id || '').trim()
    if (!id) throw new Error('Grok did not return an attachment ID.')
    if (item.isImage) imageAttachmentIds.push(id)
    else fileAttachmentIds.push(id)
  }
  return { fileAttachmentIds, imageAttachmentIds }
}

export function createGrokTurnStreamController(opts: {
  host: NativeWebHost
  initialConversationId?: string
  initialResearchState?: ChatsResearchState
  tracker: ReturnType<typeof createMetricsTracker>
  callbacks: NativeSendCallbacks
  documentDownloadUrls: Map<string, string>
}) {
  const { host, tracker, callbacks, documentDownloadUrls } = opts
  let activeConversationId = opts.initialConversationId
  let fullText = ''
  let thinkingText = ''
  const toolCalls: ChatToolCall[] = []
  const citationMap = new Map<string, ChatCitation>()
  const replyDocuments: ChatReplyDocument[] = []
  const generatedImageUrls = new Set<string>()
  const streamingImagesById = new Map<string, { url: string; progress: number; prompt?: string }>()
  const stagedByRawUrl = new Map<string, string>()
  const stagingInFlight = new Map<string, Promise<string | null>>()
  let latestImageGen: ChatImageGenState | undefined
  let imageGenSeq = 0
  let lastPartialInlineSig = ''
  let researchState = opts.initialResearchState
  let streamErrorMsg = ''

  const emitGrokImageGen = (next: ChatImageGenState) => {
    if (
      latestImageGen &&
      latestImageGen.status === next.status &&
      latestImageGen.progress === next.progress &&
      latestImageGen.previewUrl === next.previewUrl &&
      latestImageGen.prompt === next.prompt
    ) {
      return
    }
    latestImageGen = next
    callbacks.onStatus('provider_creating_image', {
      ...(thinkingText ? { thinkingText } : {}),
      ...(researchState ? { researchState } : {}),
      imageGen: next,
    })
  }

  const stageGrokImgOnce = (resolvedUrl: string): Promise<string | null> => {
    const cached = stagedByRawUrl.get(resolvedUrl)
    if (cached) return Promise.resolve(cached)
    const inflight = stagingInFlight.get(resolvedUrl)
    if (inflight) return inflight
    const task = (
      !/^https?:\/\//i.test(resolvedUrl)
        ? Promise.resolve(stageNativeGeneratedImageData('grok', resolvedUrl))
        : stageNativeGeneratedImage(host, 'grok', resolvedUrl, grokHeaders({ accept: 'image/*,*/*' }))
    )
      .then((staged) => {
        if (staged) stagedByRawUrl.set(resolvedUrl, staged)
        return staged
      })
      .catch(() => null)
      .finally(() => {
        stagingInFlight.delete(resolvedUrl)
      })
    stagingInFlight.set(resolvedUrl, task)
    return task
  }

  const handleObject = (obj: Record<string, any>) => {
    const result = obj.result || obj
    const rawErr = obj.error || result?.error || result?.response?.error
    if (rawErr && !streamErrorMsg) {
      streamErrorMsg =
        typeof rawErr === 'string'
          ? rawErr
          : typeof rawErr?.message === 'string'
            ? rawErr.message
            : typeof rawErr?.code === 'string'
              ? rawErr.code
              : ''
    }
    const conv = result.conversation
    if (conv?.conversationId && conv.conversationId !== activeConversationId) {
      activeConversationId = String(conv.conversationId)
      callbacks.onConversationUrl?.(buildGrokUrl(activeConversationId), activeConversationId)
    }
    const resp = result.response || result
    if (!resp || typeof resp !== 'object') return

    const toolEvent = resp.toolUsageCard || resp.toolCall || resp.mcpToolCall
    if (toolEvent && typeof toolEvent === 'object') {
      const toolId = String(toolEvent.toolUsageCardId || toolEvent.id || randomUUID())
      const rawName = String(toolEvent.toolName || toolEvent.name || toolEvent.connectorName || 'tool')
      const connectorId = normalizeConnectorKey(toolEvent.connectorName || toolEvent.serverName || rawName)
      const existing = toolCalls.find((t) => t.id === toolId)
      const status: ChatToolCall['status'] =
        toolEvent.error ? 'error' : toolEvent.output || toolEvent.result || toolEvent.completed ? 'done' : 'running'
      if (existing) {
        existing.status = status
        if (toolEvent.output || toolEvent.result) {
          existing.output = String(toolEvent.output || toolEvent.result).slice(0, 600)
        }
      } else {
        toolCalls.push({
          id: toolId,
          name: rawName,
          ...(connectorId === 'djf-mac' || connectorId === 'djf-GPU' ? { connectorId } : {}),
          status,
          ...(toolEvent.input || toolEvent.args
            ? { input: typeof toolEvent.input === 'string' ? toolEvent.input : JSON.stringify(toolEvent.input || toolEvent.args).slice(0, 400) }
            : {}),
          ...(toolEvent.output || toolEvent.result ? { output: String(toolEvent.output || toolEvent.result).slice(0, 600) } : {}),
        })
      }
      callbacks.onToolCall?.([...toolCalls])
    }

    const cardsRaw = resp.cardAttachmentsJson || resp.modelResponse?.cardAttachmentsJson
    if (Array.isArray(cardsRaw)) {
      for (const rawCard of cardsRaw) {
        try {
          const card = typeof rawCard === 'string' ? JSON.parse(rawCard) : rawCard
          if (card?.fileName || (card?.title && card?.downloadUrl)) {
            const name = String(card.fileName || card.title).trim()
            const id = String(card.fileId || card.id || name).trim()
            if (typeof card.downloadUrl === 'string' && card.downloadUrl.startsWith('https://')) {
              documentDownloadUrls.set(`${activeConversationId || ''}:${id}`, card.downloadUrl)
            }
            if (name && id && !replyDocuments.some((d) => d.id === id)) {
              replyDocuments.push({ id, name })
            }
          }
        } catch {
          // Ignore malformed card JSON.
        }
      }
    }

    const webResults = resp.webSearchResults || resp.modelResponse?.webSearchResults
    if (Array.isArray(webResults)) {
      for (const item of webResults) {
        const url = String(item?.url || '').trim()
        if (!url) continue
        citationMap.set(url, {
          title: String(item?.title || extractDomain(url) || url),
          url,
          domain: extractDomain(url),
          ...(item?.preview ? { snippet: String(item.preview).slice(0, 220) } : {}),
        })
      }
      if (citationMap.size) callbacks.onCitations?.([...citationMap.values()])
    }

    const sig = resp.streamingImageGenerationResponse
    if (sig && typeof sig === 'object') {
      const imageId = String(sig.imageId || sig.id || 'grok-img-0')
      const rawProg = typeof sig.progress === 'number' && Number.isFinite(sig.progress) ? sig.progress : undefined
      const progress =
        rawProg !== undefined
          ? rawProg > 0 && rawProg <= 1
            ? Math.max(1, Math.min(100, Math.round(rawProg * 100)))
            : Math.max(0, Math.min(100, Math.round(rawProg)))
          : latestImageGen?.progress
      const promptHint = typeof sig.prompt === 'string' && sig.prompt.trim() ? sig.prompt.trim().slice(0, 240) : latestImageGen?.prompt
      const partialObj = sig.partialImage && typeof sig.partialImage === 'object' ? sig.partialImage : undefined
      const inlineB64 =
        (typeof sig.imageBytes === 'string' && sig.imageBytes.trim()) ||
        (typeof sig.b64_json === 'string' && sig.b64_json.trim()) ||
        (typeof sig.partialImage === 'string' && !/^https?:\/\//i.test(sig.partialImage.trim()) && sig.partialImage.trim()) ||
        (typeof partialObj?.imageBytes === 'string' && partialObj.imageBytes.trim()) ||
        (typeof partialObj?.b64_json === 'string' && partialObj.b64_json.trim()) ||
        (typeof partialObj?.data === 'string' && partialObj.data.trim()) ||
        ''
      const rawImgStr =
        (typeof sig.imageUrl === 'string' && sig.imageUrl.trim()) ||
        (typeof sig.partialImage === 'string' && /^https?:\/\//i.test(sig.partialImage.trim()) && sig.partialImage.trim()) ||
        (typeof partialObj?.url === 'string' && partialObj.url.trim()) ||
        (typeof partialObj?.imageUrl === 'string' && partialObj.imageUrl.trim()) ||
        ''

      let stagedInline: string | null = null
      if (inlineB64 && inlineB64.length >= 64) {
        const b64Sig = `${inlineB64.length}:${inlineB64.slice(0, 24)}:${inlineB64.slice(-24)}`
        if (b64Sig !== lastPartialInlineSig) {
          lastPartialInlineSig = b64Sig
          stagedInline = stageNativeGeneratedImageData('grok', inlineB64)
        } else {
          stagedInline = latestImageGen?.previewUrl ?? null
        }
        if (stagedInline) {
          if (!rawImgStr) stagedByRawUrl.set(inlineB64, stagedInline)
          streamingImagesById.set(imageId, {
            url: rawImgStr ? resolveGrokImgUrl(rawImgStr) : inlineB64,
            progress: progress ?? 50,
            prompt: promptHint,
          })
          emitGrokImageGen({
            status: 'partial',
            ...(progress !== undefined ? { progress } : { progress: Math.min(92, Math.max(25, (latestImageGen?.progress ?? 12) + 18)) }),
            previewUrl: stagedInline,
            ...(promptHint ? { prompt: promptHint } : {}),
          })
        }
      }

      if (rawImgStr) {
        const resolved = resolveGrokImgUrl(rawImgStr)
        streamingImagesById.set(imageId, { url: resolved, progress: progress ?? 50, prompt: promptHint })
        const cachedPreview = stagedByRawUrl.get(resolved)
        if (cachedPreview) {
          emitGrokImageGen({
            status: 'partial',
            ...(progress !== undefined ? { progress } : {}),
            previewUrl: cachedPreview,
            ...(promptHint ? { prompt: promptHint } : {}),
          })
        } else {
          if (!stagedInline) {
            emitGrokImageGen({
              status: latestImageGen?.previewUrl ? 'partial' : 'generating',
              ...(progress !== undefined ? { progress } : {}),
              ...(latestImageGen?.previewUrl ? { previewUrl: latestImageGen.previewUrl } : {}),
              ...(promptHint ? { prompt: promptHint } : {}),
            })
          }
          const mySeq = ++imageGenSeq
          void stageGrokImgOnce(resolved).then((staged) => {
            if (!staged) return
            if (mySeq >= imageGenSeq || !latestImageGen?.previewUrl) {
              emitGrokImageGen({
                status: 'partial',
                progress: Math.max(progress ?? 0, latestImageGen?.progress ?? 0) || undefined,
                previewUrl: staged,
                ...(promptHint ? { prompt: promptHint } : {}),
              })
            }
          })
        }
      } else if (!stagedInline) {
        emitGrokImageGen({
          status: latestImageGen?.previewUrl ? 'partial' : 'generating',
          progress: progress ?? latestImageGen?.progress ?? 8,
          ...(latestImageGen?.previewUrl ? { previewUrl: latestImageGen.previewUrl } : {}),
          ...(promptHint ? { prompt: promptHint } : {}),
        })
      }
    }

    const rawImages: unknown[] = [
      ...(Array.isArray(resp.generatedImageUrls) ? resp.generatedImageUrls : []),
      ...(Array.isArray(resp.modelResponse?.generatedImageUrls) ? resp.modelResponse.generatedImageUrls : []),
    ]
    for (const rawImg of rawImages) {
      const imgStr = typeof rawImg === 'string' ? rawImg.trim() : ''
      if (!imgStr) continue
      const resolved = resolveGrokImgUrl(imgStr)
      generatedImageUrls.add(resolved)
      void stageGrokImgOnce(resolved)
    }

    const artifacts = resp.fileAttachments || resp.modelResponse?.fileAttachments || resp.artifacts
    if (Array.isArray(artifacts)) {
      for (const art of artifacts) {
        const name = String(art?.fileName || art?.name || '').trim()
        const id = String(art?.fileId || art?.id || name).trim()
        if (!name || !id) continue
        if (typeof art?.downloadUrl === 'string' && art.downloadUrl.startsWith('https://')) {
          documentDownloadUrls.set(`${activeConversationId || ''}:${id}`, art.downloadUrl)
        }
        if (!replyDocuments.some((d) => d.id === id)) {
          replyDocuments.push({ id, name })
        }
      }
    }

    if (typeof resp.token === 'string' && resp.token.length > 0) {
      if (resp.isThinking) {
        thinkingText += resp.token
        callbacks.onStatus('thinking', {
          thinkingText,
          ...(researchState ? { researchState } : {}),
        })
      } else {
        tracker.markChunk()
        fullText += resp.token
        callbacks.onChunk(resp.token, fullText, {
          ...(thinkingText ? { thinkingText } : {}),
          ...(researchState ? { researchState } : {}),
          ...(toolCalls.length ? { toolCalls: [...toolCalls] } : {}),
          ...(citationMap.size ? { citations: [...citationMap.values()] } : {}),
        })
      }
    }

    const finalThinking = resp.modelResponse?.thinkingTrace
    if (typeof finalThinking === 'string' && finalThinking.trim() && finalThinking.trim() !== thinkingText) {
      thinkingText = finalThinking.trim()
      callbacks.onStatus('thinking', {
        thinkingText,
        ...(researchState ? { researchState } : {}),
      })
    }
    const finalMsg = resp.modelResponse?.message
    if (typeof finalMsg === 'string' && finalMsg && finalMsg !== fullText) {
      const delta = computeDelta(fullText, finalMsg)
      tracker.markChunk()
      fullText = finalMsg
      callbacks.onChunk(delta, fullText, {
        ...(thinkingText ? { thinkingText } : {}),
        ...(researchState ? { researchState: { ...researchState, stage: 'completed', sourcesCount: citationMap.size || undefined } } : {}),
        ...(toolCalls.length ? { toolCalls: [...toolCalls] } : {}),
        ...(citationMap.size ? { citations: [...citationMap.values()] } : {}),
      })
    }
    if (resp.modelResponse && researchState) {
      researchState = { ...researchState, stage: 'completed', sourcesCount: citationMap.size || undefined }
    }
  }

  return {
    handleObject,
    getConversationId: () => activeConversationId,
    onViewUrl: (url: string) => {
      const cid = extractGrokConversationId(url)
      if (cid) activeConversationId = cid
      callbacks.onConversationUrl?.(url, cid)
    },
    applyDomText: (nextText: string) => {
      if (nextText && nextText !== fullText) {
        const delta = computeDelta(fullText, nextText)
        tracker.markChunk()
        fullText = nextText
        callbacks.onChunk(delta, fullText, {
          ...(thinkingText ? { thinkingText } : {}),
          ...(researchState ? { researchState } : {}),
        })
      }
    },
    emitImageGenPatch: (patch: Partial<ChatImageGenState>) => {
      emitGrokImageGen({
        status: patch.status ?? (latestImageGen?.previewUrl ? 'partial' : 'generating'),
        ...(patch.progress !== undefined
          ? { progress: patch.progress }
          : latestImageGen?.progress !== undefined
            ? { progress: latestImageGen.progress }
            : {}),
        ...(patch.previewUrl
          ? { previewUrl: patch.previewUrl }
          : latestImageGen?.previewUrl
            ? { previewUrl: latestImageGen.previewUrl }
            : {}),
        ...(patch.prompt
          ? { prompt: patch.prompt }
          : latestImageGen?.prompt
            ? { prompt: latestImageGen.prompt }
            : {}),
      })
    },
    onLiveDomImage: (src: string) => {
      const resolved = src.startsWith('data:image/') ? src : resolveGrokImgUrl(src)
      generatedImageUrls.add(resolved)
      void stageGrokImgOnce(resolved).then((staged) => {
        if (staged) {
          emitGrokImageGen({
            status: 'partial',
            progress: Math.max(85, latestImageGen?.progress ?? 60),
            previewUrl: staged,
          })
        }
      })
    },
    addViewDomImages: (urls: readonly string[]) => {
      for (const img of urls) {
        generatedImageUrls.add(img.startsWith('data:image/') ? img : resolveGrokImgUrl(img))
      }
    },
    hasText: () => fullText.length > 0,
    hasGeneratedImage: () => generatedImageUrls.size > 0 || streamingImagesById.size > 0,
    getFullText: () => fullText,
    getThinkingText: () => thinkingText,
    getResearchState: () => researchState,
    getToolCalls: () => toolCalls,
    getCitations: () => [...citationMap.values()],
    getReplyDocuments: () => replyDocuments,
    getStreamErrorMsg: () => streamErrorMsg,
    async finalize(): Promise<void> {
      for (const tc of toolCalls) {
        if (tc.status === 'running') tc.status = 'done'
      }
      if (stagingInFlight.size > 0) {
        await Promise.allSettled([...stagingInFlight.values()])
      }
      const finalImageList =
        generatedImageUrls.size > 0
          ? [...generatedImageUrls]
          : [...streamingImagesById.values()].map((item) => item.url)
      if (finalImageList.length > 0) {
        const stagedMd: string[] = []
        let lastStaged: string | undefined
        for (const imgUrl of finalImageList) {
          const staged = stagedByRawUrl.get(imgUrl) ?? (await stageGrokImgOnce(imgUrl))
          if (staged && !fullText.includes(staged)) {
            stagedMd.push(`![image](${staged})`)
            lastStaged = staged
          }
        }
        if (stagedMd.length) {
          const addition = `${fullText ? '\n\n' : ''}${stagedMd.join('\n\n')}`
          fullText += addition
          callbacks.onChunk(addition, fullText, {
            ...(thinkingText ? { thinkingText } : {}),
            ...(researchState ? { researchState } : {}),
            ...(lastStaged ? { imageGen: { status: 'done', progress: 100, previewUrl: lastStaged } } : {}),
            ...(toolCalls.length ? { toolCalls: [...toolCalls] } : {}),
            ...(citationMap.size ? { citations: [...citationMap.values()] } : {}),
          })
        }
      }
    },
  }
}
