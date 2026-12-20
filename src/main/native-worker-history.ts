import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { APP_HOME } from '../shared/protocol'
import type { PrincipalRef } from '../shared/management'
import type { NativeWorker, WorkerReceipt, WorkerState } from '../shared/native-worker'
import type { WorkerPermissionMode, WorkerRuntimeInfo } from '../shared/worker-controls'
import type { Session } from '../shared/types'
import type { ChildProcess } from 'node:child_process'
import type { WorkerRuntime } from './engines/worker-runtime'
import { atomicJson, readJson } from './atomic-file'

export type WorkerRecord = Omit<
  NativeWorker,
  'running' | 'terminal' | 'exitCode' | 'busy' | 'state' | 'error'
> & {
  sessionFile?: string
  archives?: { id: string; createdAt: number; nativeSessionId?: string; title: string }[]
  resets?: { key: string; archive?: string }[]
} & {
  createdBy?: PrincipalRef
  clientRequestId?: string
  requestFingerprint?: string
}

export type WorkerHistory = {
  usage?: unknown
  revision?: number
  items: Session['items']
  receipts: WorkerReceipt[]
}

export type WorkerHistoryDelta =
  | {
      op: 'patch'
      revision: number
      replaceFrom: number
      items: Session['items']
      receipts: WorkerReceipt[]
      usage?: unknown
    }
  | {
      op: 'full'
      revision: number
      items: Session['items']
      receipts: WorkerReceipt[]
      usage?: unknown
    }

export type WorkerEntry = {
  info: WorkerRuntimeInfo
  session: Session
  effort?: string
  receipts: WorkerReceipt[]
  revision: number
  state: WorkerState
  background?: boolean
  policy?: WorkerPermissionMode
  error?: string
  current?: WorkerReceipt
  runtime?: WorkerRuntime
  opening?: Promise<void>
  pumping?: Promise<void>
  controller?: AbortController
  life: AbortController
  children: ChildProcess[]
  closing: boolean
  timer?: ReturnType<typeof setTimeout>
  saveTimer?: ReturnType<typeof setTimeout>
  closePromise?: Promise<void>
  persistedItems: Session['items']
  deltaCount: number
  persistEpoch: number
  persistChain: Promise<void>
}

const WORKER_DELTA_COMPACT_THRESHOLD = 32

export const workerHistoryFile = (id: string) => path.join(APP_HOME, 'worker-conversations', id + '.json')
export const workerDeltaFile = (id: string) => path.join(APP_HOME, 'worker-conversations', id + '.jsonl')
export const workerArchiveFile = (id: string, archiveId: string) =>
  path.join(APP_HOME, 'worker-conversations', `${id}-${archiveId}.json`)

export function buildWorkerHistoryPayload(
  entry: WorkerEntry,
  value: WorkerRecord | undefined,
) {
  return {
    revision: entry.revision,
    items: entry.session.items,
    receipts: entry.receipts,
    usage: entry.info.usage,
    ...(value
      ? {
          nativeSessionId: value.nativeSessionId,
          sessionFile: value.sessionFile,
          engine: value.engine,
          cwd: value.cwd,
          host: value.host,
          title: value.title,
          employee: value.employee,
          draft: value.draft,
        }
      : {}),
  }
}

async function rejectSymlinkAsync(target: string) {
  try {
    const st = await fs.promises.lstat(target)
    if (st.isSymbolicLink()) throw Error('Refusing a state-file symlink')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function rejectSymlinkSync(target: string) {
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
    throw Error('Refusing a state-file symlink')
  }
}

function computeDeltaRecord(entry: WorkerEntry): WorkerHistoryDelta {
  const prev = entry.persistedItems
  const curr = entry.session.items
  let prefix = 0
  const minLen = Math.min(prev.length, curr.length)
  while (prefix < minLen && prev[prefix] === curr[prefix]) prefix++
  if (prefix > 0 && curr.length >= prev.length) {
    return {
      op: 'patch',
      revision: entry.revision,
      replaceFrom: prefix,
      items: curr.slice(prefix),
      receipts: entry.receipts,
      usage: entry.info.usage,
    }
  }
  return {
    op: 'full',
    revision: entry.revision,
    items: curr,
    receipts: entry.receipts,
    usage: entry.info.usage,
  }
}

export function persistWorkerHistory(
  id: string,
  entry: WorkerEntry,
  lookupRecord: (id: string) => WorkerRecord | undefined,
) {
  clearTimeout(entry.saveTimer)
  entry.saveTimer = undefined
  // Bump persistEpoch so any already-queued async streaming delta becomes a no-op and can never clobber this newer snapshot.
  entry.persistEpoch++
  const target = workerHistoryFile(id)
  const log = workerDeltaFile(id)
  rejectSymlinkSync(log)
  atomicJson(target, buildWorkerHistoryPayload(entry, lookupRecord(id)), true, 'background')
  fs.rmSync(log, { force: true })
  entry.persistedItems = [...entry.session.items]
  entry.deltaCount = 0
}

export function enqueueWorkerStreamingDelta(
  id: string,
  entry: WorkerEntry,
  lookupRecord: (id: string) => WorkerRecord | undefined,
  onChanged: (id: string) => void,
) {
  const target = workerHistoryFile(id)
  const log = workerDeltaFile(id)
  const epoch = entry.persistEpoch
  const delta = computeDeltaRecord(entry)
  const line = JSON.stringify(delta) + '\n'
  const snapshotItems = [...entry.session.items]
  const compactNow = entry.deltaCount + 1 >= WORKER_DELTA_COMPACT_THRESHOLD
  const fullPayload = compactNow ? JSON.stringify(buildWorkerHistoryPayload(entry, lookupRecord(id))) + '\n' : ''

  entry.persistChain = entry.persistChain
    .then(async () => {
      if (entry.persistEpoch !== epoch) return
      await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
      await rejectSymlinkAsync(target)
      await rejectSymlinkAsync(log)
      if (entry.persistEpoch !== epoch) return
      if (compactNow) {
        const temp = `${target}.${randomUUID()}.tmp`
        try {
          await fs.promises.writeFile(temp, fullPayload, { encoding: 'utf8', mode: 0o600 })
          if (entry.persistEpoch !== epoch) return
          await fs.promises.rename(temp, target)
          await fs.promises.rm(log, { force: true })
          if (entry.persistEpoch === epoch) {
            entry.persistedItems = snapshotItems
            entry.deltaCount = 0
          }
        } finally {
          await fs.promises.rm(temp, { force: true }).catch(() => {})
        }
      } else {
        await fs.promises.appendFile(log, line, { encoding: 'utf8', mode: 0o600 })
        if (entry.persistEpoch === epoch) {
          entry.persistedItems = snapshotItems
          entry.deltaCount++
        }
      }
    })
    .catch((error) => {
      if (entry.persistEpoch !== epoch) return
      entry.error = 'Worker history could not be saved: ' + (error as Error).message
      entry.state = 'error'
      onChanged(id)
    })
}

export function loadWorkerHistoryWithDeltas(id: string): {
  saved: WorkerHistory
  replayedDeltas: number
} {
  const saved = readJson<WorkerHistory>(workerHistoryFile(id), () => ({ items: [], receipts: [] }))
  const log = workerDeltaFile(id)
  let replayedDeltas = 0
  if (fs.existsSync(log)) {
    rejectSymlinkSync(log)
    const raw = fs.readFileSync(log, 'utf8')
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const delta = JSON.parse(trimmed) as WorkerHistoryDelta
        if (
          typeof delta.revision === 'number' &&
          typeof saved.revision === 'number' &&
          delta.revision <= saved.revision
        ) {
          continue
        }
        if (
          delta.op === 'patch' &&
          Number.isInteger(delta.replaceFrom) &&
          delta.replaceFrom >= 0 &&
          Array.isArray(delta.items)
        ) {
          saved.items = [...saved.items.slice(0, delta.replaceFrom), ...delta.items]
        } else if (delta.op === 'full' && Array.isArray(delta.items)) {
          saved.items = delta.items
        } else {
          continue
        }
        if (Array.isArray(delta.receipts)) saved.receipts = delta.receipts
        if (delta.usage !== undefined) saved.usage = delta.usage
        if (typeof delta.revision === 'number') saved.revision = delta.revision
        replayedDeltas++
      } catch {
        /* Ignore a torn trailing JSONL delta line from an abrupt crash. */
      }
    }
  }
  return { saved, replayedDeltas }
}
