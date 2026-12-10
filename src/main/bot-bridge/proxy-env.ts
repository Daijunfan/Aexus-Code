import { execFile, execFileSync } from 'node:child_process'

export type SystemProxyInfo = {
  proxyUrl?: string
  httpProxy?: string
  httpsProxy?: string
  socksProxy?: string
  noProxy?: string
  active: boolean
}

export type ElectronProxyConfigLike = {
  mode?: 'direct' | 'auto_detect' | 'pac_script' | 'fixed_servers' | 'system'
  proxyRules?: string
  proxyBypassRules?: string
}

const DEFAULT_CACHE_TTL_MS = 60_000
const SCUTIL_TIMEOUT_MS = 1_500
const MANDATORY_LOOPBACK_BYPASS = ['localhost', '127.0.0.1', '::1', '<local>']

let cachedProxy: { value: SystemProxyInfo; expiresAt: number } | null = null
let pendingRefresh: Promise<SystemProxyInfo> | null = null

/**
 * Strip any embedded credentials from a proxy URL so secrets are never exposed
 * in diagnostics or passed unintentionally in logs.
 */
function sanitizeProxyUrl(raw: string | undefined, defaultScheme: 'http' | 'socks5' = 'http'): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${defaultScheme}://${trimmed}`
  try {
    const parsed = new URL(withScheme)
    if (!parsed.hostname) return undefined
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase()
    const portPart = parsed.port ? `:${parsed.port}` : ''
    return `${scheme}://${parsed.hostname}${portPart}`
  } catch {
    return undefined
  }
}

function readEnvProxy(env: NodeJS.ProcessEnv = process.env): SystemProxyInfo | null {
  const httpsProxy = sanitizeProxyUrl(env.HTTPS_PROXY || env.https_proxy, 'http')
  const httpProxy = sanitizeProxyUrl(env.HTTP_PROXY || env.http_proxy, 'http')
  const allProxy = sanitizeProxyUrl(env.ALL_PROXY || env.all_proxy, 'http')
  const socksProxy =
    sanitizeProxyUrl(env.SOCKS_PROXY || env.socks_proxy, 'socks5') ||
    (allProxy && /^socks/i.test(allProxy) ? allProxy : undefined)
  const noProxyRaw = (env.NO_PROXY || env.no_proxy || '').trim()
  const noProxy = noProxyRaw || undefined

  const primary = httpsProxy || httpProxy || allProxy || socksProxy
  if (!primary) return null

  return {
    proxyUrl: primary,
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(socksProxy ? { socksProxy } : {}),
    ...(noProxy ? { noProxy } : {}),
    active: true,
  }
}

/**
 * Parse macOS `scutil --proxy` dictionary output into a sanitized SystemProxyInfo.
 */
export function parseScutilProxyOutput(output: string): SystemProxyInfo {
  const values = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptions = false

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('ExceptionsList')) {
      inExceptions = true
      continue
    }
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false
        continue
      }
      const exMatch = /^\d+\s*:\s*(.+)$/.exec(line)
      if (exMatch) {
        const entry = exMatch[1].trim()
        if (entry) exceptions.push(entry)
      }
      continue
    }
    const kvMatch = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line)
    if (kvMatch) {
      values.set(kvMatch[1], kvMatch[2].trim())
    }
  }

  const httpEnabled = values.get('HTTPEnable') === '1'
  const httpHost = values.get('HTTPProxy')
  const httpPort = values.get('HTTPPort')
  const httpProxy =
    httpEnabled && httpHost
      ? sanitizeProxyUrl(httpPort ? `http://${httpHost}:${httpPort}` : `http://${httpHost}`, 'http')
      : undefined

  const httpsEnabled = values.get('HTTPSEnable') === '1'
  const httpsHost = values.get('HTTPSProxy')
  const httpsPort = values.get('HTTPSPort')
  const httpsProxy =
    httpsEnabled && httpsHost
      ? sanitizeProxyUrl(httpsPort ? `http://${httpsHost}:${httpsPort}` : `http://${httpsHost}`, 'http')
      : undefined

  const socksEnabled = values.get('SOCKSEnable') === '1'
  const socksHost = values.get('SOCKSProxy')
  const socksPort = values.get('SOCKSPort')
  const socksProxy =
    socksEnabled && socksHost
      ? sanitizeProxyUrl(socksPort ? `socks5://${socksHost}:${socksPort}` : `socks5://${socksHost}`, 'socks5')
      : undefined

  const noProxy = exceptions.length > 0 ? exceptions.join(',') : undefined
  const proxyUrl = httpsProxy || httpProxy || socksProxy

  return {
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(socksProxy ? { socksProxy } : {}),
    ...(noProxy ? { noProxy } : {}),
    active: Boolean(proxyUrl),
  }
}

export function clearSystemProxyCache(): void {
  cachedProxy = null
}

function readScutilProxyAsync(): Promise<SystemProxyInfo> {
  if (process.platform !== 'darwin') {
    return Promise.resolve({ active: false })
  }
  return new Promise<SystemProxyInfo>((resolve) => {
    execFile(
      'scutil',
      ['--proxy'],
      { encoding: 'utf8', timeout: SCUTIL_TIMEOUT_MS },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({ active: false })
          return
        }
        resolve(parseScutilProxyOutput(stdout))
      },
    )
  })
}

function refreshProxyAsync(ttlMs: number): Promise<SystemProxyInfo> {
  if (pendingRefresh) return pendingRefresh
  const promise = (async () => {
    const fromEnv = readEnvProxy(process.env)
    const result = fromEnv ?? (await readScutilProxyAsync())
    cachedProxy = { value: result, expiresAt: Date.now() + ttlMs }
    return { ...result }
  })().finally(() => {
    if (pendingRefresh === promise) pendingRefresh = null
  })
  pendingRefresh = promise
  return promise
}

/**
 * Non-blocking proxy detection for Electron main-process callers.
 * Never blocks the Electron main thread with synchronous `scutil` execution.
 */
export async function detectSystemProxyAsync(
  options: { bypassCache?: boolean; ttlMs?: number } = {},
): Promise<SystemProxyInfo> {
  const now = Date.now()
  const ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_CACHE_TTL_MS)
  if (!options.bypassCache && cachedProxy && cachedProxy.expiresAt > now) {
    return { ...cachedProxy.value }
  }
  const fromEnv = readEnvProxy(process.env)
  if (fromEnv) {
    cachedProxy = { value: fromEnv, expiresAt: now + ttlMs }
    return { ...fromEnv }
  }
  return await refreshProxyAsync(ttlMs)
}

/**
 * Detect active proxy settings synchronously when needed.
 * Honors explicit HTTPS_PROXY / HTTP_PROXY / ALL_PROXY env vars first.
 * When a cached value exists (even if stale), returns it immediately and
 * refreshes macOS `scutil --proxy` asynchronously to avoid stalling the main thread.
 */
export function detectSystemProxy(options: { bypassCache?: boolean; ttlMs?: number } = {}): SystemProxyInfo {
  const now = Date.now()
  const ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_CACHE_TTL_MS)

  const fromEnv = readEnvProxy(process.env)
  if (fromEnv) {
    cachedProxy = { value: fromEnv, expiresAt: now + ttlMs }
    return { ...fromEnv }
  }

  if (!options.bypassCache && cachedProxy) {
    if (cachedProxy.expiresAt <= now) {
      void refreshProxyAsync(ttlMs)
    }
    return { ...cachedProxy.value }
  }

  let result: SystemProxyInfo = { active: false }
  if (process.platform === 'darwin') {
    try {
      const stdout = execFileSync('scutil', ['--proxy'], {
        encoding: 'utf8',
        timeout: SCUTIL_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      result = parseScutilProxyOutput(stdout)
    } catch {
      result = { active: false }
    }
  }

  cachedProxy = { value: result, expiresAt: now + ttlMs }
  return { ...result }
}

/**
 * Convert a SystemProxyInfo into an Electron `session.setProxy()` configuration.
 * Always unions mandatory loopback bypass entries (`localhost`, `127.0.0.1`, `::1`, `<local>`)
 * so local services and test servers are never accidentally routed through a proxy.
 */
export function buildElectronProxyConfig(info: SystemProxyInfo): ElectronProxyConfigLike {
  if (!info.active) {
    return { mode: 'system' }
  }

  const rules: string[] = []
  if (info.httpProxy) rules.push(`http=${info.httpProxy}`)
  if (info.httpsProxy) rules.push(`https=${info.httpsProxy}`)
  if (info.socksProxy && !info.httpProxy && !info.httpsProxy) {
    rules.push(info.socksProxy)
  } else if (info.socksProxy) {
    rules.push(`socks=${info.socksProxy}`)
  }

  if (rules.length === 0 && info.proxyUrl) {
    rules.push(info.proxyUrl)
  }

  if (rules.length === 0) {
    return { mode: 'system' }
  }

  const bypassSet = new Set<string>(MANDATORY_LOOPBACK_BYPASS)
  if (info.noProxy) {
    for (const part of info.noProxy.split(/[,\s]+/)) {
      const trimmed = part.trim()
      if (trimmed) bypassSet.add(trimmed)
    }
  }

  return {
    mode: 'fixed_servers',
    proxyRules: rules.join(';'),
    proxyBypassRules: [...bypassSet].join(','),
  }
}
