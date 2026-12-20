import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { APP_HOME } from '../shared/protocol'
import { applicationRoot } from './resources'
import { employeeSettings, type TeamSettings } from '../shared/types'
import { readStoreReadOnly } from './store'
import { RESERVED_WORKSPACE_CONTAINERS } from '../shared/directory-names'
import { canonicalizePath } from './fs/path-guard'
import {
  centralizedWorkspacesRoot,
  cloudRelative,
  inside,
  invalidateWorkspacePathCache,
  isRemotePathInside,
  normalizeRemotePath,
} from './workspaces'
import { closeRemoteTarget, hostConnectionId, remoteFiles } from './tunnel'
import { cloudNativeTarget } from './cloud-native'
import { cloudHostTarget, expandHomePath, listCloudHosts } from './cloud-hosts'
import { catalogReadOnly as chatGroupsReadOnly } from './chat-group-store'
import { channelStorageSettings } from './channel-storage-transport'
import { all as queryChannelRows } from './channel-store'

function canonicalLocalPath(target: string): string {
  try {
    return canonicalizePath(target)
  } catch {
    return path.resolve(target)
  }
}

/** Called only by explicit card.remove --delete-workspace, before record removal. */
export async function removeEmployeeWorkspace(id: string, preview = false, removing = { employees: new Set([id]) }) {
  const store = readStoreReadOnly()
  const card = store.sessions.find((card) => card.id === id)
  if (!card) throw Error('Unknown employee')
  const legacyStore = store as { teamSettings?: Record<string, TeamSettings>; teamRoots?: Record<string, string> }
  const config = employeeSettings(store, card)
  const remote = config.mode === 'cloud'
  const sameHost = (other: TeamSettings) =>
    remote
      ? other.mode === 'cloud' &&
        ((!!config.hostId && other.hostId === config.hostId) ||
          (Boolean(config.remote?.host) &&
            other.remote?.host === config.remote?.host &&
            (other.remote?.port ?? 22) === (config.remote?.port ?? 22)))
      : other.mode !== 'cloud'
  const protectedPaths = store.sessions
    .filter((other) => !removing.employees.has(other.id) && sameHost(employeeSettings(store, other)))
    .map((other) => other.cwd)

  if (remote) {
    if (card.kind === 'cloud-native-worker') cloudNativeTarget(card)
    const baseRemote = config.remote ?? (config.hostId ? cloudHostTarget(config.hostId, card.remoteRoot ?? card.cwd) : undefined)
    if (!baseRemote) throw Error('云主机员工缺少主机连接配置')
    const remoteOs = baseRemote.os

    for (const host of listCloudHosts()) {
      const matchesHost =
        (Boolean(config.hostId) && host.id === config.hostId) ||
        (host.host === baseRemote.host && (host.port ?? 22) === (baseRemote.port ?? 22))
      if (matchesHost && host.defaultDirectory) protectedPaths.push(host.defaultDirectory)
      if (config.hostId && host.vm?.hypervisorId === config.hostId && host.vm.projectDirectory) {
        protectedPaths.push(host.vm.projectDirectory)
      }
    }
    for (const [teamName, ts] of Object.entries(legacyStore.teamSettings ?? {})) {
      if (!sameHost(ts)) continue
      if (ts.directory) protectedPaths.push(ts.directory)
      if (ts.remote?.directory) protectedPaths.push(ts.remote.directory)
      const legacyRoot = legacyStore.teamRoots?.[teamName]
      if (legacyRoot) protectedPaths.push(legacyRoot)
    }
    try {
      for (const grp of chatGroupsReadOnly().groups) {
        if (grp.storage?.kind === 'remote' && grp.storage.directory && config.hostId && grp.storage.hostId === config.hostId) {
          protectedPaths.push(grp.storage.directory)
        }
      }
    } catch {
      /* ignore */
    }
    try {
      const contentStorage = channelStorageSettings()
      if (contentStorage?.hostId && config.hostId && contentStorage.hostId === config.hostId && contentStorage.directory) {
        protectedPaths.push(contentStorage.directory)
      }
      for (const row of queryChannelRows('SELECT config FROM channel_storage')) {
        if (!row?.config) continue
        const parsed = JSON.parse(String(row.config))
        if (parsed?.kind === 'remote' && config.hostId && parsed.hostId === config.hostId && parsed.directory) {
          protectedPaths.push(String(parsed.directory))
        }
      }
    } catch {
      /* ignore */
    }

    const uniqueRemoteProtected = [...new Set(protectedPaths.filter(Boolean))]
    const normCwd = normalizeRemotePath(remoteOs, card.cwd)
    if (!normCwd || normCwd === '/' || (remoteOs === 'windows' && /^[a-z]:\\$/i.test(normCwd))) {
      throw Error('不能删除主机根目录或用户主目录')
    }
    if (uniqueRemoteProtected.some((p) => isRemotePathInside(remoteOs, card.cwd, p, { allowEqual: true }))) {
      throw Error('工作文件夹仍被其他员工或 Team 使用，请选择 only employee')
    }

    const hostDefaultDir = config.hostId ? findHostDefaultDir(config.hostId) : undefined
    const candidateBases = [card.remoteRoot, config.remote?.directory, hostDefaultDir].filter((d): d is string => Boolean(d))
    const parentBase = candidateBases.find((base) => isRemotePathInside(remoteOs, base, card.cwd, { allowEqual: false }))
    const connId = config.hostId ? hostConnectionId(config.hostId) : `emp-remove-${card.id}`
    if (parentBase) {
      const targetRemote = { ...baseRemote, directory: parentBase }
      const remoteConfig = { ...config, directory: parentBase, remote: targetRemote }
      const result = await remoteFiles(connId, targetRemote, 'remove-directory', {
        path: cloudRelative(remoteConfig, card.cwd),
        protectedPaths: uniqueRemoteProtected,
        preview,
        allowRoot: false,
      })
      return {
        ...result,
        key: JSON.stringify([
          targetRemote.host,
          targetRemote.port ?? 22,
          targetRemote.jump,
          remoteOs === 'windows' ? result.path.toLowerCase() : result.path,
        ]),
      } as { removed: boolean; path: string; key: string }
    }

    const rerootedRemote = { ...baseRemote, directory: card.cwd }
    let result: { removed: boolean; path: string }
    let succeeded = false
    try {
      result = await remoteFiles(connId, rerootedRemote, 'remove-directory', {
        path: '.',
        protectedPaths: uniqueRemoteProtected,
        preview,
        allowRoot: true,
        missingOk: true,
      })
      succeeded = true
    } catch (err) {
      const msg = String((err as Error | undefined)?.message ?? err ?? '')
      if (/Target working directory does not exist:|云端工作目录不存在：/.test(msg)) {
        result = { removed: false, path: card.cwd }
      } else {
        throw err
      }
    } finally {
      if (!preview || !succeeded) closeRemoteTarget(connId, rerootedRemote)
    }
    return {
      ...result,
      key: JSON.stringify([
        rerootedRemote.host,
        rerootedRemote.port ?? 22,
        rerootedRemote.jump,
        remoteOs === 'windows' ? result.path.toLowerCase() : result.path,
      ]),
    } as { removed: boolean; path: string; key: string }
  }

  let rawStat: fs.Stats | undefined
  try {
    rawStat = fs.lstatSync(card.cwd)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (rawStat && (rawStat.isSymbolicLink() || !rawStat.isDirectory())) {
    throw Error('工作目录不是普通文件夹，请选择 only employee')
  }

  for (const [teamName, ts] of Object.entries(legacyStore.teamSettings ?? {})) {
    if (ts.mode === 'cloud') continue
    const legacyRoot = legacyStore.teamRoots?.[teamName]
    if (legacyRoot) protectedPaths.push(legacyRoot)
  }
  try {
    for (const grp of chatGroupsReadOnly().groups) {
      if (grp.storage?.kind === 'local' && grp.storage.directory) protectedPaths.push(grp.storage.directory)
    }
  } catch {
    /* ignore */
  }
  try {
    for (const row of queryChannelRows('SELECT config FROM channel_storage')) {
      if (!row?.config) continue
      const parsed = JSON.parse(String(row.config))
      if (parsed?.kind === 'local' && parsed.directory) protectedPaths.push(String(parsed.directory))
    }
  } catch {
    /* ignore */
  }

  const directory = canonicalLocalPath(card.cwd)
  const contains = (file: string) => {
    const resolvedFile = canonicalLocalPath(file)
    return resolvedFile === directory || inside(directory, resolvedFile)
  }
  const sshFiles = listCloudHosts().flatMap((host) =>
    [host.identityFile, host.knownHosts, host.sshConfig]
      .filter((file): file is string => !!file)
      .flatMap((file) => {
        let configured: string
        try {
          configured = expandHomePath(file)
        } catch {
          configured = file
        }
        return [path.join(canonicalLocalPath(path.dirname(configured)), path.basename(configured)), canonicalLocalPath(configured)]
      }),
  )
  if (sshFiles.some(contains)) {
    throw Error('工作文件夹包含云主机仍在使用的 SSH 文件，请先在 Cloud Hosts 迁移私钥、known_hosts 或 SSH 配置，或选择 only employee')
  }
  const reservedContainers = RESERVED_WORKSPACE_CONTAINERS.map((name) => path.join(centralizedWorkspacesRoot(store), name))
  const appHomeCanonical = canonicalLocalPath(APP_HOME)
  const appRootCanonical = canonicalLocalPath(applicationRoot())
  const userHome = homedir()
  if (
    directory === path.parse(directory).root ||
    directory === canonicalLocalPath(userHome) ||
    inside(appHomeCanonical, directory) ||
    inside(appRootCanonical, directory) ||
    [APP_HOME, userHome, centralizedWorkspacesRoot(store), applicationRoot(), ...reservedContainers, ...protectedPaths].some(contains)
  ) {
    throw Error('工作文件夹仍被其他员工或系统目录使用，请选择 only employee')
  }
  if (rawStat) {
    if (!preview) {
      fs.rmSync(directory, { recursive: true, force: true })
      invalidateWorkspacePathCache(directory)
      invalidateWorkspacePathCache(card.cwd)
    }
  }
  return { removed: !preview, path: directory, key: JSON.stringify(['local', directory]) }
}

function findHostDefaultDir(hostId: string): string | undefined {
  try {
    return cloudHostTarget(hostId).directory
  } catch {
    return undefined
  }
}
