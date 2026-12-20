import dns from 'node:dns'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { DEFAULT_APP_HOME } from '../shared/core-paths'
import { APP_HOME } from '../shared/protocol'
import type { VisualCardBlock, VisualCardMetric } from '../shared/visual-cards'
import { atomicJson, readJson } from './atomic-file'
import { requireAppAdministrator } from './authorization'
import { decryptSecret, encryptSecret } from './secret-box'

type NotionConfigRecord = {
  version: 1
  workspaceName?: string
  apiBase: string
  secret?: string
  updatedAt: number
}

export type NotionTestTransport = {
  fetchImpl?: typeof fetch
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>
  timeoutMs?: number
  allowLoopbackHttp?: boolean
}

const DEFAULT_API_BASE = 'https://api.notion.com/v1'
const DEFAULT_FETCH_TIMEOUT_MS = 15_000
const PAGE_ID_PATTERN = /^[a-zA-Z0-9-]{8,64}$/
const configPath = () => path.join(APP_HOME, 'integrations', 'notion.json')

let testTransport: NotionTestTransport | undefined

export function __setNotionTestTransport(next?: NotionTestTransport): void {
  testTransport = next
}

function isIsolatedTestHome(): boolean {
  try {
    return path.resolve(APP_HOME) !== path.resolve(DEFAULT_APP_HOME)
  } catch {
    return false
  }
}

function allowLoopbackTestMode(): boolean {
  if (!isIsolatedTestHome()) return false
  return Boolean(testTransport?.allowLoopbackHttp || process.env.AEXUS_BOT_NOTION_ALLOW_TEST_HTTP === '1')
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    nums.push(n)
  }
  return nums as [number, number, number, number]
}

function isPrivateOrReservedIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 (benchmark)
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false
}

function parseIpv6Groups(raw: string): number[] | null {
  const zoneIdx = raw.indexOf('%')
  const ip = (zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw).toLowerCase()
  const halves = ip.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string, allowTrailingV4: boolean): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (allowTrailingV4 && i === tokens.length - 1 && tok.includes('.')) {
        const v4 = parseIpv4Octets(tok)
        if (!v4) return null
        out.push(((v4[0] << 8) | v4[1]) >>> 0, ((v4[2] << 8) | v4[3]) >>> 0)
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }

  if (halves.length === 1) {
    const groups = parseSide(halves[0], true)
    return groups && groups.length === 8 ? groups : null
  }
  const left = parseSide(halves[0], false)
  const right = parseSide(halves[1], true)
  if (!left || !right || left.length + right.length >= 8) return null
  const missing = 8 - (left.length + right.length)
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '')
  const zoneStripped = cleaned.includes('%') ? cleaned.slice(0, cleaned.indexOf('%')) : cleaned
  const kind = net.isIP(zoneStripped)
  if (kind === 4) {
    const octets = parseIpv4Octets(zoneStripped)
    return !octets || isPrivateOrReservedIpv4Octets(octets)
  }
  if (kind === 6) {
    if (cleaned.includes('%')) return true // scoped link-local zone identifier
    const g = parseIpv6Groups(zoneStripped)
    if (!g) return true
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
    // :: (unspecified) or ::1 (loopback) or IPv4-compatible ::w.x.y.z
    if (allZeroPrefix && g[5] === 0) {
      if (g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true
      const v4: [number, number, number, number] = [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]
      return isPrivateOrReservedIpv4Octets(v4)
    }
    // ::ffff:0:0/96 IPv4-mapped IPv6
    if (allZeroPrefix && g[5] === 0xffff) {
      const v4: [number, number, number, number] = [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]
      return isPrivateOrReservedIpv4Octets(v4)
    }
    // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && (g[2] === 0 || g[2] === 1)) {
      const v4: [number, number, number, number] = [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]
      return isPrivateOrReservedIpv4Octets(v4)
    }
    // 6to4 2002::/16 embeds IPv4 in groups 1..2
    if (g[0] === 0x2002) {
      const v4: [number, number, number, number] = [g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff]
      return isPrivateOrReservedIpv4Octets(v4)
    }
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true // documentation 2001:db8::/32
    if ((g[0] & 0xfe00) === 0xfc00) return true // ULA fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true // link-local fe80::/10
    if ((g[0] & 0xff00) === 0xff00) return true // multicast ff00::/8
    return false
  }
  return true
}

function isForbiddenHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (!host) return true
  if (net.isIP(host)) return isPrivateOrReservedIp(host)
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'instance-data'
  ) {
    return true
  }
  if (!host.includes('.') || /\.\d+$/.test(host)) return true
  return false
}

export function validateNotionApiBase(rawInput: string): { normalized: string; parsed: URL } {
  const trimmed = String(rawInput ?? '').trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw Object.assign(Error('Notion apiBase must be a non-empty HTTPS URL'), { code: 'INVALID_NOTION_API_BASE' })
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw Object.assign(Error('Notion apiBase must be a valid HTTPS URL'), { code: 'INVALID_NOTION_API_BASE' })
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(Error('Notion apiBase must not include userinfo credentials'), {
      code: 'INVALID_NOTION_API_BASE',
    })
  }
  if (parsed.search || parsed.hash) {
    throw Object.assign(Error('Notion apiBase must not include query parameters or hash fragments'), {
      code: 'INVALID_NOTION_API_BASE',
    })
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const isTestLoopback =
    allowLoopbackTestMode() &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    (host === '127.0.0.1' || host === 'localhost' || host === '::1')

  if (!isTestLoopback) {
    if (parsed.protocol !== 'https:') {
      throw Object.assign(Error('Notion apiBase must use https://'), { code: 'INVALID_NOTION_API_BASE' })
    }
    if (isForbiddenHostname(host)) {
      throw Object.assign(Error('Notion apiBase cannot target private, loopback, or internal addresses'), {
        code: 'NOTION_SSRF_BLOCKED',
      })
    }
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  return { normalized: `${parsed.origin}${normalizedPath}`, parsed }
}

async function assertPublicNotionHostDns(parsed: URL): Promise<void> {
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (allowLoopbackTestMode() && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) {
    return
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw Object.assign(Error('Notion apiBase IP address is not publicly routable'), { code: 'NOTION_SSRF_BLOCKED' })
    }
    return
  }
  const lookup =
    testTransport?.dnsLookup ??
    ((hostname: string) => dns.promises.lookup(hostname, { all: true, verbatim: true }))
  let records: Array<{ address: string; family: number }>
  try {
    records = await lookup(host)
  } catch (err) {
    throw Object.assign(Error(`Failed to resolve Notion host "${host}": ${(err as Error).message}`), {
      code: 'NOTION_DNS_FAILED',
    })
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw Object.assign(Error(`Notion host "${host}" returned no DNS records`), { code: 'NOTION_DNS_FAILED' })
  }
  for (const record of records) {
    if (!record?.address || isPrivateOrReservedIp(record.address)) {
      throw Object.assign(
        Error(`Notion host "${host}" resolved to non-public IP address "${record?.address ?? 'unknown'}"`),
        { code: 'NOTION_SSRF_BLOCKED' },
      )
    }
  }
}

async function safeNotionFetch(url: string, expectedOrigin: string, headers: Record<string, string>): Promise<Response> {
  const fetchFn = testTransport?.fetchImpl ?? globalThis.fetch
  const timeoutMs = testTransport?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  let res: Response
  try {
    res = await fetchFn(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    const e = err as Error & { name?: string; cause?: Error & { message?: string } }
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw Object.assign(Error(`External Notion request timed out after ${timeoutMs}ms`), {
        code: 'NOTION_FETCH_TIMEOUT',
      })
    }
    const detail = `${e?.message ?? ''} ${e?.cause?.message ?? ''}`
    if (/redirect/i.test(detail)) {
      throw Object.assign(Error('External Notion redirects are forbidden to protect Bearer credentials'), {
        code: 'NOTION_REDIRECT_BLOCKED',
      })
    }
    throw err
  }
  if (res.status >= 300 && res.status < 400) {
    throw Object.assign(Error('External Notion redirects are forbidden to protect Bearer credentials'), {
      code: 'NOTION_REDIRECT_BLOCKED',
    })
  }
  if (res.url) {
    let responseOrigin: string
    try {
      responseOrigin = new URL(res.url).origin
    } catch {
      throw Object.assign(Error('External Notion response returned an invalid URL'), { code: 'NOTION_ORIGIN_MISMATCH' })
    }
    if (responseOrigin !== expectedOrigin) {
      throw Object.assign(Error('External Notion response origin did not match configured apiBase'), {
        code: 'NOTION_ORIGIN_MISMATCH',
      })
    }
  }
  return res
}

function readConfig(): NotionConfigRecord {
  return readJson<NotionConfigRecord>(
    configPath(),
    () => ({ version: 1, apiBase: DEFAULT_API_BASE, updatedAt: 0 }),
    (v) => (v as NotionConfigRecord)?.version === 1,
  )
}

function saveConfig(record: NotionConfigRecord): void {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true, mode: 0o700 })
  atomicJson(configPath(), record, true)
  try {
    fs.chmodSync(configPath(), 0o600)
  } catch {}
}

export function notionConfig(args: {
  token?: string
  workspaceName?: string
  apiBase?: string
  clear?: boolean
} = {}) {
  requireAppAdministrator()
  const current = readConfig()
  const mutating = args.token !== undefined || args.workspaceName !== undefined || args.apiBase !== undefined || !!args.clear
  if (!mutating) {
    return {
      configured: Boolean(current.secret),
      workspaceName: current.workspaceName ?? null,
      apiBase: current.apiBase || DEFAULT_API_BASE,
      updatedAt: current.updatedAt || null,
    }
  }
  if (args.clear) {
    const cleared: NotionConfigRecord = {
      version: 1,
      apiBase: DEFAULT_API_BASE,
      updatedAt: Date.now(),
    }
    saveConfig(cleared)
    return { configured: false, workspaceName: null, apiBase: cleared.apiBase, updatedAt: cleared.updatedAt }
  }
  let apiBase = current.apiBase || DEFAULT_API_BASE
  if (args.apiBase !== undefined) {
    apiBase = validateNotionApiBase(args.apiBase).normalized
  }
  const next: NotionConfigRecord = {
    version: 1,
    workspaceName: args.workspaceName !== undefined ? args.workspaceName.trim() || undefined : current.workspaceName,
    apiBase,
    secret: args.token !== undefined ? encryptSecret(args.token.trim()) : current.secret,
    updatedAt: Date.now(),
  }
  saveConfig(next)
  return {
    configured: Boolean(next.secret),
    workspaceName: next.workspaceName ?? null,
    apiBase: next.apiBase,
    updatedAt: next.updatedAt,
  }
}

function richTextToPlain(items: unknown): string {
  if (!Array.isArray(items)) return ''
  return items
    .map((entry: any) => (typeof entry?.plain_text === 'string' ? entry.plain_text : entry?.text?.content ?? ''))
    .join('')
}

function extractNotionTitle(page: any): string {
  const props = page?.properties ?? {}
  for (const prop of Object.values<any>(props)) {
    if (prop?.type === 'title') {
      const text = richTextToPlain(prop.title)
      if (text.trim()) return text.trim()
    }
  }
  if (Array.isArray(page?.title)) {
    const text = richTextToPlain(page.title)
    if (text.trim()) return text.trim()
  }
  return typeof page?.id === 'string' ? `Notion Page ${page.id.slice(0, 8)}` : 'External Notion Page'
}

function extractNotionMetrics(page: any): VisualCardMetric[] {
  const metrics: VisualCardMetric[] = []
  const props = page?.properties ?? {}
  for (const [name, prop] of Object.entries<any>(props)) {
    if (metrics.length >= 4 || !prop || prop.type === 'title') continue
    if (prop.type === 'select' && prop.select?.name) metrics.push({ label: name, value: String(prop.select.name), tone: 'accent' })
    else if (prop.type === 'status' && prop.status?.name) metrics.push({ label: name, value: String(prop.status.name), tone: 'good' })
    else if (prop.type === 'number' && typeof prop.number === 'number') metrics.push({ label: name, value: String(prop.number) })
    else if (prop.type === 'date' && prop.date?.start) metrics.push({ label: name, value: String(prop.date.start) })
    else if (prop.type === 'multi_select' && Array.isArray(prop.multi_select) && prop.multi_select.length) {
      metrics.push({ label: name, value: prop.multi_select.slice(0, 3).map((x: any) => x.name).join(' · ') })
    }
  }
  return metrics
}

function mapNotionBlocks(rawBlocks: any[], maxBlocks: number): VisualCardBlock[] {
  const out: VisualCardBlock[] = []
  let pendingChecklist: Array<{ text: string; checked: boolean }> = []
  const flushChecklist = () => {
    if (pendingChecklist.length) {
      out.push({ kind: 'checklist', items: pendingChecklist })
      pendingChecklist = []
    }
  }
  for (const block of rawBlocks.slice(0, maxBlocks)) {
    const type = block?.type
    const body = type ? block[type] : undefined
    if (!body) continue
    if (type === 'to_do') {
      const text = richTextToPlain(body.rich_text).trim()
      if (text) pendingChecklist.push({ text, checked: Boolean(body.checked) })
      continue
    }
    flushChecklist()
    if (type === 'heading_1' || type === 'heading_2' || type === 'heading_3') {
      const text = richTextToPlain(body.rich_text).trim()
      if (text) out.push({ kind: 'heading', level: Number(type.slice(-1)) as 1 | 2 | 3, text })
    } else if (type === 'paragraph' || type === 'bulleted_list_item' || type === 'numbered_list_item') {
      const text = richTextToPlain(body.rich_text).trim()
      if (text) out.push({ kind: 'paragraph', text: type === 'paragraph' ? text : `• ${text}` })
    } else if (type === 'callout') {
      const text = richTextToPlain(body.rich_text).trim()
      if (text) out.push({ kind: 'callout', icon: body.icon?.emoji ?? '💡', tone: 'accent', text })
    } else if (type === 'quote') {
      const text = richTextToPlain(body.rich_text).trim()
      if (text) out.push({ kind: 'quote', text })
    } else if (type === 'code') {
      const code = richTextToPlain(body.rich_text)
      if (code.trim()) out.push({ kind: 'code', language: body.language || 'text', code: code.slice(0, 1200) })
    }
  }
  flushChecklist()
  return out
}

function sanitizeNotionPageUrl(rawUrl: unknown, fallbackPageId: string): string {
  const fallback = `https://www.notion.so/${fallbackPageId.replace(/-/g, '')}`
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return fallback
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return fallback
    return parsed.toString()
  } catch {
    return fallback
  }
}

export async function notionFetchPage(args: { pageId: string; maxBlocks?: number }) {
  const config = readConfig()
  if (!config.secret) {
    throw Object.assign(
      Error('External Notion is not configured yet. Ask the user to set an integration token via notion.config.'),
      { code: 'NOTION_NOT_CONFIGURED' },
    )
  }
  const pageId = typeof args?.pageId === 'string' ? args.pageId.trim() : ''
  if (!PAGE_ID_PATTERN.test(pageId)) {
    throw Object.assign(Error('Provide a valid Notion page ID (8-64 alphanumeric or hyphen characters)'), {
      code: 'INVALID_NOTION_PAGE_ID',
    })
  }
  const { normalized: base, parsed: parsedBase } = validateNotionApiBase(config.apiBase || DEFAULT_API_BASE)
  const token = decryptSecret(config.secret)
  const maxBlocks = Math.min(60, Math.max(1, Number(args.maxBlocks ?? 25)))
  const headers = {
    Authorization: `Bearer ${token}`,
    'Notion-Version': '2022-06-28',
    'Content-Type': 'application/json',
  }

  await assertPublicNotionHostDns(parsedBase)
  const pageRes = await safeNotionFetch(`${base}/pages/${encodeURIComponent(pageId)}`, parsedBase.origin, headers)
  if (!pageRes.ok) {
    const detail = await pageRes.text().catch(() => '')
    throw Error(`External Notion fetch failed (${pageRes.status}): ${detail.slice(0, 240)}`)
  }
  const page = await pageRes.json()

  await assertPublicNotionHostDns(parsedBase)
  const blocksRes = await safeNotionFetch(
    `${base}/blocks/${encodeURIComponent(pageId)}/children?page_size=${maxBlocks}`,
    parsedBase.origin,
    headers,
  )
  const blocksJson = blocksRes.ok ? await blocksRes.json().catch(() => ({ results: [] })) : { results: [] }
  const blocks = mapNotionBlocks(Array.isArray(blocksJson?.results) ? blocksJson.results : [], maxBlocks)
  const title = extractNotionTitle(page)
  const icon = page?.icon?.type === 'emoji' ? String(page.icon.emoji) : '📄'
  const url = sanitizeNotionPageUrl(page?.url, pageId)
  const metrics = extractNotionMetrics(page)
  return {
    source: 'external-notion' as const,
    pageId: String(page?.id ?? pageId),
    title,
    icon,
    url,
    workspaceName: config.workspaceName ?? 'External Notion',
    lastEditedTime: page?.last_edited_time ?? null,
    metrics,
    blocks,
    blockCount: blocks.length,
  }
}
