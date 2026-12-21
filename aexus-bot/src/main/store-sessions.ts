import { isEngine } from '../shared/engines'
import { AVATARS, ACCESSORIES } from '../shared/office'
import { nativeSessionRefs, type Store, type StoredSession } from '../shared/types'
import { readStoreReadOnly } from './store-io'
import { transactStore } from './store-transactions'

export function patchSession(
  id: string,
  patch: Partial<StoredSession>,
  creation?: NonNullable<Store['employeeCreations']>[string],
): Store {
  return transactStore((store) => {
    const at = store.sessions.findIndex((s) => s.id === id)
    if (at < 0) {
      const card = { ...(patch as StoredSession), id }
      delete card.buildApiGranted
      delete card.buildApiGrantedAt
      store.sessions.push(card)
      store.lastEmployeeTemplate = {
        engine: card.engine,
        kind: card.kind,
        workspaceMode: card.workspaceMode,
        hostId: card.hostId,
        remoteRoot: card.remoteRoot,
        folderName: card.folderName,
        directoryMode: card.directoryMode,
        avatar: card.avatar,
        accessory: card.accessory,
        color: card.color,
        role: card.role,
        model: card.model,
        effort: card.effort,
        permissionMode: card.permissionMode,
        thinking: card.thinking,
        planMode: card.planMode,
        fastMode: card.fastMode,
        managementRole: card.managementRole,
      }
    } else {
      const previous = store.sessions[at]
      employeeFields(patch, previous)
      const next = {
        ...previous,
        ...patch,
        managementRole: previous.managementRole,
        createdBy: previous.createdBy,
        accessMode: previous.accessMode,
        buildApiGranted: previous.buildApiGranted,
        buildApiGrantedAt: previous.buildApiGrantedAt,
        deleting: previous.deleting,
      }
      const computedNativeRefs = nativeSessionRefs({
        ...next,
        nativeSessions: [...nativeSessionRefs(previous), ...(patch.nativeSessions ?? [])],
      })
      if (computedNativeRefs.length > 0 || previous.nativeSessions !== undefined || patch.nativeSessions !== undefined) {
        next.nativeSessions = computedNativeRefs
      } else {
        delete next.nativeSessions
      }
      store.sessions[at] = next
    }
    if (creation) store.employeeCreations = { ...store.employeeCreations, [id]: creation }
  }).store
}

export function removeSession(id: string | string[]): Store {
  const ids = new Set(Array.isArray(id) ? id : [id])
  return transactStore((store) => {
    store.sessions = store.sessions.filter((s) => !ids.has(s.id))
  }).store
}

export function employeeFields(patch: Partial<StoredSession>, employee?: StoredSession): Partial<StoredSession> {
  if (patch.engine !== undefined && !isEngine(patch.engine)) throw new Error('Unknown engine')
  if (employee && patch.engine !== undefined && patch.engine !== employee.engine)
    throw new Error('员工引擎创建后固定；如需使用其他引擎，请删除员工后重新添加')
  if (patch.avatar !== undefined && !AVATARS.includes(patch.avatar)) throw new Error('Unknown avatar')
  if (patch.accessory !== undefined && !ACCESSORIES.includes(patch.accessory)) throw new Error('Unknown accessory')
  if (patch.color !== undefined && !/^#[\da-f]{6}$/i.test(patch.color)) throw new Error('Color must be a hex color')
  if (patch.title !== undefined && !String(patch.title).trim()) throw new Error('会话名称不能为空')
  const fields: Partial<StoredSession> = {}
  for (const key of ['title', 'role', 'avatar', 'accessory', 'color'] as const) {
    if (patch[key] !== undefined) Object.assign(fields, { [key]: patch[key] })
  }
  if (fields.title !== undefined) fields.title = String(fields.title).trim()
  return fields
}

export function updateEmployee(id: string, patch: Partial<StoredSession>): Store {
  const employee = readStoreReadOnly().sessions.find((c) => c.id === id)
  if (!employee) throw new Error(`no such card ${id}`)
  if (patch.cwd !== undefined && patch.cwd !== employee.cwd) throw new Error('员工工作目录创建后不能更换')
  if (patch.hostId !== undefined && patch.hostId !== employee.hostId) throw new Error('员工宿主创建后不能更换')
  if (patch.folderName !== undefined && patch.folderName !== employee.folderName)
    throw new Error('员工工作目录名创建后不能更换')
  const fields = employeeFields(patch, employee)
  return patchSession(id, fields)
}
