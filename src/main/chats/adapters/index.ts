import { isRetiredChatProvider, type ChatProviderId } from '../../../shared/chats'
import type { ProviderAdapter } from '../types'
import { FIXTURE_PROVIDER } from './fixture'
import { PROVIDERS } from './providers'

export function getProviderAdapters(
  customProviders: ProviderAdapter[] | null = null,
  includeFixture = true,
): ProviderAdapter[] {
  const list = customProviders ?? (includeFixture ? [...PROVIDERS, FIXTURE_PROVIDER] : PROVIDERS)
  return list.filter(p => !isRetiredChatProvider(p.id)).map(p => ({ ...p }))
}

export function getProviderById(
  id: string,
  adapters: ProviderAdapter[] = [...PROVIDERS, FIXTURE_PROVIDER],
): ProviderAdapter | null {
  if (isRetiredChatProvider(id)) return null
  return adapters.find((p) => p.id === (id as ChatProviderId)) ?? null
}

export { FIXTURE_PROVIDER, FixtureRelayDriver } from './fixture'
export {
  PROVIDERS,
  PROVIDER_SYNC_CONFIG,
  getProviderCookieSyncConfig,
  getAutoSyncProviderIds,
} from './providers'
export {
  cleanExtractedText,
  computeDelta,
  isChallengePage,
  getAllowedProviderDomains,
  validateProviderUrl,
} from './base'
