import { validateApiArguments } from './api-contract'
import { workerFeatures } from './engines/worker-tools'
import { supportsFast } from '../shared/engine-commands'
import { workerPermissionModes, type WorkerSettings } from '../shared/worker-controls'
import { attachmentPaths } from '../shared/message-attachments'
import { requestContext } from './request-context'
import { listTerminals, closeTerminal } from './terminals'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { APP_HOME } from '../shared/protocol'
import { isEngine, ENGINE_DEFINITIONS } from '../shared/engines'
import type {
  NativeWorkerDraftResult,
  NativeWorkerEngine,
  WorkerReceipt,
} from '../shared/native-worker'
import { atomicJson } from './atomic-file'
import { executionEmployee } from './workspaces'
import { isAppAdministrator } from './application-authority'
import { onCoreEvent } from './core-events'
import { apply, applyAgent, renderTranscript } from '../shared/transcript'
import { approvalsFor, answerApproval, cancelApprovals } from './approvals'
import { openWorkerRuntime } from './engines/worker-runtime'
import { closeWorkerProcesses } from './worker-processes'
import { terminateTree } from './platform'
import { engineExecutable } from './engines/executable'
import { resolveBinary } from './exec'
import type { WorkerRecord, WorkerEntry } from './native-worker-history'
import {
  workersFile as file,
  stopping,
  entries,
  records,
  owner,
  authorizeWorker,
  changed,
  get,
  present,
  location,
  update,
  safeUpdate,
  hydrate,
  workerSnapshot,
  nativeInfo,
  delivery,
  finishBlocks,
  cancelQueue,
  closeEntry,
  workerAttachments,
} from './native-worker-state'

let slashRunner:
  | ((id: string, text: string, clientMessageId?: string) => Promise<any>)
  | undefined

export function registerWorkerSlashRunner(
  fn: (id: string, text: string, clientMessageId?: string) => Promise<any>,
) {
  slashRunner = fn
}

export function listWorkers(employee?: string) {
  const principal = requestContext().principal
  if (employee || (!isAppAdministrator(principal) && principal.kind === 'agent')) {
    owner(employee)
  }
  return records()
    .filter((w) =>
      employee
        ? w.employee === employee
        : isAppAdministrator(principal) || (principal.kind === 'agent' && w.employee === principal.employeeId),
    )
    .map(present)
}

export function workerEngines(): NativeWorkerEngine[] {
  return Object.keys(ENGINE_DEFINITIONS).map((engine) => {
    const id = engine as NativeWorkerEngine['engine']
    const executable = engineExecutable(id, false)
    const resolved = path.isAbsolute(executable) ? executable : resolveBinary(executable)
    return {
      engine: id,
      label: ENGINE_DEFINITIONS[id].label,
      installed: path.isAbsolute(resolved) && fs.existsSync(resolved),
    }
  })
}

export function createWorker(args: {
  employee?: string
  engine: string
  title?: string
  cwd?: string
  clientRequestId?: string
}) {
  if (!isEngine(args.engine)) throw Error('Unsupported native Coding Agent engine')
  const principal = requestContext().principal
  const owned =
    args.employee || !isAppAdministrator(principal) || (principal.kind === 'agent' && !args.cwd)
      ? owner(args.employee)
      : undefined
  if (!owned && !args.cwd?.trim()) throw Error('Choose an existing Worker workspace')
  const effective = owned ? executionEmployee(owned.store, owned.card) : undefined
  if (effective?.remote && !['codex', 'claude'].includes(args.engine)) {
    throw Error('This engine’s graphical Worker requires a Core-local folder; the host will not be changed.')
  }
  const paths = effective?.remote?.os === 'windows' ? path.win32 : effective?.remote ? path.posix : path
  const value: WorkerRecord = {
    id: randomUUID(),
    ...(owned ? { employee: owned.card.id } : {}),
    title: args.title?.trim() || ENGINE_DEFINITIONS[args.engine].label + ' Worker',
    engine: args.engine,
    cwd: paths.resolve(owned?.card.cwd ?? process.cwd(), args.cwd ?? '.'),
    host: effective?.remote?.host,
    permissionMode: 'bypassPermissions',
    createdAt: new Date().toISOString(),
  }
  if (args.clientRequestId !== undefined) {
    const key = args.clientRequestId
    if (typeof key !== 'string' || !key.trim() || key.length > 160) {
      throw Error('clientRequestId must be 1–160 characters')
    }
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([value.employee ?? null, value.title, value.engine, value.cwd, value.host ?? null]))
      .digest('hex')
    const previous = records().find(
      (worker) =>
        worker.clientRequestId === key && JSON.stringify(worker.createdBy) === JSON.stringify(principal),
    )
    if (previous) {
      authorizeWorker(previous)
      if (previous.requestFingerprint !== fingerprint) {
        throw Error('clientRequestId already used with different Worker settings')
      }
      return present(previous)
    }
    value.createdBy = principal
    value.clientRequestId = key
    value.requestFingerprint = fingerprint
  }
  location(value)
  atomicJson(file, [...records(), value])
  changed()
  return present(value)
}

export async function startWorker(id: string, _cols?: number, _rows?: number) {
  const value = get(id)
  const entry = hydrate(value)
  if (_cols !== undefined || _rows !== undefined) {
    throw Error('Graphical Workers do not accept terminal dimensions. Omit cols and rows.')
  }
  if (stopping.has(id) || entry.closing) {
    throw Error('Worker is stopping. Wait for it to exit before reconnecting.')
  }
  if (entry.opening) {
    await entry.opening
    return present(get(id))
  }
  if (entry.runtime && entry.runtime.connected?.() !== false) return present(value)

  entry.opening = (async () => {
    if (entry.runtime) await closeEntry(id, entry, true)
    entry.closing = false
    entry.life = new AbortController()
    entry.children = []
    entry.error = undefined
    entry.session.error = undefined
    entry.session.model = value.model
    entry.effort = value.effort
    entry.state = 'starting'
    update(id, entry, true)
    for (const previous of listTerminals().filter(
      (terminal) => terminal.worker === id && terminal.purpose !== 'shell',
    )) {
      await closeTerminal(previous.id)
    }
    const effective = location(get(id))
    if (effective.accessMode === 'isolated') {
      throw Error('This Worker protocol does not support strict isolation; no unrestricted process was started.')
    }
    const runtime = await openWorkerRuntime({
      id,
      engine: value.engine,
      cwd: effective.remote?.directory ?? effective.cwd,
      remote: effective.remote,
      directory: path.join(APP_HOME, 'native-worker-profiles', id),
      nativeSessionId: value.nativeSessionId,
      sessionFile: value.sessionFile,
      model: value.model,
      effort: value.effort,
      planMode: value.planMode,
      thinking: value.thinking,
      fastMode: value.fastMode,
      nativeOptions: value.nativeOptions,
      permissionMode: value.permissionMode ?? 'bypassPermissions',
      signal: entry.life.signal,
      turnSignal: () => entry.controller?.signal ?? entry.life.signal,
      onProcess: (child) => {
        entry.children.push(child)
        if (entry.closing) terminateTree(child)
      },
      changed: () => safeUpdate(id, entry),
      info: (info) => {
        try {
          nativeInfo(id, entry, info)
        } catch (error) {
          entry.error = 'Worker history could not be saved: ' + (error as Error).message
          entry.state = 'error'
          entry.controller?.abort()
          changed(id)
        }
      },
      event: (event, format) => {
        if (entry.closing || !entries.has(id)) return
        if (event.kind === 'usage') entry.info.usage = event.usage
        if (event.kind === 'background-turn') {
          entry.background = event.busy
          if (event.busy) {
            entry.state = 'working'
          } else {
            if (!entry.current) entry.state = entry.error ? 'error' : 'ready'
            pump(id, entry)
          }
        }
        entry.session = format === 'claude' ? apply(entry.session, event) : applyAgent(entry.session, event)
        if (event.kind === 'notice' && event.level === 'error') {
          entry.error = event.text
          entry.state = 'error'
        }
        update(id, entry)
      },
    })
    if (entry.closing) {
      await runtime.close()
      throw Error('Worker connection was cancelled')
    }
    try {
      location(get(id))
    } catch (error) {
      await runtime.close()
      throw error
    }
    if (entry.error) {
      await runtime.close()
      throw Error(entry.error)
    }
    entry.runtime = runtime
    entry.policy = value.permissionMode ?? 'bypassPermissions'
    entry.state = 'ready'
    update(id, entry, true)
  })()
    .catch(async (error) => {
      if (!entry.closing) {
        entry.error = (error as Error).message
        entry.state = 'error'
        await closeWorkerProcesses(entry.children, async () => {}).catch(() => {})
        update(id, entry, true)
      }
      throw error
    })
    .finally(() => {
      entry.opening = undefined
    })

  await entry.opening
  return present(get(id))
}

function pump(id: string, entry: WorkerEntry) {
  if (entry.pumping || entry.closing || entry.background || !entry.runtime) return
  entry.pumping = (async () => {
    while (!entry.closing && !entry.background && entry.runtime) {
      const receipt = entry.receipts.find((item) => item.state === 'queued')
      if (!receipt) break
      try {
        location(get(id))
      } catch (error) {
        delivery(entry, receipt, 'failed', (error as Error).message)
        cancelQueue(entry, 'Worker access changed. Queued tasks were cancelled.')
        entry.error = (error as Error).message
        entry.state = 'error'
        update(id, entry, true)
        break
      }
      entry.current = receipt
      entry.controller = new AbortController()
      entry.error = undefined
      entry.session.error = undefined
      entry.state = 'working'
      delivery(entry, receipt, 'running')
      update(id, entry, true)
      try {
        const attachments = await workerAttachments(
          get(id),
          (receipt as WorkerReceipt & { images?: string[] }).images,
          (receipt as WorkerReceipt & { files?: string[] }).files,
        )
        const promptBody = [
          receipt.text,
          attachments.files.length
            ? '[Attached files]\n' + attachments.files.map((f) => f.path).join('\n')
            : '',
        ]
          .filter(Boolean)
          .join('\n\n')
        await entry.runtime.send(promptBody, entry.controller.signal, attachments.images)
        if (entry.closing || entry.controller.signal.aborted) {
          delivery(entry, receipt, 'interrupted', 'Task interrupted')
        } else if (entry.error) {
          throw Error(entry.error)
        } else {
          delivery(entry, receipt, 'completed')
        }
      } catch (error) {
        const interrupted = entry.closing || entry.controller.signal.aborted
        delivery(entry, receipt, interrupted ? 'interrupted' : 'failed', (error as Error).message)
        if (!interrupted) {
          entry.error = (error as Error).message
          cancelQueue(entry, 'A previous task failed. This task was not replayed.')
        }
      } finally {
        entry.current = undefined
        entry.controller = undefined
        cancelApprovals('worker:' + id)
        if (receipt.state !== 'completed') finishBlocks(entry)
        if (!entry.closing) {
          entry.state = entry.runtime?.connected?.() === false ? 'stopped' : entry.error ? 'error' : 'ready'
        }
        safeUpdate(id, entry)
      }
      if (entry.error) break
    }
  })()
    .catch((error) => {
      entry.error = (error as Error).message
      entry.state = 'error'
      cancelQueue(entry, 'Worker history could not be saved. Queued tasks were cancelled.')
      changed(id)
    })
    .finally(() => {
      entry.pumping = undefined
    })
}

export async function sendWorker(
  id: string,
  text: string,
  clientMessageId: string = randomUUID(),
  images?: string[],
  files?: string[],
  nativeCommand = false,
) {
  const value = get(id)
  const entry = hydrate(value)
  if (!nativeCommand && /^\/[a-z][\w:-]*(?:\s|$)/i.test(text.trim())) {
    if (images?.length || files?.length) {
      throw Error('Run slash commands without attachments; your attachments were kept')
    }
    if (!slashRunner) throw Error('Worker command handler is unavailable')
    return slashRunner(id, text, clientMessageId)
  }
  if (
    typeof text !== 'string' ||
    (!text.trim() && !images?.length && !files?.length) ||
    text.length > 100000
  ) {
    throw Error('Worker task text must contain 1–100000 characters')
  }
  if (typeof clientMessageId !== 'string' || !clientMessageId.trim() || clientMessageId.length > 160) {
    throw Error('clientMessageId must contain 1–160 characters')
  }
  const sameInput = (rec: any) =>
    rec.text === text &&
    JSON.stringify(rec.images ?? []) === JSON.stringify(images ?? []) &&
    JSON.stringify(rec.files ?? []) === JSON.stringify(files ?? [])

  const previous = entry.receipts.find((receipt) => receipt.clientMessageId === clientMessageId)
  if (previous) {
    if (!sameInput(previous)) throw Error('clientMessageId was already used with different task text')
    return { accepted: !['failed', 'interrupted'].includes(previous.state), receipt: previous, duplicate: true }
  }
  location(value)
  const attachments = await workerAttachments(value, images, files)
  location(get(id))
  if (entries.get(id) !== entry) throw Error('Worker connection changed before accepting this task')
  const accepted = entry.receipts.find((receipt) => receipt.clientMessageId === clientMessageId)
  if (accepted) {
    if (!sameInput(accepted)) throw Error('clientMessageId was already used with different task text')
    return { accepted: !['failed', 'interrupted'].includes(accepted.state), receipt: accepted, duplicate: true }
  }
  if (images?.length && !workerSnapshot(id).features.images) {
    throw Error('This native engine does not expose image input')
  }
  if (entry.runtime && entry.policy !== (value.permissionMode ?? 'bypassPermissions')) {
    throw Error('Reconnect the Worker to apply its changed permissions before sending new work.')
  }
  if (entry.closing) throw Error('Worker is stopping')
  if (stopping.has(id)) throw Error('Worker settings are being applied. Wait for the current operation.')

  const receipt: WorkerReceipt = {
    id: randomUUID(),
    clientMessageId,
    text,
    ...(images?.length ? { images } : {}),
    ...(files?.length ? { files } : {}),
    createdAt: Date.now(),
    state: 'queued',
  }
  entry.receipts.push(receipt)
  entry.session.items = [
    ...entry.session.items,
    {
      role: 'user',
      id: receipt.id,
      text,
      ...(images?.length ? { images } : {}),
      ...(files?.length ? { files: attachments.files } : {}),
      createdAt: receipt.createdAt,
      delivery: { state: 'queued' },
    },
  ]
  try {
    update(id, entry, true)
  } catch (error) {
    entry.receipts = entry.receipts.filter((r) => r.id !== receipt.id)
    entry.session.items = entry.session.items.filter((item) => item.id !== receipt.id)
    throw error
  }
  void startWorker(id)
    .then(() => pump(id, entry))
    .catch((error) => {
      if (entry.closing || entry.state === 'stopped' || !entries.has(id) || !records().some((w) => w.id === id)) {
        return
      }
      for (const pending of entry.receipts) {
        if (pending.state === 'queued') delivery(entry, pending, 'failed', (error as Error).message)
      }
      entry.error = (error as Error).message
      entry.state = 'error'
      update(id, entry, true)
    })
  return { accepted: true, receipt, duplicate: false }
}

export function dequeueWorker(id: string, messageId: string) {
  const entry = hydrate(get(id))
  const receipt = entry.receipts.find((item) => item.id === messageId && item.state === 'queued')
  if (receipt) delivery(entry, receipt, 'interrupted', 'Queued task cancelled')
  update(id, entry, true)
  return workerSnapshot(id)
}

export function respondWorker(
  id: string,
  requestId: string,
  decision: string,
  answers?: { [key: string]: string | string[] },
  form?: { [key: string]: unknown },
) {
  const value = get(id)
  if (decision === 'allow') location(value)
  return answerApproval('worker:' + id, requestId, decision === 'allow', answers, form)
}

export async function configureWorker(id: string, changes: WorkerSettings) {
  validateApiArguments('worker.configure', { id, ...changes })
  const value = get(id)
  const entry = hydrate(value)
  location(value)
  if (stopping.has(id)) throw Error('Worker settings are being applied. Wait for the current operation.')
  if (changes.permissionMode !== undefined && !workerPermissionModes(value.engine).includes(changes.permissionMode)) {
    throw Error('This native engine does not expose that permission mode')
  }
  if (
    (changes.permissionMode !== undefined || changes.nativeOptions !== undefined) &&
    !isAppAdministrator(requestContext().principal)
  ) {
    throw Error('Only the user or Secretary may change Worker permissions')
  }
  if (
    entry.current ||
    entry.background ||
    entry.receipts.some((receipt) => receipt.state === 'queued') ||
    entry.opening ||
    entry.closing ||
    approvalsFor('worker:' + id).length
  ) {
    throw Error('Wait for the current Worker task before changing its settings')
  }
  if (changes.nativeOptions) {
    if (
      Object.keys(changes.nativeOptions).some((name) =>
        ['model', 'effort', 'reasoning_effort', 'thought_level'].includes(name),
      )
    ) {
      throw Error('Use the named model and effort controls')
    }
    if (!entry.runtime) throw Error('Connect before changing native options')
    for (const [name, selected] of Object.entries(changes.nativeOptions)) {
      const option = entry.info.configOptions?.find((opt) => opt.id === name)
      if (!option?.options.some((choice) => choice.value === selected)) {
        throw Error('Choose an option reported by this native engine')
      }
    }
  }
  if (changes.model && !entry.session.models.some((m) => m.value === changes.model)) {
    throw Error('Connect first and choose a model from this native engine’s catalog')
  }
  const model = entry.session.models.find((m) => m.value === (changes.model || entry.session.model))
  const nativeEffortAfterModel =
    value.engine === 'antigravity' && entry.runtime && changes.model && changes.model !== entry.session.model
  if (changes.effort && !nativeEffortAfterModel && !model?.supportedEffortLevels?.includes(changes.effort)) {
    throw Error('This model does not support the selected reasoning effort')
  }
  const features = entry.info.features ?? workerFeatures(value.engine)
  for (const [field, capability] of [
    ['planMode', 'plan'],
    ['thinking', 'thinking'],
    ['fastMode', 'fast'],
  ] as const) {
    if (changes[field] !== undefined && !features[capability]) {
      throw Error('This native engine does not expose ' + field)
    }
  }
  if (changes.fastMode && !supportsFast(value.engine, model)) {
    throw Error('This native model does not advertise Fast mode')
  }
  const previousNative: WorkerSettings = {
    model: entry.session.model ?? '',
    effort: entry.effort ?? '',
    ...(features.plan ? { planMode: entry.info.planMode ?? false } : {}),
    ...(features.thinking ? { thinking: entry.info.thinking ?? true } : {}),
    ...(features.fast ? { fastMode: entry.info.fastMode ?? false } : {}),
    ...(changes.nativeOptions
      ? {
          nativeOptions: Object.fromEntries(
            (entry.info.configOptions ?? [])
              .filter((option) => Object.hasOwn(changes.nativeOptions!, option.id))
              .map((option) => [option.id, option.currentValue]),
          ),
        }
      : {}),
  }
  const patch = {
    ...changes,
    ...(changes.model !== undefined && entry.info.fastMode && !supportsFast(value.engine, model)
      ? { fastMode: false }
      : {}),
    ...(changes.nativeOptions ? { nativeOptions: { ...value.nativeOptions, ...changes.nativeOptions } } : {}),
    ...(changes.model !== undefined && changes.model !== value.model ? { effort: changes.effort ?? '' } : {}),
  }
  stopping.add(id)
  try {
    if (entry.runtime && Object.keys(patch).some((key) => key !== 'permissionMode')) {
      if (!entry.runtime.configure) throw Error('This native connection cannot change its settings while connected')
      await entry.runtime.configure(patch)
    }
    const next = { ...get(id), ...patch }
    if (changes.nativeOptions?.mode !== undefined) delete next.planMode
    if (changes.planMode !== undefined && next.nativeOptions) {
      next.nativeOptions = { ...next.nativeOptions }
      delete next.nativeOptions.mode
    }
    if (!next.model) delete next.model
    if (!next.effort) delete next.effort
    atomicJson(file, records().map((worker) => (worker.id === id ? next : worker)))
    if (!entry.runtime) {
      entry.session.model = next.model
      entry.effort = next.effort
      entry.info = { ...entry.info, planMode: next.planMode, thinking: next.thinking, fastMode: next.fastMode }
    }
    update(id, entry, true)
    return workerSnapshot(id)
  } catch (error) {
    if (entry.runtime?.configure && Object.keys(patch).some((key) => key !== 'permissionMode')) {
      try {
        await entry.runtime.configure(previousNative)
      } catch {}
    }
    throw error
  } finally {
    stopping.delete(id)
  }
}

export async function interruptWorker(id: string, expectedMessageId?: string) {
  const entry = hydrate(get(id))
  if (expectedMessageId && entry.current?.id !== expectedMessageId) {
    throw Error('The Worker task changed. Review the current task before stopping.')
  }
  cancelQueue(entry, 'Queued task cancelled by Stop')
  if (entry.opening && !entry.runtime) {
    await closeEntry(id, entry)
    return present(get(id))
  }
  const active = entry.controller
  active?.abort()
  cancelApprovals('worker:' + id)
  if (!active && entry.background && entry.runtime) await entry.runtime.interrupt()
  if (entry.pumping) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const done = await Promise.race([
        entry.pumping.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 1000)
        }),
      ])
      if (!done) await closeEntry(id, entry)
    } finally {
      clearTimeout(timer)
    }
  }
  entry.background = false
  update(id, entry, true)
  return present(get(id))
}

export async function readWorker(id: string, cursor = 0, waitMs = 0) {
  const entry = hydrate(get(id))
  const text = () => renderTranscript(entry.session.items)
  const signal = requestContext().signal
  if (waitMs && entry.revision === cursor) {
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        off()
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      const off = onCoreEvent((event) => {
        if (event.channel === 'workers:changed' && (!event.payload.id || event.payload.id === id)) finish()
      })
      const timer = setTimeout(finish, Math.min(waitMs, 15000))
      signal?.addEventListener('abort', finish, { once: true })
      if (signal?.aborted) finish()
    })
  }
  get(id)
  const updated = cursor === 0 || cursor !== entry.revision
  return { ...present(get(id)), output: updated ? text() : '', cursor: entry.revision, reset: cursor > 0 && updated }
}

export function inputWorker(id: string, data: string, expectedTerminal?: string) {
  if (expectedTerminal !== undefined || /[\u001b\u0000]/.test(data)) {
    throw Error('Workers use graphical conversations. Raw terminal input is unsupported; use worker.send.')
  }
  return sendWorker(id, data.replace(/\r$/, ''))
}

export function saveWorkerDraft(
  id: string,
  text: string,
  expectedRevision?: number,
  newAttempt = false,
  images?: string[],
  files?: string[],
): NativeWorkerDraftResult {
  const value = get(id)
  const current = value.draft ?? { text: '', revision: 0 }
  if (typeof text !== 'string' || text.length > 100000) throw Error('Worker draft text must be at most 100000 characters')
  if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
    throw Error('expectedRevision must be a nonnegative integer')
  }
  if (expectedRevision !== undefined && expectedRevision !== current.revision) return { applied: false, draft: current }
  attachmentPaths(images)
  attachmentPaths(files)
  if ((images?.length ?? 0) + (files?.length ?? 0) > 16) throw Error('Choose at most 16 attachments')
  if (
    text === current.text &&
    JSON.stringify(images ?? []) === JSON.stringify(current.images ?? []) &&
    JSON.stringify(files ?? []) === JSON.stringify(current.files ?? []) &&
    !newAttempt
  ) {
    return { applied: true, draft: current }
  }
  const draft = {
    text,
    ...(images?.length ? { images } : {}),
    ...(files?.length ? { files } : {}),
    revision: current.revision + 1,
  }
  atomicJson(file, records().map((worker) => (worker.id === id ? { ...worker, draft } : worker)))
  changed()
  return { applied: true, draft }
}

export function resizeWorker(id: string, _cols: number, _rows: number) {
  get(id)
  throw Error('Workers use graphical conversations and have no terminal to resize.')
}

export async function stopWorker(id: string, remove = false) {
  const value = get(id)
  if (stopping.has(id)) throw Error('Worker is stopping. Wait for process termination to finish.')
  stopping.add(id)
  try {
    const entry = hydrate(value)
    await closeEntry(id, entry)
    for (const terminal of listTerminals().filter(
      (t) => t.worker === id && (remove || t.purpose !== 'shell'),
    )) {
      await closeTerminal(terminal.id)
    }
    get(id)
    if (remove) {
      atomicJson(file, records().filter((worker) => worker.id !== id))
      entries.delete(id)
    }
    changed(id)
    return remove ? true : present(get(id))
  } finally {
    stopping.delete(id)
  }
}

export async function removeEmployeeWorkers(employee: string) {
  for (const value of records().filter((worker) => worker.employee === employee)) {
    const entry = entries.get(value.id)
    if (entry) await closeEntry(value.id, entry)
    for (const terminal of listTerminals().filter((t) => t.worker === value.id)) await closeTerminal(terminal.id)
    entries.delete(value.id)
  }
  atomicJson(file, records().filter((worker) => worker.employee !== employee))
  changed()
}

export async function closeWorkers() {
  const results = await Promise.allSettled([...entries].map(([id, entry]) => closeEntry(id, entry)))
  for (const result of results) {
    if (result.status === 'rejected') console.error('Worker shutdown:', (result.reason as Error).message)
  }
}
