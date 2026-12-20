import type { ProviderAdapter, ProviderCookieSyncConfig } from '../types'
import { DEEPSEEK_PROVIDER, DOUBAO_PROVIDER, KIMI_PROVIDER, QWEN_PROVIDER } from './providers-cn'
import {
  AISTUDIO_PROVIDER,
  CLAUDE_CODE_PROVIDER,
  CLAUDE_PROVIDER,
  GROK_PROVIDER,
  PERPLEXITY_PROVIDER,
} from './providers-global'
import { CHATGPT_PROVIDER, GEMINI_PROVIDER } from './providers-primary'

export const PROVIDERS: ProviderAdapter[] = [
  GEMINI_PROVIDER,
  CHATGPT_PROVIDER,
  GROK_PROVIDER,
  DEEPSEEK_PROVIDER,
  DOUBAO_PROVIDER,
  QWEN_PROVIDER,
  CLAUDE_CODE_PROVIDER,
  CLAUDE_PROVIDER,
  KIMI_PROVIDER,
  PERPLEXITY_PROVIDER,
  AISTUDIO_PROVIDER,
]

function buildProviderSyncConfigMap(
  adapters: readonly ProviderAdapter[] = PROVIDERS,
): Record<string, ProviderCookieSyncConfig> {
  const map: Record<string, ProviderCookieSyncConfig> = {}
  for (const p of adapters) {
    if (!p.cookieSyncDomains?.length) continue
    map[p.id] = {
      providerId: p.id,
      partitionId: p.id,
      cookieSyncDomains: [...p.cookieSyncDomains],
      authCookieNames: [...(p.authCookieNames ?? [])],
      autoSyncEnabled: Boolean(p.autoSyncEnabled),
    }
  }
  const chatgptSync = map.chatgpt ?? PROVIDERS.find((p) => p.id === 'chatgpt')
  const chatgptDomains = chatgptSync?.cookieSyncDomains ? [...chatgptSync.cookieSyncDomains] : []
  const chatgptAuthCookies = chatgptSync?.authCookieNames ? [...chatgptSync.authCookieNames] : []
  if (chatgptDomains.length > 0 && !map.dots) {
    map.dots = {
      providerId: 'dots',
      partitionId: 'chatgpt',
      cookieSyncDomains: chatgptDomains,
      authCookieNames: chatgptAuthCookies,
      autoSyncEnabled: false,
    }
  }
  if (!map.grokbot) {
    map.grokbot = {
      providerId: 'grokbot',
      partitionId: 'grokbot',
      cookieSyncDomains: ['cursor.com', 'api2.cursor.sh'],
      authCookieNames: ['WorkosCursorSessionToken', 'cursor_session', 'cursor_access_token'],
      autoSyncEnabled: true,
    }
  }
  return map
}

/** Canonical single source of truth for Chrome cookie sync domains, auth cookie names, and auto-sync flags. */
export const PROVIDER_SYNC_CONFIG: Readonly<Record<string, ProviderCookieSyncConfig>> =
  Object.freeze(buildProviderSyncConfigMap(PROVIDERS))

export function getProviderCookieSyncConfig(
  providerId: string,
  adapters?: readonly ProviderAdapter[] | null,
): ProviderCookieSyncConfig | null {
  const raw = String(providerId || '').trim()
  if (!raw) return null
  if (adapters?.length) {
    const customMap = buildProviderSyncConfigMap(adapters)
    if (customMap[raw]) return customMap[raw]
  }
  return PROVIDER_SYNC_CONFIG[raw] ?? null
}

export function getAutoSyncProviderIds(adapters?: readonly ProviderAdapter[] | null): string[] {
  const map = adapters?.length ? buildProviderSyncConfigMap(adapters) : PROVIDER_SYNC_CONFIG
  return Object.values(map)
    .filter((entry) => entry.autoSyncEnabled && entry.cookieSyncDomains.length > 0)
    .map((entry) => entry.providerId)
}
