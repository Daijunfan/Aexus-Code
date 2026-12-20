import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BotFile } from '../../shared/bot-workers'
import { isUsingIsolatedTestHome } from './native-host'
import type { BotTransportMessage } from './transport'

export const SESSION_EXPIRY_BUFFER_MS = 60_000

export type DotSession = {
  accessToken: string
  userId?: string
  accountId?: string
  expiresAtMs: number
}

export type DotRawFileLike = {
  id?: string
  attachment_id?: string
  file_id?: string
  asset_pointer?: string
  name?: string
  file_name?: string
  mime_type?: string
  mimeType?: string
  size?: number
  size_bytes?: number
  url?: string
  download_url?: string
  image_metadata?: { width?: number; height?: number } | null
}

export type DotRawAttachment = DotRawFileLike & {
  type?: string
  file?: DotRawFileLike | null
  image?: DotRawFileLike | null
  media?: DotRawFileLike | null
}

export type DotRawMessage = {
  id: string
  account_user_id?: string
  created_at?: string
  request_id?: string
  reply_to?: string
  author_name?: string
  content?: {
    text?: string
    parts?: Array<string | (DotRawAttachment & { text?: string })>
    attachments?: DotRawAttachment[]
  }
  attachments?: DotRawAttachment[]
  metadata?: {
    attachments?: DotRawAttachment[]
  }
}

export type DotWsFrame = {
  type?: string
  id?: string | number
  topic_id?: string
  reply?: unknown
  payload?: {
    type?: string
    payload?: {
      room_id?: string
      typing?: boolean
      source?: { role?: string }
      threads?: Array<{ is_active?: boolean; turn_status?: string; stream_state?: string }>
      message?: DotRawMessage
    }
  }
}

const dotDigest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function isDotAssistantMessage(msg: DotRawMessage | undefined | null): boolean {
  return typeof msg?.account_user_id === 'string' && msg.account_user_id.startsWith('calpico-member-')
}

export function isDotUserMessage(msg: DotRawMessage | undefined | null, userId?: string): boolean {
  if (!msg?.account_user_id) return false
  if (userId && msg.account_user_id === userId) return true
  return msg.account_user_id.startsWith('user-')
}

export function extractDotMessageText(msg: DotRawMessage | undefined | null): string {
  const content = msg?.content
  if (!content) return ''
  if (typeof content.text === 'string') return content.text
  if (Array.isArray(content.parts)) {
    return content.parts
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

export function inferMimeFromFilename(name?: string): string | undefined {
  if (!name) return undefined
  const ext = name.split('.').at(-1)?.toLowerCase()
  switch (ext) {
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'bmp':
      return 'image/bmp'
    case 'avif':
      return 'image/avif'
    case 'svg':
      return 'image/svg+xml'
    case 'pdf':
      return 'application/pdf'
    default:
      return undefined
  }
}

export function detectImageMimeFromBytes(bytes: Buffer): string | undefined {
  if (!bytes || bytes.length < 4) return undefined
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii')
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
  }
  return undefined
}

export function normalizeMimeType(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const clean = raw.split(';')[0]?.trim().toLowerCase()
  return clean || undefined
}

export function defaultImageName(mimeType?: string): string {
  switch (normalizeMimeType(mimeType)) {
    case 'image/jpeg':
      return 'image.jpg'
    case 'image/webp':
      return 'image.webp'
    case 'image/gif':
      return 'image.gif'
    case 'image/avif':
      return 'image.avif'
    default:
      return 'image.png'
  }
}

export function extractDotMessageFiles(msg: DotRawMessage): BotFile[] {
  const files: BotFile[] = []
  const seen = new Set<string>()
  const pushFile = (raw: DotRawAttachment) => {
    const nested =
      (raw.file && typeof raw.file === 'object' ? raw.file : undefined) ??
      (raw.image && typeof raw.image === 'object' ? raw.image : undefined) ??
      (raw.media && typeof raw.media === 'object' ? raw.media : undefined)

    const assetPointer = nested?.asset_pointer || raw.asset_pointer
    const downloadUrl = nested?.download_url || nested?.url || raw.download_url || raw.url
    const rawName = nested?.name || nested?.file_name || raw.name || raw.file_name
    const rawMime = normalizeMimeType(nested?.mime_type || nested?.mimeType || raw.mime_type || raw.mimeType)
    const sizeCandidates = [nested?.size_bytes, nested?.size, raw.size_bytes, raw.size]
    const positiveSize = sizeCandidates.find((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)

    const hasFileMetadata = Boolean(
      raw.file_id ||
        nested?.file_id ||
        nested?.id ||
        assetPointer ||
        downloadUrl ||
        rawName ||
        rawMime ||
        positiveSize,
    )
    if (!hasFileMetadata) return

    const fileId =
      raw.file_id || nested?.file_id || nested?.id || raw.id || raw.attachment_id || assetPointer || ''
    if (!fileId || seen.has(fileId)) return
    seen.add(fileId)

    const mimeType =
      rawMime && rawMime !== 'application/octet-stream'
        ? rawMime
        : inferMimeFromFilename(rawName) || rawMime
    const name = rawName || (mimeType?.startsWith('image/') ? defaultImageName(mimeType) : 'attachment')
    const bytes = positiveSize ?? 0
    files.push({
      id: fileId,
      name,
      bytes: Math.max(0, bytes),
      ...(mimeType ? { mimeType } : {}),
      remotePath: JSON.stringify({
        messageId: msg.id,
        fileId,
        ...(assetPointer ? { assetPointer } : {}),
        ...(downloadUrl ? { downloadUrl } : {}),
      }),
    })
  }

  for (const list of [msg.content?.attachments, msg.attachments, msg.metadata?.attachments]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === 'object') pushFile(item)
      }
    }
  }
  if (Array.isArray(msg.content?.parts)) {
    for (const part of msg.content.parts) {
      if (part && typeof part === 'object' && (part.asset_pointer || part.file_id || part.file || part.image || part.media)) {
        pushFile(part)
      }
    }
  }
  return files
}

export function normalizeDotMessage(msg: DotRawMessage, userId?: string): BotTransportMessage | null {
  if (!msg?.id) return null
  const text = extractDotMessageText(msg)
  const files = extractDotMessageFiles(msg)
  if (!text.trim() && !files.length) return null

  const dot = isDotAssistantMessage(msg)
  const self = isDotUserMessage(msg, userId)
  if (!dot && !self) return null

  const parsedCreated = msg.created_at ? Date.parse(msg.created_at) : Number.NaN
  const createdAt = Number.isFinite(parsedCreated) ? parsedCreated : Date.now()
  return {
    id: msg.id,
    revision: dotDigest([text, files]),
    cursor: msg.id,
    role: dot ? 'assistant' : 'user',
    text,
    createdAt,
    visibleTimestamp: Number.isFinite(parsedCreated),
    ...(msg.author_name ? { authorName: msg.author_name } : {}),
    ...(msg.request_id ? { requestId: msg.request_id } : {}),
    files,
  }
}

export function readLocalCodexSession(): DotSession | null {
  if (isUsingIsolatedTestHome() || process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS === '1') return null
  try {
    const codexRoot = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex')
    const authPath = path.join(codexRoot, 'auth.json')
    if (!fs.existsSync(authPath)) return null
    const data = JSON.parse(fs.readFileSync(authPath, 'utf8')) as Record<string, any>
    const tokens = data?.tokens && typeof data.tokens === 'object' ? data.tokens : {}
    const accessToken = typeof tokens.access_token === 'string' ? tokens.access_token.trim() : ''
    if (!accessToken || accessToken.split('.').length !== 3) return null
    const payloadRaw = accessToken.split('.')[1]
    const padded = payloadRaw + '='.repeat((4 - (payloadRaw.length % 4)) % 4)
    const claims = JSON.parse(Buffer.from(padded, 'base64url').toString('utf8')) as Record<string, any>
    const expiresAtMs = typeof claims.exp === 'number' ? claims.exp * 1000 : Date.now() + 30 * 60_000
    if (expiresAtMs <= Date.now() + SESSION_EXPIRY_BUFFER_MS) return null
    const authClaims =
      claims['https://api.openai.com/auth'] && typeof claims['https://api.openai.com/auth'] === 'object'
        ? (claims['https://api.openai.com/auth'] as Record<string, any>)
        : {}
    const accountId =
      (typeof tokens.account_id === 'string' && tokens.account_id.trim()) ||
      (typeof authClaims.chatgpt_account_id === 'string' && authClaims.chatgpt_account_id.trim()) ||
      undefined
    const userId =
      (typeof authClaims.chatgpt_user_id === 'string' && authClaims.chatgpt_user_id.trim()) ||
      (typeof authClaims.user_id === 'string' && authClaims.user_id.trim()) ||
      undefined
    return { accessToken, accountId, userId, expiresAtMs }
  } catch {
    return null
  }
}

export function isValidDotRoomId(value: string | undefined | null): value is string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return Boolean(trimmed) && !trimmed.startsWith('browser_') && !trimmed.includes('~')
}
