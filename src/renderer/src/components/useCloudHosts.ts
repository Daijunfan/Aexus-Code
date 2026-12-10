import { useMemo } from 'react'
import type { CloudHost } from '../../../shared/remote'
import { useCatalog } from './useCatalog'

const matchesCloudHostEvent = (event: { channel: string }) =>
  event.channel === 'store:changed' || event.channel === 'hosts:changed'

/**
 * Shared subscription to registered Cloud Hosts (`host.list`).
 * Deduplicates IPC polling via `useCatalog` and provides a stable `hostById` map.
 */
export function useCloudHosts(enabled = true, active = true, delay = 80) {
  const catalog = useCatalog<CloudHost>('host.list', enabled, matchesCloudHostEvent, delay, {}, active)
  const hostById = useMemo(
    () => new Map<string, CloudHost>(catalog.value.map((host) => [host.id, host])),
    [catalog.value],
  )
  return {
    hosts: catalog.value,
    hostById,
    ready: catalog.ready,
    loading: catalog.loading,
    error: catalog.error,
    refresh: catalog.refresh,
  }
}
