import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { APP_HOME } from '../../shared/protocol'

type NapiCanvasModule = typeof import('@napi-rs/canvas')
let cachedNapiCanvas: NapiCanvasModule | null = null
function resolveEsmRequireAnchor(): string {
  const stackUrl = new Error().stack?.match(/file:\/\/[^\s)]+?(?=:\d+:\d+\)?$)/m)?.[0]
  return stackUrl ?? path.join(process.cwd(), 'package.json')
}

function loadNapiCanvas(): NapiCanvasModule {
  if (!cachedNapiCanvas) {
    const req = typeof require === 'function' ? require : createRequire(resolveEsmRequireAnchor())
    cachedNapiCanvas = req(['@napi-rs', 'canvas'].join('/')) as NapiCanvasModule
  }
  return cachedNapiCanvas
}
import type { MessageVisualCard, VisualCardJumpTarget } from '../../shared/visual-cards'
import type { CaptureHighlight, CaptureRecord, CaptureRegion } from '../../shared/visual-capture'
import { atomicJson, readJson } from '../atomic-file'
import { authorize, callerEmployee, isAppAdministrator, requestContext } from '../authorization'
import { writeAtomicCacheFile } from '../cache-lru'
import { getChannelPost } from '../channels'
import { loadChannelPosts } from '../channel-content'
import { publishGroupVisual } from '../chat-groups'
import { publishDirectVisual } from '../direct-messages'
import { safeLstat } from '../fs/path-guard'

export type VisualHtmlRenderOptions = {
  html: string
  width: number
  height?: number
  maxHeight?: number
  scrollStitch?: boolean
  region?: CaptureRegion
  backgroundColor?: string
}

export type VisualHtmlRenderResult = {
  png: Buffer
  width: number
  height: number
}

type VisualHtmlRenderer = (options: VisualHtmlRenderOptions) => Promise<VisualHtmlRenderResult>

let electronHtmlRenderer: VisualHtmlRenderer | null = null
export function setVisualHtmlRenderer(renderer: VisualHtmlRenderer | null): void {
  electronHtmlRenderer = renderer
}

export type CaptureIndexState = {
  version: 1
  records: CaptureRecord[]
}

const captureRoot = () => path.join(APP_HOME, 'captures')
const captureIndexFile = () => path.join(captureRoot(), 'index.json')

export function readCaptureIndex(): CaptureIndexState {
  return readJson<CaptureIndexState>(
    captureIndexFile(),
    () => ({ version: 1, records: [] }),
    (v) => (v as CaptureIndexState)?.version === 1 && Array.isArray((v as CaptureIndexState)?.records),
  )
}

export function saveCaptureRecord(record: CaptureRecord): void {
  fs.mkdirSync(captureRoot(), { recursive: true, mode: 0o700 })
  const state = readCaptureIndex()
  state.records = [record, ...state.records.filter((r) => r.captureId !== record.captureId)].slice(0, 300)
  atomicJson(captureIndexFile(), state, true)
}

export type FallbackSpec = {
  title: string
  subtitle?: string
  badge?: string
  theme: 'light' | 'dark'
  width: number
  lines: string[]
  images?: string[]
  annotation?: string
  highlight?: CaptureHighlight
  region?: CaptureRegion
}

export async function renderFallbackPng(spec: FallbackSpec): Promise<VisualHtmlRenderResult> {
  const { createCanvas, loadImage } = loadNapiCanvas()
  const dark = spec.theme === 'dark'
  const width = Math.max(360, Math.min(1600, spec.width))
  const pad = 24
  const cardW = width - pad * 2
  const wrapped: string[] = []
  const maxChars = Math.max(24, Math.floor((cardW - 44) / 9))
  for (const raw of spec.lines) {
    const clean = String(raw || '')
    if (!clean) {
      wrapped.push('')
      continue
    }
    let cur = ''
    for (const ch of clean) {
      cur += ch
      if (cur.length >= maxChars) {
        wrapped.push(cur)
        cur = ''
      }
    }
    if (cur) wrapped.push(cur)
  }
  const visibleLines = wrapped.slice(0, 42)
  const loadedImages: Array<Awaited<ReturnType<typeof loadImage>>> = []
  for (const dataUrl of (spec.images ?? []).slice(0, 4)) {
    try {
      const base64 = dataUrl.split(',')[1]
      if (base64) loadedImages.push(await loadImage(Buffer.from(base64, 'base64')))
    } catch {}
  }
  const imgBlockH = loadedImages.length ? (loadedImages.length === 1 ? 220 : 180) + 16 : 0
  const annoH = spec.annotation ? 44 : 0
  const height = Math.max(260, Math.min(3200, pad * 2 + annoH + 92 + visibleLines.length * 22 + imgBlockH + 24))
  const scale = 2
  const canvas = createCanvas(width * scale, height * scale)
  const ctx = canvas.getContext('2d')
  ctx.scale(scale, scale)

  // Background
  ctx.fillStyle = dark ? '#0f1320' : '#f4f6fb'
  ctx.fillRect(0, 0, width, height)

  let y = pad
  if (spec.annotation) {
    ctx.fillStyle = dark ? '#272c4a' : '#eef2ff'
    ctx.fillRect(pad, y, cardW, 34)
    ctx.fillStyle = dark ? '#c7d2fe' : '#312e81'
    ctx.font = '600 13px sans-serif'
    ctx.fillText(`* ${spec.annotation.slice(0, 88)}`, pad + 14, y + 21)
    y += 44
  }

  // Main card
  const cardH = height - y - pad
  ctx.fillStyle = dark ? '#1a1f2e' : '#ffffff'
  ctx.fillRect(pad, y, cardW, cardH)
  ctx.strokeStyle = dark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.10)'
  ctx.lineWidth = 1
  ctx.strokeRect(pad + 0.5, y + 0.5, cardW - 1, cardH - 1)

  // Header
  ctx.fillStyle = '#6366f1'
  ctx.fillRect(pad + 20, y + 18, 38, 38)
  ctx.fillStyle = '#ffffff'
  ctx.font = '700 16px sans-serif'
  ctx.fillText(Array.from(spec.title || 'A')[0] || 'A', pad + 32, y + 43)

  ctx.fillStyle = dark ? '#f8fafc' : '#0f172a'
  ctx.font = '700 16px sans-serif'
  ctx.fillText(spec.title.slice(0, 64), pad + 70, y + 34)

  if (spec.subtitle) {
    ctx.fillStyle = dark ? '#94a3b8' : '#64748b'
    ctx.font = '400 12px sans-serif'
    ctx.fillText(spec.subtitle.slice(0, 86), pad + 70, y + 53)
  }

  if (spec.badge) {
    const bw = Math.min(160, spec.badge.length * 9 + 20)
    ctx.fillStyle = dark ? 'rgba(99,102,241,0.28)' : '#eef2ff'
    ctx.fillRect(pad + cardW - bw - 18, y + 20, bw, 24)
    ctx.fillStyle = dark ? '#c7d2fe' : '#4338ca'
    ctx.font = '600 11px sans-serif'
    ctx.fillText(spec.badge.slice(0, 18), pad + cardW - bw - 8, y + 36)
  }

  // Body lines
  let ty = y + 84
  ctx.fillStyle = dark ? '#e2e8f0' : '#1e293b'
  ctx.font = '400 13.5px sans-serif'
  for (const line of visibleLines) {
    if (line) ctx.fillText(line, pad + 20, ty)
    ty += 22
  }

  // Embedded images
  if (loadedImages.length) {
    const cols = loadedImages.length === 1 ? 1 : 2
    const tileW = (cardW - 40 - (cols - 1) * 10) / cols
    const tileH = loadedImages.length === 1 ? 210 : 165
    for (let i = 0; i < loadedImages.length; i++) {
      const col = i % cols
      const row = Math.floor(i / cols)
      if (row > 0 && cols === 2 && i >= 2) break
      const ix = pad + 20 + col * (tileW + 10)
      const iy = ty + 8
      ctx.drawImage(loadedImages[i], ix, iy, tileW, tileH)
    }
  }

  if (spec.highlight?.box) {
    const b = spec.highlight.box
    ctx.strokeStyle = spec.highlight.color || '#f59e0b'
    ctx.lineWidth = 3
    ctx.strokeRect(b.x, b.y, b.width, b.height)
  }

  // Optional region crop
  if (spec.region) {
    const rx = Math.max(0, Math.min(width - 16, spec.region.x))
    const ry = Math.max(0, Math.min(height - 16, spec.region.y))
    const rw = Math.max(16, Math.min(width - rx, spec.region.width))
    const rh = Math.max(16, Math.min(height - ry, spec.region.height))
    const cropped = createCanvas(rw * scale, rh * scale)
    const cctx = cropped.getContext('2d')
    cctx.drawImage(canvas, rx * scale, ry * scale, rw * scale, rh * scale, 0, 0, rw * scale, rh * scale)
    return { png: cropped.toBuffer('image/png'), width: rw, height: rh }
  }

  return { png: canvas.toBuffer('image/png'), width, height }
}

export async function renderVisualPng(
  html: string,
  fallback: FallbackSpec,
  options: { width: number; height?: number; maxHeight?: number; scrollStitch?: boolean; region?: CaptureRegion; theme: 'light' | 'dark' },
): Promise<VisualHtmlRenderResult & { renderer: 'electron-offscreen' | 'canvas-headless' }> {
  if (electronHtmlRenderer) {
    try {
      const rendered = await electronHtmlRenderer({
        html,
        width: options.width,
        height: options.height,
        maxHeight: options.maxHeight,
        scrollStitch: options.scrollStitch,
        region: options.region,
        backgroundColor: options.theme === 'dark' ? '#0f1320' : '#f4f6fb',
      })
      return { ...rendered, renderer: 'electron-offscreen' }
    } catch {
      // Fall back smoothly to headless canvas if Electron renderer is unavailable.
    }
  }
  const rendered = await renderFallbackPng({ ...fallback, region: options.region })
  return { ...rendered, renderer: 'canvas-headless' }
}

export async function persistCapture(
  kind: CaptureRecord['kind'],
  png: Buffer,
  width: number,
  height: number,
  renderer: CaptureRecord['renderer'],
  source: Record<string, unknown>,
  deepLink?: VisualCardJumpTarget,
): Promise<CaptureRecord> {
  const captureId = 'cap_' + crypto.randomUUID()
  const dir = path.join(captureRoot(), 'files')
  const filePath = path.join(dir, `${captureId}.png`)
  await writeAtomicCacheFile(filePath, png, 0o600)
  const sha256 = crypto.createHash('sha256').update(png).digest('hex')
  const caller = callerEmployee()
  const record: CaptureRecord = {
    captureId,
    kind,
    mimeType: 'image/png',
    width,
    height,
    bytes: png.length,
    sha256,
    filePath,
    renderer,
    createdAt: Date.now(),
    ...(caller ? { authorId: caller.id } : {}),
    source,
    ...(deepLink ? { deepLink } : {}),
  }
  saveCaptureRecord(record)
  return record
}

export async function deliverVisualToConversation(
  conversation: string,
  options: {
    text?: string
    pngBuffers?: Array<{ name: string; buffer: Buffer }>
    visualCards?: MessageVisualCard[]
    clientMessageId?: string
  },
): Promise<{ conversation: string; messageId: string; cardId?: string }> {
  if (conversation.startsWith('employee:')) {
    const employeeId = conversation.slice('employee:'.length)
    const sent = await publishDirectVisual(employeeId, options)
    return { conversation, messageId: sent.id, cardId: options.visualCards?.[0]?.id }
  }
  if (conversation.startsWith('group:')) {
    const groupId = conversation.slice('group:'.length)
    const sent = await publishGroupVisual(groupId, options)
    return { conversation, messageId: sent.id, cardId: options.visualCards?.[0]?.id }
  }
  throw Error('sendTo.conversation must start with employee: or group:')
}


export async function readCapture(args: { captureId: string; includeBase64?: boolean }) {
  authorize('capture.read', args)
  const principal = requestContext().principal
  const state = readCaptureIndex()
  const record = state.records.find((r) => r.captureId === args.captureId)
  if (!record) throw Error('Unknown captureId: ' + args.captureId)
  if (!isAppAdministrator(principal)) {
    const caller = callerEmployee(principal)
    const isAuthor = caller && record.authorId === caller.id
    const channelId = typeof record.source?.channelId === 'string' ? record.source.channelId : undefined
    const postIds = record.source?.postIds
    if (channelId && Array.isArray(postIds) && postIds.length) {
      await loadChannelPosts(postIds)
      authorize('capture.read', args)
      for (const id of postIds) if (getChannelPost(id).channelId !== channelId) throw Error('Capture source moved to another channel')
    } else if (!isAuthor) throw Error('Forbidden: capture belongs to another scope')
  }
  const st = args.includeBase64 ? safeLstat(record.filePath) : undefined
  const base64 = st && !st.isSymbolicLink() && st.isFile() ? fs.readFileSync(record.filePath).toString('base64') : undefined
  return { ...record, ...(base64 ? { base64 } : {}) }
}

