import fs from 'node:fs'
import path from 'node:path'
import { CONVERSATION_WORKSPACE_COMMANDS, WORKSPACE_FILE_PREFIX, type ConversationWorkspace } from '../shared/conversation-workspaces'
import { APP_HOME } from '../shared/core-paths'
import { directoryName } from '../shared/directory-names'
import { attachmentInfo, attachmentPaths, type MessageAttachment } from '../shared/message-attachments'
import type { RemoteTarget } from '../shared/remote'
import type { GroupStorage } from '../shared/storage-folder'
import type { FileLocation } from '../shared/transfers'
import { employeeSettings } from '../shared/types'
import { isAppAdministrator } from './application-authority'
import { readJson } from './atomic-file'
import { authorize, requestContext, withCaller } from './authorization'
import { channelMemberIds } from './channel-members'
import { all, canonicalChannelId, one } from './channel-store'
import { catalogReadOnly } from './chat-group-store'
import { cloudHostTarget, getCloudHost } from './cloud-hosts'
import {
  allocateLegacyLocalChannelSubdirs, ensurePhysicalDirectory, ensureRemoteChannelMemberDirs,
  invalidateRemoteMemberDirsCache, isReservedEntryName, isValidDirectoryMetadata,
  resolveChannelMemberSubdirs, safeWorkspaceFolderName, type ConversationDirectory, type ConversationIdentity,
} from './conversation-workspaces-channels'
import { directoryPath } from './directory-aliases'
import { activeEmployeeIds, employeeIndex } from './employee-index'
import { attachmentLocation, workspaceFiles, workspacePath } from './files'
import { moveGroupFileReferences, withGroupFileMutation } from './group-file-mutations'
import { requireGroupExport } from './group-history'
import { imageDimensions } from './image-dimensions'
import { fileVersion } from './read-cache'
import { readStoreReadOnly } from './store'
import { cancelTransfer, getTransfer, startTransfer, type FileEndpoint } from './transfers'
import { remoteFiles } from './tunnel'

export { invalidateRemoteMemberDirsCache }

const copies = new Map<string, string>()
const owner = () => JSON.stringify([requestContext().principal, requestContext().credentialHash])
let filesChanged: (conversation: string) => void = () => {}

export function setConversationFilesEmitter(handler: typeof filesChanged) { filesChanged = handler }
export const sharedFilesChanged = (conversation: string) => filesChanged(conversation)

function identity(value: unknown): ConversationIdentity {
  if (typeof value !== 'string' || !/^(group|channel):[a-zA-Z0-9_-]+$/.test(value)) {
    throw Error('Choose a group or channel conversation')
  }
  const [kind, rawId] = value.split(':') as ['group' | 'channel', string]
  const id = kind === 'channel' ? canonicalChannelId(rawId) : rawId
  const canonicalRef = `${kind}:${id}`
  const item = kind === 'group'
    ? catalogReadOnly().groups.find((group) => group.id === id)
    : one('SELECT c.name,c.admin_ids,cst.config AS storage_config,cst.updated_at AS storage_updated_at FROM channels c LEFT JOIN channel_storage cst ON cst.channel_id=c.id WHERE c.id=?', id)
  if (!item) throw Error('Conversation no longer exists')
  const ids = kind === 'group' ? (item as { memberIds: string[] }).memberIds : channelMemberIds(id)
  const active = activeEmployeeIds()
  let storage: GroupStorage | undefined, storageUpdatedAt: number | undefined
  if (kind === 'group' && (item as any).storage) {
    storage = (item as any).storage
  } else if (kind === 'channel' && (item as any).storage_config) {
    try {
      const parsed = JSON.parse(String((item as any).storage_config))
      if (parsed && (parsed.kind === 'local' || parsed.kind === 'remote') && typeof parsed.directory === 'string' && parsed.directory.trim()) {
        storage = { kind: parsed.kind, directory: parsed.directory, ...(parsed.kind === 'remote' && parsed.hostId ? { hostId: String(parsed.hostId) } : {}) }
        if ((item as any).storage_updated_at !== undefined && (item as any).storage_updated_at !== null) {
          storageUpdatedAt = Number((item as any).storage_updated_at)
        }
      }
    } catch {}
  }
  return {
    conversation: canonicalRef, kind, id, name: item.name,
    memberIds: ids.filter((mid: string) => active.has(mid)),
    ...(storage ? { storage } : {}),
    ...(storageUpdatedAt !== undefined ? { storageUpdatedAt } : {}),
  }
}

function allowed(value: unknown): ConversationIdentity {
  authorize('conversation.workspace')
  const info = identity(value)
  const principal = requestContext().principal
  if (!isAppAdministrator(principal) && principal.kind === 'agent' && !info.memberIds.includes(principal.employeeId)) {
    throw Error('Shared files require current conversation membership')
  }
  return info
}

function layout(info: ConversationIdentity, create = true): { root: string; data: ConversationDirectory; remote?: RemoteTarget } {
  if ((info.kind === 'group' || info.kind === 'channel') && info.storage) {
    const remote = info.storage.kind === 'remote' ? cloudHostTarget(info.storage.hostId!, info.storage.directory) : undefined
    const paths = remote ? (remote.os === 'windows' ? path.win32 : path.posix) : path
    if (!remote && create) ensurePhysicalDirectory(info.storage.directory, true)
    const members = info.kind === 'channel' ? resolveChannelMemberSubdirs(info, info.storage.directory, remote, create) : {}
    if (remote && create && info.kind === 'channel' && info.memberIds.length > 0) {
      void ensureRemoteChannelMemberDirs(info, remote, members).catch((err) => {
        console.warn(`[conversation-workspaces] Remote channel member folder prewarm failed for ${info.conversation} (${info.storage?.hostId}): ${(err as Error)?.message ?? String(err)}`)
      })
    }
    return { root: info.storage.directory, data: { version: 1 as const, folderName: paths.basename(info.storage.directory), members }, remote }
  }

  if (create) fs.mkdirSync(APP_HOME, { recursive: true, mode: 0o700 })
  let base = fs.existsSync(APP_HOME) ? fs.realpathSync(APP_HOME) : path.resolve(APP_HOME)
  for (const part of ['conversation-workspaces', info.kind, info.id]) base = ensurePhysicalDirectory(path.join(base, part), create)
  const file = path.join(base, 'workspace.json')
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw Error('Shared workspace metadata cannot be a symlink')
  const data = readJson<ConversationDirectory>(file, () => ({ version: 1, folderName: directoryName(info.name, 'conversation'), members: {} }), isValidDirectoryMetadata)
  if (
    safeWorkspaceFolderName(data.folderName) !== data.folderName ||
    Object.values(data.members).some((name) => typeof name !== 'string' || safeWorkspaceFolderName(name) !== name || isReservedEntryName(name))
  ) {
    throw Error('Invalid shared workspace directory metadata')
  }
  const root = ensurePhysicalDirectory(path.join(base, data.folderName), create)
  allocateLegacyLocalChannelSubdirs(info, file, data, root, create)
  return { root, data }
}

export function workspaceForMember(conversation: string, employeeId?: string, create = true): ConversationWorkspace {
  const info = identity(conversation)
  if (employeeId && !info.memberIds.includes(employeeId)) throw Error('Employee is not a current conversation member')
  const { root, data, remote } = layout(info, create)
  const paths = remote ? (remote.os === 'windows' ? path.win32 : path.posix) : path
  const cards = employeeIndex()
  const card = employeeId ? cards.get(employeeId) : undefined
  const store = card ? readStoreReadOnly() : undefined
  const memberDirectory = info.kind === 'channel' && employeeId ? data.members[employeeId] : undefined
  return {
    conversation: info.conversation, name: info.name, root, folderName: data.folderName,
    ...(info.storage ? { storage: info.storage } : {}),
    members: info.memberIds.map((id) => ({
      employeeId: id, name: cards.get(id)!.title,
      ...(info.kind === 'channel' && data.members[id] ? { directory: data.members[id] } : {}),
    })),
    ...(memberDirectory ? { memberDirectory, memberPath: paths.join(root, memberDirectory) } : {}),
    ...(card ? { personalWorkspace: card.cwd } : {}),
    nativeAccess: remote
      ? Boolean(card && store && employeeSettings(store, card).hostId === info.storage?.hostId)
      : !card || (Boolean(store) && employeeSettings(store!, card).mode !== 'cloud' && card.kind !== 'cloud-native-worker'),
    policy: info.kind === 'group'
      ? 'Group files are shared conversation content, not employee workspaces. Every member has equal file rights. Employees keep only their assigned execution workspace; joining never creates a member folder or changes the execution directory. Existing shared files remain in place.'
      : 'Authorized channel members read shared files and edit their own named subfolder; user and Secretary administer all content. Existing paths remain stable.',
  }
}

export function sharedRelativePath(value: unknown = '.'): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\') || path.isAbsolute(value)) {
    throw Error('Use a relative shared file path')
  }
  const result = value.startsWith(WORKSPACE_FILE_PREFIX) ? value.slice(WORKSPACE_FILE_PREFIX.length) : value
  if (result.split('/').some((part) => part === '..' || isReservedEntryName(part))) {
    throw Error('Shared file path is reserved or outside the workspace')
  }
  return path.posix.normalize(result)
}

function noLinks(root: string, value: string): string {
  const resolved = workspacePath(root, value)
  let current = root
  for (const part of path.relative(root, resolved).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw Error('Shared files cannot follow symbolic links')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return resolved
}

/** One endpoint for local and host-backed group/channel files, with membership checked for every I/O. */
export function conversationFileEndpoint(conversation: string, value: string, destination = false): FileEndpoint {
  const info = allowed(conversation)
  const { root, data, remote } = layout(info)
  const file = remote ? sharedRelativePath(value) : directoryPath(root, sharedRelativePath(value))
  const principal = requestContext().principal, context = requestContext()
  const binding = JSON.stringify(info.storage ?? null)
  const hostStamp = remote ? getCloudHost(info.storage!.hostId!).updatedAt : undefined

  const writable = (candidate: string) => {
    if (info.kind === 'group' || isAppAdministrator(principal) || principal.kind !== 'agent') return
    const own = data.members[principal.employeeId]
    if (own && candidate.replace(/^\.\//, '').split('/')[0] === own) return
    throw Error('Only your named conversation subfolder is writable; user and Secretary manage shared files')
  }

  const validateSync = (operation: string, args: Record<string, any>) =>
    withCaller(context, () => {
      const current = allowed(info.conversation)
      if (
        JSON.stringify(current.storage ?? null) !== binding ||
        (remote && getCloudHost(current.storage!.hostId!).updatedAt !== hostStamp) ||
        (remote && JSON.stringify(cloudHostTarget(current.storage!.hostId!, root)) !== JSON.stringify(remote))
      ) {
        throw Error('Shared storage changed; retry the operation')
      }
      if (!remote) {
        noLinks(root, String(args.path ?? file))
        if (args.to !== undefined) noLinks(root, String(args.to))
      }
      if (destination) {
        writable(String(args.path ?? file))
        if (args.to !== undefined) {
          if (operation === 'same-host-copy') {
            if (!String(args.to).split('/').some((part) => /^\.agents-transfer-[a-f0-9-]{36}$/.test(part))) {
              throw Error('Invalid same-host-copy staging path')
            }
          } else {
            sharedRelativePath(String(args.to))
            writable(String(args.to))
            if (info.kind === 'channel' && operation === 'copy-commit' && Object.values(data.members).includes(String(args.to))) {
              throw Error('Named member workspace identities cannot be replaced')
            }
          }
        }
      }
    })

  const validate = (operation: string, args: Record<string, any>): void | Promise<void> => {
    validateSync(operation, args)
    if (remote && info.kind === 'channel') return ensureRemoteChannelMemberDirs(info, remote, data.members)
  }

  if (destination) writable(file)

  const read = info.kind === 'group' || (info.kind === 'channel' && Boolean(remote))
    ? async (operation: string, args: Record<string, any>) =>
        withCaller(context, async () => {
          await validate(operation, args)
          const connId = (info.kind === 'group' ? 'group-files-' : 'channel-files-') + info.id
          const io = (method: string, input: Record<string, any>) =>
            remote
              ? remoteFiles(connId, remote, method, { ...input, strictLinks: true })
              : Promise.resolve(workspaceFiles(root, method, { ...input, literalPaths: true }, { by: input.by, keepReceipt: input.keepReceipt, expectedVersion: input.expectedVersion }))
          const result = await io(operation, args)
          if (operation === 'move' && info.kind === 'group') {
            try {
              moveGroupFileReferences(info.id, args.path, args.to, (v) => (remote ? v : directoryPath(root, v)))
            } catch (error) {
              try { await io('move', { path: args.to, to: args.path }) }
              catch { throw Error('The file moved, but its references could not be saved. The file is retained at ' + args.to + '. Refresh before retrying.') }
              throw error
            }
          }
          validateSync(operation, args)
          return result
        })
    : undefined

  return { root, path: file, ...(remote ? { remote } : {}), ...(read ? { read } : {}), changed: () => sharedFilesChanged(info.conversation), validate }
}

export async function sharedFileIO(end: FileEndpoint, operation: string, args: Record<string, any> = {}) {
  await end.validate?.(operation, args)
  const payload = end.allowManagedChannel && end.remote ? { ...args, allowManagedChannel: true } : args
  return end.read
    ? end.read(operation, payload)
    : end.remote
      ? remoteFiles('shared-file-io', end.remote, operation, payload)
      : workspaceFiles(end.root, operation, payload, { by: args.by, keepReceipt: args.keepReceipt, expectedVersion: args.expectedVersion })
}

export async function conversationFile(args: Record<string, any>) {
  authorize('conversation.file', args)
  if (args.operation !== 'move' || !String(args.conversation).startsWith('group:')) return performConversationFile(args)
  return withGroupFileMutation(args.conversation, async () => {
    const info = allowed(args.conversation)
    const { root, remote } = layout(info)
    const from = remote ? sharedRelativePath(args.path) : directoryPath(root, sharedRelativePath(args.path))
    const to = remote ? sharedRelativePath(args.to) : directoryPath(root, sharedRelativePath(args.to))
    const result = await performConversationFile(args, false)
    if (!remote) {
      try {
        moveGroupFileReferences(info.id, from, to, (value) => directoryPath(root, value))
      } catch (error) {
        try { await performConversationFile({ conversation: args.conversation, operation: 'move', path: to, to: from }, false) }
        catch { throw Error('The file moved, but its references could not be saved. The file is retained at ' + to + '. Refresh before retrying.') }
        throw error
      }
    }
    sharedFilesChanged(info.conversation)
    return result
  })
}

async function performConversationFile(args: Record<string, any>, notify = true) {
  authorize('conversation.file', args)
  const info = allowed(args.conversation)
  const { root, data, remote } = layout(info)
  const principal = requestContext().principal, operation = args.operation
  const operations = {
    list: 'list', read: 'read', image: 'read-image', info: 'copy-info', chunk: 'copy-read',
    write: 'write', mkdir: 'mkdir', move: 'move', trash: 'trash', restore: 'restore',
  } as const
  if (!Object.hasOwn(operations, operation)) throw Error('Choose a supported shared file operation')
  const writing = ['write', 'mkdir', 'move', 'trash', 'restore'].includes(operation)
  const rootRestore = operation === 'restore' && typeof args.id === 'string' && args.id.startsWith('root:')
  const file = remote ? sharedRelativePath(args.path ?? '.') : directoryPath(root, sharedRelativePath(args.path ?? '.'))
  const target = args.to === undefined ? undefined : remote ? sharedRelativePath(args.to) : directoryPath(root, sharedRelativePath(args.to))

  if (operation === 'write' && (typeof args.content !== 'string' || Buffer.byteLength(args.content) > 4 * 1024 * 1024)) {
    throw Error('Shared text writes must be at most 4 MiB')
  }

  const own = !isAppAdministrator(principal) && principal.kind === 'agent' ? data.members[principal.employeeId] : undefined
  if (info.kind !== 'group' && writing && !isAppAdministrator(principal) && principal.kind === 'agent' && !own) {
    throw Error('Only your named conversation subfolder is writable; user and Secretary manage shared files')
  }
  if (info.kind !== 'group' && operation === 'mkdir' && !isAppAdministrator(principal) && principal.kind === 'agent' && !file.startsWith(own + '/')) {
    throw Error('Create directories inside your own member workspace')
  }
  if (info.kind === 'channel' && writing && operation !== 'restore' && (Object.values(data.members).includes(file) || (target !== undefined && Object.values(data.members).includes(target)))) {
    throw Error('Named employee workspace folders cannot be replaced, renamed or removed')
  }

  if (remote) {
    if (info.kind === 'channel') await ensureRemoteChannelMemberDirs(info, remote, data.members)
    const id = rootRestore ? args.id.slice(5) : args.id
    let end: FileEndpoint, effectivePath = file
    if (operation === 'restore') {
      if (rootRestore && info.kind !== 'group' && !isAppAdministrator(principal)) throw Error('Only the user or Secretary may restore root files')
      const receipt = await sharedFileIO(conversationFileEndpoint(info.conversation, '.', false), 'trash-info', { id })
      const restoredRel = sharedRelativePath(receipt.path)
      if (info.kind === 'channel' && Object.values(data.members).includes(restoredRel)) throw Error('Cannot restore a managed workspace identity')
      end = conversationFileEndpoint(info.conversation, restoredRel, true)
      effectivePath = restoredRel
    } else {
      end = conversationFileEndpoint(info.conversation, file, writing)
      if (target !== undefined) await conversationFileEndpoint(info.conversation, target, true).validate?.(operation, { path: target })
    }
    const result = await sharedFileIO(end, operations[operation as keyof typeof operations], {
      ...args, path: effectivePath, ...(target ? { to: target } : {}), ...(id ? { id } : {}),
      offset: args.offset ?? 0, length: 262144, by: principal,
    })
    if (writing && notify) sharedFilesChanged(info.conversation)
    if (operation === 'list') {
      const memberFolders = Object.values(data.members)
      return {
        ...result, path: result.path === '.' ? '' : result.path,
        entries: result.entries
          .filter((entry: any) => !isReservedEntryName(String(entry.name)))
          .map((entry: any) => {
            const entryPath = String(entry.path ?? entry.name).replaceAll('\\', '/')
            return {
              ...entry, path: entryPath,
              managed: info.kind === 'channel' && memberFolders.includes(entryPath),
              writable: info.kind === 'group' || isAppAdministrator(principal) || (Boolean(own) && entryPath.split('/')[0] === own),
            }
          }),
      }
    }
    if (operation === 'trash') return info.kind === 'group' || isAppAdministrator(principal) ? { ...result, id: 'root:' + result.id } : result
    return result
  }

  if (rootRestore) {
    if (info.kind !== 'group' && !isAppAdministrator(principal)) throw Error('Only the user or Secretary may restore root files')
    const id = args.id.slice(5)
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid trash identity')
    const original = JSON.parse(fs.readFileSync(noLinks(root, '.aexus-bot/trash/' + id + '.json'), 'utf8')).path
    if (
      typeof original !== 'string' ||
      (info.kind !== 'group' && sharedRelativePath(original).split('/').length !== 1) ||
      (info.kind === 'channel' && Object.values(data.members).includes(original)) ||
      (info.kind !== 'group' && !fs.lstatSync(noLinks(root, '.aexus-bot/trash/' + id)).isFile())
    ) {
      throw Error('Cannot restore a managed workspace identity')
    }
    await conversationFileEndpoint(info.conversation, original, true).validate?.(operation, { path: original })
  }

  const end = conversationFileEndpoint(
    info.conversation,
    operation === 'restore' && info.kind !== 'group' && !isAppAdministrator(principal) && principal.kind === 'agent' && !rootRestore ? own! : file,
    writing,
  )
  if (target !== undefined) conversationFileEndpoint(info.conversation, target, true)
  await end.validate?.(operation, { ...(operation === 'restore' ? {} : { path: file }), ...(target !== undefined ? { to: target } : {}) })

  const rootWrite = writing && info.kind === 'group'
  const useOwn = writing && Boolean(own) && info.kind !== 'group'
  const subroot = useOwn ? path.join(root, own!) : root
  const strip = (value: string) => (useOwn ? path.relative(subroot, path.join(root, value)) : value)
  const result = workspaceFiles(subroot, operations[operation as keyof typeof operations], {
    ...args,
    ...(rootRestore ? { id: args.id.slice(5) } : {}),
    path: operation === 'restore' ? '.' : strip(file),
    ...(target ? { to: strip(target) } : {}),
    offset: args.offset ?? 0,
    length: 262144,
    ...(info.kind === 'group' || (info.kind === 'channel' && !useOwn) ? { literalPaths: true } : {}),
  })
  if (writing && notify) sharedFilesChanged(info.conversation)
  if (operation === 'info') return { ...result, version: fileVersion(noLinks(root, file)) }
  if (operation === 'list') {
    const memberFolders = Object.values(data.members)
    return {
      ...result, path: (result.path ?? '').split(path.sep).join('/'),
      entries: result.entries!
        .filter((entry: { name: string }) => !isReservedEntryName(entry.name))
        .map((entry: { path: string }) => {
          const normPath = entry.path.split(path.sep).join('/')
          return {
            ...entry, path: normPath,
            managed: info.kind === 'channel' && memberFolders.includes(normPath),
            writable: info.kind === 'group' || isAppAdministrator(principal) || normPath.split('/')[0] === own,
          }
        }),
    }
  }
  if (operation === 'trash' && rootWrite) return { ...result, id: 'root:' + result.id }
  return result.path ? { ...result, path: (useOwn ? [own, result.path].join('/') : result.path).split(path.sep).join('/') } : result
}

export function conversationWorkspaceRequest(
  command: string, args: Record<string, any>, resolveEndpoint: (location: FileLocation, destination: boolean) => FileEndpoint,
) {
  authorize(command, args)
  const principal = requestContext().principal
  const contract = CONVERSATION_WORKSPACE_COMMANDS.find((value) => value.name === command)
  if (!contract) throw Error('Unknown conversation workspace command')
  for (const key of ['create', 'hidden', 'cancel']) {
    if (args[key] !== undefined && typeof args[key] !== 'boolean') throw Error(key + ' must be boolean')
  }
  for (const key of Object.keys(args)) {
    if (args[key] !== undefined && !Object.hasOwn(contract.inputSchema.properties, key)) throw Error('Unknown shared workspace field: ' + key)
  }
  if (command === 'conversation.file') return conversationFile(args)
  if (command === 'conversation.workspace') {
    const info = allowed(args.conversation)
    const employee = args.employee ?? (!isAppAdministrator(principal) && principal.kind === 'agent' ? principal.employeeId : undefined)
    if (!isAppAdministrator(principal) && principal.kind === 'agent' && employee !== principal.employeeId) throw Error('Choose your own employee identity')
    return workspaceForMember(info.conversation, employee)
  }
  if (command === 'conversation.workspaces') {
    const employee = args.employee ?? (!isAppAdministrator(principal) && principal.kind === 'agent' ? principal.employeeId : undefined)
    if (!isAppAdministrator(principal) && principal.kind === 'agent' && employee !== principal.employeeId) throw Error('Choose your own employee identity')
    if (employee && !activeEmployeeIds().has(employee)) throw Error('Unknown employee')
    const refs = [...catalogReadOnly().groups.map((g) => 'group:' + g.id), ...all('SELECT id FROM channels').map((c) => 'channel:' + c.id)]
    return refs.filter((ref) => !employee || identity(ref).memberIds.includes(employee)).map((ref) => workspaceForMember(allowed(ref).conversation, employee))
  }
  if (command === 'conversation.copy') {
    const endpoint = (value: any, destination: boolean): { ref: FileLocation; endpoint: FileEndpoint } => {
      if (
        !value || typeof value !== 'object' ||
        Object.keys(value).some((key) => !['conversation', 'employee', 'path'].includes(key)) ||
        Boolean(value.conversation) === Boolean(value.employee)
      ) {
        throw Error('A copy location needs conversation or employee, and path')
      }
      if (value.conversation) {
        return { ref: { conversation: value.conversation, path: sharedRelativePath(value.path) }, endpoint: conversationFileEndpoint(value.conversation, value.path, destination) }
      }
      const employee = value.employee === 'self' && principal.kind === 'agent' ? principal.employeeId : value.employee
      if (typeof employee !== 'string' || (!isAppAdministrator(principal) && principal.kind === 'agent' && employee !== principal.employeeId)) {
        throw Error('Copies may use only your own personal workspace')
      }
      const ref = { employee, path: sharedRelativePath(value.path) }
      const base = resolveEndpoint(ref, destination), context = requestContext()
      return {
        ref,
        endpoint: {
          ...base,
          validate: () =>
            withCaller(context, () => {
              authorize(command, args)
              const current = resolveEndpoint(ref, destination)
              if (current.root !== base.root || JSON.stringify(current.remote) !== JSON.stringify(base.remote)) {
                throw Error('Personal workspace changed during transfer')
              }
            }),
        },
      }
    }
    if (args.from?.conversation && args.from.conversation !== args.to?.conversation) requireGroupExport(args.from.conversation)
    if (!args.from?.conversation && !args.to?.conversation) throw Error('Choose at least one shared conversation workspace')
    const from = endpoint(args.from, false), to = endpoint(args.to, true)
    const job = startTransfer(from.ref, to.ref, from.endpoint, to.endpoint)
    copies.set(job.id, owner())
    if (copies.size > 200) {
      for (const id of copies.keys()) {
        if (copies.size <= 200) break
        try { if (['completed', 'failed', 'cancelled'].includes(getTransfer(id).state)) copies.delete(id) } catch { copies.delete(id) }
      }
    }
    return job
  }
  if (command === 'conversation.transfer') {
    if (copies.get(args.id) !== owner()) throw Error('Unknown shared copy for this caller')
    return args.cancel ? cancelTransfer(args.id) : getTransfer(args.id)
  }
  throw Error('Unknown conversation workspace command')
}

/** Publish stable shared-file references; bytes are fetched only when a recipient chooses. */
export function sharedAttachmentPaths(conversation: string, paths: unknown): string[] {
  const files = attachmentPaths(paths)
  if (!files.length) return []
  const { root, remote } = layout(allowed(conversation))
  return files.map(file => {
    const raw = file.startsWith(WORKSPACE_FILE_PREFIX) ? sharedRelativePath(file) : file
    return WORKSPACE_FILE_PREFIX + sharedRelativePath(attachmentLocation(root, raw, remote?.os).workspacePath)
  })
}

export async function sharedAttachments(conversation: string, images: unknown, files: unknown): Promise<MessageAttachment[]> {
  const photos = sharedAttachmentPaths(conversation, images), documents = sharedAttachmentPaths(conversation, files)
  if (!photos.length && !documents.length) return []
  const read = async (value: string, kind: 'image' | 'file') => {
    const end = conversationFileEndpoint(conversation, value)
    const img = kind === 'image' ? await sharedFileIO(end, 'read-image', { path: end.path }) : undefined
    const dims = img
      ? typeof img.width === 'number' && typeof img.height === 'number'
        ? { width: img.width, height: img.height }
        : typeof img.data === 'string' ? imageDimensions(Buffer.from(img.data, 'base64')) : undefined
      : undefined
    return attachmentInfo(value, await sharedFileIO(end, 'copy-info', { path: end.path }), kind, img?.mimeType, dims, attachmentLocation(end.root, end.path, end.remote?.os))
  }
  return Promise.all([...photos.map((value) => read(value, 'image')), ...documents.map((value) => read(value, 'file'))])
}
