import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { APP_HOME } from '../shared/core-paths'
import { pruneDiskCacheDir, writeAtomicCacheFile } from './cache-lru'
import { workspacePath } from './files'
import { detectImageFormat } from './image-format'
import type { FileEndpoint } from './transfers'

const execFileAsync = promisify(execFile)

const THUMBNAIL_EXTS = new Set(['.pptx', '.ppt', '.key', '.pdf'])
export const MAX_THUMBNAIL_SOURCE_BYTES = 128 * 1024 * 1024
export const MAX_EMBEDDED_THUMBNAIL_BYTES = 16 * 1024 * 1024
export const FILE_THUMBNAIL_CACHE_LIMITS = {
  maxBytes: 200 * 1024 * 1024,
  maxFiles: 1000,
} as const

const WORKER_TIMEOUT_MS = 8_000
const MAX_CONCURRENT_WORKERS = 2

const inFlight = new Map<string, Promise<FileThumbnailResult>>()
let activeWorkers = 0
const workerWaiters: Array<() => void> = []

export type FileThumbnailResult =
  | { supported: true; mimeType: string; data: string; cached: boolean }
  | { supported: false; remote?: boolean; reason?: string }

let cachedJszipPath: string | undefined
function resolveJszipPath(): string {
  if (cachedJszipPath) return cachedJszipPath
  try {
    if (typeof require === 'function' && typeof require.resolve === 'function') {
      cachedJszipPath = require.resolve('jszip')
      return cachedJszipPath
    }
  } catch {
    // Fall back to createRequire when running as ESM in tests.
  }
  const stackUrl = new Error().stack?.match(/file:\/\/[^\s)]+?(?=:\d+:\d+\)?$)/m)?.[0]
  const req = createRequire(stackUrl ?? path.join(process.cwd(), 'package.json'))
  cachedJszipPath = req.resolve('jszip')
  return cachedJszipPath
}

const THUMBNAIL_WORKER_CODE = `
'use strict';
const fsp = require('node:fs/promises');
const { parentPort, workerData } = require('node:worker_threads');

(async () => {
  const { filePath, jszipPath, maxSourceBytes, maxEmbeddedBytes } = workerData;
  const st = await fsp.lstat(filePath);
  if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > maxSourceBytes) {
    parentPort.postMessage({ ok: false });
    return;
  }
  const JSZip = require(jszipPath || 'jszip');
  const raw = await fsp.readFile(filePath);
  const zip = await JSZip.loadAsync(raw);
  const candidates = ['docProps/thumbnail.jpeg', 'docProps/thumbnail.jpg', 'docProps/thumbnail.png'];
  let entry = null;
  for (const name of candidates) {
    const found = zip.file(name);
    if (found && !found.dir) {
      entry = found;
      break;
    }
  }
  if (!entry) {
    const matchKey = Object.keys(zip.files).find((k) => /^docprops\\/thumbnail\\.(?:jpe?g|png)$/i.test(k));
    if (matchKey && !zip.files[matchKey].dir) entry = zip.files[matchKey];
  }
  if (!entry) {
    parentPort.postMessage({ ok: false });
    return;
  }
  const declaredSize = entry._data && typeof entry._data.uncompressedSize === 'number' ? entry._data.uncompressedSize : 0;
  if (declaredSize > maxEmbeddedBytes) {
    parentPort.postMessage({ ok: false, reason: 'Embedded thumbnail exceeds size limit' });
    return;
  }
  const arr = await entry.async('uint8array');
  if (!arr || arr.byteLength <= 0 || arr.byteLength > maxEmbeddedBytes) {
    parentPort.postMessage({ ok: false });
    return;
  }
  const copy = arr.byteOffset === 0 && arr.byteLength === arr.buffer.byteLength ? arr : arr.slice();
  parentPort.postMessage({ ok: true, bytes: copy }, [copy.buffer]);
})().catch((err) => {
  try {
    parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
  } catch {}
});
`

export function fileThumbnailCacheDir(): string {
  return path.join(APP_HOME, 'cache', 'file-thumbnails')
}

async function ensureCacheDir(): Promise<string> {
  const dir = fileThumbnailCacheDir()
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}

async function generateQuickLookPng(filePath: string, size = 720): Promise<Buffer | null> {
  if (process.platform !== 'darwin') return null
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aexus-thumb-'))
  try {
    await execFileAsync('qlmanage', ['-t', '-s', String(size), '-o', tmpDir, filePath], {
      timeout: 6500,
      maxBuffer: 2 * 1024 * 1024,
    })
    const entries = (await fsp.readdir(tmpDir)).filter((name) => name.toLowerCase().endsWith('.png'))
    if (!entries.length) return null
    const buf = await fsp.readFile(path.join(tmpDir, entries[0]))
    if (buf.length <= 0 || buf.length > MAX_EMBEDDED_THUMBNAIL_BYTES) return null
    const fmt = detectImageFormat(buf)
    return fmt?.mime === 'image/png' ? buf : null
  } catch {
    return null
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function runThumbnailWorker(filePath: string): Promise<Uint8Array | null> {
  if (activeWorkers >= MAX_CONCURRENT_WORKERS) {
    await new Promise<void>((resolve) => workerWaiters.push(resolve))
  } else {
    activeWorkers += 1
  }
  try {
    const jszipPath = resolveJszipPath()
    return await new Promise<Uint8Array | null>((resolve) => {
      let settled = false
      let worker: Worker | null = null
      const finish = (value: Uint8Array | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (worker) {
          void worker.terminate().catch(() => {})
        }
        resolve(value)
      }
      const timer = setTimeout(() => finish(null), WORKER_TIMEOUT_MS)
      timer.unref()
      try {
        worker = new Worker(THUMBNAIL_WORKER_CODE, {
          eval: true,
          workerData: {
            filePath,
            jszipPath,
            maxSourceBytes: MAX_THUMBNAIL_SOURCE_BYTES,
            maxEmbeddedBytes: MAX_EMBEDDED_THUMBNAIL_BYTES,
          },
          stdout: true,
          stderr: true,
          resourceLimits: {
            maxOldGenerationSizeMb: 256,
            stackSizeMb: 4,
          },
        })
        worker.stdout.resume()
        worker.stderr.resume()
        worker.once('message', (msg: any) => {
          if (msg?.ok && msg.bytes instanceof Uint8Array) {
            finish(msg.bytes)
          } else {
            finish(null)
          }
        })
        worker.once('error', () => finish(null))
        worker.once('exit', () => finish(null))
      } catch {
        finish(null)
      }
    })
  } finally {
    const next = workerWaiters.shift()
    if (next) next()
    else activeWorkers = Math.max(0, activeWorkers - 1)
  }
}

export async function extractEmbeddedPptxThumbnail(
  filePath: string,
): Promise<{ buf: Buffer; mimeType: string; ext: string } | null> {
  if (path.extname(filePath).toLowerCase() !== '.pptx') return null
  try {
    const raw = await runThumbnailWorker(filePath)
    if (!raw || raw.byteLength <= 0 || raw.byteLength > MAX_EMBEDDED_THUMBNAIL_BYTES) return null
    const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
    const fmt = detectImageFormat(buf)
    if (!fmt || (fmt.mime !== 'image/png' && fmt.mime !== 'image/jpeg')) return null
    return {
      buf,
      mimeType: fmt.mime,
      ext: fmt.mime === 'image/png' ? '.png' : '.jpg',
    }
  } catch {
    return null
  }
}

async function readCachedThumbnail(cachedPath: string, mimeType: string): Promise<FileThumbnailResult | null> {
  try {
    const st = await fsp.lstat(cachedPath)
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_EMBEDDED_THUMBNAIL_BYTES) return null
    const buf = await fsp.readFile(cachedPath)
    const fmt = detectImageFormat(buf)
    if (!fmt || fmt.mime !== mimeType) return null
    const now = new Date()
    void fsp.utimes(cachedPath, now, now).catch(() => {})
    return { supported: true, mimeType, data: buf.toString('base64'), cached: true }
  } catch {
    return null
  }
}

async function persistThumbnailCache(dir: string, targetPath: string, buf: Buffer): Promise<void> {
  try {
    await writeAtomicCacheFile(targetPath, buf, 0o600)
    void pruneDiskCacheDir(dir, FILE_THUMBNAIL_CACHE_LIMITS).catch(() => {})
  } catch {
    // Transient or read-only cache errors never fail thumbnail generation.
  }
}

async function buildThumbnail(fullPath: string, cacheKey: string): Promise<FileThumbnailResult> {
  const dir = await ensureCacheDir()
  const pngPath = path.join(dir, `${cacheKey}.png`)
  const jpgPath = path.join(dir, `${cacheKey}.jpg`)

  const cachedPng = await readCachedThumbnail(pngPath, 'image/png')
  if (cachedPng) return cachedPng
  const cachedJpg = await readCachedThumbnail(jpgPath, 'image/jpeg')
  if (cachedJpg) return cachedJpg

  if (path.extname(fullPath).toLowerCase() === '.pptx') {
    const embedded = await extractEmbeddedPptxThumbnail(fullPath)
    if (embedded) {
      const target = embedded.ext === '.png' ? pngPath : jpgPath
      await persistThumbnailCache(dir, target, embedded.buf)
      return { supported: true, mimeType: embedded.mimeType, data: embedded.buf.toString('base64'), cached: false }
    }
  }

  const qlBuf = await generateQuickLookPng(fullPath)
  if (qlBuf) {
    await persistThumbnailCache(dir, pngPath, qlBuf)
    return { supported: true, mimeType: 'image/png', data: qlBuf.toString('base64'), cached: false }
  }

  return { supported: false, reason: 'No thumbnail could be rendered for this document' }
}

/** Generate or read a cached slide/document thumbnail for an authorized local Core-host file. */
export async function generateFileThumbnail(endpoint: FileEndpoint): Promise<FileThumbnailResult> {
  const ext = path.extname(endpoint.name ?? endpoint.path).toLowerCase()
  if (!THUMBNAIL_EXTS.has(ext)) return { supported: false, reason: 'Unsupported thumbnail file type' }
  if (endpoint.remote) return { supported: false, remote: true, reason: 'Remote cloud host files are not thumbnailed automatically' }

  await endpoint.validate?.('copy-info', { path: endpoint.path })
  const fullPath = workspacePath(endpoint.root, endpoint.path)
  const stat = await fsp.lstat(fullPath)
  if (stat.isSymbolicLink() || !stat.isFile()) return { supported: false, reason: 'Not a regular file' }
  if (stat.size <= 0 || stat.size > MAX_THUMBNAIL_SOURCE_BYTES) return { supported: false, reason: 'File too large for thumbnailing' }

  const cacheKey = crypto
    .createHash('sha256')
    .update(`${fullPath}\0${Math.trunc(stat.mtimeMs)}\0${stat.size}`)
    .digest('hex')
    .slice(0, 24)

  const existing = inFlight.get(cacheKey)
  if (existing) return existing

  const task = buildThumbnail(fullPath, cacheKey).finally(() => {
    inFlight.delete(cacheKey)
  })
  inFlight.set(cacheKey, task)
  return task
}
