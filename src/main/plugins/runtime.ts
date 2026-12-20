import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { PluginDescriptor, PluginFactory, PluginRequest, PluginRuntime } from '../../shared/plugins'
import { APP_HOME } from '../../shared/protocol'
import { employeeSettings } from '../../shared/types'
import { authenticate } from '../agent-access'
import { authorize, isAppAdministrator, requireAppAdministrator, requestContext, withCaller } from '../authorization'
import { dispatchPluginHostRequest } from '../core/dispatch/port'
import { canonicalizePath, isInside, safeLstat } from '../fs/path-guard'
import { readStoreReadOnly } from '../store'
import { assertSafeStorageDirectoryPath, pluginWorkspaceBase } from '../workspaces'
import { grantCreatedPluginResources, pluginAccessEntry, pluginScope } from './access'
import { openMailbox } from './mailbox'
import { isTrustedPluginSource, pluginFile, requirePlugin } from './registry'
import { closeAllPluginViews, closePluginView, openPluginViewServer } from './view-server'
import {
  activePluginWorkerCount,
  closeAllPluginWorkers,
  createOutOfProcessPluginCore,
  evictPluginWorkersById,
  setPluginWorkerLimitsForTests,
} from './worker-host'

export { activePluginWorkerCount, closePluginView, setPluginWorkerLimitsForTests }

const requireModule = createRequire(__filename)
const instances = new Map<string, Promise<{ plugin: PluginDescriptor; runtime: PluginRuntime }>>()
const mailboxes = new Map<string, { workspace: string; opened: Promise<() => void> }>()

function currentAppHome(): string {
  return process.env.AEXUS_BOT_HOME ? path.resolve(process.env.AEXUS_BOT_HOME) : APP_HOME
}

export function assertSafePluginWorkspace(workspace: string, pluginId?: string): string {
  if (!workspace || typeof workspace !== 'string' || workspace.includes('\0') || !fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    throw new Error('Plugin workspace must be an existing directory')
  }
  const canonicalWs = fs.realpathSync(workspace)
  assertSafeStorageDirectoryPath(canonicalWs, {
    label: 'Plugin workspace',
    rawInputPath: workspace,
    allowHomeRoot: false,
    allowAppHomeWorkspaces: true,
    verifiedPluginId: pluginId,
  })
  return canonicalWs
}

function legacyAccess(id: string, workspace: string, plugin = requirePlugin(id)) {
  const principal = requestContext().principal
  const store = readStoreReadOnly()
  const employee = principal.kind === 'agent' ? store.sessions.find((p) => p.id === principal.employeeId) : undefined
  const settings = employee && employeeSettings(store, employee)
  return !!(
    employee &&
    plugin.scope !== 'application' &&
    settings?.mode === 'work' &&
    settings.pluginId === id &&
    fs.existsSync(employee.cwd) &&
    fs.realpathSync(employee.cwd) === workspace &&
    pluginAccessEntry(id, workspace).revision === 0
  )
}

export async function prepareWorkspacePlugins(workspace: string, pluginId: string, employeeId: string) {
  workspace = assertSafePluginWorkspace(workspace, pluginId)
  const plugin = requirePlugin(pluginId)
  const root = path.join(currentAppHome(), 'agent-access', employeeId)
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const directory = path.join(root, 'ipc', plugin.id)
  let ancestor = directory
  while (!safeLstat(ancestor)) ancestor = path.dirname(ancestor)
  const actual = fs.realpathSync(ancestor)
  const base = fs.realpathSync(root)
  if (actual !== base && !actual.startsWith(base + path.sep)) throw new Error('Plugin mailbox escapes employee runtime')
  if (!mailboxes.has(directory)) {
    const stale = path.join(directory, 'events.json')
    if (fs.existsSync(stale)) fs.unlinkSync(stale)
    const opened = pluginRuntime(plugin.id, workspace).then(({ runtime }) =>
      openMailbox(
        directory,
        {
          ...runtime,
          subscribe: runtime.subscribe
            ? (listener) => runtime.subscribe!(() => listener({ type: 'change', at: Date.now() }), { stateMode: 'delta', initialState: false })
            : undefined,
          request: (request) => {
            const context = authenticate((request as any).auth)
            return withCaller(context, () => {
              authorize('plugin.call', { id: pluginId, employee: employeeId })
              return runtime.request(request)
            })
          },
        },
        workspace,
      ),
    )
    mailboxes.set(directory, { workspace, opened })
    opened.catch(() => mailboxes.delete(directory))
  }
  await mailboxes.get(directory)!.opened
}

export async function releaseWorkspacePlugins(workspace: string) {
  for (const [directory, entry] of mailboxes) {
    if (entry.workspace === workspace || entry.workspace.startsWith(workspace + path.sep)) {
      ;(await entry.opened)()
      mailboxes.delete(directory)
    }
  }
}

export async function pluginRuntime(id: string, workspace: string) {
  workspace = assertSafePluginWorkspace(workspace, id)
  let plugin: PluginDescriptor
  try {
    plugin = requirePlugin(id)
  } catch (err) {
    await evictPluginWorkersById(id)
    throw err
  }
  const key = `${plugin.directory}:${plugin.version}:${workspace}`
  let instance = instances.get(key)
  if (!instance) {
    instance = (async () => {
      const runInIsolatedWorker = !isTrustedPluginSource(plugin)
      const rawWorkspaceBase = pluginWorkspaceBase(id)
      const workspaceBase = rawWorkspaceBase ? canonicalizePath(rawWorkspaceBase) : undefined
      if (runInIsolatedWorker && workspaceBase) {
        const allowedWorkspacesRoot = canonicalizePath(
          process.env.AEXUS_BOT_WORKSPACES || path.join(currentAppHome(), 'workspaces'),
        )
        if (!isInside(allowedWorkspacesRoot, workspaceBase, { allowEqual: false, realpath: true })) {
          throw new Error('Plugin workspaceBase escapes allowed workspace boundary')
        }
      }
      const runtimeEntry = pluginFile(plugin.directory, plugin.runtime)
      const schema = JSON.parse(fs.readFileSync(pluginFile(plugin.directory, plugin.schema), 'utf8'))
      const declaredHostCommands = Array.isArray(schema.hostCommands)
        ? schema.hostCommands.filter((item: unknown): item is string => typeof item === 'string')
        : []

      let core: PluginRuntime
      if (runInIsolatedWorker) {
        core = await createOutOfProcessPluginCore(
          key,
          {
            pluginId: id,
            entryFile: runtimeEntry,
            pluginRoot: plugin.directory,
            workspace,
            workspaceBase,
            allowNetwork: false,
            declaredHostCommands,
          },
          (evictedKey) => {
            instances.delete(evictedKey)
          },
        )
      } else {
        const factory = requireModule(runtimeEntry) as PluginFactory
        if (typeof factory?.createPlugin !== 'function') throw new Error('Plugin must export createPlugin(context)')
        core = await factory.createPlugin({
          workspace,
          workspaceBase,
          pluginRoot: plugin.directory,
          executable: process.execPath,
          requestHost: async (request) => {
            const caller = requestContext()
            const allowedEmployeeId =
              caller.principal.kind === 'agent' && !isAppAdministrator(caller.principal)
                ? caller.principal.employeeId
                : undefined
            return dispatchPluginHostRequest(request, {
              pluginId: id,
              workspace,
              workspaceBase,
              declaredHostCommands,
              trustedBuiltIn: true,
              allowedEmployeeId,
            })
          },
        })
        if (typeof core?.request !== 'function') throw new Error('Plugin must implement request()')
      }

      const methods = new Set(schema.commands.map((command: { method: string }) => command.method))
      const runtime: PluginRuntime = {
        request: async (request) => {
          if (!methods.has(request.method)) {
            return {
              jsonrpc: '2.0',
              id: request.id,
              error: { code: -32601, message: 'Method is not declared in the plugin CLI schema: ' + request.method },
            }
          }
          const safe: PluginRequest = {
            jsonrpc: '2.0',
            id: request.id,
            method: request.method,
            params: request.params ?? {},
            stateMode: request.stateMode,
          }
          const principal = requestContext().principal
          if (isAppAdministrator(principal)) return core.request(safe)
          const legacy = legacyAccess(id, workspace, plugin)
          if (legacy && schema.commands.find((command: any) => command.method === request.method)?.agentAccess === 'workspace') {
            return core.request({ ...safe, stateMode: 'none' })
          }
          if (principal.kind !== 'agent' || !core.requestScoped) {
            throw Error('This plugin requires explicit content authorization')
          }
          const scope = pluginScope(id, workspace, principal.employeeId)
          if (!scope.grants.some((g) => g.read || g.write || g.create) && id !== 'cloud-hosts') {
            throw Error('Plugin content authorization required; ask the user or Secretary to grant selected pages')
          }
          const reply = await core.requestScoped({ ...safe, stateMode: 'none' }, scope)
          if (reply.createdResources) {
            await grantCreatedPluginResources(id, workspace, scope, reply.createdResources)
          }
          const { createdResources: _created, ...response } = reply
          return response
        },
        resources: core.resources?.bind(core),
        subscribe: core.subscribe?.bind(core),
        readAsset: core.readAsset?.bind(core),
        close: core.close?.bind(core),
      }
      return { plugin, runtime }
    })()
    instances.set(key, instance)
    instance.catch(() => instances.delete(key))
  }
  return instance
}

export async function callPlugin(
  id: string,
  workspace: string,
  method: string,
  params: Record<string, unknown> = {},
  raw = false,
) {
  const principal = requestContext().principal
  if (
    principal.kind === 'agent' &&
    !isAppAdministrator(principal) &&
    id !== 'cloud-hosts' &&
    !pluginScope(id, workspace, principal.employeeId).grants.some((g) => g.read || g.write || g.create) &&
    !legacyAccess(id, workspace)
  ) {
    throw Error('Plugin content authorization required; ask the user or Secretary to grant selected content')
  }
  const { runtime } = await pluginRuntime(id, workspace)
  const reply = await runtime.request({
    jsonrpc: '2.0',
    id: randomUUID(),
    method,
    params,
    ...(!raw ? { stateMode: 'none' as const } : {}),
  })
  if (raw) return reply
  if (reply.error) throw new Error(`${reply.error.message} (${reply.error.code})`)
  return reply.result
}

export async function openPluginView(id: string, workspace: string) {
  requireAppAdministrator()
  const { plugin, runtime } = await pluginRuntime(id, workspace)
  return openPluginViewServer({ id, workspace, plugin, runtime })
}

export async function closePlugins() {
  await Promise.all(
    [...mailboxes.values()].map(async (value) => {
      try {
        ;(await value.opened)()
      } catch (error) {
        console.error('Plugin mailbox close:', error)
      }
    }),
  )
  mailboxes.clear()
  await closeAllPluginViews()
  await Promise.all(
    [...instances.values()].map(async (value) => {
      try {
        await (await value).runtime.close?.()
      } catch (error) {
        console.error('Plugin runtime close:', error)
      }
    }),
  )
  instances.clear()
  await closeAllPluginWorkers()
}
