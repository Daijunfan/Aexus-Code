import fs from 'node:fs'
import path from 'node:path'
import { APP_HOME } from '../shared/core-paths'
import { directoryName } from '../shared/directory-names'
import type { RemoteTarget } from '../shared/remote'
import type { GroupStorage } from '../shared/storage-folder'
import { atomicJson, readJson } from './atomic-file'
import { canonicalChannelId } from './channel-store'
import { getCloudHost } from './cloud-hosts'
import { employeeIndex } from './employee-index'
import { remoteFiles } from './tunnel'

export type ConversationIdentity = {
  conversation: string
  kind: 'group' | 'channel'
  id: string
  name: string
  memberIds: string[]
  storage?: GroupStorage
  storageUpdatedAt?: number
}

export type ConversationDirectory = {
  version: 1
  folderName: string
  members: Record<string, string>
}

const RESERVED_SHARED_NAMES = new Set(['.aexus-bot', '.margin-reader', '.aexus-channel'])
const REMOTE_MEMBER_DIR_CACHE_MAX = 1024
const REMOTE_MEMBER_DIR_CACHE_TTL_MS = 5 * 60_000

type CachedRemoteMemberDir = { expiresAt: number; channelId: string; hostId: string }

const provisionedRemoteMemberDirs = new Map<string, CachedRemoteMemberDir>()
const inFlightRemoteMemberDirs = new Map<string, Promise<void>>()
let globalCacheGeneration = 0
const channelCacheGenerations = new Map<string, number>()
const hostCacheGenerations = new Map<string, number>()

export function isReservedEntryName(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    RESERVED_SHARED_NAMES.has(lower) ||
    lower.startsWith('.agents-transfer-') ||
    lower.startsWith('.aexus-channel-migrate-') ||
    lower.startsWith('.aexus-migrate-')
  )
}

export const safeWorkspaceFolderName = (value: string): string => {
  const name = Array.from(value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[. ]+$/g, '').trim()).slice(0, 90).join('')
  return !name || /^\.+$/.test(name)
    ? 'Untitled'
    : /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? '_' + name : name
}

export function isValidDirectoryMetadata(value: unknown): value is ConversationDirectory {
  return (
    Boolean(value) && typeof value === 'object' && (value as ConversationDirectory).version === 1 &&
    typeof (value as ConversationDirectory).folderName === 'string' &&
    Boolean((value as ConversationDirectory).members) &&
    typeof (value as ConversationDirectory).members === 'object' &&
    !Array.isArray((value as ConversationDirectory).members)
  )
}

export function ensurePhysicalDirectory(root: string, create = true): string {
  try {
    const stat = fs.lstatSync(root)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('Shared workspace directory was replaced')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (create) fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  return root
}

function allocateChannelMemberSubdir(members: Record<string, string>, employeeId: string, title: string, localRoot?: string): string {
  const baseName = directoryName(title, 'employee')
  const used = new Set(Object.values(members).map((v) => v.toLocaleLowerCase()))
  const conflictsOnDisk = (cand: string, allowExistingPhysicalDir: boolean): boolean => {
    if (!localRoot || !fs.existsSync(path.join(localRoot, cand))) return false
    if (!allowExistingPhysicalDir) return true
    try {
      const st = fs.lstatSync(path.join(localRoot, cand))
      return st.isSymbolicLink() || !st.isDirectory()
    } catch { return true }
  }
  let candidate = baseName, index = 1
  if (!used.has(candidate.toLocaleLowerCase()) && !conflictsOnDisk(candidate, true)) return candidate
  do {
    candidate = baseName.slice(0, 60) + '-' + employeeId.slice(-8).replace(/[^a-z0-9]/gi, '') + (index++ > 1 ? '-' + index : '')
  } while (used.has(candidate.toLocaleLowerCase()) || conflictsOnDisk(candidate, false))
  return candidate
}

export function resolveChannelMemberSubdirs(
  info: ConversationIdentity, root: string, remote: RemoteTarget | undefined, create: boolean,
): Record<string, string> {
  const appBase = fs.existsSync(APP_HOME) ? fs.realpathSync(APP_HOME) : path.resolve(APP_HOME)
  const manifestDir = path.join(appBase, 'conversation-workspaces', 'channel-storage')
  const manifestFile = path.join(manifestDir, `${info.id}.json`)
  if (fs.existsSync(manifestFile) && fs.lstatSync(manifestFile).isSymbolicLink()) {
    throw Error('Shared workspace metadata cannot be a symlink')
  }

  const legacyFile = path.join(appBase, 'conversation-workspaces', 'channel', info.id, 'workspace.json')
  if (!fs.existsSync(manifestFile) && !fs.existsSync(legacyFile) && info.memberIds.length === 0) return {}

  const paths = remote ? (remote.os === 'windows' ? path.win32 : path.posix) : path
  const defaultFolderName = safeWorkspaceFolderName(paths.basename(root) || directoryName(info.name, 'conversation'))
  const seedMembers = (): Record<string, string> => {
    if (fs.existsSync(legacyFile) && !fs.lstatSync(legacyFile).isSymbolicLink()) {
      const legacy = readJson<ConversationDirectory | undefined>(legacyFile, () => undefined, isValidDirectoryMetadata)
      if (legacy?.members) return { ...legacy.members }
    }
    return {}
  }

  const existed = fs.existsSync(manifestFile)
  const data = readJson<ConversationDirectory>(
    manifestFile, () => ({ version: 1, folderName: defaultFolderName, members: seedMembers() }), isValidDirectoryMetadata,
  )
  if (Object.values(data.members).some((name) => typeof name !== 'string' || safeWorkspaceFolderName(name) !== name || isReservedEntryName(name))) {
    throw Error('Invalid shared workspace directory metadata')
  }

  const cards = employeeIndex()
  let changed = !existed && (Object.keys(data.members).length > 0 || info.memberIds.length > 0)
  for (const id of info.memberIds) {
    if (!data.members[id]) {
      data.members[id] = allocateChannelMemberSubdir(data.members, id, cards.get(id)?.title ?? id, remote ? undefined : root)
      changed = true
    }
    if (!remote) ensurePhysicalDirectory(path.join(root, data.members[id]), create)
  }

  if (changed && create) {
    fs.mkdirSync(manifestDir, { recursive: true, mode: 0o700 })
    atomicJson(manifestFile, { ...data, folderName: defaultFolderName })
  }
  return data.members
}

export function allocateLegacyLocalChannelSubdirs(
  info: ConversationIdentity, file: string, data: ConversationDirectory, root: string, create: boolean,
): void {
  const cards = employeeIndex()
  let changed = !fs.existsSync(file)
  for (const id of info.kind === 'channel' ? info.memberIds : []) {
    if (!data.members[id]) {
      const name = directoryName(cards.get(id)!.title, 'employee')
      const used = new Set(Object.values(data.members).map((value) => value.toLocaleLowerCase()))
      let candidate = name, index = 1
      while (used.has(candidate.toLocaleLowerCase()) || fs.existsSync(path.join(root, candidate))) {
        candidate = name.slice(0, 60) + '-' + id.slice(-8).replace(/[^a-z0-9]/gi, '') + (index++ > 1 ? '-' + index : '')
      }
      data.members[id] = candidate
      changed = true
    }
    ensurePhysicalDirectory(path.join(root, data.members[id]), create)
  }
  if (changed && create) atomicJson(file, data)
}

const currentGenerationToken = (channelId: string, hostId: string) =>
  `${globalCacheGeneration}:${channelCacheGenerations.get(channelId) ?? 0}:${hostCacheGenerations.get(hostId) ?? 0}`

function rememberProvisionedDir(cacheKey: string, channelId: string, hostId: string): void {
  if (provisionedRemoteMemberDirs.has(cacheKey)) {
    provisionedRemoteMemberDirs.delete(cacheKey)
  } else if (provisionedRemoteMemberDirs.size >= REMOTE_MEMBER_DIR_CACHE_MAX) {
    const now = Date.now()
    for (const [k, v] of provisionedRemoteMemberDirs) {
      if (v.expiresAt <= now) provisionedRemoteMemberDirs.delete(k)
      if (provisionedRemoteMemberDirs.size < REMOTE_MEMBER_DIR_CACHE_MAX) break
    }
    if (provisionedRemoteMemberDirs.size >= REMOTE_MEMBER_DIR_CACHE_MAX) {
      const oldest = provisionedRemoteMemberDirs.keys().next().value
      if (oldest !== undefined) provisionedRemoteMemberDirs.delete(oldest)
    }
  }
  provisionedRemoteMemberDirs.set(cacheKey, { expiresAt: Date.now() + REMOTE_MEMBER_DIR_CACHE_TTL_MS, channelId, hostId })
}

export function invalidateRemoteMemberDirsCache(channelId?: string, hostId?: string): number {
  const rawChannel = channelId?.trim()
  const cid = rawChannel ? canonicalChannelId(rawChannel.startsWith('channel:') ? rawChannel.slice('channel:'.length) : rawChannel) : undefined
  const hid = hostId?.trim() || undefined

  if (!cid && !hid) {
    globalCacheGeneration += 1
    const count = provisionedRemoteMemberDirs.size
    provisionedRemoteMemberDirs.clear()
    inFlightRemoteMemberDirs.clear()
    return count
  }
  if (cid) channelCacheGenerations.set(cid, (channelCacheGenerations.get(cid) ?? 0) + 1)
  if (hid) hostCacheGenerations.set(hid, (hostCacheGenerations.get(hid) ?? 0) + 1)

  let removed = 0
  for (const [key, entry] of [...provisionedRemoteMemberDirs.entries()]) {
    if ((cid ? entry.channelId === cid : true) && (hid ? entry.hostId === hid : true)) {
      provisionedRemoteMemberDirs.delete(key)
      inFlightRemoteMemberDirs.delete(key)
      removed += 1
    }
  }
  return removed
}

export async function ensureRemoteChannelMemberDirs(
  info: ConversationIdentity, remote: RemoteTarget, members: Record<string, string>,
): Promise<void> {
  if (info.kind !== 'channel' || !info.storage?.hostId || info.memberIds.length === 0) return
  const hostId = info.storage.hostId
  const hostStamp = getCloudHost(hostId).updatedAt
  const storageDir = info.storage.directory
  const storageStamp = info.storageUpdatedAt ?? 0
  const connId = 'channel-files-' + info.id

  for (const id of info.memberIds) {
    const folder = members[id]
    if (!folder) continue
    const genToken = currentGenerationToken(info.id, hostId)
    const cacheKey = `${genToken}\0${info.id}\0${hostId}\0${hostStamp}\0${storageDir}\0${storageStamp}\0${remote.directory}\0${folder}`
    const cached = provisionedRemoteMemberDirs.get(cacheKey)
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        provisionedRemoteMemberDirs.delete(cacheKey)
        provisionedRemoteMemberDirs.set(cacheKey, cached)
        continue
      }
      provisionedRemoteMemberDirs.delete(cacheKey)
    }

    let pending = inFlightRemoteMemberDirs.get(cacheKey)
    if (!pending) {
      pending = (async () => {
        try {
          await remoteFiles(connId, remote, 'directory', { path: folder, create: true })
          if (currentGenerationToken(info.id, hostId) === genToken) rememberProvisionedDir(cacheKey, info.id, hostId)
        } catch (err) {
          provisionedRemoteMemberDirs.delete(cacheKey)
          throw err
        } finally {
          if (inFlightRemoteMemberDirs.get(cacheKey) === pending) inFlightRemoteMemberDirs.delete(cacheKey)
        }
      })()
      inFlightRemoteMemberDirs.set(cacheKey, pending)
    }
    await pending
  }
}
