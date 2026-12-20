import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  ChatConnectorItem,
  ChatProviderModelOption,
  ChatToolCall,
} from '../../../shared/chats'
import { DEFAULT_APP_HOME } from '../../../shared/core-paths'
import type { NativeFetchInit, NativeFetchResponse, NativeWebHost } from '../../bot-bridge/native-host'
import {
  buildChatGptUrl,
  CHATGPT_BACKEND,
  CHATGPT_ORIGIN,
  extractCitationsFromMetadata,
  extractTextFromChatGptContent,
  isImageGenToolName,
  type ChatGptSessionCache,
} from './chatgpt-constants'
import { buildViewIife } from './js-eval'
import type {
  NativeConversationHistory,
  NativeConversationMessage,
  NativeSendRequest,
} from './types'

export async function fetchChatGptJsonViaWarmView<T = Record<string, any>>(
  host: NativeWebHost,
  url: string,
  viewKey: string,
): Promise<T | null> {
  if (!host.isAvailable()) return null
  try {
    await host.ensureView(viewKey, 'chatgpt', `${CHATGPT_ORIGIN}/`)
    const res = await host.executeInView<{ ok: boolean; status: number; bodyText?: string }>(
      viewKey,
      buildViewIife(
        `async (targetUrl) => {
          try {
            const sessResp = await fetch('/api/auth/session', { credentials: 'include' });
            const sess = sessResp.ok ? await sessResp.json().catch(() => ({})) : {};
            const token = typeof sess?.accessToken === 'string' ? sess.accessToken : '';
            const accountId = sess?.account?.id || sess?.user?.account_id || '';
            const headers = { accept: 'application/json' };
            if (token) headers.authorization = 'Bearer ' + token;
            if (accountId) headers['chatgpt-account-id'] = accountId;
            const resp = await fetch(targetUrl, { credentials: 'include', headers });
            const bodyText = await resp.text();
            return { ok: resp.ok, status: resp.status, bodyText };
          } catch {
            return { ok: false, status: 0 };
          }
        }`,
        url,
      ),
    )
    if (!res?.ok || !res.bodyText) return null
    return JSON.parse(res.bodyText) as T
  } catch {
    return null
  }
}

export function parseChatGptModelsResponse(
  bodyText: string,
  modelSlugByName: Map<string, string>,
): { models: ChatProviderModelOption[]; currentModel: string } {
  const models: ChatProviderModelOption[] = []
  const data = JSON.parse(bodyText || '{}') as {
    models?: Array<{ slug?: string; title?: string; description?: string }>
  }
  const seenNames = new Set<string>()
  const isInternalSlug = (slug: string, title: string) =>
    /-wm$/i.test(slug) ||
    /^chatgpt_alpha_/i.test(slug) ||
    /reserved_gate|multisys_rollout|canary|internal_test/i.test(`${slug} ${title}`)
  for (const item of data.models ?? []) {
    const slug = String(item?.slug || '').trim()
    const rawName = String(item?.title || slug).trim()
    if (!slug || !rawName) continue
    if (isInternalSlug(slug, rawName)) continue
    let name = rawName
    if (seenNames.has(name.toLowerCase())) {
      if (/-instant$/i.test(slug) && !/\binstant\b/i.test(name)) name = `${rawName} Instant`
      else if (/-thinking$/i.test(slug) && !/\bthinking\b/i.test(name)) name = `${rawName} Thinking`
      else if (/-t?-?mini$/i.test(slug) && !/\b(mini|luna)\b/i.test(name)) name = `${rawName} Mini`
      else continue
    }
    if (seenNames.has(name.toLowerCase())) continue
    seenNames.add(name.toLowerCase())
    modelSlugByName.set(name.toLowerCase(), slug)
    modelSlugByName.set(rawName.toLowerCase(), modelSlugByName.get(rawName.toLowerCase()) || slug)
    modelSlugByName.set(slug.toLowerCase(), slug)
    models.push({
      id: slug,
      name,
      description: typeof item?.description === 'string' ? item.description : '',
      selected: models.length === 0,
    })
  }
  return { models, currentModel: models[0]?.name || '' }
}

export function readLocalCodexFallbackSession(): ChatGptSessionCache | null {
  const envHome = process.env.AEXUS_BOT_HOME?.trim()
  if (envHome) {
    try {
      if (path.resolve(envHome) !== path.resolve(DEFAULT_APP_HOME)) return null
    } catch {
      return null
    }
  }
  if (process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS === '1') return null
  try {
    const codexRoot = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex')
    const authPath = path.join(codexRoot, 'auth.json')
    if (!fsSync.existsSync(authPath)) return null
    const data = JSON.parse(fsSync.readFileSync(authPath, 'utf8')) as Record<string, any>
    const tokens = data?.tokens && typeof data.tokens === 'object' ? data.tokens : {}
    const accessToken = typeof tokens.access_token === 'string' ? tokens.access_token.trim() : ''
    if (!accessToken || accessToken.split('.').length !== 3) return null
    const payloadRaw = accessToken.split('.')[1]
    const padded = payloadRaw + '='.repeat((4 - (payloadRaw.length % 4)) % 4)
    const claims = JSON.parse(Buffer.from(padded, 'base64url').toString('utf8')) as Record<string, any>
    const expMs = typeof claims.exp === 'number' ? claims.exp * 1000 : Date.now() + 30 * 60_000
    if (expMs <= Date.now() + 60_000) return null
    const authClaims =
      claims['https://api.openai.com/auth'] && typeof claims['https://api.openai.com/auth'] === 'object'
        ? (claims['https://api.openai.com/auth'] as Record<string, any>)
        : {}
    const accountId =
      (typeof tokens.account_id === 'string' && tokens.account_id.trim()) ||
      (typeof authClaims.chatgpt_account_id === 'string' && authClaims.chatgpt_account_id.trim()) ||
      undefined
    const email = typeof claims.email === 'string' ? claims.email : undefined
    return {
      accessToken,
      accountId,
      email,
      expiresAt: Math.min(expMs, Date.now() + 4 * 60 * 1000),
    }
  } catch {
    return null
  }
}

export function absorbChatGptConnectorPayload(
  data: Record<string, any> | null,
  registerItem: (raw: {
    remoteId?: string
    name?: string
    description?: string
    kind?: ChatConnectorItem['kind']
  }) => void,
): void {
  if (!data) return
  const absorbGizmoList = (list: unknown) => {
    if (!Array.isArray(list)) return
    for (const entry of list) {
      const g = (entry as any)?.resource?.gizmo || (entry as any)?.gizmo || entry
      const rawName = String(g?.display?.name || g?.name || g?.title || '').trim()
      const rawId = String(g?.id || '').trim()
      if (!rawName) continue
      registerItem({
        remoteId: rawId || undefined,
        name: rawName,
        description:
          typeof g?.display?.description === 'string'
            ? g.display.description.slice(0, 140)
            : typeof g?.description === 'string'
              ? g.description.slice(0, 140)
              : undefined,
        kind: rawId.startsWith('g-') ? 'app' : 'connector',
      })
    }
  }

  const absorbConnectorList = (list: unknown) => {
    if (!Array.isArray(list)) return
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const c = (entry as any)?.connector || (entry as any)?.app || entry
      const rawName = String(
        c?.display_name || c?.displayName || c?.name || c?.title || c?.label || c?.slug || '',
      ).trim()
      const rawId = String(c?.id || c?.connector_id || c?.app_id || '').trim()
      if (!rawName) continue
      if (c?.connected === false || c?.is_connected === false || c?.status === 'disconnected') continue
      registerItem({
        remoteId: rawId || undefined,
        name: rawName,
        description: typeof c?.description === 'string' ? c.description.slice(0, 140) : undefined,
        kind: 'connector',
      })
    }
  }

  absorbGizmoList(data?.gizmos)
  absorbGizmoList(data?.recent)
  absorbGizmoList(data?.pinned)
  absorbGizmoList(data?.sidebar_gizmos)
  absorbGizmoList(data?.items)
  if (Array.isArray(data?.categories)) {
    for (const cat of data.categories) {
      absorbGizmoList(cat?.gizmos)
      absorbGizmoList(cat?.list?.items)
    }
  }
  absorbConnectorList(data?.connectors)
  absorbConnectorList(data?.connectors_list)
  absorbConnectorList(data?.user_connectors)
  absorbConnectorList(data?.mcp_connectors)
  absorbConnectorList(data?.links)
  absorbConnectorList(data?.connected_apps)
  absorbConnectorList(data?.apps)
  absorbConnectorList(data?.results)
  if (Array.isArray(data)) {
    absorbConnectorList(data)
    absorbGizmoList(data)
  }
}

export async function parseChatGptConversationData(opts: {
  host: NativeWebHost
  conversationId: string
  data: Record<string, any>
  lastNodeByConversation: Map<string, string>
  resolveFileServiceImages: (host: NativeWebHost, rawText: string) => Promise<string>
}): Promise<NativeConversationHistory> {
  const { host, conversationId, data, lastNodeByConversation, resolveFileServiceImages } = opts
  const mapping = (data.mapping || {}) as Record<string, any>
  const currentNode = typeof data.current_node === 'string' ? data.current_node : ''
  if (conversationId && currentNode) {
    if (lastNodeByConversation.size > 200) {
      const oldest = lastNodeByConversation.keys().next().value
      if (oldest) lastNodeByConversation.delete(oldest)
    }
    lastNodeByConversation.set(conversationId, currentNode)
  }

  const chain: any[] = []
  const visited = new Set<string>()
  let cursor = currentNode
  while (cursor && mapping[cursor] && !visited.has(cursor)) {
    visited.add(cursor)
    chain.push(mapping[cursor])
    cursor = mapping[cursor].parent
  }
  chain.reverse()

  const messages: NativeConversationMessage[] = []
  let pendingThinking = ''
  let pendingToolCalls: ChatToolCall[] = []
  let currentModel = ''

  for (const node of chain) {
    const msg = node?.message
    if (!msg) continue
    const role = msg?.author?.role
    const recipient = String(msg?.recipient || 'all')
    const { text, thinking } = extractTextFromChatGptContent(msg.content)
    const citations = extractCitationsFromMetadata(msg.metadata)
    const modelSlug = typeof msg?.metadata?.model_slug === 'string' ? msg.metadata.model_slug : undefined
    if (modelSlug) currentModel = modelSlug

    if (role === 'user') {
      if (text.trim()) {
        messages.push({
          role: 'user',
          text: text.trim(),
          ...(typeof msg.create_time === 'number' ? { created: msg.create_time } : {}),
        })
      }
      pendingThinking = ''
      pendingToolCalls = []
      continue
    }

    if (role === 'tool') {
      const toolName = String(msg?.author?.name || 'tool')
      if (!isImageGenToolName(toolName) && msg?.content?.content_type !== 'multimodal_text') {
        pendingToolCalls.push({
          id: String(msg.id || randomUUID()),
          name: toolName,
          status: 'done',
          ...(text.trim() ? { output: text.trim().slice(0, 600) } : {}),
        })
      }
      continue
    }

    if (role === 'assistant') {
      if (thinking) {
        pendingThinking = pendingThinking ? `${pendingThinking}\n\n${thinking}` : thinking
      }
      if (recipient !== 'all' && text.trim()) {
        if (!isImageGenToolName(recipient)) {
          pendingToolCalls.push({
            id: String(msg.id || randomUUID()),
            name: recipient,
            status: 'done',
            input: text.trim().slice(0, 400),
          })
        }
        continue
      }
      if (text.trim()) {
        const prev = messages.at(-1)
        if (prev && prev.role === 'assistant') {
          prev.text = `${prev.text}\n\n${text.trim()}`.trim()
          if (pendingThinking) prev.thinkingText = pendingThinking
          if (pendingToolCalls.length) prev.toolCalls = [...(prev.toolCalls ?? []), ...pendingToolCalls]
          if (citations.length) prev.citations = [...(prev.citations ?? []), ...citations]
        } else {
          messages.push({
            role: 'assistant',
            text: text.trim(),
            ...(typeof msg.create_time === 'number' ? { created: msg.create_time } : {}),
            ...(modelSlug ? { modelId: modelSlug } : {}),
            ...(pendingThinking ? { thinkingText: pendingThinking } : {}),
            ...(pendingToolCalls.length ? { toolCalls: [...pendingToolCalls] } : {}),
            ...(citations.length ? { citations } : {}),
          })
        }
        pendingThinking = ''
        pendingToolCalls = []
      }
    }
  }

  for (const msg of messages) {
    if (msg.text.includes('file-service://') || msg.text.includes('sediment://')) {
      msg.text = await resolveFileServiceImages(host, msg.text)
    }
  }

  return {
    providerId: 'chatgpt',
    title: String(data.title || 'ChatGPT Conversation'),
    url: buildChatGptUrl(conversationId),
    remoteConversationId: conversationId,
    ...(currentModel ? { currentModel } : {}),
    messages,
  }
}

export async function resolveChatGptFileServiceImages(opts: {
  host: NativeWebHost
  rawText: string
  fallbackDomImageUrls?: string[]
  stagedPointerMap?: Map<string, string>
  session?: ChatGptSessionCache | null
  fetchWithAuthRetry: (
    host: NativeWebHost,
    url: string,
    init?: Omit<NativeFetchInit, 'headers'> & { headers?: Record<string, string> },
  ) => Promise<{ res: NativeFetchResponse; session: ChatGptSessionCache }>
  stageChatGptImage: (
    host: NativeWebHost,
    imageUrl: string,
    session?: ChatGptSessionCache | null,
  ) => Promise<string | null>
}): Promise<string> {
  const { host, rawText, fallbackDomImageUrls, stagedPointerMap, fetchWithAuthRetry, stageChatGptImage } = opts
  if (!rawText.includes('file-service://') && !rawText.includes('sediment://')) return rawText
  let out = rawText
  const pointerRe = /!\[([^\]]*)\]\(((?:file-service|sediment):\/\/([a-zA-Z0-9_-]+))\)/g
  const matches = [...out.matchAll(pointerRe)]
  const usedFallbacks = new Set<string>()
  let activeSession = opts.session ?? null
  for (const match of matches) {
    const alt = match[1] || 'image'
    const fullPointer = match[2]
    const fileId = match[3]
    if (!fileId) continue
    const preStaged = stagedPointerMap?.get(fullPointer) || stagedPointerMap?.get(fileId)
    if (preStaged) {
      out = out.replace(match[0], `![${alt}](${preStaged})`)
      continue
    }
    let stagedUrl: string | null = null
    try {
      const { res: dlMeta, session: sess } = await fetchWithAuthRetry(
        host,
        `${CHATGPT_BACKEND}/files/${encodeURIComponent(fileId)}/download`,
        { method: 'GET', headers: { accept: 'application/json' }, timeoutMs: 10_000 },
      )
      activeSession = sess
      if (dlMeta.ok) {
        const info = JSON.parse(dlMeta.bodyText || '{}') as { download_url?: string }
        if (info.download_url) {
          stagedUrl = await stageChatGptImage(host, info.download_url, activeSession)
        }
      }
    } catch {
      // Best-effort download API lookup; continue to fallback paths.
    }
    if (!stagedUrl && fallbackDomImageUrls?.length) {
      const matchedDom =
        fallbackDomImageUrls.find((u) => !usedFallbacks.has(u) && u.includes(fileId)) ??
        fallbackDomImageUrls.find((u) => !usedFallbacks.has(u))
      if (matchedDom) {
        usedFallbacks.add(matchedDom)
        stagedUrl = await stageChatGptImage(host, matchedDom, activeSession)
      }
    }
    if (!stagedUrl) {
      try {
        stagedUrl = await stageChatGptImage(
          host,
          `${CHATGPT_BACKEND}/estuary/content?id=${encodeURIComponent(fileId)}`,
          activeSession,
        )
      } catch {
        // Best-effort estuary endpoint fallback.
      }
    }
    if (stagedUrl) {
      stagedPointerMap?.set(fullPointer, stagedUrl)
      stagedPointerMap?.set(fileId, stagedUrl)
      out = out.replace(match[0], `![${alt}](${stagedUrl})`)
    }
  }
  return out
}

export async function uploadChatGptAttachments(opts: {
  host: NativeWebHost
  attachments: NativeSendRequest['attachments']
  fetchWithAuthRetry: (
    host: NativeWebHost,
    url: string,
    init?: Omit<NativeFetchInit, 'headers'> & { headers?: Record<string, string> },
  ) => Promise<{ res: NativeFetchResponse; session: ChatGptSessionCache }>
}): Promise<Array<{ id: string; name: string; mimeType: string; size: number; isImage: boolean }>> {
  const { host, attachments, fetchWithAuthRetry } = opts
  const uploaded: Array<{ id: string; name: string; mimeType: string; size: number; isImage: boolean }> = []
  for (const item of attachments) {
    const buf = await fs.readFile(item.path)
    const { res: initRes } = await fetchWithAuthRetry(host, `${CHATGPT_BACKEND}/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        file_name: item.name,
        file_size: buf.byteLength,
        use_case: item.isImage ? 'multimodal' : 'my_files',
      }),
      timeoutMs: 15000,
    })
    if (!initRes.ok) {
      throw new Error(`ChatGPT attachment upload init failed (HTTP ${initRes.status})`)
    }
    const initData = JSON.parse(initRes.bodyText || '{}') as { file_id?: string; upload_url?: string }
    if (!initData.file_id || !initData.upload_url) {
      throw new Error('ChatGPT did not return an attachment upload URL.')
    }
    const putRes = await host.fetchInSession('chatgpt', initData.upload_url, {
      method: 'PUT',
      headers: {
        'x-ms-blob-type': 'BlockBlob',
        'content-type': item.mimeType || 'application/octet-stream',
      },
      body: new Uint8Array(buf),
      credentials: 'omit',
      timeoutMs: 30000,
    })
    if (!putRes.ok) {
      throw new Error(`ChatGPT attachment upload failed (HTTP ${putRes.status})`)
    }
    const { res: uploadedRes } = await fetchWithAuthRetry(
      host,
      `${CHATGPT_BACKEND}/files/${encodeURIComponent(initData.file_id)}/uploaded`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
        timeoutMs: 15000,
      },
    )
    if (!uploadedRes.ok) {
      throw new Error(`ChatGPT attachment confirmation failed (HTTP ${uploadedRes.status})`)
    }
    uploaded.push({
      id: initData.file_id,
      name: item.name,
      mimeType: item.mimeType,
      size: buf.byteLength,
      isImage: Boolean(item.isImage),
    })
  }
  return uploaded
}
