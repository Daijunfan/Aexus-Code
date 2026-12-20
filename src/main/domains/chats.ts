import {
  isRetiredChatProvider,
  type ChatProviderId,
  type ChatsCategoryScope,
} from '../../shared/chats'
import { normalizeConnectorKey } from '../../shared/chats-capabilities'
import { isAppAdministrator, requireAppAdministrator } from '../application-authority'
import { requestContext } from '../authorization'
import { listBots } from '../bot-workers'
import { ensureChatsRuntime } from '../chats'
import {
  canUseChat,
  chatAccess,
  projectChatSummary,
  readGrantedChat,
} from '../chats/delegation'
import type { DomainModule } from '../core/dispatch/types'
import { chatsBoardsHandlers } from './chats-boards'
import { chatsSessionsHandlers } from './chats-sessions'
import { chatsWebviewHandlers } from './chats-webview'

export const chatsDomain: DomainModule = {
  name: 'chats',
  handlers: {
    ...chatsWebviewHandlers,
    ...chatsSessionsHandlers,
    ...chatsBoardsHandlers,
    'chats.list': async ({ args: a }) => {
      const rt = await ensureChatsRuntime()
      const { principal } = requestContext()
      const rows = rt.store.list(a.providerId as ChatProviderId | undefined)
      const characters = isAppAdministrator(principal)
        ? rows
        : rows.flatMap((row) => {
            if (!canUseChat(row.access, principal, 'read')) return []
            const access = rt.store.getAccess(row.id) ?? undefined
            return canUseChat(access, principal, 'read') ? [projectChatSummary({ ...row, access })] : []
          })
      const bots = a.providerId
        ? []
        : listBots().map(({ id, name, bot, conversation, directEmployeeId }) => ({
            id,
            name,
            provider: bot.provider,
            kind: bot.kind,
            conversation,
            directEmployeeId,
          }))
      return { characters, bots, ...(!a.providerId && isAppAdministrator(principal) ? { groups: rt.store.listGroups() } : {}) }
    },
    'chats.get': async ({ args: a }) => {
      const rt = await ensureChatsRuntime()
      const chat = readGrantedChat(rt, a.id)
      if (isAppAdministrator()) {
        return chat
      }
      return {
        ...projectChatSummary({ ...chat, roundCount: chat.rounds.length }),
        latestRoundId: chat.rounds.at(-1)?.id ?? null,
      }
    },
    'chats.access': async ({ args: a, publishEvent }) => {
      const res = await chatAccess(await ensureChatsRuntime(), a.id, a.grants, a.expectedRevision)
      if (a.grants !== undefined) publishEvent('chats:changed', { kind: 'character-access', characterId: a.id })
      return res
    },
    'chats.create': async ({ args: a, publishEvent }) => {
      if (isRetiredChatProvider(String(a.providerId))) throw Error('This Web AI provider has been retired from Chats.')
      const rt = await ensureChatsRuntime()
      const created = await rt.store.create({
        name: String(a.name),
        providerId: a.providerId as ChatProviderId,
        avatar: a.avatar,
        character: a.character,
        avatarStyle: a.avatarStyle,
        color: a.color,
        model: a.model,
        accountId: a.accountId,
        effort: a.effort,
        providerMode: a.providerMode,
        tools: Array.isArray(a.tools) ? a.tools : undefined,
        connectors: Array.isArray(a.connectors) ? a.connectors.map(normalizeConnectorKey) : undefined,
        pinned: typeof a.pinned === 'boolean' ? a.pinned : undefined,
        transport: a.transport,
        sessionUrl: a.sessionUrl ?? null,
      })
      publishEvent('chats:changed', { kind: 'character', characterId: created.id })
      return created
    },
    'chats.update': async ({ args: a, publishEvent }) => {
      const rt = await ensureChatsRuntime()
      const updated = await rt.store.update(String(a.id), {
        ...(a.transport !== undefined ? { transport: a.transport } : {}),
        ...(a.name !== undefined ? { name: String(a.name) } : {}),
        ...(a.avatar !== undefined ? { avatar: a.avatar } : {}),
        ...(a.character !== undefined ? { character: a.character } : {}),
        ...(a.avatarStyle !== undefined ? { avatarStyle: a.avatarStyle } : {}),
        ...(a.color !== undefined ? { color: a.color } : {}),
        ...(a.model !== undefined ? { model: a.model } : {}),
        ...(a.effort !== undefined ? { effort: a.effort } : {}),
        ...(a.providerMode !== undefined ? { providerMode: a.providerMode } : {}),
        ...(a.tools !== undefined ? { tools: a.tools } : {}),
        ...(a.connectors !== undefined ? { connectors: Array.isArray(a.connectors) ? a.connectors.map(normalizeConnectorKey) : [] } : {}),
        ...(typeof a.pinned === 'boolean' ? { pinned: a.pinned } : {}),
        preserveUpdatedAt: true,
      })
      publishEvent('chats:changed', { kind: 'character', characterId: updated.id })
      return updated
    },
    'chats.delete': async ({ args: a, publishEvent }) => {
      const rt = await ensureChatsRuntime()
      if (Array.isArray(a.ids) && a.ids.length > 0) {
        const deletedIds: string[] = []
        const failed: Array<{ id: string; error: string }> = []
        const touchedBoards = new Set<string>()
        for (const rawId of a.ids) {
          const id = String(rawId)
          try {
            await rt.engine.deleteCharacter(id)
            deletedIds.push(id)
            for (const bid of rt.boards.pruneTargetKey('web:' + id)) touchedBoards.add(bid)
          } catch (cause) {
            failed.push({ id, error: (cause as Error).message || String(cause) })
          }
        }
        if (touchedBoards.size > 0) publishEvent('chats:changed', { kind: 'boards' })
        return { ok: true as const, deletedIds, failed }
      }
      const id = String(a.id)
      const res = await rt.engine.deleteCharacter(id)
      if (rt.boards.pruneTargetKey('web:' + id).length > 0) publishEvent('chats:changed', { kind: 'boards' })
      return res
    },
    'chats.new-chat': async ({ args: a }) => {
      const rt = await ensureChatsRuntime()
      return await rt.engine.newCharacterChat(String(a.id), Boolean(a.keepHistory))
    },
    'chats.fork': async ({ args: a, publishEvent }) => {
      const rt = await ensureChatsRuntime()
      const forked = await rt.store.fork({
        id: String(a.id),
        roundId: a.roundId,
        name: a.name,
        avatar: a.avatar,
        character: a.character,
        avatarStyle: a.avatarStyle,
        color: a.color,
      })
      publishEvent('chats:changed', { kind: 'character', characterId: forked.id, forkedFromId: forked.forkedFromId })
      return forked
    },
    'chats.composer-options': async ({ args: a }) =>
      (await ensureChatsRuntime()).engine.getComposerOptions(a.id, a.trigger, a.query, a.refresh),
    'chats.browser-inspect': async ({ args: a }) =>
      (await ensureChatsRuntime()).engine.inspectComposer(a.id),
    'chats.group-save': async ({ args: a, publishEvent }) => {
      const { store } = await ensureChatsRuntime()
      const group = await store.saveGroup({ id: a.id, name: a.name, memberIds: a.memberIds, expectedRevision: a.expectedRevision })
      publishEvent('chats:changed', { kind: 'groups' })
      return group
    },
    'chats.group-delete': async ({ args: a, publishEvent }) => {
      const { store, engine } = await ensureChatsRuntime()
      const id = String(a.id)
      let sessionIds: string[] = []
      try {
        sessionIds = store.getGroup(id).sessions.map((s) => s.sessionId)
      } catch {
        // Let store.deleteGroup raise NOT_FOUND cleanly.
      }
      for (const sessionId of sessionIds) {
        try {
          engine.stopRun({ characterId: sessionId })
        } catch {
          // Best-effort abort of any active group member run before deletion.
        }
      }
      const res = await store.deleteGroup(id)
      publishEvent('chats:changed', { kind: 'groups' })
      return res
    },
    'chats.group-send': async ({ args: a }) => {
      const { store, engine } = await ensureChatsRuntime()
      const group = store.getGroup(a.id, a.expectedRevision)
      const members = new Set(group.memberIds)
      return engine.sendToCharacters({
        groupId: group.id,
        characterIds: group.sessions.filter((member) => members.has(member.characterId)).map((member) => member.sessionId),
        prompt: a.prompt ?? '',
        attachments: a.attachments,
        async: a.async,
      })
    },
    'chats.pin': async ({ args: a, publishEvent }) => {
      const rt = await ensureChatsRuntime()
      const current = rt.store.get(String(a.id))
      const nextPinned = typeof a.pinned === 'boolean' ? a.pinned : !Boolean(current.pinned)
      const updated = await rt.store.update(current.id, { pinned: nextPinned })
      publishEvent('chats:changed', { kind: 'character', characterId: updated.id })
      return updated
    },
    'chats.skill-list': async ({ args: a }) => {
      const rt = await ensureChatsRuntime()
      return {
        skills: rt.skills.list({
          query: typeof a.query === 'string' ? a.query : undefined,
          category: typeof a.category === 'string' ? a.category : undefined,
        }),
      }
    },
    'chats.skill-get': async ({ args: a }) => {
      const rt = await ensureChatsRuntime()
      return rt.skills.get(String(a.id))
    },
    'chats.skill-save': async ({ args: a, publishEvent }) => {
      requireAppAdministrator()
      const rt = await ensureChatsRuntime()
      const saved = rt.skills.save({
        id: a.id ? String(a.id) : undefined,
        slug: String(a.slug),
        name: String(a.name),
        description: typeof a.description === 'string' ? a.description : undefined,
        instructions: String(a.instructions),
        icon: a.icon,
        accent: a.accent,
        category: typeof a.category === 'string' ? a.category : undefined,
        pinned: typeof a.pinned === 'boolean' ? a.pinned : undefined,
        expectedRevision: a.expectedRevision,
      })
      publishEvent('chats:changed', { kind: 'skills', skillId: saved.id })
      return saved
    },
    'chats.skill-delete': async ({ args: a, publishEvent }) => {
      requireAppAdministrator()
      const rt = await ensureChatsRuntime()
      const deleted = rt.skills.delete(String(a.id))
      publishEvent('chats:changed', { kind: 'skills', skillId: deleted.id })
      return deleted
    },
    'chats.category-list': async ({ args: a }) => {
      requireAppAdministrator()
      const rt = await ensureChatsRuntime()
      return rt.categories.list(a.scope as ChatsCategoryScope | undefined)
    },
    'chats.category-save': async ({ args: a, publishEvent }) => {
      requireAppAdministrator()
      const rt = await ensureChatsRuntime()
      const saved = rt.categories.save({
        id: a.id ? String(a.id) : undefined,
        scope: (a.scope as ChatsCategoryScope | undefined) ?? 'all',
        name: String(a.name),
        members: Array.isArray(a.members) ? (a.members as string[]) : undefined,
        include: a.include !== undefined ? a.include : undefined,
        excluded: Array.isArray(a.excluded) ? (a.excluded as string[]) : undefined,
        expectedRevision: typeof a.expectedRevision === 'number' ? a.expectedRevision : undefined,
      })
      publishEvent('chats:changed', {
        kind: 'categories',
        scope: saved.category.scope,
        categoryId: saved.category.id,
        revision: saved.revision,
      })
      return saved
    },
    'chats.category-delete': async ({ args: a, publishEvent }) => {
      requireAppAdministrator()
      const rt = await ensureChatsRuntime()
      const deleted = rt.categories.delete({
        id: String(a.id),
        scope: a.scope as ChatsCategoryScope | undefined,
      })
      publishEvent('chats:changed', {
        kind: 'categories',
        scope: deleted.scope,
        categoryId: deleted.id,
        revision: deleted.revision,
      })
      return deleted
    },
    'chats.category-assign': async ({ args: a, publishEvent }) => {
      requireAppAdministrator()
      const rt = await ensureChatsRuntime()
      const assigned = rt.categories.assign({
        scope: (a.scope as ChatsCategoryScope | undefined) ?? 'all',
        memberId: String(a.memberId),
        memberKind: a.memberKind,
        categoryIds: Array.isArray(a.categoryIds) ? (a.categoryIds as string[]) : [],
      })
      publishEvent('chats:changed', {
        kind: 'categories',
        scope: assigned.scope,
        memberId: assigned.memberId,
        revision: assigned.revision,
      })
      return assigned
    },
  },
}
