import { createHash } from 'node:crypto'
import type { BotBinding, BotProvider } from '../../shared/bot-workers'
import type { NativeBotAction, NativeBotProfile, NativeBotPatch } from '../../shared/bot-management'
import {
  botPage,
  browserBotDirectory,
  browserUnavailable,
  chromeConnectionIdentity,
  selectBotTransport,
  type BrowserBot,
} from './client'
import type { BotTransportDirectoryItem } from './transport'

export async function nativeAccountKeyAsync(provider: BotProvider): Promise<string> {
  const transport = await selectBotTransport(provider)
  if (transport.id !== 'chrome_extension') {
    return `${provider}:native:${transport.id}`
  }
  return await chromeConnectionIdentity(provider)
}

export function profileVersion(profile: Omit<NativeBotProfile, 'version'>) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        profile.provider,
        profile.nativeId,
        profile.name,
        profile.description,
        profile.title ?? '',
        profile.grokShape ?? '',
        profile.grokColor ?? '',
        profile.members,
        profile.browserUrl,
        profile.actions,
      ]),
    )
    .digest('hex')
}

function browserProfile(
  item: BrowserBot,
  provider: BotProvider,
  actions: NativeBotAction[] = [],
): NativeBotProfile {
  const result: Omit<NativeBotProfile, 'version'> = {
    provider,
    nativeId: item.nativeId,
    messagingId: item.messagingId,
    browserUrl: item.url,
    name: item.name,
    description: '',
    kind: item.kind,
    members: [],
    canManage: actions.length > 0,
    actions,
  }
  return { ...result, version: profileVersion(result) }
}

function resolveTransportActions(
  transport: { configure?: unknown; setMembers?: unknown; delete?: unknown; supportedActions?: (p: BotProvider, item: BotTransportDirectoryItem) => NativeBotAction[] },
  provider: BotProvider,
  item: BotTransportDirectoryItem,
): NativeBotAction[] {
  const base = transport.supportedActions?.(provider, item) ?? ['interrupt']
  const out = new Set<NativeBotAction>(base)
  const manageable = item.canManage !== false
  if (manageable) {
    if (transport.configure) {
      out.add('rename')
      if (provider === 'grok') out.add('configure')
    }
    if (item.kind === 'group' && transport.setMembers) {
      out.add('members')
    }
    if (transport.delete) {
      out.add('delete')
    }
  }
  return [...out]
}

function transportProfile(
  item: BotTransportDirectoryItem & { remoteId?: string; browserUrl?: string },
  provider: BotProvider,
  actions: NativeBotAction[] = [],
): NativeBotProfile {
  const result: Omit<NativeBotProfile, 'version'> = {
    provider,
    nativeId: item.nativeId,
    messagingId: item.messagingId || item.remoteId || item.nativeId,
    browserUrl: item.browserUrl || item.url,
    name: item.name,
    description: item.description ?? '',
    kind: item.kind,
    ...(item.title ? { title: item.title } : {}),
    members: Array.isArray(item.members) ? [...item.members] : [],
    ...(item.grokShape ? { grokShape: item.grokShape } : {}),
    ...(item.grokColor ? { grokColor: item.grokColor } : {}),
    ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}),
    ...(item.paused ? { paused: true } : {}),
    ...(item.primary ? { primary: true } : {}),
    ...(item.isRunning ? { isRunning: true } : {}),
    ...(item.activeGroupMemberId ? { activeGroupMemberId: item.activeGroupMemberId } : {}),
    canManage: item.canManage !== false && actions.length > 0,
    actions,
  }
  return { ...result, version: profileVersion(result) }
}

function profileToBinding(item: NativeBotProfile): BotBinding {
  return {
    provider: item.provider,
    remoteId: item.messagingId || item.nativeId,
    nativeId: item.nativeId,
    browserUrl: item.browserUrl,
    kind: item.kind,
    role: 'worker',
    displayName: item.name,
    ...(item.grokShape ? { grokShape: item.grokShape } : {}),
    ...(item.grokColor ? { grokColor: item.grokColor } : {}),
    ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}),
    ...(item.title ? { title: item.title } : {}),
    ...(item.description ? { description: item.description } : {}),
    ...(item.members.length ? { participantIds: [...item.members] } : {}),
  }
}

export async function readNativeCatalog(provider: BotProvider, opts?: { fresh?: boolean }) {
  const transport = await selectBotTransport(provider)
  if (transport.id !== 'chrome_extension') {
    try {
      const items = await transport.directory(provider, opts)
      return {
        items: items.map((item) =>
          transportProfile(item, provider, resolveTransportActions(transport, provider, item)),
        ),
        complete: true,
      }
    } catch (nativeError) {
      // Fall back to Chrome directory only when Chrome relay is reachable; otherwise surface the native auth/RPC error.
      try {
        const items = await browserBotDirectory(provider)
        return { items: items.map((item) => browserProfile(item, provider)), complete: false }
      } catch {
        throw nativeError
      }
    }
  }
  const items = await browserBotDirectory(provider)
  // The rendered sidebar can be collapsed, filtered or lazy-loaded.
  return { items: items.map((item) => browserProfile(item, provider)), complete: false }
}

export async function readNativeProfile(provider: BotProvider, id: string, opts?: { fresh?: boolean }) {
  const transport = await selectBotTransport(provider)
  if (transport.id !== 'chrome_extension') {
    let nativeError: unknown
    try {
      let items = await transport.directory(provider, opts)
      let item = items.find(
        (entry) =>
          entry.nativeId === id ||
          entry.messagingId === id ||
          (entry as { remoteId?: string }).remoteId === id,
      )
      if (!item && !opts?.fresh) {
        items = await transport.directory(provider, { fresh: true })
        item = items.find(
          (entry) =>
            entry.nativeId === id ||
            entry.messagingId === id ||
            (entry as { remoteId?: string }).remoteId === id,
        )
      }
      if (item) {
        const profile = transportProfile(
          item,
          provider,
          resolveTransportActions(transport, provider, item),
        )
        await transport.surface(profileToBinding(profile))
        return profile
      }
    } catch (err) {
      nativeError = err
      // Fall back to Chrome profile inspection.
    }
    try {
      const item = (await browserBotDirectory(provider)).find((entry) => entry.nativeId === id || entry.messagingId === id)
      if (!item) throw browserUnavailable('The Bot was not found in the signed-in Chrome directory.')
      const { canStop } = await botPage<{ canStop?: boolean }>(provider, item.url, 'surface')
      return browserProfile(item, provider, canStop ? ['interrupt'] : [])
    } catch (chromeError) {
      if (nativeError) throw nativeError
      throw chromeError
    }
  }
  const item = (await browserBotDirectory(provider)).find((entry) => entry.nativeId === id || entry.messagingId === id)
  if (!item) throw browserUnavailable('The Bot was not found in the signed-in Chrome directory.')
  const { canStop } = await botPage<{ canStop?: boolean }>(provider, item.url, 'surface')
  return browserProfile(item, provider, canStop ? ['interrupt'] : [])
}

export async function connectNativeProfile(item: NativeBotProfile) {
  const transport = await selectBotTransport(item.provider)
  if (transport.id !== 'chrome_extension') {
    try {
      await transport.surface(profileToBinding(item))
      return item
    } catch {
      // Fall back to Chrome surface check.
    }
  }
  if (!item.browserUrl) throw browserUnavailable('Link the exact Bot conversation in Chrome.')
  await botPage(item.provider, item.browserUrl, 'surface')
  return item
}

export async function configureNative(item: NativeBotProfile, patch: NativeBotPatch): Promise<void> {
  const transport = await selectBotTransport(item.provider)
  if (transport.id !== 'chrome_extension' && transport.configure) {
    await transport.configure(profileToBinding(item), {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.grokShape !== undefined ? { grokShape: patch.grokShape } : {}),
      ...(patch.grokColor !== undefined ? { grokColor: patch.grokColor } : {}),
    })
    return
  }
  throw browserUnavailable('This official Chrome page has no verified Bot settings control.')
}

export async function setNativeMembers(item: NativeBotProfile, members: string[]): Promise<void> {
  const transport = await selectBotTransport(item.provider)
  if (transport.id !== 'chrome_extension' && transport.setMembers) {
    await transport.setMembers(profileToBinding(item), members)
    return
  }
  throw browserUnavailable('This official Chrome page has no verified member editor.')
}

export async function createNativeProfile(
  provider: BotProvider,
  input: {
    name: string
    description: string
    kind: 'private' | 'group'
    members: string[]
    requestId: string
    title?: string
    grokShape?: string
    grokColor?: string
  },
): Promise<NativeBotProfile> {
  const transport = await selectBotTransport(provider)
  if (transport.id !== 'chrome_extension' && transport.create) {
    const created = await transport.create(provider, input)
    return transportProfile(created, provider, resolveTransportActions(transport, provider, created))
  }
  throw browserUnavailable('This official Chrome page has no verified Bot creation control.')
}

export async function controlNative(
  item: NativeBotProfile,
  action: NativeBotAction,
  requestId: string,
): Promise<NativeBotProfile | undefined> {
  const transport = await selectBotTransport(item.provider)
  if (action === 'delete') {
    await deleteNative(item)
    return undefined
  }
  const controlActions = new Set(['interrupt', 'pause', 'resume', 'primary', 'new-conversation', 'duplicate'])
  if (transport.id !== 'chrome_extension' && transport.control && controlActions.has(action)) {
    const created = await transport.control(
      profileToBinding(item),
      action as 'interrupt' | 'pause' | 'resume' | 'primary' | 'new-conversation' | 'duplicate',
      requestId,
    )
    if (created) {
      return transportProfile(created, item.provider, resolveTransportActions(transport, item.provider, created))
    }
    return undefined
  }
  if (action !== 'interrupt') {
    throw browserUnavailable('This official Chrome page has no verified control for the requested action.')
  }
  if (transport.id !== 'chrome_extension') {
    try {
      await transport.stop(profileToBinding(item))
      return undefined
    } catch {
      // Fall back to Chrome page stop.
    }
  }
  if (!item.browserUrl) {
    throw browserUnavailable('This official Chrome page has no verified control for the requested action.')
  }
  await botPage(item.provider, item.browserUrl, 'stop')
  return undefined
}

export async function deleteNative(item: NativeBotProfile): Promise<void> {
  const transport = await selectBotTransport(item.provider)
  if (transport.id !== 'chrome_extension' && transport.delete) {
    await transport.delete(profileToBinding(item))
    return
  }
  throw browserUnavailable('This official Chrome page has no verified Bot deletion control.')
}
