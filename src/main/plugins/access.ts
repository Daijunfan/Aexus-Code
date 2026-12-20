import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { APP_HOME } from '../../shared/protocol'
import type { PluginGrant, PluginScope, PluginResource, PluginCreatedResource } from '../../shared/plugin-access'
import { atomicJson, invalidateCachedJsonFile, readJson } from '../atomic-file'
import { requireAppAdministrator } from '../application-authority'
import { requestContext, withCaller } from '../request-context'
import { readStoreReadOnly } from '../store'

type Entry = { plugin: string; workspace: string; revision: number; grants: PluginGrant[] }

const accessFile = () =>
  path.join(process.env.AEXUS_BOT_HOME ? path.resolve(process.env.AEXUS_BOT_HOME) : APP_HOME, 'plugin-access.json')
const canonical = (root: string) => (fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root))
const key = (id: string, workspace: string) =>
  createHash('sha256')
    .update(JSON.stringify([id, canonical(workspace)]))
    .digest('hex')
const all = () => readJson<Record<string, Entry>>(accessFile(), () => ({}))

const LOCK_TIMEOUT_MS = 5_000
const STALE_LOCK_TTL_MS = 10_000

const sleepAsync = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })

async function withPluginAccessFileLock<T>(file: string, work: () => T | Promise<T>): Promise<T> {
  const lockPath = `${file}.lock`
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let handle: fs.promises.FileHandle | undefined
  let attempt = 0
  while (!handle) {
    try {
      handle = await fs.promises.open(lockPath, 'wx', 0o600)
      await handle.writeFile(`${process.pid}:${Date.now()}\n`, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      try {
        const st = await fs.promises.stat(lockPath)
        if (Date.now() - st.mtimeMs > STALE_LOCK_TTL_MS) {
          await fs.promises.rm(lockPath, { force: true })
        }
      } catch {
        /* Lockfile may have been released concurrently */
      }
      if (Date.now() >= deadline) {
        throw Error('Timed out acquiring plugin-access write lock')
      }
      attempt++
      await sleepAsync(Math.min(25, 2 + attempt * 2))
    }
  }
  try {
    invalidateCachedJsonFile(file)
    return await work()
  } finally {
    try {
      await handle.close()
    } catch {}
    await fs.promises.rm(lockPath, { force: true }).catch(() => {})
  }
}

let pluginAccessQueue: Promise<void> = Promise.resolve()
export async function withPluginAccessLock<T>(work: () => T | Promise<T>): Promise<T> {
  let captured: ReturnType<typeof requestContext> | undefined
  try {
    captured = requestContext()
  } catch {}
  const prev = pluginAccessQueue
  let release!: () => void
  pluginAccessQueue = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev
  try {
    const runWithFileLock = () => withPluginAccessFileLock(accessFile(), work)
    return captured ? await withCaller(captured, runWithFileLock) : await runWithFileLock()
  } finally {
    release()
  }
}

export function pluginAccessEntry(id: string, workspace: string): Entry {
  return all()[key(id, workspace)] ?? { plugin: id, workspace: canonical(workspace), revision: 0, grants: [] }
}

export function pluginScope(id: string, workspace: string, employeeId: string): PluginScope {
  return {
    employeeId,
    employeeName: readStoreReadOnly().sessions.find((p) => p.id === employeeId)?.title,
    grants: pluginAccessEntry(id, workspace)
      .grants.filter((g) => g.employeeId === employeeId)
      .map(({ employeeId: _emp, ...rights }) => rights),
  }
}

export async function pluginAccess(
  id: string,
  workspace: string,
  resources: PluginResource[],
  args: {
    resourceIds?: string[]
    updates?: PluginGrant[]
    employees?: { employeeId: string; read: boolean; write: boolean; create: boolean }[]
    expectedRevision?: number
  },
) {
  requireAppAdministrator()
  const caller = requestContext()
  return withPluginAccessLock(() =>
    withCaller(caller, () => {
      requireAppAdministrator()
      const file = accessFile()
      const data = all()
      const entryKey = key(id, workspace)
      const current = data[entryKey] ?? { plugin: id, workspace: canonical(workspace), revision: 0, grants: [] }
      const entry: Entry = {
        plugin: current.plugin,
        workspace: current.workspace,
        revision: current.revision,
        grants: [...current.grants],
      }
      const people = readStoreReadOnly().sessions.filter((p) => !p.deleting)
      if (args.employees !== undefined || args.updates !== undefined) {
        if (args.expectedRevision !== entry.revision) {
          throw Error('Plugin access changed; reload before saving')
        }
        const resourceIds = args.updates ? [...new Set(args.updates.map((g) => g.resourceId))] : args.resourceIds
        const employees = args.updates ?? args.employees
        if (
          !Array.isArray(resourceIds) ||
          !resourceIds.length ||
          resourceIds.length > 1000 ||
          resourceIds.some((rid) => !resources.some((r) => r.id === rid))
        ) {
          throw Error('Choose existing plugin pages or resources')
        }
        if (
          !Array.isArray(employees) ||
          employees.length > 200000 ||
          employees.some(
            (g) =>
              !people.some((p) => p.id === g.employeeId) ||
              ['read', 'write', 'create'].some((right) => typeof g[right as keyof typeof g] !== 'boolean'),
          )
        ) {
          throw Error('Choose existing employees and explicit read/write/create rights')
        }
        const selected = new Set(resourceIds)
        const grants = entry.grants.filter((g) =>
          args.updates
            ? !args.updates.some((u) => u.resourceId === g.resourceId && u.employeeId === g.employeeId)
            : !(selected.has(g.resourceId) && (!employees.length || employees.some((employee) => employee.employeeId === g.employeeId))),
        )
        for (const resourceId of selected) {
          for (const employee of employees.filter((g) => !args.updates || (g as PluginGrant).resourceId === resourceId)) {
            if (people.find((p) => p.id === employee.employeeId)!.managementRole === 'secretary') continue
            const capabilities = resources.find((r) => r.id === resourceId)!.capabilities ?? ['read', 'write', 'create']
            if ((employee.write && !capabilities.includes('write')) || (employee.create && !capabilities.includes('create'))) {
              throw Error('This resource does not support the selected permission')
            }
            const rights = {
              read: capabilities.includes('read') && (employee.read || employee.write || employee.create),
              write: employee.write,
              create: employee.create,
            }
            grants.push({ employeeId: employee.employeeId, resourceId, ...rights })
          }
        }
        entry.grants = grants
        entry.revision++
        data[entryKey] = entry
        atomicJson(file, data, true)
      }
      return {
        ...entry,
        grants: entry.grants.filter((g) => !args.resourceIds || args.resourceIds.includes(g.resourceId)),
        employees: people.map((p) => ({ id: p.id, title: p.title, team: p.group, role: p.managementRole ?? 'employee' })),
        automaticRoles: ['secretary'],
      }
    }),
  )
}

export async function grantCreatedPluginResources(
  id: string,
  workspace: string,
  scope: PluginScope,
  created: PluginCreatedResource[],
) {
  if (!created.length) return
  return withPluginAccessLock(() => {
    const file = accessFile()
    const data = all()
    const entryKey = key(id, workspace)
    const current = data[entryKey] ?? { plugin: id, workspace: canonical(workspace), revision: 0, grants: [] }
    const entry: Entry = {
      plugin: current.plugin,
      workspace: current.workspace,
      revision: current.revision,
      grants: [...current.grants],
    }
    const allowed = new Set(entry.grants.filter((g) => g.employeeId === scope.employeeId && g.create).map((g) => g.resourceId))
    let mutated = false
    for (const resource of created) {
      if (!allowed.has(resource.parentId)) continue
      entry.grants = entry.grants.filter((g) => g.employeeId !== scope.employeeId || g.resourceId !== resource.id)
      entry.grants.push({ employeeId: scope.employeeId, resourceId: resource.id, read: true, write: true, create: true })
      allowed.add(resource.id)
      mutated = true
    }
    if (!mutated) return
    entry.revision++
    data[entryKey] = entry
    atomicJson(file, data, true)
  })
}
