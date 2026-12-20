import fs from 'node:fs'
import path from 'node:path'
import { APP_HOME } from '../shared/protocol'
import { workerFeatures, workerCommands } from './engines/worker-tools'
import { activeModel } from '../shared/engine-commands'
import type { WorkerRuntimeInfo } from '../shared/worker-controls'
import { workspaceFiles } from './files'
import { remoteFiles } from './tunnel'
import { attachmentPaths, attachmentInfo } from '../shared/message-attachments'
import { withCaller, requestContext } from './request-context'
import type { FileEndpoint } from './transfers'
import type { NativeWorker, WorkerSnapshot, WorkerReceipt } from '../shared/native-worker'
import { atomicJson, readJson } from './atomic-file'
import { readStoreReadOnly } from './store'
import { executionEmployee, employeeWorkspace } from './workspaces'
import { isAppAdministrator } from './application-authority'
import { emitCoreEvent } from './core-events'
import type { Session, Store } from '../shared/types'
import { approvalsFor, cancelApprovals } from './approvals'
import { closeWorkerProcesses } from './worker-processes'
import { terminateTree } from './platform'
import {
  type WorkerRecord,
  type WorkerEntry,
  persistWorkerHistory,
  enqueueWorkerStreamingDelta,
  loadWorkerHistoryWithDeltas,
} from './native-worker-history'

export const workersFile = path.join(APP_HOME, 'native-workers.json')
export const stopping = new Set<string>()
export const entries = new Map<string, WorkerEntry>()

export const records = () => readJson<WorkerRecord[]>(workersFile, () => [], Array.isArray)
export const findRecord = (id: string) => records().find((worker) => worker.id === id)

export function owner(employee?: string) {
  const principal = requestContext().principal
  const id = employee ?? (principal.kind === 'agent' ? principal.employeeId : undefined)
  if (!id) throw Error('请选择 Worker 的直属员工（employee）')
  if (!isAppAdministrator(principal) && principal.kind === 'agent' && principal.employeeId !== id) {
    throw Error('Forbidden: only directly owned Workers may be controlled')
  }
  const store = readStoreReadOnly()
  const card = store.sessions.find((c) => c.id === id && !c.deleting)
  if (!card) throw Error('Worker owner no longer exists')
  return { store: store as Store, card }
}

export function authorizeWorker(value: WorkerRecord) {
  if (value.employee) owner(value.employee)
  else if (!isAppAdministrator(requestContext().principal)) {
    throw Error('Forbidden: only directly owned Workers may be controlled')
  }
}

let workerEmitter = (id?: string) => emitCoreEvent({ channel: 'workers:changed', payload: { id } })

export function setWorkerEmitter(emit?: (id?: string) => void) {
  workerEmitter = emit ?? ((id) => emitCoreEvent({ channel: 'workers:changed', payload: { id } }))
}

export function changed(id?: string) {
  workerEmitter(id)
}

export function get(id: string): WorkerRecord {
  const value = findRecord(id)
  if (!value) throw Error('Unknown Worker')
  authorizeWorker(value)
  return value
}

export function present(value: WorkerRecord): NativeWorker {
  const { createdBy, clientRequestId, requestFingerprint, sessionFile, archives, resets, ...worker } = value
  const entry = entries.get(value.id)
  return {
    ...worker,
    running: !!entry?.runtime && entry.runtime.connected?.() !== false && !entry.closing,
    busy: !!entry?.current || !!entry?.background,
    state:
      entry?.runtime && entry.runtime.connected?.() === false && !entry.current
        ? 'stopped'
        : (entry?.state ?? 'stopped'),
    error: entry?.error,
    model: entry?.session.model ?? value.model,
    effort: entry?.effort ?? value.effort,
  }
}

export function location(value: WorkerRecord) {
  if (!value.employee) {
    authorizeWorker(value)
    const cwd = fs.realpathSync(value.cwd)
    if (!fs.statSync(cwd).isDirectory()) throw Error('Worker 工作目录必须是已有文件夹')
    return { id: 'worker:' + value.id, cwd, remote: null, accessMode: 'trusted' as const }
  }
  const { store, card } = owner(value.employee)
  const effective = executionEmployee(store, card)
  if ((effective.remote?.host ?? undefined) !== value.host) {
    throw Error('直属员工的执行主机已改变，请重新创建 Worker；不会回退到本机')
  }
  const paths = effective.remote?.os === 'windows' ? path.win32 : effective.remote ? path.posix : path
  const root = effective.remote ? card.cwd : fs.realpathSync(card.cwd)
  const cwd = effective.remote ? paths.resolve(value.cwd) : fs.realpathSync(value.cwd)
  const relative = paths.relative(root, cwd)
  if (relative === '..' || relative.startsWith('..' + paths.sep) || paths.isAbsolute(relative)) {
    throw Error('Worker 工作目录必须位于直属员工的工作目录内')
  }
  if (!effective.remote && !fs.statSync(cwd).isDirectory()) {
    throw Error('Worker 工作目录必须是已有文件夹')
  }
  employeeWorkspace(store, card.cwd, card.id)
  return { ...effective, cwd, remote: effective.remote ? { ...effective.remote, directory: cwd } : null }
}

export function persist(id: string, entry: WorkerEntry) {
  persistWorkerHistory(id, entry, findRecord)
}

export function clearEntryTimers(entry: WorkerEntry) {
  if (entry.timer) {
    clearTimeout(entry.timer)
    entry.timer = undefined
  }
  if (entry.saveTimer) {
    clearTimeout(entry.saveTimer)
    entry.saveTimer = undefined
  }
}

export function update(id: string, entry: WorkerEntry, immediate = false) {
  entry.revision++
  if (immediate) {
    clearEntryTimers(entry)
    persist(id, entry)
    changed(id)
    return
  }
  if (entry.closing) return
  if (!entry.timer) {
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      if (entry.closing) return
      changed(id)
    }, 60)
  }
  if (!entry.saveTimer) {
    entry.saveTimer = setTimeout(() => {
      entry.saveTimer = undefined
      if (entry.closing) return
      try {
        enqueueWorkerStreamingDelta(id, entry, findRecord, changed)
      } catch (error) {
        entry.error = 'Worker history could not be saved: ' + (error as Error).message
        entry.state = 'error'
        changed(id)
      }
    }, 1000)
  }
}

export function safeUpdate(id: string, entry: WorkerEntry, immediate = true) {
  try {
    update(id, entry, immediate)
    return true
  } catch (error) {
    entry.error = 'Worker history could not be saved: ' + (error as Error).message
    if (!entry.closing) entry.state = 'error'
    changed(id)
    return false
  }
}

export function hydrate(value: WorkerRecord): WorkerEntry {
  const existing = entries.get(value.id)
  if (existing) return existing
  const { saved, replayedDeltas } = loadWorkerHistoryWithDeltas(value.id)
  const interrupted = new Set(
    saved.receipts
      .filter((receipt) => ['queued', 'running'].includes(receipt.state))
      .map((receipt) => receipt.id),
  )
  const receipts = saved.receipts.map((receipt) =>
    interrupted.has(receipt.id)
      ? {
          ...receipt,
          state: 'interrupted' as const,
          error: 'The previous Worker connection ended. This task was not replayed.',
        }
      : receipt,
  )
  const items = saved.items.map((item) =>
    item.role === 'user' && interrupted.has(item.id)
      ? {
          ...item,
          delivery: {
            state: 'interrupted',
            error: 'The previous connection ended. This task was not replayed.',
          },
        }
      : item.role === 'assistant'
        ? {
            ...item,
            blocks: item.blocks.map((block) =>
              block.kind === 'tool'
                ? { ...block, running: false }
                : block.kind === 'thinking'
                  ? { ...block, done: true }
                  : block,
            ),
          }
        : item,
  )
  const session: Session = {
    id: 'worker:' + value.id,
    title: value.title,
    engine: value.engine,
    group: '',
    createdAt: Date.now(),
    items,
    commands: [],
    models: [],
    model: value.model,
    permissionMode: value.permissionMode ?? 'bypassPermissions',
    thinking: false,
    thinkingSupported: false,
    busy: false,
  }
  const entry: WorkerEntry = {
    info: { usage: saved.usage },
    session,
    receipts,
    effort: value.effort,
    revision: (saved.revision ?? 0) + 1,
    state: 'stopped',
    life: new AbortController(),
    children: [],
    closing: false,
    persistedItems: [...items],
    deltaCount: 0,
    persistEpoch: 0,
    persistChain: Promise.resolve(),
  }
  entries.set(value.id, entry)
  if (interrupted.size || replayedDeltas > 0) persist(value.id, entry)
  return entry
}

export function workerSnapshot(id: string): WorkerSnapshot {
  const value = get(id)
  const entry = hydrate(value)
  const features = { ...(entry.info.features ?? workerFeatures(value.engine)) }
  const model = activeModel(entry.session.models, entry.session.model)
  if (model?.inputModalities) {
    features.images = features.images && model.inputModalities.includes('image')
  }
  return {
    worker: present(value),
    features,
    commands: workerCommands(
      value.engine,
      features,
      entry.session.commands,
      entry.session.models,
      entry.session.model,
    ),
    configOptions: entry.info.configOptions ?? [],
    planMode: entry.info.planMode ?? value.planMode,
    thinking: entry.info.thinking ?? value.thinking,
    fastMode: entry.info.fastMode ?? value.fastMode,
    fastModeState: entry.info.fastModeState,
    fastModeDisabledReason: entry.info.fastModeDisabledReason,
    usage: entry.info.usage,
    configuration: {
      model: value.model,
      effort: value.effort,
      permissionMode: value.permissionMode ?? 'bypassPermissions',
      planMode: value.planMode,
      thinking: value.thinking,
      fastMode: value.fastMode,
      nativeOptions: value.nativeOptions,
    },
    requiresReconnect: !!entry.runtime && entry.policy !== (value.permissionMode ?? 'bypassPermissions'),
    items: entry.session.items,
    receipts: entry.receipts,
    models: entry.session.models,
    model: entry.session.model,
    effort: entry.effort,
    approvals: approvalsFor('worker:' + id),
    pendingMessages: entry.receipts
      .filter((receipt) => receipt.state === 'queued')
      .map(({ id: receiptId, text }) => ({ id: receiptId, text })),
    currentMessageId: entry.current?.id,
    revision: entry.revision,
  }
}

export function nativeInfo(id: string, entry: WorkerEntry, info: WorkerRuntimeInfo) {
  if (entry.closing || !entries.has(id)) return
  entry.info = { ...entry.info, ...info }
  if (info.commands) entry.session.commands = info.commands
  if (info.models) entry.session.models = info.models
  if (Object.hasOwn(info, 'model')) entry.session.model = info.model
  if (Object.hasOwn(info, 'effort')) entry.effort = info.effort
  if (info.nativeSessionId || info.sessionFile) {
    atomicJson(
      workersFile,
      records().map((worker) =>
        worker.id === id
          ? {
              ...worker,
              ...(info.nativeSessionId ? { nativeSessionId: info.nativeSessionId } : {}),
              ...(info.sessionFile ? { sessionFile: info.sessionFile } : {}),
            }
          : worker,
      ),
    )
  }
  update(id, entry, true)
}

export function delivery(
  entry: WorkerEntry,
  receipt: WorkerReceipt,
  state: WorkerReceipt['state'],
  error?: string,
) {
  receipt.state = state
  receipt.error = error
  entry.session.items = entry.session.items.map((item) =>
    item.id === receipt.id && item.role === 'user'
      ? {
          ...item,
          delivery: {
            state: state === 'running' || state === 'completed' ? 'accepted' : state,
            error,
          },
        }
      : item,
  )
}

export function finishBlocks(entry: WorkerEntry) {
  entry.session.items = entry.session.items.map((item) =>
    item.role === 'assistant'
      ? {
          ...item,
          blocks: item.blocks.map((block) =>
            block.kind === 'tool'
              ? { ...block, running: false }
              : block.kind === 'thinking'
                ? { ...block, done: true }
                : block,
          ),
        }
      : item,
  )
}

export function cancelQueue(entry: WorkerEntry, reason: string) {
  for (const receipt of entry.receipts) {
    if (receipt.state === 'queued') {
      delivery(entry, receipt, 'interrupted', reason)
    }
  }
}

export async function closeEntry(id: string, entry: WorkerEntry, preserveQueue = false) {
  if (entry.closePromise) return entry.closePromise
  entry.closing = true
  clearEntryTimers(entry)
  entry.state = 'stopping'
  entry.background = false
  if (!preserveQueue) cancelQueue(entry, 'Worker stopped. This queued task was cancelled.')
  cancelApprovals('worker:' + id)
  safeUpdate(id, entry)
  entry.closePromise = (async () => {
    await closeWorkerProcesses(entry.children, async () => {
      entry.life.abort()
      entry.controller?.abort()
      if (entry.runtime) {
        await entry.runtime.close()
      } else {
        for (const child of entry.children) terminateTree(child)
        await entry.opening?.catch(() => {})
      }
      await entry.pumping
    })
    clearEntryTimers(entry)
    await entry.persistChain.catch(() => {})
    entry.runtime = undefined
    entry.children = []
    entry.state = 'stopped'
    entry.closing = false
    finishBlocks(entry)
    if (!safeUpdate(id, entry)) {
      throw Error('Worker stopped, but its history could not be saved. Its record was retained.')
    }
  })()
    .catch((error) => {
      entry.state = entry.runtime?.connected?.() === false ? 'stopped' : 'error'
      entry.error = (error as Error).message
      safeUpdate(id, entry)
      throw error
    })
    .finally(() => {
      clearEntryTimers(entry)
      entry.closePromise = undefined
    })
  return entry.closePromise
}

/** The exact same filesystem/transfer implementation as employee workspaces, with Worker ownership and host checks. */
export function workerFileEndpoint(id: string, filePath: string): FileEndpoint {
  const value = get(id)
  const effective = location(value)
  const context = requestContext()
  const root = effective.cwd
  const remote = effective.remote ?? undefined
  return {
    root,
    path: filePath || '.',
    remote,
    validate: () =>
      withCaller(context, () => {
        const current = location(get(id))
        if (current.cwd !== root || JSON.stringify(current.remote ?? undefined) !== JSON.stringify(remote)) {
          throw Error('Worker workspace or execution host changed')
        }
      }),
  }
}

export async function workerFile(id: string, operation: string, args: Record<string, any> = {}) {
  const end = workerFileEndpoint(id, args.path ?? '.')
  const map: Record<string, string> = { info: 'copy-info', image: 'read-image', chunk: 'copy-read' }
  const op = map[operation] ?? operation
  await end.validate?.(op, args)
  return end.remote
    ? remoteFiles('worker-' + id, end.remote, op, { ...args, path: end.path, length: 262144 })
    : workspaceFiles(end.root, op, { ...args, path: end.path, length: 262144 })
}

export async function workerAttachments(value: WorkerRecord, images?: string[], files?: string[]) {
  const pictures = attachmentPaths(images)
  const documents = attachmentPaths(files)
  if (pictures.length + documents.length > 16) throw Error('Choose at most 16 attachments')
  const data = await Promise.all(
    pictures.map(async (f) => {
      const image = await workerFile(value.id, 'image', { path: f })
      return { path: f, data: image.data, mimeType: image.mimeType }
    }),
  )
  const info = await Promise.all(
    documents.map(async (f) => attachmentInfo(f, await workerFile(value.id, 'info', { path: f }), 'file')),
  )
  return { images: data, files: info }
}

export const idle = (id: string, entry: WorkerEntry) => {
  if (
    stopping.has(id) ||
    entry.current ||
    entry.background ||
    entry.opening ||
    entry.closing ||
    entry.receipts.some((receipt) => receipt.state === 'queued') ||
    approvalsFor('worker:' + id).length
  ) {
    throw Error('Wait for the current Worker task before changing its context')
  }
}
