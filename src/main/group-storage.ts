import fs from 'node:fs'
import path from 'node:path'
import {
  allocateUniqueSlug,
  allocateUniqueSlugSync,
  normalizeFolderSlug,
} from '../shared/directory-names'
import type { ChatGroupKind } from '../shared/chat-groups'
import {
  storageFolderName,
  type GroupStorage,
  type StorageFolderInput,
} from '../shared/storage-folder'
import { requireAppAdministrator } from './application-authority'
import { catalogReadOnly as chatGroupsReadOnly } from './chat-group-store'
import { cloudHostTarget } from './cloud-hosts'
import { readStoreReadOnly } from './store'
import { closeRemote, remoteFiles } from './tunnel'
import {
  assertSafeStorageDirectoryPath,
  defaultLocalEntityRoot,
  entityBucketSubdir,
  invalidateWorkspacePathCache,
} from './workspaces'

/**
 * Normalize top-level shorthand (`hostId`, `storageDir`, `folderName`) or nested `storage`
 * on `chat.create` into a single `StorageFolderInput` (or `undefined` when omitted).
 */
export function normalizeGroupStorageInput(args: Record<string, any>): StorageFolderInput | undefined {
  const hasTopLevel =
    args.hostId !== undefined || args.storageDir !== undefined || args.folderName !== undefined
  if (args.storage !== undefined && hasTopLevel) {
    throw Error('Provide either storage or top-level hostId/storageDir/folderName, not both')
  }
  if (args.storage !== undefined) {
    const raw = args.storage as StorageFolderInput & { hostId?: string | null }
    const cleanHost = typeof raw.hostId === 'string' && raw.hostId.trim() ? raw.hostId.trim() : undefined
    return {
      mode: raw.mode,
      ...(cleanHost ? { hostId: cleanHost } : {}),
      ...(raw.directory !== undefined ? { directory: raw.directory } : {}),
      ...(raw.folderName !== undefined ? { folderName: raw.folderName } : {}),
    }
  }
  if (!hasTopLevel) return undefined
  const cleanHost = typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : undefined
  const cleanDir = typeof args.storageDir === 'string' && args.storageDir.trim() ? args.storageDir.trim() : undefined
  const cleanFolder = typeof args.folderName === 'string' && args.folderName.trim() ? args.folderName.trim() : undefined
  const mode: 'create' | 'bind' = cleanDir && !cleanFolder ? 'bind' : 'create'
  return {
    mode,
    ...(cleanHost ? { hostId: cleanHost } : {}),
    ...(cleanDir ? { directory: cleanDir } : {}),
    ...(cleanFolder ? { folderName: cleanFolder } : {}),
  }
}

/**
 * Resolve & create/bind a dedicated storage folder for a Group or Bot Channel.
 * - Default Local root: `<workspacesRoot>/<groups|bot-channels>/<unique-english-slug>`
 * - Default Cloud root: `<host.defaultDirectory>/<groups|bot-channels>/<unique-english-slug>`
 * - Subsequent display renames never move shared files.
 */
export async function prepareGroupStorage(
  id: string,
  name: string,
  input?: StorageFolderInput,
  kind: ChatGroupKind = 'group',
): Promise<GroupStorage> {
  if (input) requireAppAdministrator()
  const entityKind = kind === 'channel' ? ('bot-channel' as const) : ('group' as const)
  const bucket = entityBucketSubdir(entityKind)!
  const fallback = kind === 'channel' ? 'channel' : 'group'
  const mode = input?.mode ?? 'create'
  const explicitFolderName = input?.folderName?.trim()
  if (mode === 'bind' && input?.folderName !== undefined) {
    throw Error('Folder name applies only when creating a folder')
  }
  if (mode === 'bind' && !input?.directory) {
    throw Error('Choose an existing storage folder')
  }

  const baseSlug = normalizeFolderSlug(name, fallback, 64)

  if (input?.hostId) {
    const hostId = input.hostId
    const session = 'group-storage-create-' + id
    try {
      if (mode === 'bind') {
        const target = cloudHostTarget(hostId, input.directory)
        const result = await remoteFiles(session, target, 'directory', { path: '.' })
        return { kind: 'remote', hostId, directory: result.path } satisfies GroupStorage
      }
      let parentTarget = cloudHostTarget(hostId, input.directory)
      const paths = parentTarget.os === 'windows' ? path.win32 : path.posix
      if (!input.directory) {
        const bucketRes = await remoteFiles(session, parentTarget, 'directory', {
          path: bucket,
          create: true,
          exclusive: false,
        })
        parentTarget = cloudHostTarget(hostId, bucketRes.path)
      }
      let folderName: string
      if (explicitFolderName) {
        folderName = storageFolderName(explicitFolderName)
      } else {
        const usedRemote = new Set(
          chatGroupsReadOnly()
            .groups.filter((g) => g.id !== id && g.storage?.kind === 'remote' && g.storage.hostId === hostId)
            .map((g) => paths.resolve(g.storage!.directory)),
        )
        folderName = await allocateUniqueSlug(
          baseSlug,
          async (candidate) => {
            const full = paths.resolve(parentTarget.directory, candidate)
            if (usedRemote.has(full)) return true
            try {
              const info = await remoteFiles(session, parentTarget, 'copy-info', { path: candidate })
              return Boolean(info?.exists)
            } catch {
              return false
            }
          },
          id,
        )
      }
      const result = await remoteFiles(session, parentTarget, 'directory', {
        path: folderName,
        create: true,
        exclusive: true,
      })
      return { kind: 'remote', hostId, directory: result.path } satisfies GroupStorage
    } finally {
      closeRemote(session)
    }
  }

  const defaultParent = defaultLocalEntityRoot(readStoreReadOnly(), entityKind)
  const parent = input?.directory ?? defaultParent
  if (!path.isAbsolute(parent) || /[\0\r\n]/.test(parent)) {
    throw Error('Choose an absolute folder on the Core host')
  }
  assertSafeStorageDirectoryPath(parent, {
    label: 'Group storage',
    rawInputPath: parent,
    allowHomeRoot: mode === 'create',
  })
  if (!input?.directory) fs.mkdirSync(defaultParent, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(parent, { throwIfNoEntry: false })
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    throw Error('Choose an existing physical parent folder')
  }
  const realParent = fs.realpathSync(parent)
  assertSafeStorageDirectoryPath(realParent, {
    label: 'Group storage',
    rawInputPath: parent,
    allowHomeRoot: mode === 'create',
  })

  if (mode === 'bind') {
    return { kind: 'local', directory: realParent } satisfies GroupStorage
  }

  let folderName: string
  if (explicitFolderName) {
    folderName = storageFolderName(explicitFolderName)
  } else {
    const usedLocal = new Set(
      chatGroupsReadOnly()
        .groups.filter((g) => g.id !== id && g.storage?.kind === 'local' && g.storage.directory)
        .map((g) => (fs.existsSync(g.storage!.directory) ? fs.realpathSync(g.storage!.directory) : path.resolve(g.storage!.directory))),
    )
    folderName = allocateUniqueSlugSync(
      baseSlug,
      (candidate) => {
        const full = path.join(realParent, candidate)
        return usedLocal.has(full) || fs.existsSync(full)
      },
      id,
    )
  }

  const directory = path.join(realParent, folderName)
  assertSafeStorageDirectoryPath(directory, {
    label: 'Group storage',
    rawInputPath: directory,
    allowHomeRoot: false,
  })
  if (fs.existsSync(directory)) {
    throw Error('Folder already exists. Use the existing-folder option.')
  }
  fs.mkdirSync(directory, { mode: 0o700 })
  invalidateWorkspacePathCache(directory)
  return { kind: 'local', directory } satisfies GroupStorage
}
