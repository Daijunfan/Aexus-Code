import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_HOME } from '../../shared/core-paths'
import { ExtensionBridgeServer } from './ext-ws-server'
import { getNativeWebHost } from './native-host'
import { ChatSkillStore } from './skills'

export const DEFAULT_BOT_EXT_HOST = '127.0.0.1'
export const DEFAULT_BOT_EXT_PORT = 19528

export type BotRuntime = {
  rootDir: string
  skills: ChatSkillStore
  extBridge: ExtensionBridgeServer
  boundExtPort: number
}

let activeRuntime: BotRuntime | null = null
let startupPromise: Promise<BotRuntime> | null = null
let runtimeListening = false

function parsePort(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (Number.isInteger(n) && n >= 0 && n <= 65535) return n
  return fallback
}

function resolveBotRootDir(): string {
  const appHome = process.env.AEXUS_BOT_HOME || APP_HOME
  // Keep `chats-web` path so existing user skills.json & composer-options.json remain seamlessly preserved.
  return path.join(appHome, 'chats-web')
}

export function startBotRuntime(): Promise<BotRuntime> {
  if (startupPromise) return startupPromise
  if (activeRuntime && runtimeListening) return Promise.resolve(activeRuntime)

  const runtime: BotRuntime = activeRuntime ?? (() => {
    const rootDir = resolveBotRootDir()
    return {
      rootDir,
      skills: new ChatSkillStore(rootDir),
      extBridge: new ExtensionBridgeServer(),
      boundExtPort: 0,
    }
  })()
  activeRuntime = runtime

  const host = process.env.AEXUS_BOT_CHATS_EXT_HOST || DEFAULT_BOT_EXT_HOST
  const port = parsePort(process.env.AEXUS_BOT_CHATS_EXT_PORT, DEFAULT_BOT_EXT_PORT)
  const disableExt =
    process.env.AEXUS_BOT_CHATS_FIXTURE === '1' ||
    process.env.AEXUS_BOT_CHATS_DISABLE_EXT === '1'

  startupPromise = (async () => {
    if (!disableExt) {
      runtime.boundExtPort = await runtime.extBridge.listen(host, port, '/ext-ws')
    }
    runtimeListening = true
    return runtime
  })()

  return startupPromise
}

export async function ensureBotRuntime(): Promise<BotRuntime> {
  if (activeRuntime && runtimeListening && !startupPromise) return activeRuntime
  if (startupPromise) return startupPromise
  return startBotRuntime()
}

export function getBotRuntime(): BotRuntime {
  if (!activeRuntime) {
    // Lazily initialize skills + bridge synchronously for sync readers (e.g., sendBotMessage skill resolution)
    const rootDir = resolveBotRootDir()
    activeRuntime = {
      rootDir,
      skills: new ChatSkillStore(rootDir),
      extBridge: new ExtensionBridgeServer(),
      boundExtPort: 0,
    }
  }
  return activeRuntime
}

export function getExtensionPairingToken(): string | null {
  const bridge = (activeRuntime ?? getBotRuntime()).extBridge as ExtensionBridgeServer & {
    pairingToken?: unknown
  }
  if (typeof bridge.pairingToken === 'string' && bridge.pairingToken.trim()) {
    return bridge.pairingToken.trim()
  }
  try {
    const tokenFile = path.join(resolveBotRootDir(), 'ext-bridge-token.json')
    if (!fs.existsSync(tokenFile)) return null
    const parsed = JSON.parse(fs.readFileSync(tokenFile, 'utf8'))
    const candidate =
      typeof parsed === 'string'
        ? parsed
        : typeof parsed?.token === 'string'
          ? parsed.token
          : typeof parsed?.pairingToken === 'string'
            ? parsed.pairingToken
            : null
    return candidate && candidate.trim() ? candidate.trim() : null
  } catch {
    return null
  }
}

export async function stopBotRuntime(): Promise<void> {
  const pending = startupPromise
  const current = activeRuntime
  startupPromise = null
  activeRuntime = null
  runtimeListening = false
  if (pending) {
    await pending.catch(() => {})
  }
  if (!current) return
  current.extBridge.close()
}

const CLIPBOARD_IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
}
const MAX_CLIPBOARD_IMAGE_BYTES = 20 * 1024 * 1024

function extractMacClipboardFilePath(clipboard: { readBuffer: (format: string) => Buffer }): string | null {
  try {
    const fileUrlBuf = clipboard.readBuffer('public.file-url')
    if (fileUrlBuf && fileUrlBuf.length > 0) {
      const raw = fileUrlBuf.toString('utf8').replace(/\0+$/g, '').trim()
      if (raw.startsWith('file://')) {
        return fileURLToPath(raw)
      }
    }
  } catch { /* ignore */ }
  try {
    const plistBuf = clipboard.readBuffer('NSFilenamesPboardType')
    if (plistBuf && plistBuf.length > 0) {
      const text = plistBuf.toString('utf8')
      const match = /<string>([^<]+)<\/string>/i.exec(text)
      if (match?.[1]) {
        return match[1]
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
      }
    }
  } catch { /* ignore */ }
  return null
}

export async function readNativeClipboardImage(): Promise<{
  name: string
  mimeType: string
  dataBase64: string
  sizeBytes: number
} | null> {
  let clipboard: any
  try {
    const electron = await import('electron')
    clipboard = electron?.clipboard
  } catch {
    return null
  }
  if (!clipboard) return null

  try {
    const img = clipboard.readImage?.()
    if (img && typeof img.isEmpty === 'function' && !img.isEmpty()) {
      const pngBuf: Buffer = img.toPNG()
      if (pngBuf && pngBuf.length > 0 && pngBuf.length <= MAX_CLIPBOARD_IMAGE_BYTES) {
        return {
          name: 'pasted-image.png',
          mimeType: 'image/png',
          dataBase64: pngBuf.toString('base64'),
          sizeBytes: pngBuf.length,
        }
      }
      if (typeof img.toJPEG === 'function') {
        const jpgBuf: Buffer = img.toJPEG(90)
        if (jpgBuf && jpgBuf.length > 0 && jpgBuf.length <= MAX_CLIPBOARD_IMAGE_BYTES) {
          return {
            name: 'pasted-image.jpg',
            mimeType: 'image/jpeg',
            dataBase64: jpgBuf.toString('base64'),
            sizeBytes: jpgBuf.length,
          }
        }
      }
    }
  } catch { /* fallback to Finder file URL */ }

  try {
    const filePath = typeof clipboard.readBuffer === 'function' ? extractMacClipboardFilePath(clipboard) : null
    if (filePath && path.isAbsolute(filePath)) {
      const ext = path.extname(filePath).toLowerCase()
      const mimeType = CLIPBOARD_IMAGE_EXT_MIME[ext]
      if (mimeType && fs.existsSync(filePath)) {
        const stat = fs.lstatSync(filePath)
        if (!stat.isSymbolicLink() && stat.isFile() && stat.size > 0 && stat.size <= MAX_CLIPBOARD_IMAGE_BYTES) {
          const buf = fs.readFileSync(filePath)
          return {
            name: path.basename(filePath) || `pasted-image${ext}`,
            mimeType,
            dataBase64: buf.toString('base64'),
            sizeBytes: buf.length,
          }
        }
      }
    }
  } catch { /* ignore */ }

  return null
}

export async function ensureFreshBotWebViewAuth(providerId: string): Promise<void> {
  const host = getNativeWebHost()
  if (!host?.isAvailable()) return
  const normalized = providerId === 'grok' ? 'grokbot' : providerId
  if (normalized !== 'dots' && normalized !== 'chatgpt' && normalized !== 'grokbot') return
  const status = await host.getAuthStatus(normalized).catch(() => null)
  if (status?.authenticated) return
  const { syncBotChromeAuth } = await import('./client')
  const platform = normalized === 'grokbot' ? 'grok' : 'dots'
  await syncBotChromeAuth(platform, { force: false }).catch(() => {})
}
