import fs from 'node:fs'
import type http from 'node:http'
import path from 'node:path'
import { Readable as NodeReadable, pipeline } from 'node:stream'
import { isAppAdministrator } from '../application-authority'
import { getChatsConfig, getChatsRuntime, resolveChatsAttachment } from '../chats'
import { isInside, safeLstat } from '../fs/path-guard'
import { mediaAvailable } from '../media'
import { mediaResponse } from '../media-response'
import { handleRequest } from '../server'
import type { RequestContext } from '../../shared/management'
import type { WebAuth, WebSession } from './auth'
import { httpFailure, pipeAuthorized, type StreamTracker } from './http-utils'

export type MediaSessionGrant = {
  session: WebSession
  context: RequestContext
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.wasm': 'application/wasm', '.bcmap': 'application/octet-stream', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.ico': 'image/x-icon',
}

const STATIC_CSP =
  "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"

const UUID_ONLY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function assertSafeAttachmentEntry(attachmentsRoot: string, storedName: string): void {
  if (!fs.existsSync(attachmentsRoot)) return
  const realRoot = fs.realpathSync(attachmentsRoot)
  if (/[\\/]/.test(storedName) || storedName === '.' || storedName === '..') return
  const directCandidate = path.resolve(realRoot, storedName)
  if (!isInside(realRoot, directCandidate, { allowEqual: false })) return
  const directStat = safeLstat(directCandidate)
  if (directStat) {
    if (directStat.isSymbolicLink() || !directStat.isFile()) {
      throw httpFailure('Attachment must be a regular non-symlink file', 403, 'FORBIDDEN')
    }
    return
  }
  if (UUID_ONLY_RE.test(storedName)) {
    const prefix = `${storedName.toLowerCase()}-`
    const match = fs.readdirSync(realRoot).find((entry) => entry.toLowerCase().startsWith(prefix))
    if (match) {
      const matchedStat = safeLstat(path.join(realRoot, match))
      if (matchedStat && (matchedStat.isSymbolicLink() || !matchedStat.isFile())) {
        throw httpFailure('Attachment must be a regular non-symlink file', 403, 'FORBIDDEN')
      }
    }
  }
}

export async function serveMediaRoute(params: {
  req: http.IncomingMessage; res: http.ServerResponse; url: URL
  current: { context: RequestContext; session?: WebSession }; auth: WebAuth
  mediaSessions: Map<string, MediaSessionGrant>; streams: StreamTracker
}): Promise<void> {
  const { req, res, url, current, auth, mediaSessions, streams } = params
  const id = url.pathname.slice('/api/media/'.length)
  const grant = mediaSessions.get(id)
  if (current.session && grant?.session !== current.session) {
    throw httpFailure('Media preview does not belong to this browser session', 403, 'FORBIDDEN')
  }
  const valid = () =>
    mediaAvailable(id) && (!current.session || (auth.valid(current.session) && mediaSessions.get(id)?.session === current.session))
  const response = await mediaResponse(
    { method: req.method ?? 'GET', headers: new Headers(req.headers.range ? { range: req.headers.range } : {}) },
    id,
    (cmd, args) => handleRequest({ cmd, args }, current.context),
    valid,
  )
  res.setHeader('cross-origin-resource-policy', 'same-origin')
  res.writeHead(response.status, Object.fromEntries(response.headers))
  if (!response.body) { res.end(); return }
  const source = NodeReadable.fromWeb(response.body as any)
  streams.track(res, valid, () => { source.destroy(); res.end() })
  pipeAuthorized(source, res, valid)
}

export function serveChatsAttachmentRoute(params: {
  req: http.IncomingMessage; res: http.ServerResponse; url: URL
  current: { context: RequestContext; session?: WebSession }; auth: WebAuth; streams: StreamTracker
}): void {
  const { req, res, url, current, auth, streams } = params
  if (!isAppAdministrator(current.context.principal)) {
    throw httpFailure('Only the user or Secretary may read Chats attachments', 403, 'FORBIDDEN')
  }
  let storedName: string
  try { storedName = decodeURIComponent(url.pathname.slice('/api/chats-attachments/'.length)) }
  catch { throw httpFailure('Invalid attachment path', 400) }
  if (!storedName || storedName.includes('\0')) throw httpFailure('Attachment not found', 404, 'NOT_FOUND')
  let attachmentsRoot: string
  try { attachmentsRoot = getChatsRuntime().config.attachmentsDir }
  catch { attachmentsRoot = getChatsConfig().attachmentsDir }
  assertSafeAttachmentEntry(attachmentsRoot, storedName)
  let resolved: { fullPath: string; mimeType: string; name: string }
  try { resolved = resolveChatsAttachment(storedName, { allowAbsolute: false }) }
  catch { throw httpFailure('Attachment not found', 404, 'NOT_FOUND') }
  const leafStat = safeLstat(resolved.fullPath)
  if (!leafStat) throw httpFailure('Attachment not found', 404, 'NOT_FOUND')
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw httpFailure('Attachment must be a regular non-symlink file', 403, 'FORBIDDEN')
  }
  if (!isInside(attachmentsRoot, resolved.fullPath, { allowEqual: false, realpath: true })) {
    throw httpFailure('Attachment escapes attachments root', 403, 'FORBIDDEN')
  }
  let fd: number
  try { fd = fs.openSync(resolved.fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)) }
  catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') throw httpFailure('Attachment cannot be a symbolic link', 403, 'FORBIDDEN')
    throw httpFailure('Attachment not found', 404, 'NOT_FOUND')
  }
  let fstat: fs.Stats
  try {
    fstat = fs.fstatSync(fd)
    if (!fstat.isFile()) throw httpFailure('Attachment must be a regular file', 403, 'FORBIDDEN')
  } catch (err) {
    try { fs.closeSync(fd) } catch {}
    throw err
  }
  res.writeHead(200, {
    'content-type': resolved.mimeType, 'content-length': String(fstat.size),
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin',
  })
  if (req.method === 'HEAD') { fs.closeSync(fd); res.end(); return }
  const source = fs.createReadStream(resolved.fullPath, { fd, autoClose: true })
  const valid = () => !current.session || auth.valid(current.session)
  streams.track(res, valid, () => { source.destroy(); res.end() })
  pipeAuthorized(source, res, valid)
}

export async function serveDownloadRoute(params: {
  res: http.ServerResponse
  url: URL
  current: { context: RequestContext; session?: WebSession }
  auth: WebAuth
}): Promise<void> {
  const { res, url, current, auth } = params
  if (!isAppAdministrator(current.context.principal)) {
    throw httpFailure('Only the user may download a file', 403, 'FORBIDDEN')
  }
  let from: any
  try {
    from = JSON.parse(url.searchParams.get('from') ?? 'null')
  } catch {
    throw httpFailure('Invalid download source')
  }
  const info = await handleRequest({ cmd: 'transfer.download-info', args: { from } }, current.context)
  const name = info.name ?? (String(from?.path ?? 'download').split(/[\\/]/).pop() || 'download')
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': String(info.bytes),
    'cache-control': 'no-store',
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    'x-content-type-options': 'nosniff',
  })
  let stopped = false
  res.on('close', () => {
    stopped = true
  })
  for (let offset = 0; offset < info.bytes && !stopped && !res.destroyed; ) {
    if (current.session && !auth.valid(current.session)) {
      throw httpFailure('Login expired during download', 401, 'UNAUTHENTICATED')
    }
    const chunk = await handleRequest(
      { cmd: 'transfer.download-chunk', args: { from, offset, modifiedAt: info.modifiedAt } },
      current.context,
    )
    if (stopped || res.destroyed) return
    const bytes = Buffer.from(chunk.data, 'base64')
    if (!bytes.length) throw Error('File ended before the advertised size')
    offset += bytes.length
    if (!res.write(bytes) && !stopped && !res.destroyed) {
      await new Promise<void>((resolve) => {
        const done = () => {
          res.off('drain', done)
          res.off('close', done)
          resolve()
        }
        res.once('drain', done)
        res.once('close', done)
      })
    }
  }
  if (!res.destroyed) res.end()
}

export function serveStaticRendererAsset(req: http.IncomingMessage, res: http.ServerResponse, url: URL, renderer: string): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw httpFailure('Method not allowed', 405, 'METHOD_NOT_ALLOWED')
  }
  let relative: string
  try {
    relative = decodeURIComponent(url.pathname)
  } catch {
    throw httpFailure('Invalid resource path', 400)
  }
  const file = path.resolve(renderer, `.${relative === '/' ? '/index.html' : relative}`)
  if (file !== path.join(renderer, 'index.html') && !file.startsWith(renderer + path.sep)) {
    throw httpFailure('Invalid resource path', 403, 'FORBIDDEN')
  }
  const stat = safeLstat(file)
  if (!stat || (!stat.isFile() && !stat.isSymbolicLink())) {
    throw httpFailure('Resource not found', 404, 'NOT_FOUND')
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw httpFailure('Resource not found', 404, 'NOT_FOUND')
  }
  if (!isInside(renderer, file, { allowEqual: false, realpath: true })) {
    throw httpFailure('Resource outside renderer', 403, 'FORBIDDEN')
  }
  res.writeHead(200, {
    'content-type': MIME_BY_EXT[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': file.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600',
    'x-content-type-options': 'nosniff',
    'content-security-policy': STATIC_CSP,
  })
  // Paint the requested shell before deferred scripts or styles have loaded.
  const theme = url.searchParams.get('theme')
  if (req.method === 'HEAD') res.end()
  else if (file === path.join(renderer, 'index.html') && (theme === 'light' || theme === 'dark')) {
    const dark = theme === 'dark'
    const attributes = `data-shell-theme="${theme}" data-theme="${dark ? 'black' : 'white'}" style="background:${dark ? '#141414' : '#fff'}"`
    res.end(fs.readFileSync(file, 'utf8').replace('data-theme="violet"', attributes))
  } else {
    pipeline(fs.createReadStream(file), res, (err) => {
      if (err && !res.destroyed) res.destroy()
    })
  }
}
