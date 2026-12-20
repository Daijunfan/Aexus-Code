import { randomUUID } from 'node:crypto'
import type {
  ChatCitation,
  ChatImageGenState,
  ChatsResearchState,
  ChatToolCall,
} from '../../../shared/chats'
import type { NativeFetchInit, NativeFetchResponse, NativeWebHost } from '../../bot-bridge/native-host'
import { computeDelta } from '../adapters/base'
import {
  buildChatGptUrl,
  CHATGPT_BACKEND,
  extractCitationsFromMetadata,
  extractImageGenPromptFromInput,
  extractTextFromChatGptContent,
  isImageGenToolName,
  type ChatGptSessionCache,
} from './chatgpt-constants'
import {
  stageNativeGeneratedImageData,
  type NativeSendCallbacks,
} from './types'

export * from './chatgpt-constants'

function normalizeImageProgress(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  if (raw > 0 && raw <= 1) return Math.max(1, Math.min(100, Math.round(raw * 100)))
  return Math.max(0, Math.min(100, Math.round(raw)))
}

function isCompleteBase64Image(raw: string): boolean {
  let payload = raw.trim()
  if (!payload) return false
  if (/^data:image\//i.test(payload)) {
    const idx = payload.indexOf('base64,')
    if (idx === -1) return false
    payload = payload.slice(idx + 7)
  }
  payload = payload.replace(/\s+/g, '')
  if (payload.length < 128) return false
  try {
    if (payload.startsWith('iVBOR')) {
      const tail = Buffer.from(payload.slice(-64), 'base64')
      return tail.includes(Buffer.from('IEND'))
    }
    if (payload.startsWith('/9j/')) {
      const tailStr = payload.slice(-32)
      const aligned = tailStr.slice(tailStr.length % 4)
      const tail = Buffer.from(aligned, 'base64')
      for (let i = tail.length - 1; i >= 1; i--) {
        if (tail[i - 1] === 0xff && tail[i] === 0xd9) return true
      }
      return false
    }
    if (payload.startsWith('UklGR')) {
      const head = Buffer.from(payload.slice(0, 16), 'base64')
      if (head.length >= 8) {
        const riffSize = head.readUInt32LE(4)
        const estBytes = Math.floor((payload.length * 3) / 4)
        return estBytes >= riffSize + 8
      }
    }
    if (payload.startsWith('R0lGOD')) {
      const tailStr = payload.slice(-16)
      const aligned = tailStr.slice(tailStr.length % 4)
      const tail = Buffer.from(aligned, 'base64')
      return tail.length > 0 && tail[tail.length - 1] === 0x3b
    }
  } catch {
    return false
  }
  return false
}

export function createChatGptWireAccumulator(opts: {
  host: NativeWebHost
  deepResearch: boolean
  callbacks: NativeSendCallbacks
  markChunk: () => void
  getSession: () => ChatGptSessionCache | null
  setSession: (session: ChatGptSessionCache) => void
  getConversationId: () => string | undefined
  setConversationId: (conversationId: string) => void
  fetchWithAuthRetry: (
    host: NativeWebHost,
    url: string,
    init?: NativeFetchInit,
  ) => Promise<{ res: NativeFetchResponse; session: ChatGptSessionCache }>
  stageChatGptImage: (
    host: NativeWebHost,
    imageUrl: string,
    session?: ChatGptSessionCache | null,
  ) => Promise<string | null>
}) {
  const { host, deepResearch, callbacks } = opts
  let fullText = ''
  let thinkingText = ''
  const toolCalls: ChatToolCall[] = []
  const citationMap = new Map<string, ChatCitation>()
  let researchState: ChatsResearchState | undefined
  let activeRole = 'assistant'
  let activeRecipient = 'all'
  let activeContentType = 'text'
  let activeMessageId = ''
  let activeToolName = ''
  let imageGenInputBuf = ''
  let lastPath = ''
  let lastOp = 'append'
  let imageGenState: ChatImageGenState | undefined
  let sawImageGenActivity = false
  let imageGenSeq = 0
  let lastPartialB64Sig = ''
  const generatedAssetPointers = new Set<string>()
  const stagedPointerMap = new Map<string, string>()
  const startedPreviewFetches = new Set<string>()
  const pendingImageTasks: Promise<void>[] = []
  const partialB64Buffers = new Map<string, { data: string; dirty: boolean }>()

  const emitImageGenStatus = (patch: Partial<ChatImageGenState>) => {
    sawImageGenActivity = true
    const prev = imageGenState
    const nextProgress =
      patch.progress !== undefined
        ? prev?.progress !== undefined && patch.status !== 'done'
          ? Math.max(prev.progress, patch.progress)
          : patch.progress
        : prev?.progress
    const nextPreview = patch.previewUrl ?? prev?.previewUrl
    const nextStatus: ChatImageGenState['status'] =
      patch.status === 'done'
        ? 'done'
        : nextPreview
          ? 'partial'
          : patch.status ?? prev?.status ?? 'generating'
    const nextPrompt = patch.prompt ?? prev?.prompt
    const nextAspect = patch.aspectRatio ?? prev?.aspectRatio
    if (
      prev &&
      prev.status === nextStatus &&
      prev.progress === nextProgress &&
      prev.previewUrl === nextPreview &&
      prev.prompt === nextPrompt &&
      prev.aspectRatio === nextAspect
    ) {
      return
    }
    imageGenState = {
      status: nextStatus,
      ...(nextProgress !== undefined ? { progress: nextProgress } : {}),
      ...(nextPreview ? { previewUrl: nextPreview } : {}),
      ...(nextPrompt ? { prompt: nextPrompt } : {}),
      ...(nextAspect ? { aspectRatio: nextAspect } : {}),
    }
    callbacks.onStatus('provider_creating_image', {
      ...(thinkingText ? { thinkingText } : {}),
      ...(researchState ? { researchState } : {}),
      imageGen: imageGenState,
    })
  }

  const stagePartialBase64 = (b64: string, progress?: number, prompt?: string) => {
    const trimmed = b64.trim()
    if (trimmed.length < 64) return
    const sig = `${trimmed.length}:${trimmed.slice(0, 28)}:${trimmed.slice(-28)}`
    if (sig === lastPartialB64Sig) {
      if (progress !== undefined || prompt) emitImageGenStatus({ status: 'partial', progress, prompt })
      return
    }
    lastPartialB64Sig = sig
    const staged = stageNativeGeneratedImageData('chatgpt', trimmed)
    if (staged) {
      emitImageGenStatus({
        status: 'partial',
        progress: progress ?? Math.min(92, Math.max(25, (imageGenState?.progress ?? 15) + 18)),
        previewUrl: staged,
        ...(prompt ? { prompt } : {}),
      })
    } else {
      emitImageGenStatus({ status: 'generating', progress, prompt })
    }
  }

  const stageLivePreviewSource = (src: string, progress?: number, pointerKey?: string) => {
    const clean = src.trim()
    if (!clean) return
    if (clean.startsWith('data:image/')) {
      stagePartialBase64(clean, progress)
      return
    }
    if (!/^https?:\/\//i.test(clean) || startedPreviewFetches.has(clean)) return
    startedPreviewFetches.add(clean)
    const mySeq = ++imageGenSeq
    const task = opts
      .stageChatGptImage(host, clean, opts.getSession())
      .then((staged) => {
        if (!staged) return
        if (pointerKey) stagedPointerMap.set(pointerKey, staged)
        if (mySeq >= imageGenSeq || !imageGenState?.previewUrl) {
          emitImageGenStatus({
            status: 'partial',
            progress: progress ?? Math.min(95, Math.max(45, (imageGenState?.progress ?? 30) + 20)),
            previewUrl: staged,
          })
        }
      })
      .catch(() => {})
    pendingImageTasks.push(task)
  }

  const resolvePointerForPreview = (pointer: string, progress?: number) => {
    const clean = pointer.trim()
    const match = /^(?:file-service|sediment):\/\/([a-zA-Z0-9_-]+)$/.exec(clean)
    if (!match) return
    const fileId = match[1]
    generatedAssetPointers.add(clean)
    sawImageGenActivity = true
    const cached = stagedPointerMap.get(clean) || stagedPointerMap.get(fileId)
    if (cached) {
      emitImageGenStatus({ status: 'partial', progress: progress ?? 94, previewUrl: cached })
      return
    }
    if (startedPreviewFetches.has(clean)) return
    startedPreviewFetches.add(clean)
    emitImageGenStatus({
      status: imageGenState?.previewUrl ? 'partial' : 'generating',
      progress: progress ?? Math.max(imageGenState?.progress ?? 0, 72),
    })
    const mySeq = ++imageGenSeq
    const task = (async () => {
      let staged: string | null = null
      try {
        const { res: dlMeta, session: refreshedSess } = await opts.fetchWithAuthRetry(
          host,
          `${CHATGPT_BACKEND}/files/${encodeURIComponent(fileId)}/download`,
          { method: 'GET', headers: { accept: 'application/json' }, timeoutMs: 10_000 },
        )
        opts.setSession(refreshedSess)
        if (dlMeta.ok) {
          const info = JSON.parse(dlMeta.bodyText || '{}') as { download_url?: string }
          if (info.download_url) {
            staged = await opts.stageChatGptImage(host, info.download_url, refreshedSess)
          }
        }
      } catch {
        // Fall through to estuary lookup.
      }
      if (!staged) {
        try {
          staged = await opts.stageChatGptImage(
            host,
            `${CHATGPT_BACKEND}/estuary/content?id=${encodeURIComponent(fileId)}`,
            opts.getSession(),
          )
        } catch {
          // Best effort.
        }
      }
      if (staged) {
        stagedPointerMap.set(clean, staged)
        stagedPointerMap.set(fileId, staged)
        if (mySeq >= imageGenSeq || !imageGenState?.previewUrl) {
          emitImageGenStatus({
            status: 'partial',
            progress: progress ?? 94,
            previewUrl: staged,
          })
        }
      }
    })()
    pendingImageTasks.push(task)
  }

  const collectPointersFromValue = (val: unknown, progress?: number) => {
    if (!val) return
    if (Array.isArray(val)) {
      for (const item of val) collectPointersFromValue(item, progress)
      return
    }
    if (typeof val === 'object') {
      const obj = val as Record<string, any>
      if (obj.content_type === 'image_asset_pointer' && typeof obj.asset_pointer === 'string') {
        resolvePointerForPreview(obj.asset_pointer, progress)
      }
      if (Array.isArray(obj.parts)) {
        collectPointersFromValue(obj.parts, progress)
      }
    }
  }

  const inspectImageGenMetadata = (obj: Record<string, any> | undefined) => {
    if (!obj || typeof obj !== 'object') return
    const asyncMeta = obj.image_gen_async && typeof obj.image_gen_async === 'object' ? obj.image_gen_async : undefined
    const progress =
      normalizeImageProgress(obj.estimated_progress) ??
      normalizeImageProgress(obj.progress) ??
      normalizeImageProgress(asyncMeta?.estimated_progress) ??
      normalizeImageProgress(asyncMeta?.progress)
    const promptRaw =
      (typeof obj.image_gen_prompt === 'string' && obj.image_gen_prompt) ||
      (typeof obj.dalle?.prompt === 'string' && obj.dalle.prompt) ||
      (typeof asyncMeta?.prompt === 'string' && asyncMeta.prompt) ||
      undefined
    const prompt = promptRaw ? promptRaw.trim().slice(0, 240) : undefined
    const partialB64 =
      (typeof obj.partial_image_b64 === 'string' && obj.partial_image_b64) ||
      (typeof asyncMeta?.partial_image_b64 === 'string' && asyncMeta.partial_image_b64) ||
      undefined
    if (partialB64) {
      stagePartialBase64(partialB64, progress, prompt)
    }
    const partialList = Array.isArray(obj.partial_images)
      ? obj.partial_images
      : Array.isArray(asyncMeta?.partial_images)
        ? asyncMeta.partial_images
        : undefined
    if (partialList && partialList.length > 0) {
      const latest = partialList[partialList.length - 1]
      if (typeof latest === 'string') {
        if (/^https?:\/\//i.test(latest)) stageLivePreviewSource(latest, progress)
        else if (/^(?:file-service|sediment):\/\//i.test(latest)) resolvePointerForPreview(latest, progress)
        else stagePartialBase64(latest, progress, prompt)
      } else if (latest && typeof latest === 'object') {
        const pProg = normalizeImageProgress(latest.progress) ?? normalizeImageProgress(latest.estimated_progress) ?? progress
        const b64 = latest.b64_json || latest.partial_image_b64 || latest.image_b64 || latest.data
        const url = latest.url || latest.image_url
        const ptr = latest.asset_pointer
        if (typeof b64 === 'string') stagePartialBase64(b64, pProg, prompt)
        else if (typeof ptr === 'string') resolvePointerForPreview(ptr, pProg)
        else if (typeof url === 'string') stageLivePreviewSource(url, pProg)
      }
    }
    if (typeof asyncMeta?.asset_pointer === 'string') {
      resolvePointerForPreview(asyncMeta.asset_pointer, progress)
    } else if (typeof asyncMeta?.image_url === 'string') {
      stageLivePreviewSource(asyncMeta.image_url, progress)
    }
    if (
      !partialB64 &&
      !(partialList && partialList.length > 0) &&
      (progress !== undefined || prompt || asyncMeta || obj.image_gen_title || obj.dalle)
    ) {
      emitImageGenStatus({
        status: imageGenState?.previewUrl ? 'partial' : 'generating',
        ...(progress !== undefined ? { progress } : {}),
        ...(prompt ? { prompt } : {}),
      })
    }
  }

  const emitAnswerDelta = (delta: string) => {
    if (!delta) return
    opts.markChunk()
    fullText += delta
    callbacks.onChunk(delta, fullText, {
      ...(thinkingText ? { thinkingText } : {}),
      ...(researchState ? { researchState } : {}),
      ...(toolCalls.length ? { toolCalls: [...toolCalls] } : {}),
      ...(citationMap.size ? { citations: [...citationMap.values()] } : {}),
    })
  }

  const emitThinkingDelta = (delta: string) => {
    if (!delta) return
    thinkingText += delta
    callbacks.onStatus('thinking', {
      thinkingText,
      ...(researchState ? { researchState } : {}),
    })
  }

  const absorbMetadata = (metadata: Record<string, any> | undefined) => {
    if (!metadata || typeof metadata !== 'object') return
    inspectImageGenMetadata(metadata)
    const newCites = extractCitationsFromMetadata(metadata)
    if (newCites.length) {
      for (const cite of newCites) citationMap.set(cite.url, cite)
      callbacks.onCitations?.([...citationMap.values()])
    }
    if (deepResearch && metadata.deep_research && typeof metadata.deep_research === 'object') {
      const stage = metadata.deep_research.stage || 'researching'
      researchState = {
        stage: stage === 'completed' ? 'completed' : stage === 'plan_ready' ? 'plan_ready' : 'researching',
        title: metadata.deep_research.title,
        sourcesCount: citationMap.size || undefined,
      }
    }
  }

  const flushPartialB64 = (targetPath?: string) => {
    if (targetPath !== undefined) {
      const entry = partialB64Buffers.get(targetPath)
      if (entry?.dirty && entry.data.trim().length >= 64) {
        entry.dirty = false
        stagePartialBase64(entry.data)
      }
      return
    }
    for (const entry of partialB64Buffers.values()) {
      if (entry.dirty && entry.data.trim().length >= 64) {
        entry.dirty = false
        stagePartialBase64(entry.data)
      }
    }
  }

  const updateActiveCid = (cid: string) => {
    if (opts.getConversationId() !== cid) {
      opts.setConversationId(cid)
      callbacks.onConversationUrl?.(buildChatGptUrl(cid), cid)
    }
  }

  const applyV1Op = (path: string | undefined, op: string | undefined, value: any) => {
    const isRootMessageEnvelope =
      (path === undefined || path === '' || path === '/') &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      ('message' in value || 'conversation_id' in value)
    const p = isRootMessageEnvelope ? '' : path !== undefined ? path : lastPath
    const o = op !== undefined ? op : lastOp
    if (isRootMessageEnvelope) lastPath = ''
    else if (path !== undefined) lastPath = path
    if (op !== undefined) lastOp = op

    if (!p.includes('partial_image_b64') && partialB64Buffers.size > 0) {
      flushPartialB64()
    }

    if ((!p || p === '/') && value && typeof value === 'object') {
      partialB64Buffers.clear()
      if (typeof value.conversation_id === 'string' && value.conversation_id) {
        updateActiveCid(value.conversation_id)
      }
      if (value.message && typeof value.message === 'object') {
        const msg = value.message
        activeRole = String(msg?.author?.role || 'assistant')
        activeRecipient = String(msg?.recipient || 'all')
        activeContentType = String(msg?.content?.content_type || 'text')
        activeMessageId = String(msg?.id || '')
        activeToolName = String(msg?.author?.name || activeRecipient || '')
        imageGenInputBuf = ''
        absorbMetadata(msg.metadata)
        const isImgTool = isImageGenToolName(activeToolName)
        const { text, thinking } = extractTextFromChatGptContent(msg.content)
        if (isImgTool || activeContentType === 'multimodal_text') {
          const parsedPrompt = isImgTool && activeRole !== 'tool' && text ? extractImageGenPromptFromInput(text) : undefined
          emitImageGenStatus({
            status: imageGenState?.previewUrl ? 'partial' : 'generating',
            progress: imageGenState?.progress ?? 8,
            ...(parsedPrompt ? { prompt: parsedPrompt } : {}),
          })
        }
        collectPointersFromValue(msg.content?.parts, 94)
        if (
          (activeRole === 'tool' || (activeRole === 'assistant' && activeRecipient !== 'all')) &&
          !isImgTool &&
          activeContentType !== 'multimodal_text'
        ) {
          const name = String(msg?.author?.name || activeRecipient || 'tool')
          const existing = toolCalls.find((t) => t.id === activeMessageId)
          if (!existing) {
            toolCalls.push({ id: activeMessageId || randomUUID(), name, status: 'running' })
            callbacks.onToolCall?.([...toolCalls])
          }
        }
        if (thinking) emitThinkingDelta(computeDelta(thinkingText, thinking))
        if (text && activeRole === 'assistant' && activeRecipient === 'all' && activeContentType !== 'thoughts') {
          emitAnswerDelta(computeDelta(fullText, text))
        }
      }
      return
    }

    if (p === '/conversation_id' && typeof value === 'string' && value) {
      updateActiveCid(value)
      return
    }

    if (p.startsWith('/message/metadata')) {
      if (p === '/message/metadata' && value && typeof value === 'object') {
        absorbMetadata(value)
      } else if (p.includes('partial_image_b64')) {
        if (typeof value === 'string') {
          const next = o === 'append' ? (partialB64Buffers.get(p)?.data ?? '') + value : value
          partialB64Buffers.set(p, { data: next, dirty: true })
          if (isCompleteBase64Image(next)) flushPartialB64(p)
        }
      } else if (p.includes('partial_images')) {
        inspectImageGenMetadata({ partial_images: Array.isArray(value) ? value : [value] })
      } else if (p.includes('estimated_progress') || p.endsWith('/progress')) {
        const prog = normalizeImageProgress(value)
        if (prog !== undefined) {
          emitImageGenStatus({ status: imageGenState?.previewUrl ? 'partial' : 'generating', progress: prog })
        }
      } else if (p.includes('image_gen')) {
        if (value && typeof value === 'object') inspectImageGenMetadata({ image_gen_async: value })
        else if (typeof value === 'string' && p.includes('prompt')) emitImageGenStatus({ prompt: value.slice(0, 240) })
      } else if (p.includes('content_references') || p.includes('citations')) {
        const items = Array.isArray(value) ? value : [value]
        absorbMetadata(p.includes('content_references') ? { content_references: items } : { citations: items })
      } else if (p.includes('deep_research') && value && typeof value === 'object') {
        absorbMetadata({ deep_research: value })
      }
      return
    }

    if (
      p.includes('/message/content/thoughts') ||
      (activeContentType === 'thoughts' && !p.includes('/message/content/parts'))
    ) {
      if (typeof value === 'string') {
        emitThinkingDelta(value)
      } else if (value && typeof value === 'object') {
        const chunk = [value.summary, value.content].filter(Boolean).join('\n')
        if (chunk) emitThinkingDelta(thinkingText ? `\n${chunk}` : chunk)
      }
      return
    }

    if (activeRole === 'tool' || (activeRole === 'assistant' && activeRecipient !== 'all')) {
      if (p.includes('/message/content/parts') && value && typeof value === 'object') {
        collectPointersFromValue(value, 94)
      }
      if (isImageGenToolName(activeToolName) || activeContentType === 'multimodal_text') {
        if (typeof value === 'string' && value && activeRole !== 'tool') {
          imageGenInputBuf = `${imageGenInputBuf}${value}`.slice(0, 600)
          const parsedPrompt = extractImageGenPromptFromInput(imageGenInputBuf)
          if (parsedPrompt) emitImageGenStatus({ prompt: parsedPrompt })
        }
        return
      }
      if (typeof value === 'string' && value) {
        const existing = toolCalls.find((t) => t.id === activeMessageId) ?? toolCalls.at(-1)
        if (existing) {
          if (activeRole === 'tool') existing.output = `${existing.output || ''}${value}`.slice(0, 600)
          else existing.input = `${existing.input || ''}${value}`.slice(0, 400)
          callbacks.onToolCall?.([...toolCalls])
        }
      }
      return
    }

    if (activeRole === 'assistant' && (p.includes('/message/content/parts') || p === '/message/content/text')) {
      if (typeof value === 'string') {
        if (o === 'replace') emitAnswerDelta(computeDelta(fullText, value))
        else emitAnswerDelta(value)
      } else if (Array.isArray(value)) {
        collectPointersFromValue(value, 94)
        const joined = value.filter((x) => typeof x === 'string').join('')
        if (joined) emitAnswerDelta(computeDelta(fullText, joined))
      } else if (value && typeof value === 'object') {
        collectPointersFromValue(value, 94)
      }
    }
  }

  const handleSsePayload = (raw: string) => {
    if (!raw || raw === '[DONE]') {
      flushPartialB64()
      return
    }
    let parsed: any
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    if (typeof parsed.conversation_id === 'string' && parsed.conversation_id) {
      updateActiveCid(parsed.conversation_id)
    }

    if ('v' in parsed && !('message' in parsed)) {
      if (
        (parsed.o === 'patch' && Array.isArray(parsed.v)) ||
        (Array.isArray(parsed.v) && parsed.p === undefined && parsed.o === undefined)
      ) {
        for (const patch of parsed.v) {
          if (patch && typeof patch === 'object') {
            applyV1Op(
              typeof patch.p === 'string' ? patch.p : undefined,
              typeof patch.o === 'string' ? patch.o : undefined,
              patch.v,
            )
          }
        }
        return
      }
      const explicitPath =
        typeof parsed.p === 'string'
          ? parsed.p
          : parsed.v && typeof parsed.v === 'object' && ('message' in parsed.v || 'conversation_id' in parsed.v)
            ? ''
            : undefined
      applyV1Op(explicitPath, typeof parsed.o === 'string' ? parsed.o : undefined, parsed.v)
      return
    }

    const msg = parsed.message
    if (!msg) return
    const role = msg?.author?.role
    const recipient = String(msg?.recipient || 'all')
    absorbMetadata(msg.metadata)
    collectPointersFromValue(msg.content?.parts, 94)
    if (role === 'tool' || (role === 'assistant' && recipient !== 'all')) {
      const toolName = String(msg?.author?.name || recipient || 'tool')
      const isImgTool = isImageGenToolName(toolName)
      const { text: toolOut } = extractTextFromChatGptContent(msg.content)
      if (isImgTool || msg?.content?.content_type === 'multimodal_text') {
        const parsedPrompt = isImgTool && role !== 'tool' && toolOut ? extractImageGenPromptFromInput(toolOut) : undefined
        emitImageGenStatus({
          status: imageGenState?.previewUrl ? 'partial' : 'generating',
          progress: imageGenState?.progress ?? 12,
          ...(parsedPrompt ? { prompt: parsedPrompt } : {}),
        })
        return
      }
      const existing = toolCalls.find((t) => t.id === msg.id)
      if (existing) {
        existing.status = role === 'tool' ? 'done' : 'running'
        if (toolOut) {
          if (role === 'tool') existing.output = toolOut.slice(0, 600)
          else existing.input = toolOut.slice(0, 400)
        }
      } else {
        toolCalls.push({
          id: String(msg.id || randomUUID()),
          name: toolName,
          status: role === 'tool' ? 'done' : 'running',
          ...(toolOut ? (role === 'tool' ? { output: toolOut.slice(0, 600) } : { input: toolOut.slice(0, 400) }) : {}),
        })
      }
      callbacks.onToolCall?.([...toolCalls])
      return
    }
    if (role !== 'assistant') return
    if (msg?.content?.content_type === 'multimodal_text') {
      emitImageGenStatus({
        status: imageGenState?.previewUrl ? 'partial' : 'generating',
        progress: imageGenState?.progress ?? 20,
      })
    }

    const { text, thinking } = extractTextFromChatGptContent(msg.content)
    if (typeof msg.id === 'string' && msg.id) activeMessageId = msg.id
    if (thinking && thinking !== thinkingText) {
      emitThinkingDelta(computeDelta(thinkingText, thinking))
    }
    if (text && text !== fullText) {
      emitAnswerDelta(computeDelta(fullText, text))
    }
  }

  return {
    handleSsePayload,
    flushPartialB64,
    emitAnswerDelta,
    emitImageGenStatus,
    stageLivePreviewSource,
    getFullText: () => fullText,
    setFullText: (next: string) => {
      fullText = next
    },
    getThinkingText: () => thinkingText,
    setThinkingText: (next: string) => {
      thinkingText = next
    },
    getResearchState: () => researchState,
    setResearchState: (next: ChatsResearchState | undefined) => {
      researchState = next
    },
    getActiveMessageId: () => activeMessageId,
    hasImageActivity: () => sawImageGenActivity,
    toolCalls,
    citationMap,
    generatedAssetPointers,
    stagedPointerMap,
    pendingImageTasks,
  }
}
