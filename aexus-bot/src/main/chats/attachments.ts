import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicWrite } from '../atomic-file'
import { detectImageFormat } from '../image-format'
import type { ChatAttachmentDescriptor, ChatReplyDocument } from '../../shared/chats'
import { guessMimeType } from './web-features'

export const MAX_ATTACHMENT_BYTES = 40 * 1024 * 1024

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UUID_PREFIX_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(.+)$/i
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

export function sanitizeAttachmentName(name: string): string {
  const raw = String(name || 'attachment.bin')
  const base = raw.split(/[\\/]/).filter(Boolean).pop() || 'attachment.bin'
  const cleaned = base.replace(/[/\\:*?"<>|]/g, '_').replace(/^\.+/, '').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'attachment.bin'
  }
  return cleaned
}

const MIME_TO_IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
}

function defaultAttachmentName(mimeType?: string): string {
  const normalized = String(mimeType || '').split(';')[0].trim().toLowerCase()
  const ext = MIME_TO_IMAGE_EXT[normalized]
  if (ext) return `pasted-image.${ext}`
  if (normalized.startsWith('image/')) return 'pasted-image.png'
  return 'attachment.bin'
}

function decodeStrictBase64(raw: string): { buf: Buffer; dataUriMime?: string } {
  let payload = raw.trim()
  let dataUriMime: string | undefined
  if (/^data:/i.test(payload)) {
    const match = /^data:([^,;\s]*)(?:;[^,\s]*)*;base64,(.*)$/is.exec(payload)
    if (!match) {
      throw Error('Invalid dataBase64: unsupported data URI')
    }
    dataUriMime = match[1]?.trim().toLowerCase() || undefined
    payload = match[2]
  }
  payload = payload.replace(/\s+/g, '')
  if (!payload) {
    throw Error('Attachment content cannot be empty')
  }
  if (payload.length % 4 !== 0 || !STRICT_BASE64_RE.test(payload)) {
    throw Error('Invalid dataBase64: malformed base64 payload')
  }
  const buf = Buffer.from(payload, 'base64')
  if (buf.length === 0) {
    throw Error('Attachment content cannot be empty')
  }
  return { buf, dataUriMime }
}

export function stageAttachment(
  input: { name?: string; mimeType?: string; dataBase64?: string; path?: string },
  attachmentsDir: string,
): ChatAttachmentDescriptor {
  let buf: Buffer
  let fallbackName = 'attachment.bin'
  let resolvedMimeHint = input.mimeType || ''
  if (input.dataBase64 !== undefined) {
    if (typeof input.dataBase64 !== 'string') {
      throw Error('Invalid dataBase64: expected base64 string')
    }
    const decoded = decodeStrictBase64(input.dataBase64)
    buf = decoded.buf
    if (!resolvedMimeHint && decoded.dataUriMime) {
      resolvedMimeHint = decoded.dataUriMime
    }
    const trimmedName = typeof input.name === 'string' ? input.name.trim() : ''
    fallbackName = trimmedName || defaultAttachmentName(resolvedMimeHint)
  } else if (typeof input.path === 'string' && input.path.trim().length > 0) {
    const resolvedSrc = path.resolve(input.path)
    const stat = fs.statSync(resolvedSrc)
    if (!stat.isFile()) {
      throw Error('Attachment path must reference a regular file')
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw Error(`Attachment exceeds ${MAX_ATTACHMENT_BYTES} byte limit`)
    }
    buf = fs.readFileSync(resolvedSrc)
    const trimmedName = typeof input.name === 'string' ? input.name.trim() : ''
    fallbackName = trimmedName || path.basename(resolvedSrc)
  } else {
    throw Error('Provide name + dataBase64 or path for attachment upload')
  }

  return storeBytes(attachmentsDir,buf,fallbackName,resolvedMimeHint)
}

function storeBytes(attachmentsDir:string, buf:Buffer, fallbackName:string, resolvedMimeHint='') {
  fs.mkdirSync(attachmentsDir,{recursive:true,mode:0o700})
  const realDir = fs.realpathSync(attachmentsDir)
  if (buf.length === 0) {
    throw Error('Attachment content cannot be empty')
  }
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw Error(`Attachment exceeds ${MAX_ATTACHMENT_BYTES} byte limit`)
  }

  const rawName = sanitizeAttachmentName(fallbackName)
  const id = randomUUID()
  const storedName = `${id}-${rawName}`
  const fullPath = path.resolve(realDir, storedName)
  if (!fullPath.startsWith(realDir + path.sep)) {
    throw Error('Invalid attachment filename')
  }

  atomicWrite(fullPath,buf,{fsync:'background'})
  const mimeType = guessMimeType(fullPath, resolvedMimeHint)
  const isImage = mimeType.startsWith('image/')

  return {
    id,
    name: rawName,
    storedName,
    path: fullPath,
    mimeType,
    size: buf.length,
    url: `/api/chats-attachments/${encodeURIComponent(storedName)}`,
    isImage,
  }
}

// Only materialize embedded raster bytes. A link in page text never grants access
// to a local file or causes Core to make a request to an arbitrary URL.
export function archiveReplyImages(markdown: string, dir: string) {
  const files = new Map<string,ChatReplyDocument>()
  if (!markdown.includes('data:image/')) return {text:markdown,documents:[] as ChatReplyDocument[]}
  const inline = /```[\s\S]*?(?:```|$)|`[^`\n]*`|!\[([^\]\n]*)\]\(data:image\/(?:png|jpe?g|webp|gif|avif);base64,([A-Za-z0-9+/]+={0,2})\)/g
  const text = markdown.replace(inline,(original,alt:string,data:string) => {
    if (!data || data.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3)*4) return original
    const bytes = Buffer.from(data,'base64')
    const format = detectImageFormat(bytes)
    if (!format || bytes.length > MAX_ATTACHMENT_BYTES || !['.png','.jpg','.webp','.gif','.avif'].includes(format.ext)) return original
    const digest = createHash('sha256').update(bytes).digest('hex')
    const id = [digest.slice(0,8),digest.slice(8,12),digest.slice(12,16),digest.slice(16,20),digest.slice(20,32)].join('-')
    const name = 'image-'+digest.slice(32,44)+format.ext
    const storedName = id+'-'+name
    const file = path.join(dir,storedName)
    const url = '/api/chats-attachments/'+storedName
    if (!files.has(id)) {
      const existing = fs.lstatSync(file,{throwIfNoEntry:false})
      if (existing && !existing.isFile()) throw Error('Invalid saved response image')
      if (existing?.size !== bytes.length) atomicWrite(file,bytes,{fsync:'background'})
      files.set(id,{id,name,attachment:{id,name,storedName,path:file,mimeType:format.mime,size:bytes.length,url,isImage:true}})
    }
    return `![${alt}](${url})`
  })
  return {text,documents:[...files.values()]}
}

export async function stageReplyDocument(name:string, content:string | Uint8Array, dir:string) {
  const buf = typeof content === 'string' ? decodeStrictBase64(content).buf : Buffer.from(content.buffer,content.byteOffset,content.byteLength)
  if (!buf.length || buf.length > 20*1024*1024) throw Error('文档为空或超过 20 MB。')
  const ext = path.extname(name).toLowerCase()
  if (ext === '.pdf') {
    if (!buf.subarray(0,5).equals(Buffer.from('%PDF-'))) throw Error('网页返回的内容不是 PDF。')
  } else {
    const required:Record<string,string> = {'.docx':'word/document.xml','.xlsx':'xl/workbook.xml','.pptx':'ppt/presentation.xml'}
    const JSZip = (await import('jszip')).default
    const archive = await JSZip.loadAsync(buf)
    if (!required[ext] || !archive.file(required[ext]) || !archive.file('[Content_Types].xml')) throw Error('文档格式与扩展名不符。')
  }
  return storeBytes(dir,buf,name)
}

export function resolveStagedAttachment(
  storedNameOrPath: string,
  attachmentsDir: string,
  opts: { allowAbsolute?: boolean } = {},
): { id: string; storedName: string; fullPath: string; mimeType: string; name: string } {
  const value = String(storedNameOrPath || '').trim()
  if (!value) throw Error('Attachment reference cannot be empty')

  const realDir = fs.existsSync(attachmentsDir) ? fs.realpathSync(attachmentsDir) : path.resolve(attachmentsDir)
  const allowAbsolute = opts.allowAbsolute !== false
  let candidate: string

  if (path.isAbsolute(value)) {
    if (!allowAbsolute) {
      throw Error('Attachment path escapes staging directory')
    }
    candidate = path.resolve(value)
  } else {
    if (
      /[\\/]/.test(value) ||
      value === '.' ||
      value === '..' ||
      /%(?:2e|2f|5c)/i.test(value)
    ) {
      throw Error('Attachment path escapes staging directory')
    }
    candidate = path.resolve(realDir, value)
    if (!fs.existsSync(candidate) && UUID_RE.test(value) && fs.existsSync(realDir)) {
      const prefix = `${value.toLowerCase()}-`
      const match = fs.readdirSync(realDir).find((entry) => entry.toLowerCase().startsWith(prefix))
      if (match) {
        candidate = path.resolve(realDir, match)
      }
    }
  }

  if (!candidate.startsWith(realDir + path.sep)) {
    throw Error('Attachment path escapes staging directory')
  }

  if (!fs.existsSync(candidate)) {
    throw Error(`Attachment not found: ${value}`)
  }
  const realFile = fs.realpathSync(candidate)
  if (!realFile.startsWith(realDir + path.sep) || !fs.statSync(realFile).isFile()) {
    throw Error('Attachment path escapes staging directory')
  }

  const storedName = path.basename(realFile)
  const parts = UUID_PREFIX_RE.exec(storedName)
  return {
    id: parts ? parts[1] : storedName,
    storedName,
    fullPath: realFile,
    mimeType: guessMimeType(realFile),
    name: parts ? parts[2] : storedName,
  }
}
