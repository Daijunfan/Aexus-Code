import type { CloudHost, RemoteTarget } from './remote'
import type { EmployeeKind, NativeOrigin } from './types'

// Pure shared helpers (no Electron, React, or browser imports).

export type EmployeeHostLike = {
  workspaceMode?: 'local' | 'cloud' | 'work'
  hostId?: string
  kind?: EmployeeKind
  cwd?: string
  remote?: RemoteTarget | null
  nativeOrigin?: NativeOrigin
}

export type StorageHostLike = {
  kind?: 'local' | 'remote'
  hostId?: string
  hostName?: string
  directory?: string
}

export type CloudHostLookup = ReadonlyMap<string, CloudHost> | readonly CloudHost[] | undefined

export type ResolvedHostInfo = {
  location: 'local' | 'remote'
  isCloud: boolean
  hostId?: string
  /** Friendly display name (e.g. `bupt208`), avoiding opaque internal IDs like `legacy-…`. */
  hostName?: string
  /** Underlying SSH host/address when known. */
  hostAddress?: string
  os?: CloudHost['os']
  distribution?: string
  directory: string
  /** Stable key for grouping/filtering: `'local'`, `hostId`, `hostName`, or `'cloud'`. */
  filterKey: string
  /** Matched registered CloudHost record when available in the catalog. */
  host?: CloudHost
}

export type EmployeeHostInfo = ResolvedHostInfo & {
  executionKind: EmployeeKind
}

const OPAQUE_HOST_ID_RE = /^(?:legacy|host)[-_][a-f0-9]{10,}$/i

/** True when a raw ID looks like an internal generated hash rather than a human-readable host alias. */
export function isOpaqueHostId(value?: string | null): boolean {
  const trimmed = value?.trim()
  return Boolean(trimmed && OPAQUE_HOST_ID_RE.test(trimmed))
}

function findCloudHost(hostId: string | undefined, lookup: CloudHostLookup): CloudHost | undefined {
  if (!hostId || !lookup) return undefined
  if (lookup instanceof Map) return lookup.get(hostId)
  if (Array.isArray(lookup)) return lookup.find((entry) => entry.id === hostId)
  return (lookup as ReadonlyMap<string, CloudHost>).get(hostId)
}

function nonEmpty(value?: string | null): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/** Single source of truth for whether an employee runs on a cloud host rather than the Core device. */
export function isCloudEmployee(employee?: EmployeeHostLike | null): boolean {
  if (!employee) return false
  return (
    employee.workspaceMode === 'cloud' ||
    Boolean(nonEmpty(employee.hostId)) ||
    employee.kind === 'cloud-native-worker' ||
    Boolean(employee.remote)
  )
}

/** Resolve an employee's execution location, friendly host name, OS, and workspace path. */
export function resolveEmployeeHost(
  employee: EmployeeHostLike,
  lookup?: CloudHostLookup,
  fallbackHostName?: string | null,
): EmployeeHostInfo {
  const isCloud = isCloudEmployee(employee)
  const hostId = nonEmpty(employee.hostId) ?? nonEmpty(employee.nativeOrigin?.hostId)
  const host = isCloud ? findCloudHost(hostId, lookup) : undefined
  const executionKind: EmployeeKind = employee.kind ?? (isCloud ? 'cloud-native-worker' : 'worker')
  const directory =
    nonEmpty(employee.cwd) ??
    nonEmpty(employee.nativeOrigin?.directory) ??
    nonEmpty(employee.remote?.directory) ??
    ''

  if (!isCloud) {
    return {
      location: 'local',
      isCloud: false,
      executionKind: employee.kind ?? 'worker',
      directory,
      filterKey: 'local',
    }
  }

  const hostName =
    nonEmpty(host?.name) ??
    nonEmpty(fallbackHostName) ??
    nonEmpty(employee.nativeOrigin?.host) ??
    nonEmpty(employee.remote?.host) ??
    nonEmpty(host?.host) ??
    (hostId && !isOpaqueHostId(hostId) ? hostId : undefined)

  const hostAddress =
    nonEmpty(host?.host) ??
    nonEmpty(employee.remote?.host) ??
    nonEmpty(employee.nativeOrigin?.host)

  const os = host?.os ?? employee.nativeOrigin?.os ?? employee.remote?.os
  const distribution = nonEmpty(host?.distribution) ?? nonEmpty(employee.remote?.distribution)

  return {
    location: 'remote',
    isCloud: true,
    hostId,
    hostName,
    hostAddress,
    os,
    distribution,
    executionKind,
    directory,
    filterKey: hostId ?? (hostName ? `name:${hostName.toLowerCase()}` : 'cloud'),
    host,
  }
}

/** Resolve a conversation/group/channel storage target against the registered host catalog. */
export function resolveStorageHost(
  storage?: StorageHostLike | null,
  lookup?: CloudHostLookup,
  fallbackDirectory?: string,
): ResolvedHostInfo {
  const isCloud = storage?.kind === 'remote'
  const hostId = nonEmpty(storage?.hostId)
  const directory = nonEmpty(storage?.directory) ?? nonEmpty(fallbackDirectory) ?? ''
  if (!isCloud) {
    return {
      location: 'local',
      isCloud: false,
      directory,
      filterKey: 'local',
    }
  }
  const host = findCloudHost(hostId, lookup)
  const hostName =
    nonEmpty(host?.name) ??
    nonEmpty(storage?.hostName) ??
    nonEmpty(host?.host) ??
    (hostId && !isOpaqueHostId(hostId) ? hostId : undefined)
  return {
    location: 'remote',
    isCloud: true,
    hostId,
    hostName,
    hostAddress: nonEmpty(host?.host),
    os: host?.os,
    distribution: nonEmpty(host?.distribution),
    directory,
    filterKey: hostId ?? (hostName ? `name:${hostName.toLowerCase()}` : 'cloud'),
    host,
  }
}

/** Compact display label for local vs cloud host badges and metadata lines. */
export function formatHostLabel(
  info: Pick<ResolvedHostInfo, 'isCloud' | 'hostName' | 'hostId'>,
  options: { isZh?: boolean; includeCloudPrefix?: boolean } = {},
): string {
  const { isZh = false, includeCloudPrefix = false } = options
  if (!info.isCloud) return isZh ? '本机' : 'Local'
  const cloud = isZh ? '云端' : 'Cloud'
  const name = nonEmpty(info.hostName) ?? (info.hostId && !isOpaqueHostId(info.hostId) ? info.hostId : undefined)
  if (!name) return cloud
  return includeCloudPrefix ? `${cloud} · ${name}` : name
}

/** Trim whitespace and trailing slash/backslash separators from a directory path. */
export function stripTrailingSlashes(raw?: string | null): string {
  return (raw ?? '').trim().replace(/[\\/]+$/, '')
}

/** Shorten a long absolute path to its trailing directory segment(s), preserving short paths verbatim. */
export function shortTailPath(raw?: string | null, segments = 1): string {
  const value = nonEmpty(raw)
  if (!value) return ''
  const parts = stripTrailingSlashes(value).split(/[\\/]/).filter(Boolean)
  if (parts.length <= Math.max(2, segments + 1)) return value
  return `…/${parts.slice(-Math.max(1, segments)).join('/')}`
}
