import type {
  ChatComposerChoice,
  ChatConnectorItem,
  ChatProviderId,
  ChatToolState,
} from '../../shared/chats'
import { normalizeConnectorKey, resolveProviderMode } from '../../shared/chats-capabilities'
import {
  cachedComposerChoices,
  cachedProviderComposerChoices,
  hasComposerCatalog,
  saveComposerChoices,
} from '../bot-bridge/composer-cache'
import { getNativeWebHost } from '../bot-bridge/native-host'
import { hydratePendingDeepSeekToken, inspectPageWithState } from './relay-auth'
import type { RelayEngineContext } from './relay-context'
import type { ProviderMetaSnapshot, ResponseSnapshotResult } from './types'

export async function getModelsAndMetaImpl(
  ctx: RelayEngineContext,
  opts: { providerId?: ChatProviderId; characterId?: string; fetchModels?: boolean; fresh?: boolean },
): Promise<ProviderMetaSnapshot> {
  const char = opts.characterId ? ctx.store.get(opts.characterId) : undefined
  const id = char?.providerId ?? opts.providerId
  if (!id) throw Error('Specify a conversation or provider')
  const adapter = ctx.adapter(id)
  if (ctx._isFixtureProvider(id)) {
    return {
      ok: true,
      providerId: id,
      models: ctx.fixtureDriver.getModels(id, char?.id),
      currentModel: char?.model || ctx.fixtureDriver.getCurrentModel(id, char?.id),
      tools: ctx.fixtureDriver.getTools(id, char?.id, char?.tools),
      toolsVerified: true,
      conversations: ctx.fixtureDriver.getConversations(id),
      supportsUpload: true,
      supportsTempChat: true,
      currentUrl: char?.sessionUrl || adapter.url,
      cached: false,
    }
  }
  const host = getNativeWebHost()
  if (ctx._useNativeDriver(id, char?.transport) && host) {
    if (id === 'deepseek') await hydratePendingDeepSeekToken(ctx, host, char?.id)
    const driver = ctx.nativeDrivers.get(id)!
    try {
      const live = await driver.getMetaAndModels(host, {
        characterId: char?.id,
        sessionUrl: char?.sessionUrl,
        fresh: opts.fresh,
      })
      ctx.nativeMetaCache.set(id, {
        currentModel: live.currentModel,
        models: live.models,
        currentEffort: live.currentEffort,
        efforts: live.efforts,
        tools: live.tools,
        toolsVerified: live.toolsVerified,
      })
      return {
        ok: true,
        providerId: id,
        models: live.models,
        currentModel: char?.model || live.currentModel,
        ...(live.efforts?.length ? { efforts: live.efforts } : {}),
        ...(char?.effort || live.currentEffort ? { currentEffort: char?.effort || live.currentEffort } : {}),
        tools: live.tools,
        toolsVerified: live.toolsVerified,
        conversations: [],
        supportsUpload: live.supportsUpload,
        supportsTempChat: live.supportsTempChat,
        currentUrl: live.currentUrl,
        cached: false,
      }
    } catch (err) {
      ctx.logger.error?.(`[chats native meta] ${id}:`, (err as Error)?.message || err)
      const cached = ctx.nativeMetaCache.get(id)
      return {
        ok: true,
        providerId: id,
        models: cached?.models ?? [],
        currentModel: char?.model || cached?.currentModel || '',
        ...(cached?.efforts?.length ? { efforts: cached.efforts } : {}),
        ...(char?.effort || cached?.currentEffort ? { currentEffort: char?.effort || cached?.currentEffort } : {}),
        tools: cached?.tools ?? [],
        toolsVerified: cached?.toolsVerified,
        conversations: [],
        supportsUpload: !!adapter.uploadTriggerSelectors,
        supportsTempChat: !!adapter.tempChatSelectors?.length,
        currentUrl: char?.sessionUrl || adapter.url,
        cached: true,
      }
    }
  }
  if (char && ctx.characterLocks.has(char.id)) throw Error('请等待当前会话发送完成。')
  const key = char?.id ?? 'info-' + id
  return ctx._withCharacterLock(key, async () => {
    const page = char ? await ctx.characterPage(ctx.store.get(char.id)) : await ctx.pages.open(key, adapter, adapter.url)
    if (!char) await inspectPageWithState(ctx, page, adapter)
    const meta = await page<ProviderMetaSnapshot>('extractMeta')
    const models = opts.fetchModels ? await page<ProviderMetaSnapshot['models']>('readModels') : []
    return { ...meta, models, ok: true, providerId: id, cached: false }
  })
}

export async function switchCharacterModelImpl(ctx: RelayEngineContext, characterId: string, modelName: string) {
  return ctx._withCharacterLock(characterId, async () => {
    const char = ctx.store.get(characterId)
    const { providerId } = char
    const host = getNativeWebHost()
    let model = modelName
    if (ctx._isFixtureProvider(providerId)) {
      model = ctx.fixtureDriver.switchModel(providerId, modelName, characterId).currentModel || modelName
    } else if (ctx._useNativeDriver(providerId, char.transport) && host) {
      model = modelName
    } else {
      const result = await (await ctx.characterPage(char))<{ currentModel: string }>('switchModel', { modelName })
      model = result.currentModel || modelName
    }
    await ctx.store.update(characterId, { model })
    ctx.emitEvent('chats:changed', { kind: 'character', characterId })
    return { ok: true, characterId, providerId, model, currentModel: model }
  })
}

export async function switchCharacterEffortImpl(ctx: RelayEngineContext, characterId: string, effort: string) {
  return ctx._withCharacterLock(characterId, async () => {
    const char = ctx.store.get(characterId)
    const host = getNativeWebHost()
    const useNative = ctx._useNativeDriver(char.providerId, char.transport) && Boolean(host)
    if (!ctx._isFixtureProvider(char.providerId) && !useNative) {
      await (await ctx.characterPage(char))('switchEffort', { effortName: effort })
    }
    await ctx.store.update(characterId, { effort })
    ctx.emitEvent('chats:changed', { kind: 'character', characterId })
    return { ok: true, characterId, providerId: char.providerId, effort, currentEffort: effort }
  })
}

export async function toggleCharacterToolImpl(
  ctx: RelayEngineContext,
  characterId: string,
  tool: string,
  enabled?: boolean,
) {
  return ctx._withCharacterLock(characterId, async () => {
    const char = ctx.store.get(characterId)
    const { providerId } = char
    const host = getNativeWebHost()
    if (ctx._useNativeDriver(providerId, char.transport) && host) {
      const adapter = ctx.adapter(providerId)
      const needle = String(tool || '').trim().toLowerCase()
      const cachedTools = ctx.nativeMetaCache.get(providerId)?.tools ?? []
      const matchedCfg = (adapter.toolButtons || []).find(
        (t) =>
          t.id.toLowerCase() === needle ||
          t.name.toLowerCase() === needle ||
          (t.menuLabel && t.menuLabel.toLowerCase() === needle) ||
          (t.menuLabels && t.menuLabels.some((lbl) => lbl.toLowerCase() === needle)),
      )
      const matchedCached = cachedTools.find((t) => t.id.toLowerCase() === needle || t.name.toLowerCase() === needle)
      const resolvedId = matchedCfg?.id || matchedCached?.id || String(tool || '').trim()
      const currentSet = new Set(char.tools || [])
      const nextEnabled = typeof enabled === 'boolean' ? enabled : !currentSet.has(resolvedId)
      if (nextEnabled) currentSet.add(resolvedId)
      else currentSet.delete(resolvedId)
      const activeTools = [...currentSet]
      const baseCatalog: ChatToolState[] = cachedTools.length
        ? cachedTools
        : (adapter.toolButtons || []).map((b) => ({
            id: b.id,
            name: b.name,
            icon: b.icon || 'sparkles',
            active: false,
            ...(b.inMenu ? { inMenu: true } : {}),
          }))
      const toolsMap = new Map<string, ChatToolState>(
        baseCatalog.map((item) => [item.id, { ...item, active: currentSet.has(item.id) }]),
      )
      if (!toolsMap.has(resolvedId)) {
        toolsMap.set(resolvedId, {
          id: resolvedId,
          name: matchedCfg?.name || matchedCached?.name || resolvedId,
          icon: 'sparkles',
          active: nextEnabled,
        })
      }
      await ctx.store.update(characterId, {
        tools: activeTools,
        ...(providerId === 'gemini' && resolvedId === 'task' ? { providerMode: nextEnabled ? 'task' : null } : {}),
        preserveUpdatedAt: true,
      })
      ctx.emitEvent('chats:changed', { kind: 'character', characterId })
      return {
        ok: true,
        characterId,
        providerId,
        tool: matchedCfg?.name || matchedCached?.name || resolvedId,
        tools: [...toolsMap.values()],
        activeTools,
      }
    }
    const result = ctx._isFixtureProvider(providerId)
      ? ctx.fixtureDriver.toggleTool(providerId, tool, characterId, enabled, char.tools)
      : await (await ctx.characterPage(char))<{ tools: ChatToolState[] }>('toggleTool', { toolIdOrName: tool, enabled })
    const activeTools = result.tools.filter((t) => t.active).map((t) => t.id)
    await ctx.store.update(characterId, { tools: activeTools })
    ctx.emitEvent('chats:changed', { kind: 'character', characterId })
    return { ok: true, characterId, providerId, tool, tools: result.tools, activeTools }
  })
}

export async function switchCharacterModeImpl(ctx: RelayEngineContext, characterId: string, mode: string) {
  const current = ctx.store.get(characterId)
  const clean = String(mode ?? '').trim()
  const resolved = resolveProviderMode(current.providerId, clean)
  if (!resolved) throw Error('此服务不支持该模式。')
  const nextMode = resolved.applyProviderMode ?? null

  const currentTools = new Set(current.tools || [])
  if (current.providerId === 'gemini') {
    currentTools.delete('task')
    currentTools.delete('deep_research')
  } else if (current.providerId === 'grok') {
    currentTools.delete('builder')
    currentTools.delete('think')
    currentTools.delete('deep_research')
  } else if (resolved.id === 'chat') {
    for (const tool of ['task', 'deep_research', 'think', 'canvas']) currentTools.delete(tool)
  }
  for (const tool of resolved.applyTools ?? []) currentTools.add(tool)

  const updated = await ctx.store.update(characterId, {
    providerMode: nextMode,
    tools: [...currentTools],
    ...(resolved?.applyEffort ? { effort: resolved.applyEffort } : {}),
    preserveUpdatedAt: true,
  })
  ctx.emitEvent('chats:changed', { kind: 'character', characterId: updated.id })
  return updated
}

function connectorHints(providerId: ChatProviderId) {
  if (providerId !== 'grok') return []
  return cachedProviderComposerChoices(providerId, '@').filter(
    (choice) => choice.kind === 'app' && ['djf-mac', 'djf-GPU'].includes(normalizeConnectorKey(choice.label)),
  )
}

export function providerAppsImpl(providerId: ChatProviderId) {
  const scope = providerId + ':catalog'
  const options = hasComposerCatalog(scope, '@') ? cachedComposerChoices(scope, '@') : connectorHints(providerId)
  return options.filter((choice) => choice.kind === 'app')
}

export async function getComposerOptionsImpl(
  ctx: RelayEngineContext,
  id: string,
  trigger: '@' | '/',
  query = '',
  refresh = false,
) {
  const char = ctx.store.get(id)
  const scope = ctx.composerScope(id)
  if (!refresh || ctx._isFixtureProvider(char.providerId)) {
    const saved = cachedComposerChoices(scope, trigger)
    const choices = hasComposerCatalog(scope, trigger) || trigger !== '@' ? saved : providerAppsImpl(char.providerId)
    return choices.filter((c) =>
      normalizeConnectorKey(c.label)
        .toLowerCase()
        .replaceAll('_', '-')
        .includes(query.toLowerCase().replaceAll('_', '-')),
    )
  }
  const host = getNativeWebHost()
  if (ctx._useNativeDriver(char.providerId, char.transport) && host) {
    if (char.providerId === 'deepseek') await hydratePendingDeepSeekToken(ctx, host, char.id)
    const driver = ctx.nativeDrivers.get(char.providerId)!
    const choices = await driver.getComposerOptions(host, {
      characterId: char.id,
      sessionUrl: char.sessionUrl,
      trigger,
      query,
      refresh: true,
    })
    return saveComposerChoices(scope, trigger, query, choices)
  }
  if (ctx.characterLocks.has(id)) throw Error('请等当前会话完成后再刷新应用。')
  return ctx._withCharacterLock(id, async () => {
    const page = await ctx.characterPage(ctx.store.get(id))
    const expectedPageUrl = await page<string>('getUrl')
    const choices = await page<ChatComposerChoice[]>('composerOptions', { trigger, query, expectedPageUrl })
    return saveComposerChoices(scope, trigger, query, choices)
  })
}

export async function getConnectorsImpl(
  ctx: RelayEngineContext,
  opts: { providerId?: ChatProviderId; characterId?: string; refresh?: boolean } = {},
) {
  const char = opts.characterId ? ctx.store.get(opts.characterId) : undefined
  const providerId = char?.providerId ?? opts.providerId
  if (!providerId || (opts.providerId && char && opts.providerId !== providerId)) {
    throw Error('Specify a matching provider or conversation')
  }
  const enabled = new Set((char?.connectors ?? []).map(normalizeConnectorKey))
  const host = getNativeWebHost()
  if (ctx._useNativeDriver(providerId, char?.transport) && host) {
    if (providerId === 'deepseek') await hydratePendingDeepSeekToken(ctx, host, char?.id)
    const driver = ctx.nativeDrivers.get(providerId)!
    const liveConnectors: ChatConnectorItem[] = await driver.getConnectors(host, {
      characterId: char?.id,
      sessionUrl: char?.sessionUrl,
      activeIds: [...enabled],
      fresh: Boolean(opts.refresh),
    })
    const asChoices: ChatComposerChoice[] = liveConnectors.map((c) => ({
      label: c.label || c.name || c.id,
      description: c.description,
      kind: 'app',
      trigger: '@',
      query: '',
    }))
    if (asChoices.length > 0) {
      if (char) saveComposerChoices(ctx.composerScope(char.id), '@', '', asChoices)
      saveComposerChoices(providerId + ':catalog', '@', '', asChoices)
    }
    return { providerId, characterId: char?.id, connectors: liveConnectors }
  }
  let choices: ChatComposerChoice[]
  if (char) {
    choices = await getComposerOptionsImpl(ctx, char.id, '@', '', opts.refresh)
  } else if (opts.refresh && !ctx._isFixtureProvider(providerId)) {
    const id = 'catalog-' + providerId
    choices = await ctx._withCharacterLock(id, async () => {
      const adapter = ctx.adapter(providerId)
      try {
        const page = await ctx.pages.open(id, adapter, adapter.url)
        const info = await inspectPageWithState(ctx, page, adapter)
        const result = await page<ChatComposerChoice[]>('composerOptions', {
          trigger: '@',
          query: '',
          expectedPageUrl: info.url,
        })
        return saveComposerChoices(providerId + ':catalog', '@', '', result)
      } finally {
        await ctx.pages.close(id)
      }
    })
  } else {
    choices = providerAppsImpl(providerId)
  }
  const apps = new Map(choices.filter((c) => c.kind === 'app').map((c) => [normalizeConnectorKey(c.label), c]))
  const ids = new Set([...apps.keys(), ...enabled])
  return {
    providerId,
    characterId: char?.id,
    connectors: [...ids].map((id) => {
      const app = apps.get(id)
      return {
        id,
        name: id,
        label: app?.label ?? id,
        providerId,
        kind: 'app',
        enabled: enabled.has(id),
        available: app ? (opts.refresh ? true : undefined) : false,
        description: app?.description,
        trigger: '@',
      }
    }),
  }
}

export async function toggleCharacterConnectorImpl(
  ctx: RelayEngineContext,
  characterId: string,
  connector: string,
  enabled?: boolean,
) {
  const key = normalizeConnectorKey(connector)
  const current = ctx.store.get(characterId)
  const currentSet = new Set((current.connectors ?? []).map(normalizeConnectorKey))
  const nextEnabled = typeof enabled === 'boolean' ? enabled : !currentSet.has(key)
  if (nextEnabled && !ctx._isFixtureProvider(current.providerId)) {
    let options = await getComposerOptionsImpl(ctx, current.id, '@')
    if (!options.some((item) => item.kind === 'app' && normalizeConnectorKey(item.label) === key)) {
      const host = getNativeWebHost()
      if (ctx._useNativeDriver(current.providerId, current.transport) && host) {
        await getConnectorsImpl(ctx, { characterId: current.id, refresh: true }).catch(() => {})
        options = await getComposerOptionsImpl(ctx, current.id, '@')
      }
    }
    if (!options.some((item) => item.kind === 'app' && normalizeConnectorKey(item.label) === key)) {
      throw Error('请先同步网页连接器。')
    }
  }
  if (nextEnabled) currentSet.add(key)
  else currentSet.delete(key)
  const connectors = [...currentSet]
  const updated = await ctx.store.update(current.id, { connectors, preserveUpdatedAt: true })
  ctx.emitEvent('chats:changed', { kind: 'character', characterId: updated.id })
  return { characterId: updated.id, connector: key, enabled: nextEnabled, connectors }
}

export async function inspectComposerImpl(ctx: RelayEngineContext, id: string) {
  const char = ctx.store.get(id)
  const page = ctx.sending.get(id)?.page ?? (await ctx.characterPage(char))
  const { count, isGenerating } = await page<ResponseSnapshotResult>('responseSnapshot')
  return { providerId: char.providerId, characterId: id, count, isGenerating }
}
