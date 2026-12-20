import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ChatProviderId, ClaudeAccount } from '../../shared/chats'
import {
  QUICK_DISPATCH_PROVIDER_IDS,
  getProviderModes,
  getProviderProfile,
} from '../../shared/chats-capabilities'
import { requireAppAdministrator } from '../application-authority'
import { getNativeWebHost, validateNativeUrl } from '../bot-bridge/native-host'
import {
  MIN_VENDOR_SEND_GAP_MS,
  VENDOR_SEND_BASE_MS,
  VENDOR_SEND_JITTER_MS,
} from '../bot-bridge/provider-send'
import { requireBot } from '../bot-workers'
import { connectChatsChrome, ensureChatsRuntime } from '../chats'
import type { DomainModule } from '../core/dispatch/types'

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

async function readNativeClipboardImage(): Promise<{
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
    }
  } catch { /* fallback to Finder file URL */ }

  try {
    const filePath = typeof clipboard.readBuffer === 'function' ? extractMacClipboardFilePath(clipboard) : null
    if (filePath && path.isAbsolute(filePath)) {
      const ext = path.extname(filePath).toLowerCase()
      const mimeType = CLIPBOARD_IMAGE_EXT_MIME[ext]
      if (mimeType && fs.existsSync(filePath)) {
        const stat = fs.statSync(filePath)
        if (stat.isFile() && stat.size > 0 && stat.size <= MAX_CLIPBOARD_IMAGE_BYTES) {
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

function allowLoopbackWebView(): boolean {
  return process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW === '1' || process.env.AEXUS_BOT_HIDDEN === '1'
}

function assertValidNativeUrl(url: string, providerId?: string): string {
  const checked = validateNativeUrl(url, providerId, { allowLoopback: allowLoopbackWebView() })
  if (!checked.ok || !checked.normalized) {
    throw Object.assign(Error(checked.reason || 'Invalid provider URL.'), {
      code: 'INVALID_NATIVE_URL',
      status: 400,
    })
  }
  return checked.normalized
}

export const chatsWebviewHandlers: DomainModule['handlers'] = {
  'chats.workflow-list': async () => (await ensureChatsRuntime()).workflows.list(),
  'chats.workflow-preview': async ({ args: a }) => (await ensureChatsRuntime()).workflows.preview(a.spec),
  'chats.workflow-save': async ({ args: a }) => (await ensureChatsRuntime()).workflows.upsert(a.spec, a.id, a.expectedRevision),
  'chats.workflow-delete': async ({ args: a }) => (await ensureChatsRuntime()).workflows.remove(a.id, a.expectedRevision),
  'chats.workflow-run': async ({ args: a }) => (await ensureChatsRuntime()).workflows.run(a.id, a.expectedRevision),
  'chats.workflow-stop': async ({ args: a }) => (await ensureChatsRuntime()).workflows.stop(a.runId),
  'chats.ax-status': async () => ({ available: false, trusted: false, samples: [] }),
  'chats.status': async ({ args }) => {
    const rt = await ensureChatsRuntime()
    const host = getNativeWebHost()
    let nativeAuth: Record<string, { authenticated: boolean; state: string; accountLabel?: string; url?: string; checkedAt?: string }> | undefined
    if (host?.isAvailable()) {
      try {
        const auth = await rt.engine.getAuthStatus(undefined, false)
        const mapped: Record<string, { authenticated: boolean; state: string; accountLabel?: string; url?: string; checkedAt?: string }> = {}
        for (const [pid, item] of Object.entries(auth.providers ?? {})) {
          const entry = item as { authenticated?: boolean; state?: string; accountLabel?: string; url?: string; checkedAt?: string }
          mapped[pid] = {
            authenticated: Boolean(entry.authenticated),
            state: String(entry.state ?? 'unknown'),
            ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {}),
            ...(entry.url ? { url: entry.url } : {}),
            ...(entry.checkedAt ? { checkedAt: entry.checkedAt } : {}),
          }
        }
        for (const botPid of ['dots', 'grokbot'] as const) {
          if (!mapped[botPid]) {
            const botAuth = await host.getAuthStatus(botPid).catch(() => null)
            if (botAuth) {
              mapped[botPid] = {
                authenticated: Boolean(botAuth.authenticated),
                state: String(botAuth.state ?? 'unknown'),
                ...(botAuth.accountLabel ? { accountLabel: botAuth.accountLabel } : {}),
                ...(botAuth.url ? { url: botAuth.url } : {}),
                ...(botAuth.checkedAt ? { checkedAt: botAuth.checkedAt } : {}),
              }
            }
          }
        }
        nativeAuth = mapped
      } catch { /* non-fatal status enrichment */ }
    }
    const base = rt.engine.getStatusSnapshot(rt.boundExtPort)
    const status = {
      ...base,
      nativeWebViewAvailable: base.nativeWebViewAvailable ?? Boolean(host?.isAvailable()),
      activeWebView: base.activeWebView !== undefined ? base.activeWebView : (host?.getActiveViewState() ?? null),
      ...(nativeAuth ? { nativeAuth } : base.nativeAuth ? { nativeAuth: base.nativeAuth } : {}),
    }
    if (!args.probe || !rt.extBridge.connected) return status
    const { managedTabs, relayWindows } = await rt.extBridge.rpc<{ managedTabs?: number; relayWindows?: number }>('ping')
    return typeof managedTabs === 'number' && typeof relayWindows === 'number'
      ? { ...status, extensionActivity: { managedTabs, relayWindows } } : status
  },
  'chats.connect': async () => {
    requireAppAdministrator()
    return { connected: await connectChatsChrome() }
  },
  'chats.sync': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.refreshProviders(a.providerId as ChatProviderId | undefined)
  },
  'chats.connect-devtools': async () => {
    throw Error('Use the in-app browser or the Chats Chrome extension.')
  },
  'chats.providers': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    if (a.refresh) {
      return await rt.engine.refreshProviders()
    }
    return rt.engine.getProvidersSnapshot()
  },
  'chats.claude-accounts': async () => {
    const response = await fetch('http://127.0.0.1:8766/api/status', { redirect: 'error', signal: AbortSignal.timeout(3000) })
    if (!response.ok) throw Error('Claude portal accounts are unavailable.')
    const { pools, extensions = [] } = (await response.json()) as {
      pools: Array<ClaudeAccount & { image_ready?: boolean; image_recovery?: boolean; last_error?: string }>
      extensions?: Array<{ pool: string; image_stage?: string }>
    }
    return {
      accounts: pools
        .filter((p) => typeof p.id === 'string' && p.id && typeof p.label === 'string' && p.label)
        .map(({ id, label, image_ready, image_recovery, last_error }): ClaudeAccount => {
          if (typeof image_ready !== 'boolean') return { id, label }
          const stage = extensions.find((entry) => entry.pool === id)?.image_stage
          const verifyLogin = [stage, last_error].some((text) => text && /图片.*(?:重新登录|账号.*不符)/.test(text))
          const imageStatus = image_ready ? 'ready' : verifyLogin ? 'verify-login' : image_recovery ? 'recover-on-send' : 'unavailable'
          return { id, label, imageStatus }
        }),
    }
  },
  'chats.models': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.getModelsAndMeta({
      providerId: a.providerId as ChatProviderId | undefined,
      characterId: a.characterId,
      fetchModels: true,
      fresh: Boolean(a.refresh),
    })
  },
  'chats.model-set': async ({ args: a, publishEvent }) => {
    const rt = await ensureChatsRuntime()
    const res = await rt.engine.switchCharacterModel(String(a.characterId), String(a.model))
    if (res.providerId === 'deepseek') {
      const current = rt.store.getOptional(res.characterId)
      if (current) {
        const isR1 = /\br1\b|reasoner/i.test(res.model)
        const isV3 = /\bv3\b|deepseek-chat/i.test(res.model)
        const hasThink = current.tools.includes('think')
        if (isR1 && !hasThink) {
          await rt.store.update(current.id, { tools: [...current.tools, 'think'], preserveUpdatedAt: true })
          publishEvent('chats:changed', { kind: 'character', characterId: current.id })
        } else if (isV3 && hasThink) {
          await rt.store.update(current.id, { tools: current.tools.filter((t) => t !== 'think'), preserveUpdatedAt: true })
          publishEvent('chats:changed', { kind: 'character', characterId: current.id })
        }
      }
    }
    return res
  },
  'chats.effort-set': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.switchCharacterEffort(String(a.characterId), String(a.effort))
  },
  'chats.tool-toggle': async ({ args: a, publishEvent }) => {
    const rt = await ensureChatsRuntime()
    const res = await rt.engine.toggleCharacterTool(
      String(a.characterId),
      String(a.tool),
      typeof a.enabled === 'boolean' ? a.enabled : undefined,
    )
    if (res.providerId === 'deepseek' && /^(?:think|deep\s*think|深度思考|r1)$/i.test(String(a.tool || '').trim())) {
      const current = rt.store.getOptional(res.characterId)
      if (current) {
        const thinkOn = res.activeTools.includes('think')
        if (!thinkOn && /\br1\b|reasoner/i.test(current.model || '')) {
          await rt.store.update(current.id, { model: 'DeepSeek V3', preserveUpdatedAt: true })
          publishEvent('chats:changed', { kind: 'character', characterId: current.id })
        } else if (thinkOn && !/\br1\b|reasoner/i.test(current.model || '')) {
          await rt.store.update(current.id, { model: 'DeepSeek R1', preserveUpdatedAt: true })
          publishEvent('chats:changed', { kind: 'character', characterId: current.id })
        }
      }
    }
    return res
  },
  'chats.clipboard-image': async () => {
    const image = await readNativeClipboardImage()
    return { ok: true as const, image }
  },
  'chats.auth-status': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    const host = getNativeWebHost()
    const requested = a.providerId as string | undefined
    if (requested === 'dots' || requested === 'grokbot') {
      const now = new Date().toISOString()
      const status = host?.isAvailable()
        ? await host.getAuthStatus(requested)
        : {
            providerId: requested,
            authenticated: false,
            state: 'unavailable',
            checkedAt: now,
            detail: 'In-app browser is unavailable in headless mode.',
          }
      return {
        available: Boolean(host?.isAvailable()),
        providers: { [requested]: status },
      }
    }
    const res = await rt.engine.getAuthStatus(requested as ChatProviderId | undefined, Boolean(a.refresh))
    if (!requested) {
      const providers = { ...(res.providers as Record<string, unknown>) }
      for (const botPid of ['dots', 'grokbot'] as const) {
        if (!providers[botPid]) {
          providers[botPid] = host?.isAvailable()
            ? await host.getAuthStatus(botPid)
            : {
                providerId: botPid,
                authenticated: false,
                state: 'unavailable',
                checkedAt: new Date().toISOString(),
                detail: 'In-app browser is unavailable in headless mode.',
              }
        }
      }
      return { ...res, providers }
    }
    return res
  },
  'chats.auth-open': async ({ args: a }) => {
    const host = getNativeWebHost()
    if (!host?.isAvailable()) {
      throw Object.assign(Error('In-app sign-in requires the desktop app.'), {
        code: 'NATIVE_WEBVIEW_UNAVAILABLE',
        status: 503,
      })
    }
    const providerId = String(a.providerId)
    const safeUrl = a.url ? assertValidNativeUrl(String(a.url), providerId) : undefined
    await ensureChatsRuntime().catch(() => null)
    return await host.openAuthWindow(providerId, safeUrl)
  },
  'chats.sync-chrome-auth': async ({ args: a, publishEvent }) => {
    requireAppAdministrator()
    const rt = await ensureChatsRuntime()
    const synced = await rt.engine.syncChromeAuth(a.providerId as string | undefined)
    publishEvent('chats:changed', { kind: 'auth', providerId: a.providerId })
    return { ok: true as const, results: synced.results, nativeAuth: synced.nativeAuth }
  },
  'chats.webview-attach': async ({ args: a, publishEvent }) => {
    const host = getNativeWebHost()
    if (!host?.isAvailable()) {
      throw Object.assign(Error('In-app web view requires the desktop app.'), {
        code: 'NATIVE_WEBVIEW_UNAVAILABLE',
        status: 503,
      })
    }
    let providerId = a.providerId as string | undefined
    let url = a.url as string | undefined
    if (a.target === 'web') {
      const rt = await ensureChatsRuntime()
      const char = rt.store.get(String(a.id))
      if (providerId && providerId !== char.providerId) throw Error('Conversation provider mismatch')
      providerId = char.providerId
      url = rt.engine.isSending(char.id)
        ? undefined
        : url ?? char.sessionUrl ?? rt.engine.getProvidersSnapshot().providers.find((p) => p.id === providerId)?.url
    } else if (a.target === 'bot') {
      const bot = requireBot(String(a.id))
      providerId = providerId ?? (bot.bot?.provider === 'grok' ? 'grokbot' : 'dots')
      url = url ?? bot.bot?.browserUrl
    }
    const safeUrl = url ? assertValidNativeUrl(String(url), providerId) : undefined
    const runtime = await ensureChatsRuntime()
    if (host.getActiveViewState()?.target === 'web') await runtime.engine.saveActiveView(true)
    const key = `${a.target}:${a.id}`
    const state = await host.attachView({
      key,
      target: a.target,
      id: String(a.id),
      providerId,
      url: safeUrl,
      bounds: a.bounds,
    })
    if (a.target === 'web') runtime.engine.watchActiveView()
    publishEvent('chats:changed', { kind: 'webview', activeWebView: state })
    return state
  },
  'chats.webview-bounds': async ({ args: a }) => {
    const host = getNativeWebHost()
    if (!host?.isAvailable()) return null
    return await host.setBounds({ x: a.x, y: a.y, width: a.width, height: a.height })
  },
  'chats.webview-detach': async ({ args: a, publishEvent }) => {
    const host = getNativeWebHost()
    if (!host?.isAvailable()) return { detached: false }
    const active = host.getActiveViewState()
    if (active?.target === 'web' && (!a.key || a.key === active.key)) {
      const rt = await ensureChatsRuntime()
      await rt.engine.saveActiveView(true).catch((error) => console.error('[Chats archive]', error))
    }
    const result = await host.detachView(a.key)
    publishEvent('chats:changed', { kind: 'webview', activeWebView: host.getActiveViewState() })
    return result
  },
  'chats.webview-navigate': async ({ args: a }) => {
    const host = getNativeWebHost()
    if (!host?.isAvailable()) {
      throw Object.assign(Error('In-app web view is unavailable.'), {
        code: 'NATIVE_WEBVIEW_UNAVAILABLE',
        status: 503,
      })
    }
    const active = host.getActiveViewState()
    const key = a.key ?? active?.key
    if (!key) throw Error('No active web view to navigate; pass --key or attach a view first.')
    const providerId = active && active.key === key ? active.providerId : undefined
    const safeUrl = assertValidNativeUrl(String(a.url), providerId)
    return await host.navigateView(String(key), safeUrl)
  },
  'chats.protocol-status': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.getProtocolStatus({
      providerId: a.providerId as ChatProviderId | undefined,
      characterId: a.characterId,
    })
  },
  'chats.mode-set': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.switchCharacterMode(String(a.characterId), String(a.mode))
  },
  'chats.connectors': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.getConnectors({
      providerId: a.providerId as ChatProviderId | undefined,
      characterId: a.characterId,
      refresh: Boolean(a.refresh),
    })
  },
  'chats.connector-toggle': async ({ args: a }) => {
    const rt = await ensureChatsRuntime()
    return await rt.engine.toggleCharacterConnector(
      String(a.characterId),
      String(a.connector),
      typeof a.enabled === 'boolean' ? a.enabled : undefined,
    )
  },
  'chats.provider-modes': async ({ args: a }) => {
    const providerIds: ChatProviderId[] = a.providerId
      ? [a.providerId as ChatProviderId]
      : [...QUICK_DISPATCH_PROVIDER_IDS, 'claude_code']
    return {
      providers: providerIds.map((id) => {
        const profile = getProviderProfile(id)
        return {
          id,
          label: profile.label,
          shortLabel: profile.shortLabel,
          shortLabelZh: profile.shortLabelZh ?? profile.shortLabel,
          modes: getProviderModes(id).map((m) => ({
            id: m.id,
            label: m.label,
            labelZh: m.labelZh,
            shortLabel: m.shortLabel,
            shortLabelZh: m.shortLabelZh,
            description: m.description,
            descriptionZh: m.descriptionZh,
            icon: m.icon,
            ...(m.aliases?.length ? { aliases: [...m.aliases] } : {}),
            ...(m.isDefault ? { isDefault: true } : {}),
          })),
        }
      }),
      vendorRateLimit: {
        minGapMs: MIN_VENDOR_SEND_GAP_MS,
        baseGapMs: VENDOR_SEND_BASE_MS,
        jitterMs: VENDOR_SEND_JITTER_MS,
      },
    }
  },
}
