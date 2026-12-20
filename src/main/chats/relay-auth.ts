import type { ChatProviderId, ChatProviderView, ChatStatusSnapshot } from '../../shared/chats'
import { getNativeWebHost, type NativeAuthStatus, type NativeWebHost } from '../bot-bridge/native-host'
import { getProviderById } from './adapters'
import { isNativeDriverSupported, type NativeProviderDriver } from './native'
import { buildViewIife } from './native/js-eval'
import type { PageOp } from './pages'
import { discoverChromeProfileSync } from './profile-sync'
import type { ChromeAuthSyncProviderResult, RelayEngineContext } from './relay-context'
import type { ProviderAdapter } from './types'

const CHROME_AUTH_SYNC_AUTO_COOLDOWN_MS = 60_000

export function isNativeChallengeError(err: unknown): boolean {
  if (!err) return false
  const code = (err as { code?: unknown })?.code
  if (code === 'NATIVE_CHALLENGE_REQUIRED' || code === 'CHALLENGE_REQUIRED') return true
  const msg = String((err as Error)?.message || err || '')
  return /NATIVE_CHALLENGE_REQUIRED|challenge_required|challenge_blocked|安全验证|网页要求完成验证|Cloudflare|Turnstile|CAPTCHA/i.test(msg)
}

export function isNativeAuthError(err: unknown): boolean {
  if (!err) return false
  const code = (err as { code?: unknown })?.code
  const status = (err as { status?: unknown })?.status
  if (code === 'NATIVE_AUTH_REQUIRED' || code === 'NATIVE_LOGIN_REQUIRED' || status === 401) return true
  const msg = String((err as Error)?.message || err || '')
  return /未登录|login_required|sign[- ]?in|需先.*登录|请先.*登录|登录会话已过期|NATIVE_AUTH_REQUIRED|NATIVE_LOGIN_REQUIRED/i.test(msg)
}

export function isVendorWideBlockingError(err: unknown): boolean {
  if (!err) return false
  if (isNativeChallengeError(err) || isNativeAuthError(err)) return true
  const status = (err as { status?: unknown })?.status
  if (status === 429) return true
  const msg = String((err as Error)?.message || err || '')
  return /too many requests|rate limit|请求过于频繁|网页已限流/i.test(msg)
}

export function applyNativeAuthState(ctx: RelayEngineContext, providerId: ChatProviderId, auth: NativeAuthStatus): void {
  const status: ChatProviderView['status'] =
    auth.state === 'challenge_required'
      ? 'challenge_blocked'
      : auth.authenticated || auth.state === 'ready'
        ? 'ready'
        : 'unauthenticated'
  const prev = ctx.states.get(providerId)
  ctx.states.set(providerId, {
    ...prev,
    authenticated: Boolean(auth.authenticated),
    status,
    statusDetail: auth.detail || '',
  })
}

export async function probeNativeAuth(
  ctx: RelayEngineContext,
  providerId: ChatProviderId,
  host: NativeWebHost,
  force = false,
): Promise<NativeAuthStatus> {
  const driver = ctx.nativeDrivers.get(providerId) as (NativeProviderDriver & { hasRecentChallenge?: () => boolean }) | undefined
  const recentChallenge = Boolean(driver?.hasRecentChallenge?.())
  const cached = ctx.nativeAuthCache.get(providerId)
  if (!force && !recentChallenge && cached && Date.now() - cached.at < 15_000) {
    return cached.auth
  }
  let auth: NativeAuthStatus
  if ((force || recentChallenge) && driver) {
    auth = await driver.checkAuth(host, { force }).catch(() => host.getAuthStatus(providerId))
  } else {
    auth = await host.getAuthStatus(providerId)
    if (!auth.authenticated && driver && (providerId === 'claude_code' || providerId === 'deepseek')) {
      const driverAuth = await driver.checkAuth(host, { force: false }).catch(() => null)
      if (driverAuth?.authenticated) auth = driverAuth
    }
  }
  ctx.nativeAuthCache.set(providerId, { auth, at: Date.now() })
  applyNativeAuthState(ctx, providerId, auth)
  return auth
}

export async function hydratePendingDeepSeekToken(
  ctx: RelayEngineContext,
  host: NativeWebHost,
  characterId?: string,
): Promise<void> {
  const rawUserToken = ctx.pendingDeepSeekPoolTokenSync
  if (!rawUserToken) return
  const viewKey = characterId ? `deepseek:${characterId}` : 'deepseek:pool'
  const script = buildViewIife((token: string) => {
    try {
      localStorage.setItem('userToken', token)
    } catch {}
  }, rawUserToken)
  try {
    await host.ensureView(viewKey, 'deepseek', 'https://chat.deepseek.com/')
    await host.executeInView(viewKey, script)
    if (viewKey === 'deepseek:pool' && ctx.pendingDeepSeekPoolTokenSync === rawUserToken) {
      ctx.pendingDeepSeekPoolTokenSync = null
    }
  } catch {
    // Best-effort lazy localStorage hydration into DeepSeek partition.
  }
}

export async function withNativeAuthAutoSync<T>(
  ctx: RelayEngineContext,
  providerId: ChatProviderId,
  fn: () => Promise<T>,
  canRetry: () => boolean = () => true,
): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    const isChallenge = isNativeChallengeError(err)
    const isAuth = !isChallenge && isNativeAuthError(err)
    if (!isChallenge && !isAuth) throw err
    const adapter = getProviderById(providerId, ctx.adapters)
    if (adapter) {
      applyNativeAuthState(ctx, providerId, {
        providerId,
        authenticated: false,
        state: isChallenge ? 'challenge_required' : 'login_required',
        checkedAt: new Date().toISOString(),
        detail: (err as Error)?.message || (isChallenge ? `${adapter.name} security verification required` : `Sign in to ${adapter.name} in app`),
      })
      ctx.nativeAuthCache.delete(providerId)
      ctx.emitEvent('chats:changed', { kind: 'providers', providerId })
    }
    if (!isAuth || !canRetry() || !ctx.extBridge?.connected || !getNativeWebHost()?.isAvailable()) {
      throw err
    }
    const synced = await syncChromeAuthImpl(ctx, providerId, { auto: false }).catch(() => null)
    const item = synced?.results?.[providerId]
    if (synced?.ok && item && (item.authenticated || item.imported > 0)) {
      ctx.nativeDrivers.get(providerId)?.clearAuthCache?.()
      return await fn()
    }
    throw err
  }
}

export async function syncChromeAuthImpl(
  ctx: RelayEngineContext,
  providerId?: string,
  opts: { auto?: boolean } = {},
): Promise<{
  ok: boolean
  results: Record<string, ChromeAuthSyncProviderResult>
  nativeAuth: Record<string, NativeAuthStatus>
}> {
  ctx._bindAuthListeners()
  const host = getNativeWebHost()
  const autoSyncProviders = ctx.resolveAutoSyncProviderIds()
  const targets: string[] = providerId ? [providerId] : autoSyncProviders
  const results: Record<string, ChromeAuthSyncProviderResult> = {}

  if (!host?.isAvailable()) {
    return { ok: false, results, nativeAuth: {} }
  }
  if (!ctx.extBridge?.connected || typeof ctx.extBridge.getCookies !== 'function') {
    const nativeAuth: Record<string, NativeAuthStatus> = {}
    await Promise.all(
      targets.map(async (rawPid) => {
        const pid = (rawPid === 'dots' ? 'chatgpt' : rawPid) as ChatProviderId
        ctx.nativeAuthCache.delete(pid)
        ctx.states.delete(pid)
        ctx.nativeDrivers.get(pid)?.clearAuthCache?.()
        const auth = isNativeDriverSupported(pid)
          ? await probeNativeAuth(ctx, pid, host, true).catch(() => host.getAuthStatus(pid))
          : await host.getAuthStatus(pid).catch(
              (): NativeAuthStatus => ({
                providerId: pid,
                authenticated: false,
                state: 'unknown',
                checkedAt: new Date().toISOString(),
              }),
            )
        nativeAuth[pid] = auth
        results[rawPid] = {
          ok: auth.authenticated,
          providerId: rawPid,
          partitionId: pid,
          imported: 0,
          skipped: 0,
          failed: 0,
          authenticated: auth.authenticated,
          state: auth.state,
        }
      }),
    )
    ctx.emitEvent('chats:changed', { kind: 'providers' })
    return { ok: Object.values(nativeAuth).some((a) => a.authenticated), results, nativeAuth }
  }

  const syncOne = async (rawPid: string): Promise<ChromeAuthSyncProviderResult> => {
    const syncCfg =
      ctx.resolveCookieSyncConfig(rawPid) ??
      ctx.resolveCookieSyncConfig(rawPid === 'dots' ? 'chatgpt' : rawPid)
    const partitionId = syncCfg?.partitionId ?? (rawPid === 'dots' ? 'chatgpt' : rawPid)
    const existing = ctx.chromeAuthSyncFlights.get(partitionId)
    if (existing) {
      const shared = await existing
      return shared.providerId === rawPid ? shared : { ...shared, providerId: rawPid }
    }

    const domains = syncCfg?.cookieSyncDomains
    if (!domains?.length) {
      return {
        ok: false,
        providerId: rawPid,
        partitionId,
        imported: 0,
        skipped: 0,
        failed: 0,
        authenticated: false,
        state: 'unknown',
        error: `Unsupported Chrome cookie sync provider: ${rawPid}`,
      }
    }

    if (opts.auto) {
      const lastAt = ctx.chromeAuthSyncLastAt.get(partitionId) ?? 0
      if (Date.now() - lastAt < CHROME_AUTH_SYNC_AUTO_COOLDOWN_MS) {
        const cachedAuth = ctx.nativeAuthCache.get(partitionId)?.auth ?? (await host.getAuthStatus(partitionId).catch(() => null))
        return {
          ok: Boolean(cachedAuth?.authenticated),
          providerId: rawPid,
          partitionId,
          imported: 0,
          skipped: 0,
          failed: 0,
          authenticated: Boolean(cachedAuth?.authenticated),
          state: cachedAuth?.state ?? 'unknown',
          throttled: true,
        }
      }
    }

    const work = (async (): Promise<ChromeAuthSyncProviderResult> => {
      try {
        ctx.chromeAuthSyncLastAt.set(partitionId, Date.now())
        const prevAuth = ctx.nativeAuthCache.get(partitionId)?.auth ?? (await host.getAuthStatus(partitionId).catch(() => null))
        const exported = await ctx.extBridge!.getCookies!([...domains])
        const cookies = Array.isArray(exported?.cookies) ? exported.cookies : []
        const authCookieNames = syncCfg?.authCookieNames
        const hasDeepSeekUserToken = Boolean(partitionId === 'deepseek' && exported?.localStorage?.userToken)
        const chromeHasAuth =
          !authCookieNames?.length ||
          cookies.some((c) => Boolean(c?.name && c?.value && authCookieNames.includes(c.name))) ||
          hasDeepSeekUserToken

        const shouldImportCookies = cookies.length > 0 && (chromeHasAuth || !prevAuth?.authenticated)
        const imp = shouldImportCookies
          ? await host.importCookies(partitionId, cookies)
          : { imported: 0, skipped: cookies.length, failed: 0, changed: 0 }

        const driver = isNativeDriverSupported(partitionId)
          ? (ctx.nativeDrivers.get(partitionId as ChatProviderId) as ({ clearAuthCache?: () => void; setSyncedToken?: (token: string) => void } | undefined))
          : undefined
        const cookiesChanged = (imp.changed ?? imp.imported) > 0
        if (cookiesChanged || hasDeepSeekUserToken) {
          driver?.clearAuthCache?.()
          ctx.nativeAuthCache.delete(partitionId)
          ctx.states.delete(partitionId as ChatProviderId)
        }
        if (hasDeepSeekUserToken) {
          const rawUserToken = String(exported!.localStorage!.userToken)
          // Seed in-memory Bearer token immediately so API auth probes work without loading DeepSeek's SPA.
          driver?.setSyncedToken?.(rawUserToken)
          ctx.pendingDeepSeekPoolTokenSync = rawUserToken
          const hostWithHasView = host as NativeWebHost & { hasView?: (key: string) => boolean }
          if (hostWithHasView.hasView?.('deepseek:pool')) {
            const script = buildViewIife((token: string) => {
              try {
                localStorage.setItem('userToken', token)
              } catch {}
            }, rawUserToken)
            void host
              .executeInView('deepseek:pool', script)
              .then(() => {
                if (ctx.pendingDeepSeekPoolTokenSync === rawUserToken) {
                  ctx.pendingDeepSeekPoolTokenSync = null
                }
              })
              .catch(() => {})
          }
        }
        if ((cookiesChanged && chromeHasAuth) || (chromeHasAuth && !prevAuth?.authenticated)) {
          await host.reloadProviderViews?.(partitionId).catch(() => 0)
        }
        // Avoid force=true on deepseek after setSyncedToken so checkAuth does not wipe cachedToken or block on ensureView('deepseek:pool').
        const forceProbe = partitionId !== 'deepseek'
        if (!forceProbe) {
          ctx.nativeAuthCache.delete(partitionId)
        }
        const auth = isNativeDriverSupported(partitionId)
          ? await probeNativeAuth(ctx, partitionId as ChatProviderId, host, forceProbe).catch(() => host.getAuthStatus(partitionId))
          : await host.getAuthStatus(partitionId)
        return {
          ok: true,
          providerId: rawPid,
          partitionId,
          imported: imp.imported,
          skipped: imp.skipped,
          failed: imp.failed,
          authenticated: auth.authenticated,
          state: auth.state,
        }
      } catch (err) {
        const auth = await host.getAuthStatus(partitionId).catch(() => null)
        if (auth && isNativeDriverSupported(partitionId)) {
          ctx.nativeAuthCache.set(partitionId, { auth, at: Date.now() })
          applyNativeAuthState(ctx, partitionId as ChatProviderId, auth)
        }
        return {
          ok: false,
          providerId: rawPid,
          partitionId,
          imported: 0,
          skipped: 0,
          failed: 0,
          authenticated: Boolean(auth?.authenticated),
          state: auth?.state ?? 'unknown',
          error: (err as Error)?.message || 'Chrome cookie sync failed',
        }
      } finally {
        ctx.chromeAuthSyncFlights.delete(partitionId)
      }
    })()

    ctx.chromeAuthSyncFlights.set(partitionId, work)
    return await work
  }

  const settled = await Promise.all(targets.map(async (pid) => [pid, await syncOne(pid)] as const))
  for (const [pid, res] of settled) {
    results[pid] = res
  }

  const nativeAuthEntries = await Promise.all(
    autoSyncProviders.map(async (pid) => {
      const cached = ctx.nativeAuthCache.get(pid)?.auth
      if (cached) return [pid, cached] as const
      const fresh = await host.getAuthStatus(pid).catch(() => null)
      if (fresh) {
        ctx.nativeAuthCache.set(pid, { auth: fresh, at: Date.now() })
        if (isNativeDriverSupported(pid)) {
          applyNativeAuthState(ctx, pid as ChatProviderId, fresh)
        }
        return [pid, fresh] as const
      }
      return null
    }),
  )
  const nativeAuth: Record<string, NativeAuthStatus> = {}
  for (const entry of nativeAuthEntries) {
    if (entry) nativeAuth[entry[0]] = entry[1]
  }

  ctx.emitEvent('chats:changed', { kind: 'providers' })
  return { ok: Object.values(results).some((r) => r.ok), results, nativeAuth }
}

export function projectProviderView(ctx: RelayEngineContext, a: ProviderAdapter): ChatProviderView {
  const fixture = ctx._isFixtureProvider(a.id)
  const meta = ctx.nativeMetaCache.get(a.id)
  const nativeAuth = !fixture && getNativeWebHost()?.isAvailable() ? ctx.nativeAuthCache.get(a.id)?.auth : undefined
  const nativeOverlay: Partial<ChatProviderView> = nativeAuth
    ? {
        authenticated: Boolean(nativeAuth.authenticated),
        status:
          nativeAuth.state === 'challenge_required'
            ? 'challenge_blocked'
            : nativeAuth.authenticated || nativeAuth.state === 'ready'
              ? 'ready'
              : 'unauthenticated',
        statusDetail: nativeAuth.detail || '',
      }
    : {}
  return {
    id: a.id,
    name: a.name,
    url: a.url,
    icon: a.icon,
    accentHex: a.accentHex,
    authenticated: fixture,
    enabledByDefault: a.id !== 'fixture',
    status: fixture ? 'ready' : ctx._isTransportConnected() ? 'unchecked' : 'waiting_extension',
    statusDetail: '',
    currentModel: fixture ? ctx.fixtureDriver.getCurrentModel(a.id) : (meta?.currentModel || ''),
    ...(meta?.models?.length ? { models: meta.models } : {}),
    ...(meta?.currentEffort ? { currentEffort: meta.currentEffort } : {}),
    ...(meta?.efforts?.length ? { efforts: meta.efforts } : {}),
    tools: fixture ? ctx.fixtureDriver.getTools(a.id) : (meta?.tools ?? []),
    supportsUpload: !!a.uploadTriggerSelectors || fixture,
    supportsTempChat: !!a.tempChatSelectors?.length,
    ...ctx.states.get(a.id),
    ...nativeOverlay,
  }
}

export async function inspectPageWithState(
  ctx: RelayEngineContext,
  page: PageOp,
  adapter: ProviderAdapter,
  signal?: AbortSignal,
) {
  try {
    const info = await ctx.pages.inspect(page, adapter, signal)
    const hasChromeOrigin = Boolean(
      (ctx.extBridge as { peer?: { origin?: string } } | null)?.peer?.origin,
    )
    const normalizedInfo =
      info.singleSubmit === undefined && !hasChromeOrigin
        ? { ...info, singleSubmit: true }
        : info
    const changed = ctx.states.get(adapter.id)?.status !== 'ready'
    ctx.states.set(adapter.id, { status: 'ready', authenticated: true, currentModel: normalizedInfo.currentModel || '' })
    if (changed) ctx.emitEvent('chats:changed', { kind: 'providers' })
    return normalizedInfo
  } catch (error) {
    if (!signal?.aborted) {
      const detail = String(error)
      ctx.states.set(adapter.id, {
        status: detail.includes('验证') ? 'challenge_blocked' : detail.includes('登录') ? 'unauthenticated' : 'error',
        statusDetail: detail,
      })
    }
    ctx.emitEvent('chats:changed', { kind: 'providers' })
    throw error
  }
}

function resolveRelayProfileIdentity(ctx: RelayEngineContext): {
  accountEmail: string
  profileDir: string
} {
  const configuredEmail = (ctx.config.accountEmail || '').trim()
  const configuredProfile = (ctx.config.chromeProfile || '').trim()
  const userDataDir = (ctx.config.chromeUserDataDir || '').trim()
  const discovery = userDataDir
    ? discoverChromeProfileSync(userDataDir, configuredEmail)
    : null
  return {
    accountEmail: configuredEmail || discovery?.matchedEmail || '',
    profileDir:
      configuredProfile ||
      (discovery && discovery.profiles.length > 0 ? discovery.profileDir : ''),
  }
}

export function getProvidersSnapshotImpl(ctx: RelayEngineContext): {
  accountEmail: string
  relayMode: string
  providers: ChatProviderView[]
} {
  const { accountEmail } = resolveRelayProfileIdentity(ctx)
  return {
    accountEmail,
    relayMode: ctx.relayMode,
    providers: ctx.adapters.map((a) => projectProviderView(ctx, a)),
  }
}

export function getStatusSnapshotImpl(ctx: RelayEngineContext, boundExtPort?: number): ChatStatusSnapshot {
  const extPort =
    typeof boundExtPort === 'number' && boundExtPort > 0
      ? boundExtPort
      : (ctx.extBridge as { boundPort?: number } | null)?.boundPort || ctx.config.port
  const host = getNativeWebHost()
  const nativeAvailable = Boolean(host?.isAvailable())
  const effectiveRelayMode =
    ctx.config.fixtureMode
      ? ctx.relayMode
      : nativeAvailable && !ctx.extBridge?.connected
        ? 'native_webview'
        : ctx.relayMode
  const mode =
    ctx.config.fixtureMode
      ? ctx.relayMode
      : ctx.extBridge?.connected
        ? 'chrome_extension'
        : nativeAvailable
          ? 'native_webview'
          : 'waiting_extension'
  const { accountEmail, profileDir } = resolveRelayProfileIdentity(ctx)
  return {
    mode,
    relayMode: effectiveRelayMode,
    macAxAvailable: false,
    nativeWebViewAvailable: nativeAvailable,
    activeWebView: host?.getActiveViewState() ?? null,
    extensionConnected: Boolean(ctx.extBridge?.connected),
    transportConnected: ctx._isTransportConnected() || nativeAvailable,
    ...(ctx.extBridge?.extension
      ? {
          extensionProtocol: ctx.extBridge.extension,
          extensionNeedsUpdate: !ctx.extBridge.connected,
        }
      : {}),
    ...(ctx.extBridge?.listenError ? { extensionListenError: ctx.extBridge.listenError } : {}),
    extensionDir: ctx.config.extensionDir,
    extensionPort: extPort,
    extensionHost: ctx.config.host,
    accountEmail,
    profileDir,
    providers: ctx.adapters.map((a) => projectProviderView(ctx, a)),
  }
}

export async function refreshProvidersImpl(ctx: RelayEngineContext, id?: ChatProviderId) {
  ctx._bindAuthListeners()
  const host = getNativeWebHost()
  if (!id) {
    ctx.states.clear()
    ctx.nativeAuthCache.clear()
    for (const a of ctx.adapters) {
      if (isNativeDriverSupported(a.id)) ctx.nativeDrivers.get(a.id)?.clearAuthCache?.()
    }
  } else {
    ctx.states.delete(id)
    ctx.nativeAuthCache.delete(id)
    if (isNativeDriverSupported(id)) ctx.nativeDrivers.get(id)?.clearAuthCache?.()
  }
  if (host?.isAvailable() && !ctx.config.fixtureMode && process.env.AEXUS_BOT_CHATS_DISABLE_NATIVE !== '1') {
    const targetIds = id
      ? (isNativeDriverSupported(id) ? [id] : [])
      : ctx.adapters.filter((a) => isNativeDriverSupported(a.id)).map((a) => a.id)
    await Promise.all(targetIds.map((pid) => probeNativeAuth(ctx, pid, host, true).catch(() => {})))
    ctx.emitEvent('chats:changed', { kind: 'providers' })
    return getProvidersSnapshotImpl(ctx)
  }
  if (id && !ctx._isFixtureProvider(id)) {
    const adapter = ctx.adapter(id)
    const pageId = 'info-' + id
    try {
      const page = await ctx.pages.open(pageId, adapter, adapter.url)
      await inspectPageWithState(ctx, page, adapter).catch(() => {})
    } finally {
      await ctx.pages.close(pageId).catch(() => {})
    }
  }
  return getProvidersSnapshotImpl(ctx)
}

export async function getAuthStatusImpl(ctx: RelayEngineContext, id?: ChatProviderId, refresh = false) {
  const host = getNativeWebHost()
  if (host?.isAvailable() && !ctx.config.fixtureMode && process.env.AEXUS_BOT_CHATS_DISABLE_NATIVE !== '1') {
    const targetIds = id
      ? (isNativeDriverSupported(id) ? [id] : [])
      : ctx.adapters.filter((a) => isNativeDriverSupported(a.id)).map((a) => a.id)
    const entries = await Promise.all(
      targetIds.map(async (pid) => {
        const auth = await probeNativeAuth(ctx, pid, host, refresh).catch(
          (): NativeAuthStatus => ({
            providerId: pid,
            authenticated: false,
            state: 'unknown',
            checkedAt: new Date().toISOString(),
          }),
        )
        return [pid, auth] as const
      }),
    )
    return { available: true, providers: Object.fromEntries(entries) }
  }
  if (refresh && id) await refreshProvidersImpl(ctx, id)
  const providers = Object.fromEntries(
    getProvidersSnapshotImpl(ctx).providers
      .filter((p) => (!id || id === p.id) && p.status !== 'unchecked')
      .map((p) => [p.id, { providerId: p.id, authenticated: p.authenticated, state: p.status, checkedAt: new Date().toISOString() }]),
  )
  return { available: ctx._isTransportConnected(), providers }
}
