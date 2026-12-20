import type {
  ChatAttachmentDescriptor,
  ChatCharacter,
  ChatProviderId,
  ChatProviderView,
  ChatStatusSnapshot,
  ChatTransportMode,
} from '../../shared/chats'
import { discardComposerChoices } from '../bot-bridge/composer-cache'
import { getNativeWebHost, type NativeAuthStatus } from '../bot-bridge/native-host'
import { getVendorSendMetrics } from '../bot-bridge/provider-send'
import type { ChatSkillStore } from '../bot-bridge/skills'
import {
  FixtureRelayDriver,
  getAutoSyncProviderIds,
  getProviderAdapters,
  getProviderById,
  getProviderCookieSyncConfig,
} from './adapters'
import { isNativeDriverSupported, NativeDriverRegistry } from './native'
import { ConversationPages, type PageOp } from './pages'
import {
  getAuthStatusImpl,
  getProvidersSnapshotImpl,
  getStatusSnapshotImpl,
  inspectPageWithState,
  probeNativeAuth,
  refreshProvidersImpl,
  syncChromeAuthImpl,
} from './relay-auth'
import {
  getComposerOptionsImpl,
  getConnectorsImpl,
  getModelsAndMetaImpl,
  inspectComposerImpl,
  providerAppsImpl,
  switchCharacterEffortImpl,
  switchCharacterModelImpl,
  switchCharacterModeImpl,
  toggleCharacterConnectorImpl,
  toggleCharacterToolImpl,
} from './relay-composer'
import type {
  ChromeAuthSyncProviderResult,
  ChromeConversationTarget,
  NativeMetaCacheEntry,
  NativeSendingEntry,
  ProviderHistory,
  RelayEngineContext,
  RunBuffer,
} from './relay-context'
import {
  confirmCharacterResearchImpl,
  editAndResendRoundImpl,
  regenerateRoundImpl,
  sendToCharactersImpl,
  triggerRoundActionImpl,
  type SendToCharactersOptions,
} from './relay-dispatch'
import { getFollowSnapshotImpl, stopRunImpl } from './relay-run-buffers'
import {
  getChromeSessionsImpl,
  openChromeConversationImpl,
  openRemoteConversationImpl,
  readChromeConversationImpl,
  readRemoteConversationImpl,
  saveActiveViewImpl,
  saveReplyDocumentImpl,
  watchActiveViewImpl,
} from './relay-sessions'
import type { ChatCharacterStore } from './store'
import type {
  ChatsConfig,
  ChatsEmitFn,
  ChatsFollowSnapshot,
  ChatsLogger,
  ChatsSendResponse,
  ExtensionBridgeLike,
  ProviderAdapter,
  ProviderCookieSyncConfig,
  ProviderMetaSnapshot,
} from './types'

export type { ChromeAuthSyncProviderResult }

export class RelayEngine implements RelayEngineContext {
  public readonly config: ChatsConfig
  public readonly store: ChatCharacterStore
  public readonly extBridge: ExtensionBridgeLike | null
  public readonly skills: ChatSkillStore | null
  public readonly logger: ChatsLogger
  public readonly emitEvent: ChatsEmitFn
  public readonly adapters: ProviderAdapter[]
  public readonly activeRuns = new Map<string, Map<string, AbortController>>()
  public readonly runBuffers = new Map<string, RunBuffer>()
  public readonly pages: ConversationPages
  public readonly fixtureDriver = new FixtureRelayDriver()
  public readonly nativeDrivers = new NativeDriverRegistry()
  public readonly nativeAuthCache = new Map<string, { auth: NativeAuthStatus; at: number }>()
  public readonly chromeAuthSyncFlights = new Map<string, Promise<ChromeAuthSyncProviderResult>>()
  public readonly chromeAuthSyncLastAt = new Map<string, number>()
  public readonly nativeMetaCache = new Map<ChatProviderId, NativeMetaCacheEntry>()
  public readonly nativeSending = new Map<string, NativeSendingEntry>()
  public readonly characterLocks = new Map<string, Promise<void>>()
  public readonly states = new Map<ChatProviderId, Partial<ChatProviderView>>()
  public readonly documentExports = new Map<string, Promise<ChatAttachmentDescriptor>>()
  public readonly researchPlans = new Map<string, () => Promise<{ confirmed: boolean; label?: string }>>()
  public readonly sending = new Map<string, { page: PageOp; signal: AbortSignal; url: string }>()
  public watchTimer?: NodeJS.Timeout
  public archivedSnapshot?: string
  public saving?: Promise<void>
  public pendingDeepSeekPoolTokenSync: string | null = null
  private unbindHostAuthListener?: () => void
  private onExtConnectedListener?: () => void

  constructor(
    config: ChatsConfig,
    store: ChatCharacterStore,
    {
      providers = null,
      extBridge = null,
      emit = () => {},
      logger = console,
      skills = null,
    }: {
      providers?: ProviderAdapter[] | null
      extBridge?: ExtensionBridgeLike | null
      emit?: ChatsEmitFn
      logger?: ChatsLogger
      skills?: ChatSkillStore | null
    } = {},
  ) {
    this.config = config
    this.store = store
    this.extBridge = extBridge
    this.skills = skills
    this.emitEvent = emit
    this.logger = logger
    this.adapters = getProviderAdapters(providers, config.fixtureMode)
    this.pages = new ConversationPages(config.extensionDir, extBridge)
    this._bindAuthListeners()
  }

  public get relayMode(): 'fixture' | 'native_webview' | 'chrome_extension' {
    return this.config.fixtureMode ? 'fixture' : getNativeWebHost()?.isAvailable() ? 'native_webview' : 'chrome_extension'
  }

  public resolveAutoSyncProviderIds(): string[] {
    return getAutoSyncProviderIds(this.adapters)
  }

  public resolveCookieSyncConfig(providerId: string): ProviderCookieSyncConfig | null {
    return getProviderCookieSyncConfig(providerId, this.adapters)
  }

  public _bindAuthListeners(): void {
    const host = getNativeWebHost()
    if (host?.onAuthChange && !this.unbindHostAuthListener) {
      this.unbindHostAuthListener = host.onAuthChange((rawPid) => {
        const pid = (rawPid === 'dots' ? 'chatgpt' : rawPid) as ChatProviderId
        this.nativeAuthCache.delete(pid)
        this.states.delete(pid)
        this.nativeDrivers.get(pid)?.clearAuthCache?.()
        if (isNativeDriverSupported(pid) && host.isAvailable()) {
          void probeNativeAuth(this, pid, host, true)
            .catch(() => {})
            .finally(() => {
              this.emitEvent('chats:changed', { kind: 'providers', providerId: pid })
            })
        } else {
          this.emitEvent('chats:changed', { kind: 'providers', providerId: pid })
        }
      })
    }
    if (this.extBridge?.on && !this.onExtConnectedListener) {
      this.onExtConnectedListener = () => {
        void this.syncChromeAuth(undefined, { auto: true }).catch(() => {})
      }
      this.extBridge.on('connected', this.onExtConnectedListener)
    }
  }

  public _isFixtureProvider(providerId: ChatProviderId): boolean {
    return this.config.fixtureMode || providerId === 'fixture'
  }

  public _useNativeDriver(providerId: ChatProviderId, transport?: ChatTransportMode): boolean {
    if (process.env.AEXUS_BOT_CHATS_DISABLE_NATIVE === '1') return false
    if (this._isFixtureProvider(providerId)) return false
    if (transport === 'chrome_extension' || transport === 'mac_ax') return false
    if (!isNativeDriverSupported(providerId)) return false
    return Boolean(getNativeWebHost()?.isAvailable())
  }

  public _isTransportConnected(): boolean {
    return this.config.fixtureMode || !!getNativeWebHost()?.isAvailable() || !!this.extBridge?.connected
  }

  public adapter(id: ChatProviderId): ProviderAdapter {
    const provider = getProviderById(id, this.adapters)
    if (!provider) throw Error('该服务仅支持查看已保存的记录。')
    return provider
  }

  public async characterPage(char: ChatCharacter): Promise<PageOp> {
    const adapter = this.adapter(char.providerId)
    const page = await this.pages.open(
      char.id,
      adapter,
      char.sessionUrl || adapter.newChatUrl || adapter.url,
      char.transport,
    )
    await inspectPageWithState(this, page, adapter)
    return page
  }

  public composerScope(id: string): string {
    return JSON.stringify(['chats', id, this.config.chromeProfile])
  }

  public async _withCharacterLock<T>(characterId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.characterLocks.get(characterId) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    const tail = next.then(
      () => {},
      () => {},
    )
    this.characterLocks.set(characterId, tail)
    try {
      return await next
    } finally {
      if (this.characterLocks.get(characterId) === tail) {
        this.characterLocks.delete(characterId)
      }
    }
  }

  async syncChromeAuth(
    providerId?: string,
    opts: { auto?: boolean } = {},
  ): Promise<{
    ok: boolean
    results: Record<string, ChromeAuthSyncProviderResult>
    nativeAuth: Record<string, NativeAuthStatus>
  }> {
    return syncChromeAuthImpl(this, providerId, opts)
  }

  async stop() {
    clearInterval(this.watchTimer)
    this.unbindHostAuthListener?.()
    this.unbindHostAuthListener = undefined
    if (this.onExtConnectedListener && this.extBridge?.off) {
      this.extBridge.off('connected', this.onExtConnectedListener)
      this.onExtConnectedListener = undefined
    }
    this.stopRun()
    await this.saving
    await Promise.all(this.characterLocks.values())
    await this.pages.stop()
  }

  async refreshProviders(id?: ChatProviderId) {
    return refreshProvidersImpl(this, id)
  }

  async getAuthStatus(id?: ChatProviderId, refresh = false) {
    return getAuthStatusImpl(this, id, refresh)
  }

  async deleteCharacter(id: string) {
    this.stopRun({ characterId: id })
    return this._withCharacterLock(id, async () => {
      const existing = this.store.getOptional(id)
      await this.pages.close(id)
      if (existing) {
        await getNativeWebHost()?.destroyView(`${existing.providerId}:${id}`).catch(() => {})
      }
      const result = await this.store.delete(id)
      discardComposerChoices(this.composerScope(id))
      this.emitEvent('chats:changed', { kind: 'character', characterId: id })
      return result
    })
  }

  async newCharacterChat(id: string, keepHistory: boolean) {
    this.stopRun({ characterId: id })
    return this._withCharacterLock(id, async () => {
      const char = this.store.get(id)
      await this.pages.close(id)
      await getNativeWebHost()?.destroyView(`${char.providerId}:${id}`).catch(() => {})
      if (!keepHistory && char.rounds.length) {
        await this.store.create({
          name: char.name + ' · ' + char.updatedAt.slice(0, 10),
          providerId: char.providerId,
          sessionUrl: char.sessionUrl,
          rounds: char.rounds,
          model: char.model,
          transport: char.transport,
        })
      }
      const next = await this.store.newChat(id, keepHistory)
      discardComposerChoices(this.composerScope(id))
      this.emitEvent('chats:changed', { kind: 'character', characterId: id })
      return next
    })
  }

  isSending(id: string) {
    return this.sending.has(id) || this.nativeSending.has(id)
  }

  async getModelsAndMeta(opts: {
    providerId?: ChatProviderId
    characterId?: string
    fetchModels?: boolean
    fresh?: boolean
  }): Promise<ProviderMetaSnapshot> {
    return getModelsAndMetaImpl(this, opts)
  }

  async switchCharacterModel(characterId: string, modelName: string) {
    return switchCharacterModelImpl(this, characterId, modelName)
  }

  async switchCharacterEffort(characterId: string, effort: string) {
    return switchCharacterEffortImpl(this, characterId, effort)
  }

  async toggleCharacterTool(characterId: string, tool: string, enabled?: boolean) {
    return toggleCharacterToolImpl(this, characterId, tool, enabled)
  }

  async getChromeSessions(providerId: ChatProviderId, refresh = false, query = '', limit?: number, offset = 0) {
    return getChromeSessionsImpl(this, providerId, refresh, query, limit, offset)
  }

  async saveReplyDocument(id: string, roundId: string, fileId: string): Promise<ChatAttachmentDescriptor> {
    return saveReplyDocumentImpl(this, id, roundId, fileId)
  }

  async readChromeConversation(opts: ChromeConversationTarget): Promise<ProviderHistory> {
    return readChromeConversationImpl(this, opts)
  }

  watchActiveView() {
    watchActiveViewImpl(this)
  }

  async saveActiveView(detach = false) {
    return saveActiveViewImpl(this, detach)
  }

  getStatusSnapshot(boundExtPort?: number): ChatStatusSnapshot {
    return getStatusSnapshotImpl(this, boundExtPort)
  }

  getProvidersSnapshot(): {
    accountEmail: string
    relayMode: string
    providers: ChatProviderView[]
  } {
    return getProvidersSnapshotImpl(this)
  }

  async openChromeConversation(
    opts: ChromeConversationTarget & {
      name?: string
      avatar?: string
      character?: string
      avatarStyle?: string
    },
  ): Promise<{ ok: true; character: ChatCharacter; importedMessages: number; url: string }> {
    return openChromeConversationImpl(this, opts)
  }

  getFollowSnapshot(opts: { runId?: string; characterId?: string }): ChatsFollowSnapshot {
    return getFollowSnapshotImpl(this, opts)
  }

  stopRun(opts: { runId?: string; characterId?: string } = {}) {
    return stopRunImpl(this, opts)
  }

  async getProtocolStatus(opts: { providerId?: ChatProviderId; characterId?: string } = {}) {
    const host = getNativeWebHost()
    const status = this.getStatusSnapshot()
    const character = opts.characterId ? this.store.getOptional(opts.characterId) : null
    const lastRound = character?.rounds.at(-1)
    const diagnostics = host?.isAvailable() ? this.nativeDrivers.getDiagnostics(host) : {}
    return {
      nativeWebViewAvailable: Boolean(host?.isAvailable()),
      activeWebView: host?.getActiveViewState() ?? null,
      relayMode: status.relayMode,
      extensionConnected: status.extensionConnected,
      transportConnected: status.transportConnected ?? status.extensionConnected,
      diagnostics,
      vendorRateLimit: getVendorSendMetrics(opts.providerId),
      ...(opts.providerId ? { providerId: opts.providerId } : {}),
      ...(character
        ? {
            characterId: character.id,
            characterProviderId: character.providerId,
            transport: character.transport ?? (host?.isAvailable() ? 'native_webview' : 'chrome_extension'),
            providerMode: character.providerMode ?? null,
            connectors: character.connectors ?? [],
            lastProtocolMetrics: lastRound?.protocolMetrics ?? null,
          }
        : {}),
      providers: status.providers.filter((p) => !opts.providerId || p.id === opts.providerId),
    }
  }

  async switchCharacterMode(characterId: string, mode: string) {
    return switchCharacterModeImpl(this, characterId, mode)
  }

  providerApps(providerId: ChatProviderId) {
    return providerAppsImpl(providerId)
  }

  async getComposerOptions(id: string, trigger: '@' | '/', query = '', refresh = false) {
    return getComposerOptionsImpl(this, id, trigger, query, refresh)
  }

  async getConnectors(opts: { providerId?: ChatProviderId; characterId?: string; refresh?: boolean } = {}) {
    return getConnectorsImpl(this, opts)
  }

  async toggleCharacterConnector(characterId: string, connector: string, enabled?: boolean) {
    return toggleCharacterConnectorImpl(this, characterId, connector, enabled)
  }

  async inspectComposer(id: string) {
    return inspectComposerImpl(this, id)
  }

  async confirmCharacterResearch(id: string) {
    return confirmCharacterResearchImpl(this, id)
  }

  async triggerRoundAction(opts: { characterId: string; roundId: string; actionId: string; label?: string }) {
    return triggerRoundActionImpl(this, opts)
  }

  async getRemoteSessions(providerId: ChatProviderId, refresh = false, query = '', limit?: number, offset = 0) {
    return await this.getChromeSessions(providerId, refresh, query, limit, offset)
  }

  async readRemoteConversation(opts: ChromeConversationTarget & { remoteId?: string }) {
    return await readRemoteConversationImpl(this, opts)
  }

  async openRemoteConversation(
    opts: ChromeConversationTarget & {
      remoteId?: string
      name?: string
      avatar?: string
      character?: string
      avatarStyle?: string
    },
  ) {
    return await openRemoteConversationImpl(this, opts)
  }

  async regenerateRound(opts: { id: string; roundId?: string; async?: boolean }): Promise<ChatsSendResponse> {
    return regenerateRoundImpl(this, opts)
  }

  async editAndResendRound(opts: { id: string; roundId: string; prompt: string; async?: boolean }): Promise<ChatsSendResponse> {
    return editAndResendRoundImpl(this, opts)
  }

  async sendToCharacters(opts: SendToCharactersOptions): Promise<ChatsSendResponse> {
    return sendToCharactersImpl(this, opts)
  }
}
