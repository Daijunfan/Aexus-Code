import { readFileSync } from 'node:fs'
import { pluginResourceRights } from '../../shared/plugin-access'
import { isAppAdministrator, requireAppAdministrator } from '../application-authority'
import { requestContext } from '../authorization'
import type { DomainModule } from '../core/dispatch/types'
import { pluginAccess, pluginAccessEntry, pluginScope } from '../plugins/access'
import { provisionWorkspace } from '../plugins/documents'
import { installPlugin, listPlugins, pluginFile, requirePlugin, setPluginInstallAuthorizer } from '../plugins/registry'
import { callPlugin, closePluginView, openPluginView, pluginRuntime } from '../plugins/runtime'
import { dismissPluginWindow, modePluginWindow, openPluginWindow, placePluginWindow, pluginWindows } from '../plugins/windows'
import { setView } from '../presentation'
import { pluginWorkspace, workspaceContext } from './shared-helpers'

setPluginInstallAuthorizer(requireAppAdministrator)

async function handlePluginAccessOrResources(cmd: string, a: Record<string, any>, s: (v: unknown) => string) {
  const root = pluginWorkspace(a)
  const caller = requestContext().principal
  if (
    cmd === 'plugin.resources' &&
    !isAppAdministrator(caller) &&
    caller.kind === 'agent' &&
    !pluginScope(s(a.id), root, caller.employeeId).grants.some((g) => g.read || g.write || g.create)
  ) {
    return { plugin: s(a.id), workspace: root, revision: pluginAccessEntry(s(a.id), root).revision, resources: [] }
  }
  const { runtime } = await pluginRuntime(s(a.id), root)
  if (!runtime.resources) throw Error('This plugin has no content authorization catalog')
  const resources = await runtime.resources()
  if (cmd === 'plugin.access') return pluginAccess(s(a.id), root, resources, a)
  const principal = requestContext().principal
  const scope = principal.kind === 'agent' ? pluginScope(s(a.id), root, principal.employeeId) : undefined
  return {
    plugin: s(a.id),
    workspace: root,
    revision: pluginAccessEntry(s(a.id), root).revision,
    resources: resources.flatMap((resource) => {
      const rights = isAppAdministrator()
        ? { read: true, write: true, create: true }
        : ((resource as any).rights ?? pluginResourceRights(scope!, resources, resource.id))
      return rights.read || rights.write || rights.create ? [{ ...resource, rights }] : []
    }),
  }
}

export const pluginsDomain: DomainModule = {
  name: 'plugins',
  handlers: {
    'plugin.list': () => listPlugins(),
    'plugin.describe': ({ args: a, s }) => {
      const plugin = requirePlugin(s(a.id))
      return {
        ...plugin,
        api: JSON.parse(readFileSync(pluginFile(plugin.directory, plugin.schema), 'utf8')),
        documentation: readFileSync(pluginFile(plugin.directory, plugin.documentation), 'utf8'),
      }
    },
    'plugin.install': ({ args: a, s }) => {
      requireAppAdministrator()
      const plugin = installPlugin(s(a.path))
      return { plugin, workspaces: [] }
    },
    'plugin.access': ({ cmd, args: a, s }) => handlePluginAccessOrResources(cmd, a, s),
    'plugin.resources': ({ cmd, args: a, s }) => handlePluginAccessOrResources(cmd, a, s),
    'plugin.call': ({ args: a, s }) => callPlugin(s(a.id), pluginWorkspace(a), s(a.method), a.params ?? {}, a.raw === true),
    'plugin.open': async ({ args: a, s, beforeViewChange }) => {
      await beforeViewChange()
      const window = await openPluginWindow(s(a.id), pluginWorkspace(a))
      setView({ kind: 'plugin', pluginId: s(a.id) })
      return window
    },
    'plugin.windows': () => pluginWindows(),
    'plugin.place': ({ args: a, s }) => placePluginWindow(s(a.id), a.bounds ?? {}),
    'plugin.mode': ({ args: a, s }) => modePluginWindow(s(a.id), a.mode),
    'plugin.dismiss': ({ args: a, s }) => dismissPluginWindow(s(a.id)),
    'plugin.view': ({ args: a, s }) => {
      const root = pluginWorkspace(a)
      if (a.employee) {
        const context = workspaceContext(a)
        provisionWorkspace(root, context.settings)
      }
      return openPluginView(s(a.id), root)
    },
    'plugin.close': ({ args: a, s }) =>
      pluginWindows().some((window) => window.id === a.viewId) ? dismissPluginWindow(s(a.viewId)) : closePluginView(s(a.viewId)),
  },
}
