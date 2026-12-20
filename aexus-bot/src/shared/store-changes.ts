import type { Store, StoredSession } from './types'

export type StoreChanges = {
  baseRevision: number
  revision: number
  fields: string[]
  employeeIds: string[]
  authority: boolean
  members: boolean
  inbox: boolean
}

export type StoreChangedEvent = {
  revision: number
  changes?: StoreChanges
  resync?: boolean
}

const visual = new Set(['title', 'role', 'avatar', 'accessory', 'lastReply', 'createdBy', 'createdAt'])
const frozenFingerprintCache = new WeakMap<object, string>()
const verifiedDeepFrozen = new WeakSet<object>()

function unwrapToJson(value: unknown): unknown {
  if (value && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return (value as { toJSON: () => unknown }).toJSON()
  }
  return value
}

function normalizeObjectProp(raw: unknown): unknown {
  const value = unwrapToJson(raw)
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  return value
}

function normalizeArrayItem(raw: unknown): unknown {
  const value = unwrapToJson(raw)
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return null
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  return value
}

function isDeepFrozen(value: unknown): value is object {
  if (!value || typeof value !== 'object' || !Object.isFrozen(value)) return false
  const obj = value as object
  if (verifiedDeepFrozen.has(obj)) return true
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const item = obj[i]
      if (item && typeof item === 'object' && !isDeepFrozen(item)) return false
    }
  } else {
    const rec = obj as Record<string, unknown>
    const keys = Object.keys(rec)
    for (let i = 0; i < keys.length; i++) {
      const item = rec[keys[i]]
      if (item && typeof item === 'object' && !isDeepFrozen(item)) return false
    }
  }
  verifiedDeepFrozen.add(obj)
  return true
}

function canonicalJson(raw: unknown): string {
  const value = unwrapToJson(raw)
  if (value === null || value === undefined || typeof value === 'function' || typeof value === 'symbol') return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  const cached = frozenFingerprintCache.get(value)
  if (cached !== undefined) return cached
  let out: string
  if (Array.isArray(value)) {
    const parts = new Array<string>(value.length)
    for (let i = 0; i < value.length; i++) {
      parts[i] = canonicalJson(normalizeArrayItem(value[i]))
    }
    out = '[' + parts.join(',') + ']'
  } else {
    const rec = value as Record<string, unknown>
    const keys = Object.keys(rec).sort()
    const parts: string[] = []
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const prop = normalizeObjectProp(rec[k])
      if (prop === undefined) continue
      parts.push(JSON.stringify(k) + ':' + canonicalJson(prop))
    }
    out = '{' + parts.join(',') + '}'
  }
  if (isDeepFrozen(value)) frozenFingerprintCache.set(value, out)
  return out
}

/**
 * JSON-semantic structural equality with O(1) reference identity short-circuit
 * and WeakMap fingerprint caching for deeply frozen Store slices.
 */
export function storeValueEqual(rawA: unknown, rawB: unknown): boolean {
  if (rawA === rawB) return true
  const a = normalizeObjectProp(rawA)
  const b = normalizeObjectProp(rawB)
  if (a === b) return true
  if (a === null || b === null || a === undefined || b === undefined) return false
  if (typeof a !== 'object' || typeof b !== 'object') return false
  const aIsArray = Array.isArray(a)
  if (aIsArray !== Array.isArray(b)) return false
  if (isDeepFrozen(a) && isDeepFrozen(b)) {
    return canonicalJson(a) === canonicalJson(b)
  }
  if (aIsArray) {
    const arrA = a as unknown[]
    const arrB = b as unknown[]
    if (arrA.length !== arrB.length) return false
    for (let i = 0; i < arrA.length; i++) {
      const elemA = normalizeArrayItem(arrA[i])
      const elemB = normalizeArrayItem(arrB[i])
      if (elemA !== elemB && !storeValueEqual(elemA, elemB)) return false
    }
    return true
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA)
  let countA = 0
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]
    const va = normalizeObjectProp(recA[k])
    if (va === undefined) continue
    countA++
    const vb = normalizeObjectProp(recB[k])
    if (vb === undefined) return false
    if (va !== vb && !storeValueEqual(va, vb)) return false
  }
  const keysB = Object.keys(recB)
  let countB = 0
  for (let i = 0; i < keysB.length; i++) {
    if (normalizeObjectProp(recB[keysB[i]]) !== undefined) countB++
  }
  return countA === countB
}

function sameMemberCard(a: StoredSession | undefined, b: StoredSession | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    storeValueEqual(a.id, b.id) &&
    storeValueEqual(a.title, b.title) &&
    storeValueEqual(a.managementRole, b.managementRole) &&
    storeValueEqual(a.avatar, b.avatar) &&
    storeValueEqual(a.engine, b.engine) &&
    storeValueEqual(a.deleting, b.deleting)
  )
}

function sameCardAuthority(a: StoredSession | undefined, b: StoredSession | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA)
  let countA = 0
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]
    if (visual.has(k)) continue
    const va = normalizeObjectProp(recA[k])
    if (va === undefined) continue
    countA++
    const vb = normalizeObjectProp(recB[k])
    if (vb === undefined) return false
    if (va !== vb && !storeValueEqual(va, vb)) return false
  }
  const keysB = Object.keys(recB)
  let countB = 0
  for (let i = 0; i < keysB.length; i++) {
    const k = keysB[i]
    if (visual.has(k)) continue
    if (normalizeObjectProp(recB[k]) !== undefined) countB++
  }
  return countA === countB
}

/** Conservative: new execution fields invalidate authority unless explicitly presentation-only. */
export function storeChanges(previous: Store | undefined, next: Store): StoreChanges {
  const before = previous ?? { sessions: [] }
  const beforeSessions = before.sessions ?? []
  const nextSessions = next.sessions ?? []
  const prior = new Map<string, StoredSession>()
  for (let i = 0; i < beforeSessions.length; i++) {
    const card = beforeSessions[i]
    prior.set(card.id, card)
  }
  const current = new Map<string, StoredSession>()
  for (let i = 0; i < nextSessions.length; i++) {
    const card = nextSessions[i]
    current.set(card.id, card)
  }

  const employeeIds: string[] = []
  const seenIds = new Set<string>()
  for (const [id, pCard] of prior) {
    seenIds.add(id)
    const cCard = current.get(id)
    if (!cCard || (pCard !== cCard && !storeValueEqual(pCard, cCard))) {
      employeeIds.push(id)
    }
  }
  for (const id of current.keys()) {
    if (!seenIds.has(id)) {
      employeeIds.push(id)
    }
  }

  let sameSessionOrder =
    prior.size === beforeSessions.length &&
    current.size === nextSessions.length &&
    beforeSessions.length === nextSessions.length
  if (sameSessionOrder) {
    for (let i = 0; i < beforeSessions.length; i++) {
      if (beforeSessions[i].id !== nextSessions[i].id) {
        sameSessionOrder = false
        break
      }
    }
  }

  const sessionsChanged = sameSessionOrder
    ? employeeIds.length > 0
    : !storeValueEqual(beforeSessions, nextSessions)

  const fields: string[] = []
  const seenKeys = new Set<string>()
  for (const key of [...Object.keys(before), ...Object.keys(next)]) {
    if (key === 'revision' || seenKeys.has(key)) continue
    seenKeys.add(key)
    if (key === 'sessions') {
      if (sessionsChanged) fields.push(key)
    } else if (!storeValueEqual((before as Record<string, unknown>)[key], (next as Record<string, unknown>)[key])) {
      fields.push(key)
    }
  }

  const memberChange = sameSessionOrder
    ? employeeIds.some((id) => !sameMemberCard(prior.get(id), current.get(id)))
    : beforeSessions.length !== nextSessions.length ||
      beforeSessions.some((card, i) => !sameMemberCard(card, nextSessions[i]))

  const authorityChange =
    !storeValueEqual(before.access, next.access) ||
    (sameSessionOrder
      ? employeeIds.some((id) => !sameCardAuthority(prior.get(id), current.get(id)))
      : beforeSessions.length !== nextSessions.length ||
        beforeSessions.some((card, i) => !sameCardAuthority(card, nextSessions[i])))

  const inbox =
    memberChange ||
    employeeIds.some((id) => !storeValueEqual(prior.get(id)?.lastReply, current.get(id)?.lastReply))

  return {
    baseRevision: before.revision ?? 0,
    revision: next.revision ?? 0,
    fields,
    employeeIds,
    authority: authorityChange,
    members: memberChange,
    inbox,
  }
}

export const affectsMembers = (payload: { changes?: StoreChanges }) =>
  !payload?.changes || payload.changes.members || payload.changes.authority

export const affectsInbox = (payload: { changes?: StoreChanges }) =>
  !payload?.changes || payload.changes.inbox || payload.changes.authority
