import type {
  ChatCharacter,
  ChatChromeConversation,
  ChatProviderEffortOption,
  ChatProviderId,
  ChatProviderModelOption,
  ChatsResearchState,
  ChatToolState,
  ChatsStreamEvent,
} from '../../shared/chats'
import type { RelayNotice, RelayTabOperation } from '../bot-bridge/relay-protocol'

export type ProviderToolConfig = {
  id: string
  name: string
  icon?: string
  inMenu?: boolean
  menuLabel?: string
  menuLabels?: string[]
  textMatch?: string
  selectors: string[]
  activeSelectors?: string[]
  inlineComposerSelector?: string
}

export type ProviderAdapter = {
  id: ChatProviderId
  name: string
  url: string
  newChatUrl?: string
  allowedDomains?: string[]
  icon: string
  accentHex: string
  submitMode?: 'button_or_enter' | 'enter_or_button' | 'cmd_enter_or_button'
  firstTokenTimeoutMs?: number
  totalTimeoutMs?: number
  settleDelayMs?: number
  allowGuestComposer?: boolean
  requireLoggedInMarker?: boolean
  localStorageAuthKey?: string
  inputSelectors: string[]
  sendSelectors: string[]
  stopSelectors?: string[]
  streamingSelectors?: string[]
  assistantHeadingPatterns?: string[]
  responseSelectors: string[]
  loginUrlPatterns?: string[]
  loginSelectors?: string[]
  loggedInSelectors?: string[]
  modelTriggerSelectors?: string[]
  modelTriggerTextRegex?: string
  modelOptionSelectors?: string[]
  conversationSelectors?: string[]
  conversationHrefRegex?: string
  userMessageSelectors?: string[]
  uploadTriggerSelectors?: string[]
  uploadMenuItemNames?: string[]
  tempChatSelectors?: string[]
  toolMenuTriggerSelectors?: string[]
  toolButtons?: ProviderToolConfig[]
  cookieSyncDomains?: readonly string[]
  authCookieNames?: readonly string[]
  autoSyncEnabled?: boolean
}

export type ProviderCookieSyncConfig = {
  providerId: string
  partitionId: string
  cookieSyncDomains: readonly string[]
  authCookieNames: readonly string[]
  autoSyncEnabled: boolean
}

export type ChatsConfig = {
  host: string
  port: number
  accountEmail: string
  chromeProfile: string | null
  chromeExecutable: string
  chromeUserDataDir: string
  chatsRootDir: string
  attachmentsDir: string
  relayProfileDir: string
  pidFilePath: string
  extensionDir: string
  disableLiveDevtools: boolean
  fixtureMode: boolean
  version: string
}

export type ChatsLogger = {
  log: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
}

export type ChatsEmitFn = (channel: string, payload: unknown) => void

export type PageInspectResult = {
  url: string
  title: string
  bodyText: string
  hasTurnstile: boolean
  hasInput: boolean
  matchedInput: string | null
  hasLoginPrompt: boolean
  matchedLogin: string | null
  hasLoggedInMarker: boolean
  hasLocalStorageAuth?: boolean
  currentModel?: string
  currentEffort?: string
  surfaceMode?: 'chat' | 'builder' | 'task'
  readyState: string
}

export type ResponseSnapshotResult = {
  count: number
  matchedSelector: string | null
  lastText: string
  thinkingText?: string
  researchState?: ChatsResearchState
  imageUrls?: string[]
  imageGen?: import('../../shared/chats').ChatImageGenState
  providerError?: string
  isGenerating: boolean
  awaitingResearchInput?: boolean
  researchActive?: boolean
  researchPlanReady?: boolean
  researchPlanId?: string
  researchCanAutoStart?: boolean
  livePhase: string
  url?: string
}

export type ProviderMetaSnapshot = {
  ok: boolean
  providerId: ChatProviderId
  currentModel: string
  models: ChatProviderModelOption[]
  currentEffort?: string
  efforts?: ChatProviderEffortOption[]
  tools: ChatToolState[]
  toolsVerified?: boolean
  conversations: ChatChromeConversation[]
  supportsUpload: boolean
  supportsTempChat: boolean
  currentUrl: string
  cached: boolean
}

export type ChatsSendRunResult = {
  characterId: string
  roundId: string
  providerId: ChatProviderId
  ok: boolean
  fullText?: string
  sessionUrl?: string | null
  latencyMs?: number
  error?: string
  aborted?: boolean
}

export type ChatsSendResponse = {
  runId: string
  roundIds: Record<string, string>
  results: ChatsSendRunResult[]
}

export type ChatsFollowSnapshot = {
  following: { runId?: string; characterId?: string }
  active: boolean
  status: 'running' | 'completed' | 'aborted' | 'idle'
  events: ChatsStreamEvent[]
  character?: ChatCharacter
}

export type ExtensionBridgeLike = {
  readonly connected: boolean
  readonly listenError?: string | null
  readonly extension?: RelayNotice | null
  createTab(url?: string): Promise<{ tabId: number; windowId?: number }>
  navigateTab(tabId: number, url: string, opts?: Record<string, unknown>): Promise<{ ok: boolean; url?: string }>
  closeTab(tabId: number): Promise<unknown>
  tabOp<T = any>(tabId: number, op: RelayTabOperation, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
  getCookies?(domains: string[]): Promise<{ cookies: import('../bot-bridge/relay-protocol').RelayCookie[]; count: number; localStorage?: Record<string, string> }>
  on?(event: string, listener: (...args: any[]) => void): unknown
  off?(event: string, listener: (...args: any[]) => void): unknown
}
