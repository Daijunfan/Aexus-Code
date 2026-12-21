import type { BotBinding, BotFile, BotProvider } from '../../shared/bot-workers'
import type { ChatComposerChoice } from '../../shared/bot-skills'
import { ensureBotRuntime, getBotRuntime } from './bot-runtime'
import { getNativeWebHost } from './native-host'
import { CHROME_RELAY_AUTH_REQUIRED, isChromeRelayAuthRequiredError } from './relay-protocol'
import {
  botPage,
  browserBotDirectory,
  browserUnavailable,
  chromeBotTransport,
  chromeConnectionIdentity,
  readChromeAttachmentRange,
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
  errorCode?: string
  error?: string
}

function normalizeRelayAuthError(error: unknown): unknown {
  if (error instanceof Error && isChromeRelayAuthRequiredError(error)) {
    const tagged = error as Error & { code?: string; status?: number }
    if (tagged.code !== CHROME_RELAY_AUTH_REQUIRED) {
      tagged.code = CHROME_RELAY_AUTH_REQUIRED
    }
    if (typeof tagged.status !== 'number') {
      tagged.status = 401
    }
  }
  return error
}

async function withRelayAuthNormalization<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (err) {
    throw normalizeRelayAuthError(err)
  }
}

export function readBridgeAuthRequiredMessage(extBridge: unknown): string | null {
  if (!extBridge || typeof extBridge !== 'object') return null
  const candidate = extBridge as {
    authRequired?: unknown
    lastAuthError?: unknown
    authError?: unknown
    listenError?: unknown
  }
  if (typeof candidate.lastAuthError === 'string' && candidate.lastAuthError.trim()) {
    return candidate.lastAuthError.trim()
  }
  if (typeof candidate.authError === 'string' && candidate.authError.trim()) {
    return candidate.authError.trim()
  }
  if (candidate.authRequired === true) {
    return 'Chrome extension pairing authentication is required.'
  }
  if (
    typeof candidate.listenError === 'string' &&
    isChromeRelayAuthRequiredError({ message: candidate.listenError })
  ) {
    return candidate.listenError
  }
  return null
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
        const authMessage = readBridgeAuthRequiredMessage(extBridge)
        if (authMessage) {
          return {
            ok: false,
            providerId,
            imported: 0,
            skipped: 0,
            failed: 0,
            authenticated: false,
            state: CHROME_RELAY_AUTH_REQUIRED,
            errorCode: CHROME_RELAY_AUTH_REQUIRED,
            error: authMessage,
          }
        }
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
    } catch (err) {
      if (isChromeRelayAuthRequiredError(err)) {
        return {
          ok: false,
          providerId,
          imported: 0,
          skipped: 0,
          failed: 0,
          authenticated: false,
          state: CHROME_RELAY_AUTH_REQUIRED,
          errorCode: CHROME_RELAY_AUTH_REQUIRED,
          error: (err as Error).message || 'Chrome extension pairing authentication is required.',
        }
      }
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

  if (getBotRuntime().extBridge.connected) {
    return chromeBotTransport
  }

  return native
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
  return await withRelayAuthNormalization(async () => {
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
  })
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
  await withRelayAuthNormalization(async () => {
    const transport = await selectBotTransport(binding.provider, binding)
    await transport.surface(binding)
  })
}

export async function remoteMessages(
  binding: BotBinding,
  known: Set<string>,
  reuseOnly = false,
  repairIds?: Set<string>,
): Promise<RemoteMessage[]> {
  return await withRelayAuthNormalization(async () => {
    const transport = await selectBotTransport(binding.provider, binding)
    return await transport.history(binding, known, reuseOnly, repairIds)
  })
}

export async function remoteSend(
  binding: BotBinding,
  text: string,
  requestId: string,
  files: Array<{ path: string; name: string }>,
  replyTo?: string,
  selections?: ChatComposerChoice[],
): Promise<{ id: string; accepted: true }> {
  return await withRelayAuthNormalization(async () => {
    const transport = await selectBotTransport(binding.provider, binding)
    return await transport.send(binding, text, requestId, files, replyTo, selections)
  })
}

export async function remoteStop(binding: BotBinding): Promise<{ stopped: boolean }> {
  return await withRelayAuthNormalization(async () => {
    const transport = await selectBotTransport(binding.provider, binding)
    return await transport.stop(binding)
  })
}

export async function remoteUpload(binding: BotBinding, source: UploadSource): Promise<string> {
  return await withRelayAuthNormalization(async () => {
    const transport = await selectBotTransport(binding.provider, binding)
    return await transport.upload(binding, source)
  })
}

export async function remoteComposerOptions(
  binding: BotBinding,
  trigger: '@' | '/',
  query = '',
  refresh = false,
): Promise<ChatComposerChoice[]> {
  return await withRelayAuthNormalization(async () => {
    const transport = await selectBotTransport(binding.provider, binding)
    return await transport.composerOptions(binding, trigger, query, refresh)
  })
}

export async function remoteRead(
  binding: BotBinding,
  file: BotFile,
  offset: number,
  length: number,
): Promise<{ data: Buffer; totalSize: number; mimeType?: string; name?: string }> {
  return await withRelayAuthNormalization(async () => {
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
  })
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

      const stopWatch = (await transport.watch(binding, {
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
        onError: (err) => {
          normalizeRelayAuthError(err)
          if (isChromeRelayAuthRequiredError(err)) {
            onStream?.({
              botId: binding.remoteId,
              kind: 'error',
              status: CHROME_RELAY_AUTH_REQUIRED,
              error: err.message || 'Chrome extension pairing authentication is required.',
              timestamp: Date.now(),
            })
          }
          // Both native and Chrome polling transports self-recover with exponential backoff; do NOT kill the watch.
        },
      })) as (() => void) & { ready?: Promise<void>; wake?: (sentId: string) => void }

      if (stopped) {
        stopWatch()
        resolveReady()
        return
      }
      innerClose = stopWatch
      if (typeof stopWatch.wake === 'function') {
        innerWake = stopWatch.wake
        if (pendingWakeId) {
          stopWatch.wake(pendingWakeId)
          pendingWakeId = undefined
        }
      }
      if (stopWatch.ready) {
        await stopWatch.ready.catch(() => {})
      }
      resolveReady()
    } catch (err) {
      normalizeRelayAuthError(err)
      if (!stopped && isChromeRelayAuthRequiredError(err)) {
        onStream?.({
          botId: binding.remoteId,
          kind: 'error',
          status: CHROME_RELAY_AUTH_REQUIRED,
          error: (err as Error).message || 'Chrome extension pairing authentication is required.',
          timestamp: Date.now(),
        })
      }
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
