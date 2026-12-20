import { createHash } from 'node:crypto'
import type { RemoteTarget } from '../shared/remote'
import { closeRemote, remoteFiles } from './tunnel'

const POOL_SLOTS_PER_TARGET = 4
const POOL_MAX_TARGETS = 8
const POOL_IDLE_MS = 5 * 60_000

type PoolSlot = {
  connId: string
  busy: number
  lastUsed: number
  timer?: ReturnType<typeof setTimeout>
}

type TargetPool = {
  hostId: string
  key: string
  slots: PoolSlot[]
  lastUsed: number
}

const targetPools = new Map<string, TargetPool>()

function evictTargetPool(key: string): void {
  const pool = targetPools.get(key)
  if (!pool) return
  targetPools.delete(key)
  for (const slot of pool.slots) {
    if (slot.timer) {
      clearTimeout(slot.timer)
      slot.timer = undefined
    }
    closeRemote(slot.connId)
  }
}

function scheduleSlotIdle(poolKey: string, slot: PoolSlot): void {
  if (slot.timer) clearTimeout(slot.timer)
  slot.timer = setTimeout(() => {
    slot.timer = undefined
    if (slot.busy > 0) return
    closeRemote(slot.connId)
    const pool = targetPools.get(poolKey)
    if (pool && pool.slots.every((s) => s.busy === 0 && !s.timer)) {
      targetPools.delete(poolKey)
    }
  }, POOL_IDLE_MS)
  slot.timer.unref?.()
}

function pickPoolSlot(hostId: string, directory: string): { poolKey: string; slot: PoolSlot } {
  const poolKey = `${hostId}\0${directory}`
  let pool = targetPools.get(poolKey)
  if (!pool) {
    if (targetPools.size >= POOL_MAX_TARGETS) {
      let oldestKey: string | undefined
      let oldestAt = Infinity
      for (const [k, candidate] of targetPools) {
        if (candidate.slots.every((s) => s.busy === 0) && candidate.lastUsed < oldestAt) {
          oldestAt = candidate.lastUsed
          oldestKey = k
        }
      }
      if (oldestKey) evictTargetPool(oldestKey)
    }
    const prefix = 'channel-io-' + createHash('sha256').update(poolKey).digest('hex').slice(0, 16)
    pool = {
      hostId,
      key: poolKey,
      lastUsed: Date.now(),
      slots: Array.from({ length: POOL_SLOTS_PER_TARGET }, (_, idx) => ({
        connId: `${prefix}-${idx}`,
        busy: 0,
        lastUsed: 0,
      })),
    }
    targetPools.set(poolKey, pool)
  }
  pool.lastUsed = Date.now()
  let chosen = pool.slots[0]
  for (let i = 1; i < pool.slots.length; i++) {
    const candidate = pool.slots[i]
    if (candidate.busy < chosen.busy || (candidate.busy === chosen.busy && candidate.lastUsed < chosen.lastUsed)) {
      chosen = candidate
    }
  }
  return { poolKey, slot: chosen }
}

export async function channelRemoteOp<T = any>(
  hostId: string,
  target: RemoteTarget,
  operation: string,
  args: Record<string, unknown>,
  timeout = 60_000,
): Promise<T> {
  const { poolKey, slot } = pickPoolSlot(hostId, target.directory)
  if (slot.timer) {
    clearTimeout(slot.timer)
    slot.timer = undefined
  }
  slot.busy += 1
  slot.lastUsed = Date.now()
  try {
    return (await remoteFiles(slot.connId, target, operation, args, timeout)) as T
  } finally {
    slot.busy = Math.max(0, slot.busy - 1)
    if (slot.busy === 0) scheduleSlotIdle(poolKey, slot)
  }
}

export function closeChannelStoragePool(hostId?: string): void {
  for (const [key, pool] of [...targetPools.entries()]) {
    if (!hostId || pool.hostId === hostId) {
      evictTargetPool(key)
    }
  }
}
