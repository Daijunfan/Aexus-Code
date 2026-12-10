import type { BotBinding, BotFile, BotProvider } from '../../shared/bot-workers'
import type { ChatComposerChoice } from '../../shared/bot-skills'
import { ensureBotRuntime } from './bot-runtime'
import { getNativeWebHost } from './native-host'
import {
  botPage,
  browserBotDirectory,
  browserUnavailable,
  chromeBotOperations,
  chromeBotTransport,
  chromeConnectionIdentity,
  readChromeAttachmentRange,
  toChromeRemoteMessages,
  type BrowserBot,
} from './chrome-transport'
import { dotNativeTransport } from './dot-native'
import { grokBotNativeTransport } from './grok-bot-native'
import type {
  BotStreamEvent,
  BotTransport,
  BotTransportMessage,
  BotTransportUploadSource,
} from './transport'

export type { BrowserBot }
export type RemoteBot = {
  id: string
  nativeId?: string
  name: string
  provider: BotProvider
  kind: 'private' | 'group'
  browserUrl?: string
  participantIds?: string[]
  grokShape?: string
  grokColor?: string
  avatarUrl?: string
  title?: string
  description?: string
  primary?: boolean
  transport?: 'native' | 'chrome_extension'
}
export type RemoteMessage = BotTransportMessage
export type UploadSource = BotTransportUploadSource
export type RemoteWatch = { close: () => void; wake: (sentId: string) => void; ready?: Promise<void> }

export { botPage, browserBotDirectory, browserUnavailable, chromeConnectionIdentity }

const customTransports = new Map<string, BotTransport>()

export type BotChromeAuthSyncResult = {
  ok: boolean
  providerId: 'chatgpt' | 'grokbot'
  imported: number
  skipped: number
  failed: number
  authenticated: boolean
  state?: string
  throttled?: boolean
}

const BOT_CHROME_AUTH_COOLDOWN_MS = 20_000
const botChromeAuthSyncFlights = new Map<'dots' | 'grok', Promise<BotChromeAuthSyncResult>>()
const botChromeAuthSyncLastAt = new Map<'dots' | 'grok', number>()

export async function syncBotChromeAuth(
  platform: 'dots' | 'grok',
  opts: { force?: boolean } = {},
): Promise<BotChromeAuthSyncResult> {
  const providerId: 'chatgpt' | 'grokbot' = platform === 'dots' ? 'chatgpt' : 'grokbot'
  const existing = botChromeAuthSyncFlights.get(platform)
  if (existing) return existing

  const host = getNativeWebHost()
  if (!host?.isAvailable()) {
    return { ok: false, providerId, imported: 0, skipped: 0, failed: 0, authenticated: false }
  }

  const now = Date.now()
  if (!opts.force) {
    const lastAt = botChromeAuthSyncLastAt.get(platform) ?? 0
    if (now - lastAt < BOT_CHROME_AUTH_COOLDOWN_MS) {
      const auth = await host.getAuthStatus(providerId).catch(() => null)
      return {
        ok: Boolean(auth?.authenticated),
        providerId,
        imported: 0,
        skipped: 0,
        failed: 0,
        authenticated: Boolean(auth?.authenticated),
        state: auth?.state,
        throttled: true,
      }
    }
  }

  const work = (async (): Promise<BotChromeAuthSyncResult> => {
    try {
      const rt = await ensureBotRuntime().catch(() => null)
      const extBridge = rt?.extBridge
      if (!extBridge?.connected || typeof extBridge.getCookies !== 'function') {
        return { ok: false, providerId, imported: 0, skipped: 0, failed: 0, authenticated: false }
      }
      botChromeAuthSyncLastAt.set(platform, Date.now())
      const domains = platform === 'dots' ? ['chatgpt.com', 'openai.com'] : ['cursor.com', 'cursor.sh']
      const exported = await extBridge.getCookies(domains)
      const cookies = Array.isArray(exported?.cookies) ? exported.cookies : []
      const imp =
        cookies.length > 0
          ? await host.importCookies(providerId, cookies)
          : { imported: 0, skipped: 0, failed: 0 }
      if (platform === 'dots') dotNativeTransport.clearAuthCache()
      else grokBotNativeTransport.clearAuthCache()
      const auth = await host.getAuthStatus(providerId)
      return {
        ok: true,
        providerId,
        imported: imp.imported,
        skipped: imp.skipped,
        failed: imp.failed,
        authenticated: auth.authenticated,
        state: auth.state,
      }
    } catch {
      return { ok: false, providerId, imported: 0, skipped: 0, failed: 0, authenticated: false }
    } finally {
      botChromeAuthSyncFlights.delete(platform)
    }
  })()

  botChromeAuthSyncFlights.set(platform, work)
  return await work
}

export function registerBotTransport(transport: BotTransport): void {
  customTransports.set(transport.id, transport)
}

export function unregisterBotTransport(id: string): void {
  customTransports.delete(id)
}

function nativeTransportFor(provider: BotProvider): BotTransport {
  return provider === 'dots' ? dotNativeTransport : grokBotNativeTransport
}

export async function selectBotTransport(
  provider: BotProvider,
  binding?: Partial<BotBinding>,
): Promise<BotTransport> {
  if (binding?.transport === 'chrome_extension') {
    return chromeBotTransport
  }

  for (const transport of customTransports.values()) {
    if (transport.supports(provider) && (await transport.isReady(provider))) {
      return transport
    }
  }

  const native = nativeTransportFor(provider)
  if (await native.isReady(provider)) {
    return native
  }

  return chromeBotTransport
}

export async function isNativeBotTransportReady(
  provider: BotProvider,
  binding?: Partial<BotBinding>,
): Promise<boolean> {
  if (binding?.transport === 'chrome_extension') return false
  const selected = await selectBotTransport(provider, binding)
  return selected.id !== chromeBotTransport.id
}

export async function remoteBots(provider: BotProvider, opts?: { fresh?: boolean }): Promise<RemoteBot[]> {
  const transport = await selectBotTransport(provider)
  const items = await transport.directory(provider, opts)
  const isNative = transport.id !== chromeBotTransport.id
  return items.map((item) => ({
    id: item.messagingId,
    nativeId: item.nativeId,
    provider,
    name: item.name,
    kind: item.kind,
    browserUrl: item.url,
    ...(item.members?.length ? { participantIds: [...item.members] } : item.kind === 'group' ? { participantIds: [] } : {}),
    ...(item.grokShape ? { grokShape: item.grokShape } : {}),
    ...(item.grokColor ? { grokColor: item.grokColor } : {}),
    ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}),
    ...(item.title ? { title: item.title } : {}),
    ...(item.description ? { description: item.description } : {}),
    ...(item.primary ? { primary: true } : {}),
    ...(isNative ? { transport: 'native' as const } : {}),
  }))
}

export async function remoteBotStatuses(provider: BotProvider, agentIds: string[]) {
  if (!agentIds.length) return []
  const transport = await selectBotTransport(provider)
  if (transport.id !== chromeBotTransport.id && transport.statuses) {
    return await transport.statuses(provider, agentIds)
  }
  return []
}

export async function remoteCreate(
  name: string,
  description: string,
  id: string,
  members?: string[],
  provider: BotProvider = 'grok',
  extra?: { title?: string; grokShape?: string; grokColor?: string },
): Promise<RemoteBot> {
  const transport = await selectBotTransport(provider)
  if (transport.id !== chromeBotTransport.id && transport.create) {
    const created = await transport.create(provider, {
      name,
      description,
      kind: Array.isArray(members) && members.length > 0 ? 'group' : 'private',
      members: members ?? [],
      requestId: id,
      ...(extra?.title ? { title: extra.title } : {}),
      ...(extra?.grokShape ? { grokShape: extra.grokShape } : {}),
      ...(extra?.grokColor ? { grokColor: extra.grokColor } : {}),
    })
    return {
      id: created.messagingId,
      nativeId: created.nativeId,
      provider,
      name: created.name,
      kind: created.kind,
      browserUrl: created.url,
      ...(created.members?.length ? { participantIds: [...created.members] } : {}),
      ...(created.grokShape ? { grokShape: created.grokShape } : {}),
      ...(created.grokColor ? { grokColor: created.grokColor } : {}),
      ...(created.avatarUrl ? { avatarUrl: created.avatarUrl } : {}),
      ...(created.title ? { title: created.title } : {}),
      ...(created.description ? { description: created.description } : {}),
      transport: 'native',
    }
  }
  throw browserUnavailable('Chrome has no verified creation control for this Bot operation.')
}

export async function prepareRemote(binding: BotBinding): Promise<void> {
  const transport = await selectBotTransport(binding.provider, binding)
  await transport.surface(binding)
}

export async function remoteMessages(
  binding: BotBinding,
  known: Set<string>,
  reuseOnly = false,
  repairIds?: Set<string>,
): Promise<RemoteMessage[]> {
  const transport = await selectBotTransport(binding.provider, binding)
  return await transport.history(binding, known, reuseOnly, repairIds)
}

export async function remoteSend(
  binding: BotBinding,
  text: string,
  requestId: string,
  files: Array<{ path: string; name: string }>,
  replyTo?: string,
  selections?: ChatComposerChoice[],
): Promise<{ id: string; accepted: true }> {
  const transport = await selectBotTransport(binding.provider, binding)
  return await transport.send(binding, text, requestId, files, replyTo, selections)
}

export async function remoteStop(binding: BotBinding): Promise<{ stopped: boolean }> {
  const transport = await selectBotTransport(binding.provider, binding)
  return await transport.stop(binding)
}

export async function remoteUpload(binding: BotBinding, source: UploadSource): Promise<string> {
  const transport = await selectBotTransport(binding.provider, binding)
  return await transport.upload(binding, source)
}

export async function remoteComposerOptions(
  binding: BotBinding,
  trigger: '@' | '/',
  query = '',
  refresh = false,
): Promise<ChatComposerChoice[]> {
  const transport = await selectBotTransport(binding.provider, binding)
  return await transport.composerOptions(binding, trigger, query, refresh)
}

export async function remoteRead(
  binding: BotBinding,
  file: BotFile,
  offset: number,
  length: number,
): Promise<{ data: Buffer; totalSize: number; mimeType?: string; name?: string }> {
  const transport = await selectBotTransport(binding.provider, binding)
  if (transport.id !== chromeBotTransport.id) {
    const full = await transport.readAttachment(binding, file)
    const start = Math.max(0, offset)
    const end = Math.min(full.bytes.length, start + Math.max(0, length))
    return {
      data: full.bytes.subarray(start, end),
      totalSize: full.bytes.length,
      mimeType: full.mimeType,
      name: full.name,
    }
  }
  return await readChromeAttachmentRange(binding, file, offset, length)
}

function startChromePollingWatch(
  binding: BotBinding,
  onMessage: (m: RemoteMessage) => Promise<void>,
  onLost: () => void,
): RemoteWatch {
  if (!binding.browserUrl) {
    throw browserUnavailable(
      'Link the exact official Bot conversation on the Chats → Cloud Bots page.',
      'BOT_CHROME_LINK_REQUIRED',
    )
  }
  const url = binding.browserUrl
  const seen = new Map<string, string>()
  let stopped = false
  let polling = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let rapidUntil = 0
  let sentId: string | undefined

  const schedule = (delay: number) => {
    clearTimeout(timer)
    timer = setTimeout(() => void poll(), delay)
    timer.unref()
  }

  const poll = async () => {
    polling = true
    try {
      if (!chromeBotOperations.has(url)) {
        const rapid = Date.now() < rapidUntil
        const current = await botPage<
          | Array<{
              id: string
              role: 'user' | 'assistant'
              text: string
              createdAt?: number
              files: Array<{ id: string; name: string; mimeType?: string }>
            }>
          | {
              rows: Array<{
                id: string
                role: 'user' | 'assistant'
                text: string
                createdAt?: number
                files: Array<{ id: string; name: string; mimeType?: string }>
              }>
              generating: boolean
            }
        >(binding.provider, url, 'history', {
          confirmedLink: binding.browserLinkConfirmed === true,
          reuseOnly: true,
          live: rapid,
          withStatus: true,
        })
        const rows = toChromeRemoteMessages(current)
        const sentIndex = rows.findIndex((row) => row.id === sentId)
        if (!Array.isArray(current) && current.generating) {
          rapidUntil = Math.max(rapidUntil, Date.now() + 3800)
        }
        for (const [index, row] of rows.entries()) {
          if (stopped) return
          if (seen.get(row.id) === row.revision || (!row.text && !row.files.length)) continue
          if (row.role === 'assistant' && sentIndex >= 0 && index > sentIndex) {
            rapidUntil = Math.max(rapidUntil, Date.now() + 3800)
          }
          seen.set(row.id, row.revision)
          await onMessage(row)
        }
      }
    } catch {
      if (!stopped) onLost()
      return
    } finally {
      polling = false
    }
    if (!stopped) schedule(Date.now() < rapidUntil ? 175 : 2500)
  }

  schedule(2500)
  return {
    close: () => {
      stopped = true
      clearTimeout(timer)
    },
    wake: (id) => {
      sentId = id
      rapidUntil = Date.now() + 180000
      if (!polling && !stopped) schedule(0)
    },
  }
}

export function watchRemote(
  binding: BotBinding,
  onMessage: (m: RemoteMessage) => Promise<void>,
  onLost: () => void,
  onStream?: (event: BotStreamEvent) => void,
  knownIds?: Set<string>,
): RemoteWatch {
  let stopped = false
  let innerClose: (() => void) | null = null
  let innerWake: ((sentId: string) => void) | null = null
  let pendingWakeId: string | undefined
  let messageChain: Promise<void> = Promise.resolve()
  let resolveReady!: () => void
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve
  })

  const abortController = new AbortController()

  void (async () => {
    try {
      const transport = await selectBotTransport(binding.provider, binding)
      if (stopped) {
        resolveReady()
        return
      }

      if (transport.id !== chromeBotTransport.id) {
        const stopNative = (await transport.watch(binding, {
          knownIds,
          signal: abortController.signal,
          onStream,
          onMessages: (messages) => {
            // Serialize incoming message batches FIFO so concurrent frames never race persistence.
            messageChain = messageChain
              .then(async () => {
                for (const msg of messages) {
                  if (stopped) return
                  await onMessage(msg)
                }
              })
              .catch(() => {})
          },
          onError: () => {
            // Native transports self-recover with exponential backoff + catchUp(); do NOT kill the watch.
          },
        })) as (() => void) & { ready?: Promise<void>; wake?: (sentId: string) => void }
        if (stopped) {
          stopNative()
          resolveReady()
          return
        }
        innerClose = stopNative
        if (typeof stopNative.wake === 'function') {
          innerWake = stopNative.wake
          if (pendingWakeId) {
            stopNative.wake(pendingWakeId)
            pendingWakeId = undefined
          }
        }
        if (stopNative.ready) {
          await stopNative.ready.catch(() => {})
        }
        resolveReady()
        return
      }

      const chromeWatch = startChromePollingWatch(binding, onMessage, onLost)
      if (stopped) {
        chromeWatch.close()
        resolveReady()
        return
      }
      innerClose = chromeWatch.close
      innerWake = chromeWatch.wake
      if (pendingWakeId) {
        chromeWatch.wake(pendingWakeId)
        pendingWakeId = undefined
      }
      resolveReady()
    } catch {
      resolveReady()
      if (!stopped) onLost()
    }
  })()

  return {
    ready,
    close: () => {
      resolveReady()
      if (stopped) return
      stopped = true
      abortController.abort()
      innerClose?.()
      innerClose = null
      innerWake = null
    },
    wake: (id: string) => {
      if (stopped) return
      if (innerWake) innerWake(id)
      else pendingWakeId = id
    },
  }
}
