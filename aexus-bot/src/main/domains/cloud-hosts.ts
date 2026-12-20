import { remoteTarget } from '../../shared/remote'
import { employeeSettings } from '../../shared/types'
import { isAppAdministrator } from '../application-authority'
import { authorize, canReadHostCredentials, requestContext } from '../authorization'
import { closeChannelStoragePool } from '../channel-storage'
import { isHostReferencedByChannelStorage } from '../channel-storage-transport'
import { catalog as groupStorageCatalog } from '../chat-group-store'
import {
  checkCloudHost,
  cloudHostCredentials,
  cloudHostFingerprints,
  cloudHostSummary,
  cloudHostTarget,
  createCloudHost,
  getCloudHost,
  queryCloudHosts,
  removeCloudHost,
  reorderCloudHosts,
  trustCloudHostFingerprint,
  updateCloudHost,
  validateCloudHostPatch,
} from '../cloud-hosts'
import type { DomainModule } from '../core/dispatch/types'
import { grantCreatedHost, hostAccess, hostResources, hostRights } from '../host-access'
import {
  assertHostIdle,
  closeHostTerminals,
  hostTerminals,
  openHostTerminal,
  requireHostTerminal,
} from '../host-connections'
import { readStoreReadOnly, updateStore } from '../store'
import { closeTerminal, inputTerminal, resizeTerminal, waitTerminalOutput } from '../terminals'
import { checkRemote, closeRemote, closeRemoteForHost, executeRemote, remoteFiles } from '../tunnel'
import { invalidateCloudNativeProbeCache } from '../cloud-native'
import { executionEmployee } from '../workspaces'
import { closeForWorkspaceChange } from './shared-helpers'

function assertHostNotReferencedByChannelStorage(hostId: string): void {
  if (isHostReferencedByChannelStorage(hostId)) {
    throw new Error('Cloud host stores channel files or archive media')
  }
}

export const cloudHostsDomain: DomainModule = {
  name: 'cloud-hosts',
  handlers: {
    'host.fingerprints': async ({ args: a, s }) =>
      (await cloudHostFingerprints(s(a.id))).map(({ line: _line, ...key }) => key),
    'host.trust': async ({ args: a, s, handleRequest }) => {
      assertHostIdle(s(a.id))
      return handleRequest({
        cmd: 'host.update',
        args: { id: a.id, patch: { knownHosts: await trustCloudHostFingerprint(s(a.id), s(a.fingerprint)) } },
      })
    },
    'host.terminal-open': ({ args: a, s }) => openHostTerminal(s(a.id), a.directory, a.cols, a.rows),
    'host.terminal-list': ({ args: a, s }) => hostTerminals(s(a.id)),
    'host.terminal-read': async ({ cmd, args: a, s }) => {
      const output = await waitTerminalOutput(
        requireHostTerminal(s(a.id), s(a.terminal)),
        Number(a.cursor ?? 0),
        Number(a.waitMs ?? 0),
        requestContext().signal,
      )
      authorize(cmd, a)
      return output
    },
    'host.terminal-input': ({ args: a, s }) => inputTerminal(requireHostTerminal(s(a.id), s(a.terminal)), s(a.data ?? '')),
    'host.terminal-resize': ({ args: a, s }) =>
      resizeTerminal(requireHostTerminal(s(a.id), s(a.terminal)), Number(a.cols), Number(a.rows)),
    'host.terminal-close': ({ args: a, s }) => closeTerminal(requireHostTerminal(s(a.id), s(a.terminal))),
    'host.exec': ({ args: a, s }) =>
      executeRemote(cloudHostTarget(s(a.id), a.directory), s(a.command), a.timeout === undefined ? 120 : Number(a.timeout)),
    'host.list': ({ args: a }) =>
      queryCloudHosts(a)
        .filter((host) => hostRights(host.id).read)
        .map((host) => {
          const allowed = canReadHostCredentials(host.id)
          if (a.credentials && allowed) return { ...host, credentials: cloudHostCredentials(host.id, isAppAdministrator()) }
          return { ...(allowed && !a.summary ? host : cloudHostSummary(host)), access: hostRights(host.id) }
        }),
    'host.resources': () => hostResources(),
    'host.access': ({ args: a }) => hostAccess(a as any),
    'host.files': ({ args: a, s }) => {
      const target = cloudHostTarget(s(a.id), a.directory === undefined ? undefined : s(a.directory))
      const op = s(a.operation)
      const opMap: Record<string, string> = { image: 'read-image', info: 'copy-info', chunk: 'copy-read' }
      const params = {
        path: s(a.path || '.'),
        ...(a.to !== undefined ? { to: s(a.to) } : {}),
        ...(a.content !== undefined ? { content: s(a.content) } : {}),
        ...(a.hash !== undefined ? { hash: s(a.hash) } : {}),
        ...(a.create !== undefined ? { create: !!a.create } : {}),
        ...(a.hidden !== undefined ? { hidden: !!a.hidden } : {}),
        ...(a.offset !== undefined ? { offset: Number(a.offset) } : {}),
        ...(a.trashId !== undefined ? { id: s(a.trashId) } : {}),
        length: 262144,
      }
      return remoteFiles('host-files-' + s(a.id), target, opMap[op] ?? op, params)
    },
    'host.get': ({ args: a, s }) => getCloudHost(s(a.id)),
    'host.credentials': ({ args: a, s }) => {
      const hostId = s(a.id)
      if (!canReadHostCredentials(hostId)) throw new Error('无权读取此云主机凭据')
      return cloudHostCredentials(hostId, isAppAdministrator() && a.files !== false)
    },
    'host.create': ({ args: a, publishEvent }) => {
      const host = createCloudHost(a)
      const caller = requestContext().principal
      if (caller.kind === 'agent' && !isAppAdministrator(caller)) grantCreatedHost(caller.employeeId, host.id)
      updateStore(() => {})
      publishEvent('hosts:changed', {})
      return host
    },
    'host.update': async ({ args: a, s, publishEvent }) => {
      const hostId = s(a.id)
      assertHostIdle(hostId)
      const previousHost = getCloudHost(hostId)
      const store = readStoreReadOnly()
      const bound = store.sessions.filter((card) => !card.deleting && employeeSettings(store, card).hostId === hostId)
      const candidate = validateCloudHostPatch(hostId, a.patch ?? {})
      if (bound.some((card) => card.kind === 'cloud-native-worker')) {
        if (
          ['host', 'os', 'port', 'identityFile', 'sshConfig', 'jump'].some(
            (key) => JSON.stringify((previousHost as any)[key] ?? null) !== JSON.stringify((candidate as any)[key] ?? null),
          )
        ) {
          throw new Error('Cloud Native Worker 正在使用此主机；不能把原生会话改绑到另一台主机')
        }
      }
      for (const card of bound) remoteTarget({ ...candidate, directory: employeeSettings(store, card).directory })
      for (const card of bound) await closeForWorkspaceChange(card.id)
      const host = updateCloudHost(hostId, a.patch ?? {})
      for (const group of groupStorageCatalog().groups.filter((group) => group.storage?.hostId === hostId)) {
        closeRemote('group-files-' + group.id)
      }
      closeChannelStoragePool(hostId)
      closeRemoteForHost(hostId, previousHost, host)
      invalidateCloudNativeProbeCache(hostId)
      updateStore(() => {})
      publishEvent('hosts:changed', {})
      return host
    },
    'host.remove': async ({ args: a, s, publishEvent }) => {
      const hostId = s(a.id)
      const storedGroups = groupStorageCatalog().groups.filter((group) => group.storage?.hostId === hostId)
      if (storedGroups.length) {
        throw Error('Cloud host stores group files: ' + storedGroups.map((group) => group.name).join(', '))
      }
      assertHostNotReferencedByChannelStorage(hostId)
      const store = readStoreReadOnly()
      const bound = store.sessions.filter((card) => !card.deleting && employeeSettings(store, card).hostId === hostId)
      if (bound.length) throw new Error('云主机仍被员工绑定：' + bound.map((card) => card.title).join('、'))
      assertHostIdle(hostId)
      const previousHost = getCloudHost(hostId)
      await closeHostTerminals(hostId)
      const result = removeCloudHost(hostId)
      closeChannelStoragePool(hostId)
      closeRemoteForHost(hostId, previousHost)
      invalidateCloudNativeProbeCache(hostId)
      publishEvent('hosts:changed', {})
      return result
    },
    'host.reorder': ({ args: a, publishEvent }) => {
      const hosts = reorderCloudHosts(a.hostIds)
      publishEvent('hosts:changed', {})
      return hosts
    },
    'host.check': async ({ args: a, s, publishEvent }) => {
      const id = s(a.id)
      const status = await checkCloudHost(id)
      publishEvent('host:health', { id, status })
      return status
    },
    'host.directories': async ({ args: a, s }) => {
      const target = cloudHostTarget(s(a.id), a.path)
      const result = await remoteFiles('host-' + s(a.id), target, 'list', { path: '.' })
      return { path: result.root, entries: result.entries.filter((entry: any) => entry.directory) }
    },
    'remote.check': ({ args: a, s }) => {
      const store = a.employee ? readStoreReadOnly() : undefined
      const employee = a.employee ? store!.sessions.find((c) => c.id === a.employee) : undefined
      if (a.employee && !employee) throw new Error('Unknown employee')
      return checkRemote(
        employee
          ? executionEmployee(store!, employee).remote
          : a.hostId
            ? cloudHostTarget(s(a.hostId), a.remoteDir ?? a.directory)
            : a.remote,
      )
    },
  },
}
