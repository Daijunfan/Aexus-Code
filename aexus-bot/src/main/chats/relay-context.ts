import type {
  ChatAttachmentDescriptor,
  ChatCharacter,
  ChatCitation,
  ChatInteractiveAction,
  ChatProviderEffortOption,
  ChatProviderId,
  ChatProviderModelOption,
  ChatProviderView,
  ChatReplyDocument,
  ChatsResearchState,
  ChatsStreamEvent,
  ChatToolCall,
  ChatToolState,
  ChatTransportMode,
} from '../../shared/chats'
import type { NativeAuthStatus, NativeWebHost } from '../bot-bridge/native-host'
import type { ChatSkillStore } from '../bot-bridge/skills'
import type { FixtureRelayDriver } from './adapters'
import type { NativeDriverRegistry, NativeProviderDriver } from './native'
import type { ConversationPages, PageOp } from './pages'
import type { ChatCharacterStore } from './store'
import type {
  ChatsConfig,
  ChatsEmitFn,
  ChatsLogger,
  ExtensionBridgeLike,
  ProviderAdapter,
  ProviderCookieSyncConfig,
} from './types'

export type ChromeAuthSyncProviderResult = {
  ok: boolean
  providerId: string
  partitionId: string
  imported: number
  skipped: number
  failed: number
  authenticated: boolean
  state: string
  throttled?: boolean
  error?: string
}

export type ProviderHistoryMessage = {
  role: 'user' | 'assistant'
  text: string
  error?: string
  accountId?: string
  modelId?: string
  created?: number
  documents?: ChatReplyDocument[]
  researchState?: ChatsResearchState
  thinkingText?: string
  citations?: ChatCitation[]
  toolCalls?: ChatToolCall[]
  interactiveActions?: ChatInteractiveAction[]
}

export type ProviderHistory = {
  ok: true
  pendingResearchPlan?: boolean
  providerId: ChatProviderId
  url: string
  title: string
  currentModel: string
  accountId?: string
  remoteConversationId?: string
  messages: ProviderHistoryMessage[]
}

export type ChromeConversationTarget = {
  providerId: ChatProviderId
  url?: string
  title?: string
  characterId?: string
  remoteId?: string
}

export type RunBuffer = {
  runId: string
  characterIds: string[]
  status: 'running' | 'completed' | 'aborted'
  events: ChatsStreamEvent[]
  createdAt: number
}

export type NativeMetaCacheEntry = {
  currentModel: string
  models: ChatProviderModelOption[]
  currentEffort?: string
  efforts?: ChatProviderEffortOption[]
  tools: ChatToolState[]
  toolsVerified?: boolean
}

export type NativeSendingEntry = {
  driver: NativeProviderDriver
  host: NativeWebHost
  remoteConversationId?: string
  sessionUrl?: string
  signal: AbortSignal
}

export interface RelayEngineContext {
  readonly config: ChatsConfig
  readonly store: ChatCharacterStore
  readonly extBridge: ExtensionBridgeLike | null
  readonly skills: ChatSkillStore | null
  readonly logger: ChatsLogger
  readonly emitEvent: ChatsEmitFn
  readonly adapters: ProviderAdapter[]
  readonly pages: ConversationPages
  readonly fixtureDriver: FixtureRelayDriver
  readonly nativeDrivers: NativeDriverRegistry
  readonly activeRuns: Map<string, Map<string, AbortController>>
  readonly runBuffers: Map<string, RunBuffer>
  readonly nativeAuthCache: Map<string, { auth: NativeAuthStatus; at: number }>
  readonly chromeAuthSyncFlights: Map<string, Promise<ChromeAuthSyncProviderResult>>
  readonly chromeAuthSyncLastAt: Map<string, number>
  readonly nativeMetaCache: Map<ChatProviderId, NativeMetaCacheEntry>
  readonly nativeSending: Map<string, NativeSendingEntry>
  readonly characterLocks: Map<string, Promise<void>>
  readonly states: Map<ChatProviderId, Partial<ChatProviderView>>
  readonly documentExports: Map<string, Promise<ChatAttachmentDescriptor>>
  readonly researchPlans: Map<string, () => Promise<{ confirmed: boolean; label?: string }>>
  readonly sending: Map<string, { page: PageOp; signal: AbortSignal; url: string }>
  watchTimer?: NodeJS.Timeout
  archivedSnapshot?: string
  saving?: Promise<void>
  pendingDeepSeekPoolTokenSync: string | null

  readonly relayMode: 'fixture' | 'native_webview' | 'chrome_extension'
  _bindAuthListeners(): void
  _isFixtureProvider(providerId: ChatProviderId): boolean
  _useNativeDriver(providerId: ChatProviderId, transport?: ChatTransportMode): boolean
  _isTransportConnected(): boolean
  _withCharacterLock<T>(characterId: string, fn: () => Promise<T>): Promise<T>
  adapter(id: ChatProviderId): ProviderAdapter
  characterPage(char: ChatCharacter): Promise<PageOp>
  composerScope(id: string): string
  resolveAutoSyncProviderIds(): string[]
  resolveCookieSyncConfig(providerId: string): ProviderCookieSyncConfig | null
}

export function isProvisionalChatGPTUrl(url: string): boolean {
  return /^https:\/\/chatgpt\.com\/c\/local-chatgpt(?::|%3a)/i.test(url)
}

export function sameThread(a: string, b: string): boolean {
  const clean = (s: string) => {
    const u = new URL(s)
    return u.origin + u.pathname.replace(/\/$/, '') + (u.searchParams.get('chat') || '')
  }
  return clean(a) === clean(b)
}

export function resolveRemoteTargetUrl<T extends ChromeConversationTarget & { remoteId?: string }>(opts: T): T {
  if (opts.remoteId && !opts.url) {
    const encoded = encodeURIComponent(opts.remoteId)
    if (opts.providerId === 'chatgpt') opts = { ...opts, url: `https://chatgpt.com/c/${encoded}` }
    else if (opts.providerId === 'grok') opts = { ...opts, url: `https://grok.com/c/${encoded}` }
    else if (opts.providerId === 'gemini') opts = { ...opts, url: `https://gemini.google.com/app/${encoded}` }
    else if (opts.providerId === 'claude_code') opts = { ...opts, url: `http://127.0.0.1:8766/?chat=${encoded}` }
    else if (opts.providerId === 'doubao') opts = { ...opts, url: `https://www.doubao.com/chat/${encoded}` }
    else if (opts.providerId === 'qwen') opts = { ...opts, url: `https://www.qianwen.com/chat/${encoded}` }
    else if (opts.providerId === 'kimi') opts = { ...opts, url: `https://www.kimi.com/chat/${encoded}` }
    else if (opts.providerId === 'claude') opts = { ...opts, url: `https://claude.ai/chat/${encoded}` }
    else if (opts.providerId === 'deepseek') opts = { ...opts, url: `https://chat.deepseek.com/a/chat/s/${encoded}` }
  }
  return opts
}
