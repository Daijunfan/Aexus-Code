import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { APP_HOME } from '../../shared/core-paths'
import { SingleFlight } from '../single-flight'
import type { BotBinding, BotFile, BotProvider } from '../../shared/bot-workers'
import type { ChatComposerChoice } from '../../shared/bot-skills'
import { BOT_BROWSER_HOMES, botBrowserUrl } from '../../shared/bot-browser'
import { ensureBotRuntime } from './bot-runtime'
import { withProviderSend } from './provider-send'
import { bindAbortSignal } from './watch-loop'
import type { RelayBotOperation } from './relay-protocol'
import type {
  BotTransport,
  BotTransportDirectoryItem,
  BotTransportMessage,
  BotTransportSendFile,
  BotTransportUploadSource,
  BotTransportWatchOptions,
} from './transport'

export type BrowserBot = BotTransportDirectoryItem
type BrowserMessage = {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt?: number
  files: Array<{ id: string; name: string; mimeType?: string }>
}
type BrowserHistory = BrowserMessage[] | { rows: BrowserMessage[]; generating: boolean }

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const operations = new Map<string, Promise<unknown>>()
const extensionIdentity = new WeakMap<object, string>()
const savingPhotos = new SingleFlight<void>()
const FILE_LIMIT = 20 * 1024 * 1024

export function browserUnavailable(message: string, code = 'BOT_CHROME_UNSUPPORTED') {
  const status = code === 'BOT_CHROME_REQUIRED' ? 503 : code === 'CHROME_RELAY_AUTH_REQUIRED' ? 401 : 409
  return Object.assign(Error(message), { code, status })
}

export function mapChromeRelayAuthError(cause: unknown): Error | null {
  if (!cause) return null
  const code = (cause as { code?: unknown })?.code
  const closeCode = (cause as { closeCode?: unknown })?.closeCode
  const msg = String((cause as Error)?.message || cause || '')
  if (
    code === 'CHROME_RELAY_AUTH_REQUIRED' ||
    closeCode === 1008 ||
    /CHROME_RELAY_AUTH_REQUIRED|Relay authentication failed|Relay authentication required|mutual authentication required|\b1008\b/i.test(msg)
  ) {
    return browserUnavailable(
      'Pair the Aexus Chrome extension with the current Aexus Bot pairing token and reconnect.',
      'CHROME_RELAY_AUTH_REQUIRED',
    )
  }
  return null
}

async function chromeBridge() {
  const { extBridge } = await ensureBotRuntime()
  if (!extBridge.connected) {
    if (extBridge.lastAuthError === 'CHROME_RELAY_AUTH_REQUIRED') {
      throw browserUnavailable(
        'Pair the Aexus Chrome extension with the current Aexus Bot pairing token and reconnect.',
        'CHROME_RELAY_AUTH_REQUIRED',
      )
    }
    throw browserUnavailable(
      'Connect the Aexus Chrome extension and sign in to Dot or Grok.',
      'BOT_CHROME_REQUIRED',
    )
  }
  return extBridge
}

async function inspectInstalledExtension(
  bridge: Awaited<ReturnType<typeof chromeBridge>>,
  url: string,
) {
  const { tabId } = await bridge.createTab()
  try {
    await bridge.navigateTab(tabId, url, { waitMs: 950 })
    const adapter = {
      inputSelectors: ['textarea', '#prompt-textarea', '[contenteditable="true"]'],
      sendSelectors: ['button[aria-label="Send message"]', 'button[data-testid="send-button"]'],
      conversationSelectors: ['nav a[href]', 'aside a[href]'],
    }
    const view = await bridge.tabOp<{
      url: string
      input: unknown
      sendButton: unknown
      visibleButtons: Array<{ aria: string; testId: string; text: string }>
    }>(tabId, 'debugTab', { adapter })
    const meta = await bridge
      .tabOp<{ conversations?: Array<{ url: string }> }>(tabId, 'extractMeta', { adapter })
      .catch(() => ({ conversations: [] }))
    const pathShape = (value: string) =>
      new URL(value, url).pathname
        .split('/')
        .map((part) => (/^[a-f0-9-]{12,}$/i.test(part) ? ':id' : part))
        .join('/')
    const controls =
      /^(?:dots?|bots?|grok bots?|new bot|create bot|settings|send(?: message| prompt)?|stop(?: generating)?|发送(?:消息)?|停止(?:生成)?|机器人|小助手)$/i
    return {
      route: pathShape(view.url),
      hasComposer: Boolean(view.input),
      hasSend: Boolean(view.sendButton),
      links: [...new Set((meta.conversations ?? []).map((item) => pathShape(item.url)))].slice(0, 35),
      controls: [
        ...new Set(
          view.visibleButtons
            .flatMap((button) => [button.aria, button.text])
            .filter((text) => controls.test(text)),
        ),
      ],
      relayUpdateRequired: true,
    }
  } finally {
    await bridge.closeTab(tabId)
  }
}

export async function chromeConnectionIdentity(provider: BotProvider) {
  const bridge = await chromeBridge()
  let id = extensionIdentity.get(bridge)
  if (!id) {
    id = randomUUID()
    extensionIdentity.set(bridge, id)
    bridge.once('disconnected', () => extensionIdentity.delete(bridge))
  }
  return provider + ':' + id
}

export async function botPage<T>(
  provider: BotProvider,
  value: string,
  operation: RelayBotOperation,
  args: Record<string, unknown> = {},
): Promise<T> {
  const url = botBrowserUrl(provider, value)
  const next = (operations.get(url) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const bridge = await chromeBridge()
      if (args.reuseOnly === true && !bridge.supports('reuseBotTab')) {
        throw browserUnavailable(
          'The Chrome relay needs an update before watching an open conversation.',
          'BOT_CHROME_UPGRADE_REQUIRED',
        )
      }
      const perform = () => bridge.botPage<T>(provider, url, operation, args)
      try {
        return operation === 'send' ? await withProviderSend(provider, perform) : await perform()
      } catch (cause) {
        const authErr = mapChromeRelayAuthError(cause)
        if (authErr) throw authErr
        if ((cause as Error).message.includes('Unknown RPC method')) {
          if (operation === 'inspect') return (await inspectInstalledExtension(bridge, url)) as T
          throw browserUnavailable(
            'Reload Aexus Bot Chats Relay in chrome://extensions to enable Dot and Grok.',
            'BOT_CHROME_UPGRADE_REQUIRED',
          )
        }
        throw cause
      }
    })
  operations.set(url, next)
  try {
    return await next
  } finally {
    if (operations.get(url) === next) operations.delete(url)
  }
}

export async function browserBotDirectory(provider: BotProvider): Promise<BrowserBot[]> {
  const items = await botPage<BrowserBot[]>(provider, BOT_BROWSER_HOMES[provider], 'directory')
  return items.map((item) => ({ ...item, url: botBrowserUrl(provider, item.url) }))
}

function linkedUrl(binding: BotBinding): string {
  if (!binding.browserUrl) {
    throw browserUnavailable(
      'Link the exact official Bot conversation on the Chats → Cloud Bots page.',
      'BOT_CHROME_LINK_REQUIRED',
    )
  }
  return binding.browserUrl
}

function toRemoteMessages(history: BrowserHistory): BotTransportMessage[] {
  const rows = Array.isArray(history) ? history : history.rows
  return rows.map((row, index) => {
    const files: BotFile[] = row.files.map((file) => ({
      id: file.id,
      name: file.name,
      bytes: 0,
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
      remotePath: JSON.stringify({ messageId: row.id, fileId: file.id }),
    }))
    // Conversation order is used when the page omits an individual timestamp.
    const generating =
      !Array.isArray(history) &&
      history.generating &&
      index === rows.length - 1 &&
      row.role === 'assistant'
    return {
      id: row.id,
      ...(generating ? { generating: true } : {}),
      revision: digest(generating ? [row.text, files, true] : [row.text, files]),
      cursor: row.id,
      role: row.role,
      text: row.text,
      createdAt: row.createdAt || Date.now() - rows.length + index,
      visibleTimestamp: Boolean(row.createdAt),
      files,
    }
  })
}

async function readDotPhoto(
  binding: BotBinding,
  ref: { messageId: string; fileId: string },
  offset: number,
  length: number,
) {
  const url = linkedUrl(binding)
  const dir = path.join(APP_HOME, 'chats', 'bot-images')
  const dest = path.join(
    dir,
    digest([binding.provider, botBrowserUrl(binding.provider, url), ref.messageId, ref.fileId]) + '.webp',
  )
  await savingPhotos.run(dest, async () => {
    try {
      await fs.access(dest)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const chunks: Buffer[] = []
    let cursor = 0
    let total = 0
    do {
      const result = await botPage<{ data: string; totalSize: number; mimeType: string }>(
        binding.provider,
        url,
        'attachment',
        {
          ...ref,
          offset: cursor,
          length: 262144,
          confirmedLink: binding.browserLinkConfirmed === true,
        },
      )
      const chunk = Buffer.from(result.data, 'base64')
      if (
        !Number.isSafeInteger(result.totalSize) ||
        result.totalSize <= 0 ||
        result.totalSize > FILE_LIMIT ||
        (cursor && total !== result.totalSize) ||
        result.mimeType !== 'image/webp' ||
        !chunk.length ||
        cursor + chunk.length > result.totalSize
      ) {
        throw Error('Dot returned an incomplete image.')
      }
      total = result.totalSize
      chunks.push(chunk)
      cursor += chunk.length
    } while (cursor < total)
    const bytes = Buffer.concat(chunks)
    if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
      throw Error('Dot returned an invalid image.')
    }
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = dest + '.' + randomUUID() + '.tmp'
    try {
      await fs.writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' })
      await fs.rename(tmp, dest)
    } finally {
      await fs.rm(tmp, { force: true })
    }
  })
  const file = await fs.open(dest, 'r')
  try {
    const { size } = await file.stat()
    const data = Buffer.alloc(Math.min(length, Math.max(0, size - offset)))
    const { bytesRead } = await file.read(data, 0, data.length, offset)
    return { data: data.subarray(0, bytesRead), totalSize: size, mimeType: 'image/webp' }
  } finally {
    await file.close()
  }
}

export async function readChromeAttachmentRange(
  binding: BotBinding,
  file: BotFile,
  offset: number,
  length: number,
): Promise<{ data: Buffer; totalSize: number; mimeType?: string; name?: string }> {
  let ref: { messageId?: string; fileId?: string }
  try {
    ref = JSON.parse(file.remotePath)
  } catch {
    throw browserUnavailable('Download this legacy attachment from the official Chrome conversation.')
  }
  if (!ref.messageId || !ref.fileId) {
    throw browserUnavailable('This attachment has no verified Chrome download link.')
  }
  if (binding.provider === 'dots' && ref.fileId.startsWith('dot-image:')) {
    return readDotPhoto(binding, { messageId: ref.messageId, fileId: ref.fileId }, offset, length)
  }
  const result = await botPage<{ data: string; totalSize: number; mimeType?: string; name?: string }>(
    binding.provider,
    linkedUrl(binding),
    'attachment',
    {
      messageId: ref.messageId,
      fileId: ref.fileId,
      offset,
      length,
      confirmedLink: binding.browserLinkConfirmed === true,
    },
  )
  return { ...result, data: Buffer.from(result.data, 'base64') }
}

export class ChromeBotTransport implements BotTransport {
  readonly id = 'chrome_extension'

  supports(platform: BotProvider): boolean {
    return platform === 'dots' || platform === 'grok'
  }

  async isReady(_platform: BotProvider): Promise<boolean> {
    try {
      const { extBridge } = await ensureBotRuntime()
      return extBridge.connected
    } catch {
      return false
    }
  }

  async directory(platform: BotProvider): Promise<BotTransportDirectoryItem[]> {
    return await browserBotDirectory(platform)
  }

  async surface(binding: BotBinding): Promise<void> {
    await botPage(binding.provider, linkedUrl(binding), 'surface', {
      confirmedLink: binding.browserLinkConfirmed === true,
    })
  }

  async history(
    binding: BotBinding,
    known?: Set<string>,
    reuseOnly = false,
  ): Promise<BotTransportMessage[]> {
    const rows = await botPage<BrowserHistory>(binding.provider, linkedUrl(binding), 'history', {
      confirmedLink: binding.browserLinkConfirmed === true,
      reuseOnly,
      expectRows: (known?.size ?? 0) > 0,
      withStatus: true,
    })
    return toRemoteMessages(rows)
  }

  async send(
    binding: BotBinding,
    text: string,
    _requestId: string,
    files: BotTransportSendFile[],
    replyTo?: string,
    selections?: ChatComposerChoice[],
  ): Promise<{ id: string; accepted: true }> {
    if (replyTo) {
      throw browserUnavailable(
        'This Chrome Bot page has no verified reply-to control. Send a quoted message instead.',
      )
    }
    return await botPage<{ id: string; accepted: true }>(binding.provider, linkedUrl(binding), 'send', {
      text,
      files: files.map((file) => ({ name: file.name, ...JSON.parse(file.path) })),
      confirmedLink: binding.browserLinkConfirmed === true,
      selections,
    })
  }

  async stop(binding: BotBinding): Promise<{ stopped: boolean }> {
    await botPage(binding.provider, linkedUrl(binding), 'stop', {
      confirmedLink: binding.browserLinkConfirmed === true,
    })
    return { stopped: true }
  }

  async upload(binding: BotBinding, source: BotTransportUploadSource): Promise<string> {
    linkedUrl(binding)
    if (source.bytes > FILE_LIMIT) {
      throw Error('Chrome Bot attachments are limited to 20 MiB per file.')
    }
    const chunks: Buffer[] = []
    for (let offset = 0; offset < source.bytes; ) {
      const bytes = await source.read(offset, Math.min(256 * 1024, source.bytes - offset))
      if (!bytes.length) throw Error('The source attachment changed during preparation.')
      chunks.push(bytes)
      offset += bytes.length
    }
    return JSON.stringify({
      base64: Buffer.concat(chunks).toString('base64'),
      mimeType: source.mimeType,
    })
  }

  async readAttachment(
    binding: BotBinding,
    file: BotFile,
  ): Promise<{ bytes: Buffer; mimeType?: string; name?: string }> {
    const first = await readChromeAttachmentRange(binding, file, 0, 262144)
    const chunks: Buffer[] = [first.data]
    let offset = first.data.length
    while (offset < first.totalSize) {
      const next = await readChromeAttachmentRange(binding, file, offset, 262144)
      if (!next.data.length) break
      chunks.push(next.data)
      offset += next.data.length
    }
    return {
      bytes: Buffer.concat(chunks),
      mimeType: first.mimeType,
      name: first.name,
    }
  }

  async composerOptions(
    binding: BotBinding,
    trigger: '@' | '/',
    query = '',
    _refresh?: boolean,
  ): Promise<ChatComposerChoice[]> {
    return await botPage<ChatComposerChoice[]>(binding.provider, linkedUrl(binding), 'composerOptions', {
      trigger,
      query,
      confirmedLink: binding.browserLinkConfirmed === true,
    })
  }

  async watch(binding: BotBinding, options: BotTransportWatchOptions): Promise<() => void> {
    const url = linkedUrl(binding)
    const seen = new Map<string, string>()
    let stopped = false
    let polling = false
    let errorCount = 0
    let lastErrorAt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let rapidUntil = 0
    let sentId: string | undefined

    const schedule = (delay: number) => {
      if (stopped) return
      clearTimeout(timer)
      timer = setTimeout(() => void poll(), delay)
      timer.unref?.()
    }

    const poll = async () => {
      if (stopped) return
      polling = true
      try {
        if (!operations.has(url)) {
          const rapid = Date.now() < rapidUntil
          const current = await botPage<BrowserHistory>(binding.provider, url, 'history', {
            confirmedLink: binding.browserLinkConfirmed === true,
            reuseOnly: true,
            live: rapid,
            withStatus: true,
          })
          errorCount = 0
          const rows = toRemoteMessages(current)
          const sentIndex = rows.findIndex((row) => row.id === sentId)
          if (!Array.isArray(current) && current.generating) {
            rapidUntil = Math.max(rapidUntil, Date.now() + 3800)
          }
          const fresh: BotTransportMessage[] = []
          for (const [index, row] of rows.entries()) {
            if (stopped) return
            if (seen.get(row.id) === row.revision || (!row.text && !row.files.length)) continue
            if (row.role === 'assistant' && sentIndex >= 0 && index > sentIndex) {
              rapidUntil = Math.max(rapidUntil, Date.now() + 3800)
            }
            seen.set(row.id, row.revision)
            fresh.push(row)
          }
          if (fresh.length) options.onMessages?.(fresh)
        }
      } catch (err) {
        if (!stopped) {
          errorCount += 1
          const now = Date.now()
          if (errorCount === 1 || now - lastErrorAt >= 10_000) {
            lastErrorAt = now
            options.onError?.(err as Error)
          }
          schedule(Math.min(30_000, 2_500 * 2 ** Math.min(errorCount, 4)))
        }
        return
      } finally {
        polling = false
      }
      if (!stopped) schedule(Date.now() < rapidUntil ? 175 : 2_500)
    }

    schedule(2_500)
    let unbindAbort = () => {}
    const cleanup = Object.assign(
      () => {
        if (stopped) return
        stopped = true
        unbindAbort()
        clearTimeout(timer)
      },
      {
        wake: (id: string) => {
          if (stopped) return
          sentId = id
          rapidUntil = Date.now() + 180_000
          if (!polling) schedule(0)
        },
      },
    )
    unbindAbort = bindAbortSignal(options.signal, cleanup)
    return cleanup
  }
}

export const chromeBotTransport = new ChromeBotTransport()
export { operations as chromeBotOperations, toRemoteMessages as toChromeRemoteMessages }
