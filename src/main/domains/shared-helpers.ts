import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { WORKSPACE_FILE_PREFIX } from '../../shared/conversation-workspaces'
import { DIRECT_ATTACHMENT_PREFIX, DIRECT_UPLOAD_PREFIX } from '../../shared/direct-messages'
import type { FileLocation } from '../../shared/transfers'
import { employeeSettings, nativeSessionRefs } from '../../shared/types'
import { removeAgentAccessData, revokeAgentCredential } from '../agent-access'
import { isAppAdministrator } from '../application-authority'
import { assetIndex } from '../asset-index'
import { assetLocation } from '../assets'
import { authorize, requestContext, withCaller } from '../authorization'
import { botFileEndpoint, botGroup } from '../bot-workers'
import { canonicalChannelId } from '../channel-store'
import { channelFileEndpoint } from '../channels'
import { groupMediaRoot } from '../chat-groups'
import { cloudHostTarget } from '../cloud-hosts'
import { conversationFileEndpoint } from '../conversation-workspaces'
import { deleteDirectHistory, directFileEndpoint, directUploadEndpoint } from '../direct-messages'
import { removeEmployeeWorkspace } from '../employee-workspace-removal'
import { workspaceFiles } from '../files'
import { cancelEmployeeInitialization } from '../initialization'
import { deleteNativeSessions, nativeRefsForRemoval } from '../native-sessions'
import { removeEmployeeWorkers, workerFileEndpoint } from '../native-workers'
import { pluginAccessEntry } from '../plugins/access'
import { provisionWorkspace } from '../plugins/documents'
import { requirePlugin } from '../plugins/registry'
import { employeeIndex } from '../employee-index'
import { getView, setView } from '../presentation'
import {
  assertEmployeeControl,
  beginEmployeeRemoval,
  closeSession,
  endEmployeeRemoval,
  getLive,
  listLive,
  sessionSnapshot,
} from '../sessions'
import { sharedDirectory } from '../shared-directory'
import { readStore, removeSession, updateStore } from '../store'
import { closeEmployeeTerminals } from '../terminals'
import { deleteClonedContext } from '../clone-context'
import { deleteTranscript } from '../transcripts'
import type { FileEndpoint } from '../transfers'
import { closeRemote, remoteFiles } from '../tunnel'
import {
  defaultPluginWorkspace,
  employeeWorkspace,
  executionEmployee,
  inside,
  invalidateWorkspacePathCache,
  legacyPluginWorkspace,
  localDirectory,
} from '../workspaces'

export function employeeId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const id = typeof value === 'string' ? value : String(value)
  if (!id) return undefined
  return employeeIndex().has(id) ? id : getLive(id)?.cardId
}

export function creationFingerprint(value: unknown): string {
  const stable = (v: any): any =>
    Array.isArray(v)
      ? v.map(stable)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([name, val]) => [name, stable(val)]))
        : v
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

export function workspaceContext(args: Record<string, any>) {
  const store = readStore()
  const employee = args.employee ? store.sessions.find((c) => c.id === args.employee) : undefined
  if (args.employee && !employee) throw new Error('Unknown employee')
  if (employee) {
    const settings = employeeSettings(store, employee)
    if (settings.mode === 'cloud') return { store, root: employee.cwd, settings }
    const root = employeeWorkspace(store, employee.cwd, employee.id)
    return { store, root, settings }
  }
  if (args.workspace) {
    const root = localDirectory(String(args.workspace), false, true)
    return { store, root, settings: { mode: 'work' as const, pluginId: args.id ? String(args.id) : undefined } }
  }
  throw new Error('Choose an --employee or --workspace')
}

export function pluginWorkspace(args: Record<string, any>): string {
  if (requirePlugin(String(args.id)).scope === 'application') {
    return localDirectory(defaultPluginWorkspace(String(args.id)), isAppAdministrator() ? true : 'preview', true)
  }
  if (args.workspace && (isAppAdministrator() || pluginAccessEntry(String(args.id), String(args.workspace)).revision > 0)) {
    return localDirectory(String(args.workspace), false, true)
  }
  const selected = args.employee ? readStore().sessions.find((card) => card.id === args.employee) : undefined
  const legacy = selected ? employeeSettings(readStore(), selected) : undefined
  if (!legacy || legacy.mode !== 'work' || legacy.pluginId !== args.id) {
    const settings = { mode: 'work' as const, pluginId: String(args.id) }
    const defaultRoot = localDirectory(defaultPluginWorkspace(settings.pluginId), 'preview', true)
    const selectedRoot = args.workspace ? localDirectory(String(args.workspace), false, true) : defaultRoot
    if (selectedRoot === defaultRoot) {
      if (!isAppAdministrator()) return localDirectory(selectedRoot, 'preview', true)
      const legacyDir = legacyPluginWorkspace(settings.pluginId)
      const imported = join(defaultRoot, '.aexus-bot', 'legacy-import.json')
      if (!existsSync(imported) && !existsSync(defaultRoot) && existsSync(legacyDir) && !inside(legacyDir, defaultRoot)) {
        mkdirSync(dirname(defaultRoot), { recursive: true })
        const stage = defaultRoot + '.import-' + process.pid
        try {
          cpSync(legacyDir, stage, { recursive: true, filter: (file) => !file.startsWith(legacyDir + '/.aexus-bot') })
          renameSync(stage, defaultRoot)
          invalidateWorkspacePathCache(defaultRoot)
        } finally {
          rmSync(stage, { recursive: true, force: true })
        }
      }
      const root = localDirectory(selectedRoot, true, true)
      if (!existsSync(imported)) {
        mkdirSync(dirname(imported), { recursive: true })
        writeFileSync(imported, JSON.stringify({ version: 1, completed: true }) + '\n')
      }
      provisionWorkspace(root, settings)
      return root
    }
  }
  const context = workspaceContext(args)
  if (context.settings.mode !== 'work' || context.settings.pluginId !== args.id) {
    throw new Error('请选择绑定了此插件的员工或工作区')
  }
  return context.root
}

export async function attachmentDirectory(conversation: string): Promise<FileLocation> {
  if (!/^(employee|group|channel):[a-zA-Z0-9_-]+$/.test(conversation)) throw Error('Choose a valid conversation')
  if (!conversation.startsWith('employee:')) {
    conversationFileEndpoint(conversation, '.', true)
    return { conversation, path: '.' }
  }
  const [kind, id] = conversation.split(':')
  const to: FileLocation = { ...(kind === 'group' ? { group: id } : { employee: id }), path: '.' }
  const endpoint = fileEndpoint(to, true)
  const directory = (kind === 'employee' ? '.agents-attachments/' : '') + randomUUID()
  const call = (operation: string, args: Record<string, unknown>) =>
    endpoint.remote ? remoteFiles('attachment-' + id, endpoint.remote, operation, args) : Promise.resolve(workspaceFiles(endpoint.root, operation, args))
  if (kind === 'employee' && !(await call('copy-info', { path: '.agents-attachments' })).exists) {
    try {
      await call('mkdir', { path: '.agents-attachments' })
    } catch (error) {
      if (!(await call('copy-info', { path: '.agents-attachments' })).directory) throw error
    }
  }
  await call('mkdir', { path: directory })
  return { ...to, path: directory }
}

export function fileEndpoint(ref: FileLocation, destination: boolean): FileEndpoint {
  if (ref?.asset) {
    const mapped = assetLocation(ref.asset, ref.path)
    const endpoint = fileEndpoint(mapped, destination)
    const context = requestContext()
    return {
      ...endpoint,
      validate: async (operation, args) =>
        withCaller(context, async () => {
          const current = fileEndpoint(assetLocation(ref.asset!, ref.path), destination)
          if (current.root !== endpoint.root || JSON.stringify(current.remote) !== JSON.stringify(endpoint.remote)) {
            throw Error('Asset workspace changed during transfer')
          }
          await endpoint.validate?.(operation, args)
          if (operation === 'copy-commit') assetIndex.invalidate()
        }),
    }
  }
  if (
    !ref ||
    typeof ref.path !== 'string' ||
    [!!ref.worker, !!ref.shared, !!ref.employee, !!ref.local, !!ref.group, !!ref.channel, !!ref.conversation, !!ref.hostId].filter(Boolean).length !== 1
  ) {
    throw Error('File location requires one shared/employee/local/group/channel/host scope and path')
  }
  if (ref.worker) return workerFileEndpoint(ref.worker, ref.path)
  if (ref.hostId) {
    if (ref.hostId === 'local') {
      return { root: homedir(), path: ref.path || '.' }
    }
    const target = cloudHostTarget(ref.hostId)
    return { root: target.directory, path: ref.path || '.', remote: target }
  }
  const botId = ref?.group ?? ref?.employee ?? (ref?.conversation?.startsWith('group:') ? ref.conversation.slice(6) : undefined)
  if (botId && botGroup(botId) && typeof ref.path === 'string' && ref.path.startsWith('@bot/')) {
    if (destination) throw Error('Published bot files are read-only; download a workspace copy')
    return botFileEndpoint(botId, ref.path)
  }
  if (ref.employee && (ref.path.startsWith(DIRECT_ATTACHMENT_PREFIX) || ref.path.startsWith(DIRECT_UPLOAD_PREFIX))) {
    if (destination) throw Error('Published private attachments are read-only')
    return ref.path.startsWith(DIRECT_UPLOAD_PREFIX) ? directUploadEndpoint(ref.employee, ref.path) : directFileEndpoint(ref.employee, ref.path)
  }
  if (ref.conversation) return conversationFileEndpoint(ref.conversation, ref.path, destination)
  if ((ref.group || ref.channel) && ref.path.startsWith(WORKSPACE_FILE_PREFIX)) {
    return conversationFileEndpoint(ref.group ? 'group:' + ref.group : 'channel:' + ref.channel, ref.path, destination)
  }
  if (ref.channel) {
    if (destination) throw Error('Channel files are read-only')
    if (!isAppAdministrator()) throw Error('Only the user or Secretary may download channel files')
    const parts = ref.path.split('/')
    const isPublishedMedia = parts.length === 2 && (parts[0].startsWith('np_') || parts[1].startsWith('nm_'))
    const isPublishedDoc = parts.length === 3 && parts[0].startsWith('np_') && parts[1] === 'doc'
    if (!isPublishedMedia && !isPublishedDoc) {
      return conversationFileEndpoint('channel:' + canonicalChannelId(ref.channel), ref.path, false)
    }
    return channelFileEndpoint({ channelId: ref.channel, path: ref.path })
  }
  if (ref.group) {
    if (ref.path.split(/[\\/]/).some((part) => part.toLowerCase() === '.margin-reader')) {
      throw Error('Reader metadata is managed through the plugin')
    }
    if (!isAppAdministrator()) throw Error('Use chat.file for published group attachments')
    return { root: groupMediaRoot(ref.group), path: ref.path || '.' }
  }
  if (ref.shared) return { root: sharedDirectory(), path: ref.path || '.' }
  if (ref.local) {
    if (!isAbsolute(ref.path)) throw Error('本地路径必须为绝对路径')
    if (destination) {
      const root = realpathSync(ref.path)
      if (!statSync(root).isDirectory()) throw Error('目标必须是文件夹')
      return { root, path: '.' }
    }
    const file = resolve(ref.path)
    return { root: realpathSync(dirname(file)), path: basename(file) }
  }
  const store = readStore()
  const employee = store.sessions.find((c) => c.id === ref.employee)
  if (!employee) throw new Error('Unknown employee')
  const resolved = executionEmployee(store, employee)
  return { root: resolved.cwd, path: ref.path || '.', ...(resolved.remote ? { remote: resolved.remote } : {}) }
}

export async function closeForNativeChange(cardId: string): Promise<void> {
  assertEmployeeControl(cardId, undefined, true)
  for (const live of listLive()) {
    const snapshot = sessionSnapshot(live.id)
    if (snapshot.cardId === cardId) {
      if (snapshot.busy) throw new Error('员工正在工作，请先停止任务再调整执行隔离或绑定原生会话')
      await closeSession(live.id)
    }
  }
}

export async function closeForWorkspaceChange(cardId: string): Promise<void> {
  assertEmployeeControl(cardId, undefined, true)
  for (const live of listLive()) {
    const state = sessionSnapshot(live.id)
    if (state.cardId !== cardId) continue
    if (state.busy) throw new Error('员工正在工作，请先停止任务再更改工作空间')
    await closeSession(live.id)
  }
  await closeEmployeeTerminals(cardId)
  closeRemote(cardId)
}

export async function removeEmployees(ids: string[], deleteWorkspace = false) {
  const wanted = new Set(ids)
  const locked: string[] = []
  try {
    const current = readStore()
    for (const id of wanted) {
      if (!current.sessions.some((card) => card.id === id)) throw new Error('Unknown employee')
      if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error('无效的员工 ID，未移除员工')
      authorize('card.remove', { id }, id)
      beginEmployeeRemoval(id)
      locked.push(id)
    }
    const folders = new Map<string, { id: string; path: string }>()
    const scope = { employees: wanted }
    if (deleteWorkspace) {
      for (const id of wanted) {
        const folder = await removeEmployeeWorkspace(id, true, scope)
        folders.set(folder.key, { id, path: folder.path })
      }
    }
    for (const id of wanted) authorize('card.remove', { id }, id)
    updateStore((store) => {
      for (const card of store.sessions) if (wanted.has(card.id)) card.deleting = true
    })
    for (const id of wanted) {
      await cancelEmployeeInitialization(id)
      revokeAgentCredential(id)
      await removeEmployeeWorkers(id)
      await closeEmployeeTerminals(id)
      closeRemote(id)
    }
    for (const live of listLive()) if (wanted.has(sessionSnapshot(live.id).cardId!)) await closeSession(live.id)
    const latest = readStore()
    const refs = latest.sessions.filter((card) => wanted.has(card.id)).flatMap(nativeRefsForRemoval)
    const others = latest.sessions.filter((card) => !wanted.has(card.id)).flatMap(nativeSessionRefs)
    if (
      refs.some(
        (ref) =>
          ref.ownership !== 'external' &&
          others.some((other) => other.engine === ref.engine && other.id === ref.id && JSON.stringify(other.origin ?? null) === JSON.stringify(ref.origin ?? null)),
      )
    ) {
      throw new Error('原生会话仍被其他员工引用，未移除员工')
    }
    await deleteNativeSessions(refs)
    for (const folder of [...folders.values()].sort((a, b) => b.path.length - a.path.length)) {
      await removeEmployeeWorkspace(folder.id, false, scope)
    }
    invalidateWorkspacePathCache()
    for (const id of wanted) {
      deleteTranscript(id)
      deleteDirectHistory(id)
      deleteClonedContext(id)
      removeAgentAccessData(id)
    }
    const store = removeSession([...wanted])
    const view = getView()
    if (view.employee && wanted.has(view.employee)) {
      setView(view.pluginId ? { kind: 'plugin', pluginId: view.pluginId } : { kind: 'messages' })
    }
    return store
  } finally {
    for (const id of locked) endEmployeeRemoval(id)
  }
}
