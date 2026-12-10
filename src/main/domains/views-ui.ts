import { readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { APP_VIEWS, appView } from '../../shared/app-views'
import { isBotChannel } from '../../shared/chat-groups'
import type { HubSearchQuery } from '../../shared/hub-agent'
import { APP_HOME } from '../../shared/protocol'
import { employeeReady } from '../../shared/types'
import type { ViewState } from '../../shared/view'
import { validateApiArguments } from '../api-contract'
import { requestContext } from '../authorization'
import { requireChannelReader } from '../channel-access'
import { one as channelOne } from '../channel-store'
import { getChatGroup } from '../chat-groups'
import type { DomainModule } from '../core/dispatch/types'
import { openExternalUrl } from '../external'
import { runHubSearch } from '../hub-search'
import { assertEmployeeReady, recoverFailedInitialization } from '../initialization-state'
import { socialIdentity } from '../message-categories'
import { runtimeInfo } from '../platform'
import { requirePlugin } from '../plugins/registry'
import { openPluginWindow } from '../plugins/windows'
import { getLibraryView, getMessagesView, getNewsView, getView, setView } from '../presentation'
import { listLive } from '../sessions'
import { getPreferences, readStore, setPreferences } from '../store'
import { centralizedWorkspacesRoot } from '../workspaces'
import { pluginWorkspace } from './shared-helpers'

function channelIdentity(id: unknown): { id: string; kind: string } {
  if (typeof id !== 'string' || !id.trim() || id.length > 500) {
    throw Object.assign(Error('Provide a valid channel ID'), { code: 'INVALID_CHANNEL_REQUEST', status: 400 })
  }
  const trimmed = id.trim()
  const row = channelOne('SELECT id, kind FROM channels WHERE id = COALESCE((SELECT channel_id FROM channel_aliases WHERE alias=?), ?)', trimmed, trimmed)
  if (!row) {
    throw Object.assign(Error('Unknown news channel'), { code: 'CHANNEL_NOT_FOUND', status: 404 })
  }
  requireChannelReader(String(row.id))
  return { id: String(row.id), kind: String(row.kind) }
}

export const viewsUiDomain: DomainModule = {
  name: 'views-ui',
  handlers: {
    'status': () => ({
      running: true,
      home: APP_HOME,
      workspacesRoot: centralizedWorkspacesRoot(readStore()),
      live: listLive().length,
      stored: readStore().sessions.length,
    }),
    'system.info': () => ({
      ...runtimeInfo(),
      clientId: requestContext().clientId,
      clock: {
        unixMs: Date.now(),
        iso: new Date().toISOString(),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    }),
    'system.directories': ({ args: a, s }) => {
      const directory = realpathSync(a.path ? resolve(s(a.path)) : homedir())
      if (!statSync(directory).isDirectory()) throw Error('请选择后端主机上的文件夹')
      return {
        path: directory,
        parent: dirname(directory),
        entries: readdirSync(directory, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
          .map((entry) => ({ name: entry.name, path: resolve(directory, entry.name) }))
          .sort((x, y) => x.name.localeCompare(y.name)),
      }
    },
    'settings.get': () => getPreferences(),
    'settings.set': ({ args: a }) => setPreferences(a),
    'hub.search': ({ cmd, args: a }) => {
      validateApiArguments(cmd, a)
      return runHubSearch(undefined, a as HubSearchQuery)
    },
    'external.open': ({ args: a, s }) => openExternalUrl(s(a.url)),
    'view.shared': ({ args: a }) => setView({ ...getView(), shared: !!a.enabled }),
    'view.list': () => ({
      views: APP_VIEWS,
      current: getView(),
      shared: {
        employees: 'session.list',
        conversations: 'session.transcript',
        inbox: 'session.inbox',
        readReceipts: 'session.acknowledge',
        groups: 'chat.list',
        bindings: 'management.topology',
      },
    }),
    'view.select': async ({ cmd, args: a, beforeViewChange }) => {
      validateApiArguments(cmd, a)
      const mode = appView(a.id)
      if (!mode) throw Error('Unknown application view')
      if (a.librarySection !== undefined && mode.id !== 'library') {
        throw Error('Library sections belong to Library')
      }
      const current = getView()
      if (mode.id === 'library') {
        const nextSection = a.librarySection as ViewState['librarySection'] | undefined
        if (current.kind === 'library' && (!nextSection || current.librarySection === nextSection)) {
          return current
        }
        await beforeViewChange('library')
        const saved = getLibraryView()
        return setView({
          kind: 'library',
          librarySection: nextSection ?? saved.librarySection ?? 'files',
          libraryHostId: saved.libraryHostId,
          shared: getView().shared,
        })
      }
      await beforeViewChange(mode.id)
      if (mode.id === 'messages') {
        const saved = { ...getMessagesView(), shared: getView().shared }
        try {
          if (saved.employee) {
            recoverFailedInitialization(saved.employee)
            if (!readStore().sessions.some((card) => card.id === saved.employee && !card.deleting && employeeReady(card))) {
              return setView({ kind: 'messages' })
            }
          }
          if (saved.chatId) {
            const group = getChatGroup(saved.chatId)
            if (isBotChannel(group)) saved.chatId = undefined
          }
          return setView({ kind: 'messages', employee: saved.employee, chatId: saved.chatId, shared: saved.shared })
        } catch {
          return setView({ kind: 'messages' })
        }
      }
      if (mode.id === 'news') {
        const saved = { ...getNewsView(), shared: getView().shared }
        try {
          if (saved.chatId) {
            const group = getChatGroup(saved.chatId)
            if (isBotChannel(group)) {
              return setView({ kind: 'news', chatId: group.id, shared: saved.shared })
            }
            delete saved.chatId
          }
          if (saved.sourceId) saved.channelId = socialIdentity('source:' + saved.sourceId).channelId
          if (saved.channelId) {
            const channel = channelIdentity(saved.channelId)
            saved.channelId = channel.id
            if (['youtube', 'x', 'telegram'].includes(channel.kind)) delete saved.sourceId
          }
          return setView({ kind: 'news', channelId: saved.channelId, sourceId: saved.sourceId, shared: saved.shared })
        } catch {
          return setView({ kind: 'news' })
        }
      }
      throw Error('Unknown application view')
    },
    'view.get': () => getView(),
    'view.open': async ({ args: a, s, beforeViewChange }) => {
      const kind = a.kind as ViewState['kind']
      const store = readStore()
      if (!['library', 'employee', 'conversation', 'initialization', 'settings', 'plugin', 'clone', 'messages', 'news'].includes(kind)) {
        throw new Error('Unknown view kind')
      }
      // Legacy callers requesting { kind: 'settings', settings: 'library' } smoothly route to the top-level Library view.
      const isLibraryTarget = kind === 'library' || (kind === 'settings' && a.settings === 'library')
      if (a.librarySection !== undefined && (!isLibraryTarget || !['overview', 'files', 'search', 'hosts'].includes(a.librarySection))) {
        throw Error('Choose overview, files, search or hosts for Library')
      }
      if ([a.employee, a.chatId, a.channelId].filter((value) => value !== undefined).length > 1) throw Error('Choose one conversation')
      let chatTargetBotChannel = false
      if (a.chatId !== undefined) {
        const group = getChatGroup(a.chatId)
        chatTargetBotChannel = isBotChannel(group)
        if (chatTargetBotChannel) {
          if (!['news', 'messages'].includes(kind)) throw Error('Channels belong to Channels')
        } else if (kind !== 'messages') {
          throw Error('Group and Cloud Bot conversations belong to Bots')
        }
      }
      if (a.employee !== undefined && !['messages', 'employee', 'conversation', 'initialization', 'clone'].includes(kind)) {
        throw Error('Employee conversations belong to Bots')
      }
      if (a.sourceId !== undefined) {
        if (kind !== 'news' || a.employee !== undefined || a.chatId !== undefined) throw Error('Social elements belong to Channels')
        const source = socialIdentity('source:' + a.sourceId)
        if (a.channelId !== undefined && a.channelId !== source.channelId) throw Error('Social element belongs to another channel')
        a.channelId = source.channelId
        if (['youtube', 'x', 'telegram'].includes(source.platform)) delete a.sourceId
      }
      if (a.channelId !== undefined) {
        if (kind !== 'news') throw Error('News channels belong to Channels')
        a.channelId = channelIdentity(a.channelId).id
      }
      if ((kind === 'conversation' || kind === 'clone' || a.employee) && !store.sessions.some((c) => c.id === a.employee)) {
        throw new Error('Unknown employee')
      }
      if (a.employee && kind !== 'initialization') {
        recoverFailedInitialization(s(a.employee))
        assertEmployeeReady(s(a.employee))
      }
      const pluginId = a.pluginId ?? (kind === 'settings' || kind === 'employee' || kind === 'clone' ? getView().pluginId : undefined)
      if (kind === 'plugin' || pluginId) requirePlugin(s(pluginId))
      if (kind === 'conversation' && pluginId) {
        const card = store.sessions.find((c) => c.id === a.employee)!
        if (card.pluginId !== pluginId) throw new Error('员工不属于当前插件')
      }
      const resolvedKind: ViewState['kind'] = isLibraryTarget ? 'library' : chatTargetBotChannel ? 'news' : kind
      await beforeViewChange(resolvedKind)
      if (kind === 'plugin') {
        await openPluginWindow(s(pluginId), pluginWorkspace({ id: pluginId }))
        return setView({ kind: 'plugin', pluginId })
      }
      const previous = getView()
      const returnTo = !['library', 'messages', 'news', 'plugin'].includes(resolvedKind)
        ? previous.kind === 'library'
          ? { kind: 'library' as const, librarySection: previous.librarySection }
          : previous.kind === 'news'
            ? {
                kind: 'news' as const,
                ...(previous.chatId ? { chatId: previous.chatId } : {}),
                ...(previous.channelId ? { channelId: previous.channelId, ...(previous.sourceId ? { sourceId: previous.sourceId } : {}) } : {}),
              }
            : previous.kind === 'messages'
              ? {
                  kind: 'messages' as const,
                  employee: previous.employee,
                  ...(previous.chatId ? { chatId: previous.chatId } : {}),
                }
              : previous.returnTo
        : undefined
      return setView({
        kind: resolvedKind,
        ...(isLibraryTarget
          ? {
              librarySection: a.librarySection ?? (a.libraryHostId !== undefined ? 'hosts' : previous.librarySection ?? 'files'),
              libraryHostId:
                a.libraryHostId !== undefined
                  ? a.libraryHostId
                  : a.librarySection !== undefined
                    ? undefined
                    : previous.libraryHostId,
              ...(a.libraryQuery !== undefined ? { libraryQuery: a.libraryQuery } : {}),
              settings: undefined,
            }
          : { settings: a.settings }),
        name: a.name,
        employee: a.employee,
        chatId: a.chatId,
        channelId: a.channelId,
        sourceId: a.sourceId,
        pluginId,
        details: !!a.details,
        shared: previous.shared,
        returnTo,
      })
    },
    'view.close': async ({ beforeViewChange }) => {
      await beforeViewChange()
      const view = getView()
      const back = view.returnTo
      if (back?.kind === 'library') {
        return setView({ kind: 'library', librarySection: back.librarySection ?? 'files' })
      }
      if (back?.kind === 'news') {
        if (back.chatId) {
          try {
            const group = getChatGroup(back.chatId)
            if (isBotChannel(group)) return setView({ kind: 'news', chatId: group.id })
          } catch {}
        }
        let channelId: string | undefined
        let channelKind: string | undefined
        if (back.channelId) {
          try {
            const channel = channelIdentity(back.channelId)
            channelId = channel.id
            channelKind = channel.kind
          } catch {}
        }
        return setView({
          kind: 'news',
          ...(channelId
            ? { channelId, ...(back.sourceId && !['youtube', 'x', 'telegram'].includes(channelKind ?? '') ? { sourceId: back.sourceId } : {}) }
            : {}),
        })
      }
      if (back) {
        let hasChat = false
        if (back.chatId) {
          try {
            getChatGroup(back.chatId)
            hasChat = true
          } catch {}
        }
        return setView({
          kind: 'messages',
          employee: readStore().sessions.some((card) => card.id === back.employee && !card.deleting) ? back.employee : undefined,
          ...(hasChat ? { chatId: back.chatId } : {}),
        })
      }
      return setView({ kind: 'messages', ...(view.pluginId ? { pluginId: view.pluginId } : {}) })
    },
    'view.tools': async ({ args: a, beforeViewChange }) => {
      const view = getView()
      if (!['conversation', 'messages'].includes(view.kind) || !view.employee) throw new Error('Open a conversation first')
      if (a.section && !['skills', 'mcp', 'account', 'usage', 'config', 'export', 'background'].includes(a.section)) {
        throw new Error('Unknown engine section')
      }
      await beforeViewChange()
      return setView({
        ...view,
        ...(view.kind === 'messages' && a.section ? { kind: 'conversation' as const, returnTo: { kind: 'messages' as const, employee: view.employee } } : {}),
        tools: a.section || undefined,
      })
    },
    'view.details': async ({ args: a, beforeViewChange }) => {
      await beforeViewChange()
      const view = getView()
      if (!['conversation', 'messages'].includes(view.kind) || !view.employee) throw new Error('Open a conversation first')
      return setView({ ...view, details: !!a.enabled })
    },
    'ui.view': ({ cmd, args: a, askRenderer }) => askRenderer(cmd.split('.')[1], { selector: a.selector, timeout: a.timeout }),
    'ui.dom': ({ cmd, args: a, askRenderer }) => askRenderer(cmd.split('.')[1], { selector: a.selector, timeout: a.timeout }),
    'ui.text': ({ cmd, args: a, askRenderer }) => askRenderer(cmd.split('.')[1], { selector: a.selector, timeout: a.timeout }),
    'ui.style': ({ args: a, s, askRenderer }) => askRenderer('style', { selector: s(a.selector) }),
    'ui.screenshot': ({ args: a, s, askRenderer }) => askRenderer('screenshot', { path: s(a.path), privacy: a.privacy === true }),
    'ui.drag': ({ args: a, askRenderer }) => askRenderer('drag', a),
    'ui.wheel': ({ args: a, askRenderer }) => askRenderer('wheel', a),
    'ui.click': async ({ args: a, s, askRenderer }) => {
      await askRenderer('click', { selector: s(a.selector) })
      await new Promise((r) => setTimeout(r, 400))
      return askRenderer('snapshot')
    },
    'ui.type': async ({ args: a, s, askRenderer }) => {
      await askRenderer('type', { selector: s(a.selector), value: s(a.value) })
      return askRenderer('snapshot')
    },
    'ui.wait': ({ args: a, s, askRenderer }) => askRenderer('wait', { selector: s(a.selector), timeout: a.timeout ?? 5000 }),
  },
}
