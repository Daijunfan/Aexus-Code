import fs from 'node:fs'
import path from 'node:path'
import { BrowserWindow } from 'electron'
import {
  assertValidNavigationUrl,
  attachNavigationGuard,
  CHALLENGE_TITLE_PATTERN,
  CHALLENGE_URL_PATTERN,
  decodeJwtPayloadMeta,
  defaultUrlForProvider,
  hasStoredGrokBotSessionToken,
  isAllowedOAuthPopupUrl,
  normalizeCookieSameSite,
  PROVIDER_META,
  raceWithTimeout,
  SKIP_IMPORT_COOKIE_NAMES,
  type ElectronHostContext,
  type ManagedView,
} from './electron-host-policy'
import { GEMINI_SIGNED_OUT_DETECT_EXPR, loadUrlWithTimeout } from './electron-host-runtime'
import {
  isUsingIsolatedTestHome,
  type NativeAuthState,
  type NativeAuthStatus,
  type NativeCookie,
  type NativeImportCookie,
} from './native-host'
import { detectSystemProxyAsync } from './proxy-env'

export async function getCookies(
  ctx: ElectronHostContext,
  providerId: string,
  url?: string,
): Promise<NativeCookie[]> {
  const configured = await ctx.getConfiguredSession(providerId)
  const rawCookies = await configured.session.cookies.get(url ? { url } : {})
  return rawCookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    expirationDate: c.expirationDate,
  }))
}

export async function importCookies(
  ctx: ElectronHostContext,
  providerId: string,
  cookies: NativeImportCookie[],
): Promise<{ imported: number; skipped: number; failed: number; changed: number }> {
  const configured = await ctx.getConfiguredSession(providerId)
  const sess = configured.session
  let imported = 0
  let skipped = 0
  let failed = 0
  let changed = 0
  const nowSec = Date.now() / 1000
  const existingByKey = new Map<string, string>()
  try {
    const existing = await sess.cookies.get({})
    for (const c of existing) {
      const d = String(c.domain || '')
        .trim()
        .toLowerCase()
        .replace(/^\.+/, '')
      existingByKey.set(`${d}|${c.path || '/'}|${c.name}`, c.value || '')
    }
  } catch {
    // Best-effort diff map.
  }

  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== 'string' || !cookie.name || typeof cookie.domain !== 'string') {
      skipped += 1
      continue
    }
    if (SKIP_IMPORT_COOKIE_NAMES.has(cookie.name)) {
      skipped += 1
      continue
    }
    const trimmedDomain = cookie.domain.trim()
    const cleanDomain = trimmedDomain.replace(/^\.+/, '')
    if (!cleanDomain) {
      skipped += 1
      continue
    }

    const cookiePath = cookie.path?.startsWith('/') ? cookie.path : '/'
    const isHostPrefix = cookie.name.startsWith('__Host-')
    const isSecurePrefix = cookie.name.startsWith('__Secure-')
    const sameSite = normalizeCookieSameSite(cookie.sameSite)
    const secure = Boolean(cookie.secure || isHostPrefix || isSecurePrefix || sameSite === 'no_restriction')
    const effectivePath = isHostPrefix ? '/' : cookiePath
    const url = `${secure ? 'https' : 'http'}://${cleanDomain}${effectivePath}`
    const nextValue = typeof cookie.value === 'string' ? cookie.value : ''
    const diffKey = `${cleanDomain.toLowerCase()}|${effectivePath}|${cookie.name}`
    const prevValue = existingByKey.get(diffKey)
    if (prevValue !== undefined && prevValue === nextValue) {
      imported += 1
      continue
    }

    const details: Electron.CookiesSetDetails = {
      url,
      name: cookie.name,
      value: nextValue,
      path: effectivePath,
      secure,
      httpOnly: Boolean(cookie.httpOnly),
      sameSite,
    }

    if (!cookie.hostOnly && !isHostPrefix) {
      details.domain = trimmedDomain
    }
    if (!cookie.session && typeof cookie.expirationDate === 'number' && cookie.expirationDate > nowSec) {
      details.expirationDate = cookie.expirationDate
    } else if (cookie.session) {
      details.expirationDate = Math.floor(nowSec + 7 * 86400)
    }

    try {
      await sess.cookies.set(details)
      imported += 1
      changed += 1
    } catch {
      // Never log cookie values on failure.
      failed += 1
    }
  }

  if (changed > 0 && typeof sess.cookies.flushStore === 'function') {
    await sess.cookies.flushStore()
  }

  return { imported, skipped, failed, changed }
}

export async function reloadProviderViews(
  ctx: ElectronHostContext,
  providerId: string,
): Promise<number> {
  if (ctx.disposed) return 0
  const targetPartition = ctx.getPartitionName(providerId)
  let reloaded = 0
  for (const entry of ctx.views.values()) {
    if (entry.partition !== targetPartition || entry.view.webContents.isDestroyed()) continue
    if (entry.taps.size > 0 || entry.webSockets.size > 0 || entry.focusEmulationHeld > 0) continue
    const currentUrl = entry.view.webContents.getURL() || entry.url
    if (!currentUrl || currentUrl === 'about:blank') continue
    try {
      const meta = PROVIDER_META[String(entry.providerId)]
      const title = entry.view.webContents.getTitle() || ''
      const onLogin = Boolean(meta?.loginUrlPatterns.some((re) => re.test(currentUrl)))
      const onChallenge = CHALLENGE_URL_PATTERN.test(currentUrl) || CHALLENGE_TITLE_PATTERN.test(title)
      if ((onLogin || onChallenge) && meta?.defaultUrl) {
        void loadUrlWithTimeout(entry.view.webContents, meta.defaultUrl).catch(() => {})
      } else {
        entry.view.webContents.reload()
      }
      reloaded += 1
    } catch {
      // Best-effort view reload.
    }
  }
  return reloaded
}

export async function getAuthStatus(
  ctx: ElectronHostContext,
  providerId: string,
): Promise<NativeAuthStatus> {
  const checkedAt = new Date().toISOString()
  if (ctx.disposed) {
    return {
      providerId,
      authenticated: false,
      state: 'unavailable',
      checkedAt,
      detail: 'Native WebHost is disposed',
    }
  }

  const id = String(providerId)
  const meta = PROVIDER_META[id]
  const configured = await ctx.getConfiguredSession(providerId)
  const proxyInfo = await detectSystemProxyAsync()

  const cookieNames = new Set<string>()
  let grokBotWorkosJwtType: string | undefined
  const urlsToCheck = new Set<string>(meta?.cookieUrls ?? [])

  let warmViewUrl: string | undefined
  let warmViewOnLoginPage = false
  let attachedViewOnLoginPage = false
  let healthyViewCount = 0
  const challengedViews: Array<{ entry: ManagedView; url: string }> = []
  for (const entry of ctx.views.values()) {
    if (String(entry.providerId) !== id || entry.view.webContents.isDestroyed()) continue
    const currentUrl = entry.view.webContents.getURL() || entry.url
    const title = entry.view.webContents.getTitle() || ''
    if (currentUrl && !/\/robots\.txt(?:$|\?)/i.test(currentUrl)) {
      warmViewUrl = currentUrl
      if (/^https?:\/\//i.test(currentUrl)) urlsToCheck.add(currentUrl)
    }
    if (CHALLENGE_URL_PATTERN.test(currentUrl) || CHALLENGE_TITLE_PATTERN.test(title)) {
      challengedViews.push({ entry, url: currentUrl })
      continue
    }
    if (meta?.loginUrlPatterns.some((re) => re.test(currentUrl))) {
      warmViewOnLoginPage = true
      if (entry.attached) attachedViewOnLoginPage = true
      continue
    }
    if (currentUrl && currentUrl !== 'about:blank') {
      healthyViewCount += 1
    }
    if (
      id === 'gemini' &&
      currentUrl &&
      currentUrl !== 'about:blank' &&
      entry.taps.size === 0 &&
      entry.focusEmulationHeld === 0
    ) {
      try {
        const signedOut = await raceWithTimeout<boolean>(
          entry.view.webContents
            .executeJavaScript(GEMINI_SIGNED_OUT_DETECT_EXPR, true)
            .then((val) => Boolean(val)),
          1500,
          () => false,
        )
        if (signedOut) {
          return {
            providerId,
            authenticated: false,
            state: 'login_required',
            url: currentUrl,
            proxyActive: proxyInfo.active,
            checkedAt,
            detail: 'Sign in to Google in app',
          }
        }
      } catch {
        // Ignore transient DOM evaluation failures on navigating views.
      }
    }
  }

  for (const targetUrl of urlsToCheck) {
    try {
      const list = await configured.session.cookies.get({ url: targetUrl })
      for (const c of list) {
        if (c.name && c.value) {
          cookieNames.add(c.name)
          if (id === 'grokbot' && c.name === 'WorkosCursorSessionToken' && !grokBotWorkosJwtType) {
            grokBotWorkosJwtType = decodeJwtPayloadMeta(c.value)?.type
          }
        }
      }
    } catch {
      // Ignore individual URL lookup failures.
    }
  }

  if (challengedViews.length > 0) {
    const attachedChallenged = challengedViews.find((item) => item.entry.attached)
    const hasFreshClearance = cookieNames.has('cf_clearance')
    if (attachedChallenged || (healthyViewCount === 0 && !hasFreshClearance)) {
      const reportedUrl = attachedChallenged?.url ?? challengedViews[0].url
      return {
        providerId,
        authenticated: false,
        state: 'challenge_required',
        url: reportedUrl,
        proxyActive: proxyInfo.active,
        checkedAt,
        detail:
          id === 'grok'
            ? 'Grok requires a one-time security verification in app'
            : 'Interactive verification is required in app.',
      }
    }
    if (meta?.defaultUrl) {
      for (const item of challengedViews) {
        const e = item.entry
        if (
          !e.attached &&
          e.taps.size === 0 &&
          e.webSockets.size === 0 &&
          !e.loading &&
          !e.view.webContents.isDestroyed()
        ) {
          void loadUrlWithTimeout(e.view.webContents, meta.defaultUrl).catch(() => {})
        }
      }
    }
  }

  let state: NativeAuthState = 'login_required'
  let authenticated = false
  let detail = warmViewOnLoginPage ? 'Sign in inside Aexus Bot to continue.' : 'Sign in required'

  if (id === 'gemini') {
    const hasGeminiSignedInCookies =
      cookieNames.has('__Secure-1PSID') &&
      (cookieNames.has('SID') || cookieNames.has('HSID') || cookieNames.has('APISID'))
    if (hasGeminiSignedInCookies && !warmViewOnLoginPage) {
      state = 'ready'
      authenticated = true
      detail = 'Signed in'
    } else {
      state = 'login_required'
      authenticated = false
      detail = 'Sign in to Google in app'
    }
  } else if (id === 'grokbot') {
    const hasStoredSession = hasStoredGrokBotSessionToken()
    const hasLocalAppSecrets =
      process.platform === 'darwin' &&
      !isUsingIsolatedTestHome() &&
      fs.existsSync(
        path.join(process.env.HOME || '', 'Library', 'Application Support', 'Grok Bot', 'sand-secrets.json'),
      )
    const hasSessionCookie = Boolean(meta?.authCookieNames.some((name) => cookieNames.has(name)))
    if (hasStoredSession || hasLocalAppSecrets) {
      state = 'ready'
      authenticated = true
      detail = hasStoredSession ? 'Grok Bot client session ready' : 'Grok Bot local client session ready'
    } else if (hasSessionCookie) {
      state = 'ready'
      authenticated = true
      detail =
        grokBotWorkosJwtType === 'web'
          ? 'Web credentials only (type=web); client sign-in required for full RPC session (BOT_SESSION_LOGIN_REQUIRED)'
          : 'Signed in'
    }
  } else if (id === 'claude_code') {
    if (!isUsingIsolatedTestHome()) {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 1500)
        const res = await fetch('http://127.0.0.1:8766/api/status', { signal: controller.signal }).finally(() =>
          clearTimeout(timer),
        )
        if (res.ok) {
          const data = (await res.json().catch(() => null)) as {
            pools?: Array<{ connected?: boolean; label?: string }>
          } | null
          const connectedPools = (data?.pools ?? []).filter((p) => p?.connected)
          if (connectedPools.length > 0) {
            state = 'ready'
            authenticated = true
            detail = `Local Claude portal connected (${connectedPools.map((p) => p.label).filter(Boolean).join(', ')})`
          } else {
            detail = 'Local Claude portal running; sign in to connect an account'
          }
        }
      } catch {
        detail = 'Local Claude portal (127.0.0.1:8766) is not running'
      }
    }
  } else if (meta && meta.authCookieNames.length > 0) {
    const hasSessionCookie = meta.authCookieNames.some((name) => cookieNames.has(name))
    if (hasSessionCookie && !attachedViewOnLoginPage) {
      state = 'ready'
      authenticated = true
      detail = 'Signed in'
    }
  } else if (cookieNames.size > 0) {
    state = 'ready'
    authenticated = true
    detail = 'Session active'
  }

  return {
    providerId,
    authenticated,
    state,
    url: warmViewUrl ?? meta?.defaultUrl,
    proxyActive: proxyInfo.active,
    checkedAt,
    detail,
  }
}

export async function openAuthWindow(
  ctx: ElectronHostContext,
  providerId: string,
  url?: string,
): Promise<{ opened: boolean; providerId: string; url: string; auth?: NativeAuthStatus }> {
  let resolvedTargetUrl = url || defaultUrlForProvider(String(providerId))
  let pkceSession: { cancel: () => void; pollPromise: Promise<unknown> } | null = null

  if (
    String(providerId) === 'grokbot' &&
    !url &&
    !ctx.disposed &&
    !ctx.isHiddenMode() &&
    !hasStoredGrokBotSessionToken()
  ) {
    try {
      const mod = await import('./grok-bot-native')
      const started = mod.startGrokBotPkceLogin()
      resolvedTargetUrl = started.loginUrl
      pkceSession = { cancel: started.cancel, pollPromise: started.pollPromise }
    } catch {
      // Fall back to default Cursor URL if PKCE helper cannot start.
    }
  }

  const targetUrl = assertValidNavigationUrl(resolvedTargetUrl, providerId)
  if (ctx.disposed || ctx.isHiddenMode()) {
    pkceSession?.cancel()
    const auth = await getAuthStatus(ctx, providerId).catch(() => undefined)
    return { opened: false, providerId, url: targetUrl, auth }
  }

  const configured = await ctx.getConfiguredSession(providerId)
  const partition = ctx.getPartitionName(providerId)
  const existing = ctx.authWindows.get(partition)
  if (existing && !existing.isDestroyed()) {
    if ((url || pkceSession) && existing.webContents.getURL() !== targetUrl) {
      void existing.loadURL(targetUrl).catch(() => {})
    }
    if (pkceSession) {
      const activePkce = pkceSession
      existing.once('closed', () => activePkce.cancel())
      void activePkce.pollPromise
        .then(() => {
          if (!existing.isDestroyed()) existing.close()
        })
        .catch(() => {})
    }
    existing.show()
    existing.focus()
    const auth = await getAuthStatus(ctx, providerId).catch(() => undefined)
    return { opened: true, providerId, url: targetUrl, auth }
  }

  const authWin = new BrowserWindow({
    width: 960,
    height: 760,
    minWidth: 520,
    minHeight: 540,
    show: true,
    title: `Sign in — ${String(providerId)}`,
    autoHideMenuBar: true,
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })

  authWin.webContents.setUserAgent(configured.cleanUserAgent)
  const guardMode = String(providerId) === 'claude_code' ? 'provider' : 'oauth'
  attachNavigationGuard(authWin.webContents, guardMode, providerId)
  // Deny nested popup windows inside openAuthWindow while safely routing valid HTTPS OAuth links in-window.
  authWin.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
    if (ctx.isHiddenMode() || ctx.disposed) {
      return { action: 'deny' }
    }
    if (isAllowedOAuthPopupUrl(popupUrl) && !authWin.isDestroyed()) {
      void authWin.loadURL(popupUrl).catch(() => {})
    }
    return { action: 'deny' }
  })
  ctx.authWindows.set(partition, authWin)

  const notifyAuthUpdated = () => {
    if (typeof configured.session.cookies.flushStore === 'function') {
      void configured.session.cookies.flushStore().catch(() => {})
    }
    void ctx
      .reloadProviderViews(providerId)
      .catch(() => 0)
      .finally(() => ctx.emitAuthChange(providerId))
  }

  authWin.webContents.on('did-finish-load', () => {
    if (authWin.isDestroyed()) return
    const cur = authWin.webContents.getURL() || ''
    const title = authWin.webContents.getTitle() || ''
    const meta = PROVIDER_META[String(providerId)]
    const onLogin = Boolean(meta?.loginUrlPatterns.some((re) => re.test(cur)))
    const onChallenge = CHALLENGE_URL_PATTERN.test(cur) || CHALLENGE_TITLE_PATTERN.test(title)
    if (cur && !onLogin && !onChallenge) {
      notifyAuthUpdated()
    }
  })

  authWin.on('closed', () => {
    pkceSession?.cancel()
    if (ctx.authWindows.get(partition) === authWin) {
      ctx.authWindows.delete(partition)
    }
    notifyAuthUpdated()
  })

  if (pkceSession) {
    const activePkce = pkceSession
    void activePkce.pollPromise
      .then(() => {
        if (!authWin.isDestroyed()) authWin.close()
      })
      .catch(() => {})
  }

  void authWin.loadURL(targetUrl).catch(() => {})
  const auth = await getAuthStatus(ctx, providerId).catch(() => undefined)
  return { opened: true, providerId, url: targetUrl, auth }
}
