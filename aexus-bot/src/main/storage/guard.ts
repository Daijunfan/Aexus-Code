import fs from 'node:fs'
import path from 'node:path'
import type { LibraryDomainId } from '../../shared/library-api'
import { APP_HOME } from '../../shared/protocol'
import type { Store } from '../../shared/types'
import { catalogReadOnly as chatCatalog } from '../chat-group-store'
import { directMediaRoot } from '../direct-messages'
import { isInside } from '../fs/path-guard'
import { sharedDirectory } from '../shared-directory'
import { readStoreReadOnly } from '../store'
import { centralizedWorkspacesRoot } from '../workspaces'

export { formatBytes } from '../../shared/format/bytes'
export { resolveSafePath } from '../fs/path-guard'

export function insideOrEqual(root: string, candidate: string): boolean {
  return isInside(root, candidate, { allowEqual: true, realpath: true })
}

export function localEmployeeWorkspace(card: { id: string; cwd?: string; kind?: string }): string | undefined {
  if (!card.cwd || card.kind === 'cloud-native-worker') return undefined
  if (!path.isAbsolute(card.cwd)) return undefined
  return card.cwd
}

export function requireWorkspaceRoot(_store: Readonly<Store>, card: { id: string; cwd?: string; kind?: string }): string {
  const root = localEmployeeWorkspace(card)
  if (!root) throw Error(`Employee ${card.id} has no local workspace root`)
  return root
}

/** IRON SECURITY LAW: prevent any Employee from touching another employee's workspace or private storage. */
export function assertNotOtherEmployeePath(targetPath: string, actorEmployeeId?: string): void {
  const store = readStoreReadOnly()
  const resolved = fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : path.resolve(targetPath)
  for (const card of store.sessions) {
    if (card.deleting) continue
    if (actorEmployeeId && card.id === actorEmployeeId) continue
    const roots: string[] = []
    try {
      const ws = localEmployeeWorkspace(card)
      if (ws && fs.existsSync(ws)) roots.push(fs.realpathSync(ws))
      else if (ws) roots.push(path.resolve(ws))
    } catch {}
    const dm = directMediaRoot(card.id)
    if (fs.existsSync(dm)) roots.push(fs.realpathSync(dm))
    else roots.push(path.resolve(dm))

    for (const otherRoot of roots) {
      if (insideOrEqual(otherRoot, resolved) || insideOrEqual(resolved, otherRoot)) {
        throw Object.assign(
          Error('Forbidden: an employee may never inspect, modify or clean another employee workspace or private storage'),
          { code: 'CROSS_EMPLOYEE_STORAGE_FORBIDDEN' },
        )
      }
    }
  }
}

export function localGroupStorageRoot(group: { id: string; storage?: { kind?: string; directory?: string } }): string | undefined {
  if (group.storage?.kind === 'remote') return undefined
  if (group.storage?.kind === 'local' && group.storage.directory && path.isAbsolute(group.storage.directory)) {
    return group.storage.directory
  }
  const managed = path.join(APP_HOME, 'conversation-workspaces', 'group', group.id)
  if (fs.existsSync(managed)) return managed
  return undefined
}

export function domainRootForPath(domain: LibraryDomainId, targetPath: string): string {
  if (domain === 'shared') return sharedDirectory()
  if (domain === 'privateChats') {
    const convDirectRoot = path.join(APP_HOME, 'conversation-workspaces', 'direct')
    const abs = fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : path.resolve(targetPath)
    if (fs.existsSync(convDirectRoot) && insideOrEqual(fs.realpathSync(convDirectRoot), abs)) return convDirectRoot
    return path.join(APP_HOME, 'direct')
  }
  if (domain === 'groupsAndChannels') {
    const chatsRoot = path.join(APP_HOME, 'chats')
    const channelsRoot = path.join(APP_HOME, 'channels')
    const convGroupsRoot = path.join(APP_HOME, 'conversation-workspaces', 'group')
    const workspacesRoot = centralizedWorkspacesRoot(readStoreReadOnly())
    const managedBuckets = ['groups', 'bot-channels', 'channels'].map((sub) => path.join(workspacesRoot, sub))
    const abs = fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : path.resolve(targetPath)
    if (fs.existsSync(channelsRoot) && insideOrEqual(fs.realpathSync(channelsRoot), abs)) return channelsRoot
    if (fs.existsSync(convGroupsRoot) && insideOrEqual(fs.realpathSync(convGroupsRoot), abs)) return convGroupsRoot
    for (const grp of chatCatalog().groups) {
      const grpRoot = localGroupStorageRoot(grp)
      if (grpRoot && insideOrEqual(fs.existsSync(grpRoot) ? fs.realpathSync(grpRoot) : path.resolve(grpRoot), abs)) {
        return grpRoot
      }
    }
    for (const bucket of managedBuckets) {
      if (fs.existsSync(bucket) && insideOrEqual(fs.realpathSync(bucket), abs)) return bucket
    }
    return chatsRoot
  }
  if (domain === 'employees') {
    const store = readStoreReadOnly()
    const abs = fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : path.resolve(targetPath)
    for (const emp of store.sessions.filter((c) => !c.deleting)) {
      const ws = localEmployeeWorkspace(emp)
      if (ws && insideOrEqual(fs.existsSync(ws) ? fs.realpathSync(ws) : path.resolve(ws), abs)) return ws
    }
    throw Error('targetPath does not belong to any known employee workspace')
  }
  throw Error('Local root resolution not applicable for domain: ' + domain)
}
