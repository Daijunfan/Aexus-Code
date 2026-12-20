import { validateApiArguments } from './api-contract'
import { workerPublicData } from './engines/worker-tools'
import { requestContext } from './request-context'
import {
  openTerminal,
  readTerminal,
  inputTerminal,
  resizeTerminal,
  listTerminals,
  closeTerminal,
} from './terminals'
import { randomUUID, createHash } from 'node:crypto'
import { atomicJson, readJson } from './atomic-file'
import { isAppAdministrator } from './application-authority'
import { renderTranscript } from '../shared/transcript'
import {
  type WorkerHistory,
  workerHistoryFile,
  workerArchiveFile,
} from './native-worker-history'
import {
  workersFile as file,
  stopping,
  entries,
  records,
  authorizeWorker,
  setWorkerEmitter,
  changed,
  get,
  present,
  location,
  update,
  hydrate,
  workerSnapshot,
  closeEntry,
  workerFileEndpoint,
  workerFile,
  idle,
} from './native-worker-state'
import {
  registerWorkerSlashRunner,
  listWorkers,
  workerEngines,
  createWorker,
  startWorker,
  sendWorker,
  dequeueWorker,
  respondWorker,
  configureWorker,
  interruptWorker,
  readWorker,
  inputWorker,
  saveWorkerDraft,
  resizeWorker,
  stopWorker,
  removeEmployeeWorkers,
  closeWorkers,
} from './native-worker-lifecycle'

export {
  setWorkerEmitter,
  workerSnapshot,
  workerFileEndpoint,
  workerFile,
  listWorkers,
  workerEngines,
  createWorker,
  startWorker,
  sendWorker,
  dequeueWorker,
  respondWorker,
  configureWorker,
  interruptWorker,
  readWorker,
  inputWorker,
  saveWorkerDraft,
  resizeWorker,
  stopWorker,
  removeEmployeeWorkers,
  closeWorkers,
}

export async function inspectWorker(id: string, section: string) {
  const value = get(id)
  const entry = hydrate(value)
  const snapshot = workerSnapshot(id)
  if (section === 'capabilities') {
    return {
      engine: value.engine,
      ...snapshot.features,
      commands: snapshot.commands,
      configOptions: snapshot.configOptions,
    }
  }
  if (['account', 'mcp'].includes(section) && !isAppAdministrator()) {
    throw Error('Only the user or Secretary may inspect native account and MCP configuration')
  }
  if (section === 'config') {
    return {
      title: value.title,
      engine: value.engine,
      cwd: value.cwd,
      host: value.host,
      nativeSessionId: value.nativeSessionId,
      ...snapshot.configuration,
      model: snapshot.model,
      effort: snapshot.effort,
      planMode: snapshot.planMode,
      thinking: snapshot.thinking,
      fastMode: snapshot.fastMode,
      busy: snapshot.worker.busy,
      requiresReconnect: snapshot.requiresReconnect,
      ...(entry.runtime?.inspect && isAppAdministrator()
        ? { native: workerPublicData(await entry.runtime.inspect('config')) }
        : {}),
    }
  }
  if (!entry.runtime?.inspect) throw Error('Connect this Worker to read its native tools and settings')
  const result = workerPublicData(await entry.runtime.inspect(section))
  get(id)
  return section === 'usage' ? { ...result, usage: entry.info.usage ?? result.usage ?? null } : result
}

export async function workerBackground(id: string, processId?: string, stop = false) {
  const value = get(id)
  const entry = hydrate(value)
  if (!entry.runtime) return { data: [] }
  if (!entry.runtime.background) throw Error('This native protocol does not expose background task control')
  if (stop) location(value)
  const result = await entry.runtime.background(processId, stop)
  get(id)
  return result
}

export async function steerWorker(id: string, text: string, expectedMessageId: string) {
  const value = get(id)
  const entry = hydrate(value)
  location(value)
  if (!text.trim() || entry.current?.id !== expectedMessageId || entry.closing) {
    throw Error('The Worker turn changed; review it before steering')
  }
  if (!entry.runtime?.steer) throw Error('This native protocol does not support steering')
  await entry.runtime.steer(text)
  entry.session.items = [
    ...entry.session.items,
    { role: 'user', id: randomUUID(), text, createdAt: Date.now(), delivery: { state: 'accepted' } },
  ]
  update(id, entry, true)
  return { accepted: true, messageId: expectedMessageId }
}

export function workerHistory(id: string, archive?: string) {
  const value = get(id)
  if (!archive) return { archives: value.archives ?? [] }
  const record = value.archives?.find((item) => item.id === archive)
  if (!record) throw Error('Unknown Worker context archive')
  return {
    ...record,
    ...readJson<WorkerHistory>(workerArchiveFile(id, archive), () => {
      throw Error('Worker context archive is unavailable')
    }),
  }
}

export async function resetWorker(id: string, clientRequestId: string) {
  const value = get(id)
  const entry = hydrate(value)
  const key = JSON.stringify([requestContext().principal, clientRequestId])
  if (value.resets?.some((record) => record.key === key)) return workerSnapshot(id)
  location(value)
  idle(id, entry)
  stopping.add(id)
  try {
    await closeEntry(id, entry)
    const current = get(id)
    const archive =
      entry.session.items.length || current.nativeSessionId || current.sessionFile
        ? { id: randomUUID(), createdAt: Date.now(), title: current.title, nativeSessionId: current.nativeSessionId }
        : undefined
    if (archive) {
      atomicJson(
        workerArchiveFile(id, archive.id),
        {
          items: entry.session.items,
          receipts: entry.receipts,
          nativeSessionId: current.nativeSessionId,
          sessionFile: current.sessionFile,
        },
        true,
      )
    }
    atomicJson(
      file,
      records().map((record) =>
        record.id === id
          ? {
              ...record,
              nativeSessionId: undefined,
              sessionFile: undefined,
              archives: [...(record.archives ?? []), ...(archive ? [archive] : [])],
              resets: [...(record.resets ?? []), { key, archive: archive?.id }],
            }
          : record,
      ),
    )
    entry.session.items = []
    entry.receipts = []
    entry.info = { ...entry.info, nativeSessionId: undefined, sessionFile: undefined, usage: undefined }
    entry.error = undefined
    entry.state = 'stopped'
    update(id, entry, true)
    return workerSnapshot(id)
  } finally {
    stopping.delete(id)
  }
}

export async function forkWorker(id: string, title: string, clientRequestId: string) {
  const value = get(id)
  const entry = hydrate(value)
  const key = 'fork:' + createHash('sha256').update(id + ':' + clientRequestId).digest('hex')
  const existing = records().find(
    (record) =>
      record.clientRequestId === key &&
      JSON.stringify(record.createdBy) === JSON.stringify(requestContext().principal),
  )
  if (existing) {
    if (existing.title !== title.trim()) throw Error('Fork request ID already used with a different title')
    authorizeWorker(existing)
    return present(existing)
  }
  location(value)
  idle(id, entry)
  if (!entry.runtime?.fork) throw Error('Connect a native engine that supports context forking')
  stopping.add(id)
  try {
    const native = await entry.runtime.fork(title)
    location(get(id))
    const created = createWorker({
      employee: value.employee,
      engine: value.engine,
      cwd: value.cwd,
      title,
      clientRequestId: key,
    })
    const original = get(id)
    atomicJson(
      file,
      records().map((record) =>
        record.id === created.id
          ? {
              ...record,
              ...native,
              model: original.model,
              effort: original.effort,
              permissionMode: original.permissionMode,
              planMode: original.planMode,
              thinking: original.thinking,
              fastMode: original.fastMode,
              nativeOptions: original.nativeOptions,
            }
          : record,
      ),
    )
    const copy = structuredClone(entry.session.items)
    atomicJson(workerHistoryFile(created.id), { revision: 1, items: copy, receipts: [] }, true)
    changed(created.id)
    return present(get(created.id))
  } finally {
    stopping.delete(id)
  }
}

export async function exportWorker(id: string, format = 'markdown', destination?: string) {
  const value = get(id)
  const entry = hydrate(value)
  if (!['markdown', 'json'].includes(format)) throw Error('Choose Markdown or JSON')
  const content =
    format === 'json'
      ? JSON.stringify({ worker: present(value), items: entry.session.items }, null, 2)
      : '# ' + value.title + '\n\n' + renderTranscript(entry.session.items)
  if (destination) await workerFile(id, 'write', { path: destination, content, create: true })
  return { format, content, saved: !!destination }
}

export async function workerTerminal(id: string, operation: string, args: Record<string, any> = {}) {
  const value = get(id)
  if (!isAppAdministrator()) throw Error('Only the user or Secretary may use a Worker human shell')
  if (operation === 'list') return listTerminals().filter((t) => t.worker === id && t.purpose === 'shell')
  if (operation === 'open' && (stopping.has(id) || entries.get(id)?.closing)) {
    throw Error('Worker is stopping. Wait for it to exit before opening a shell.')
  }
  const current = operation === 'open' || operation === 'input' ? location(value) : undefined
  if (operation === 'open') {
    return openTerminal(
      { id: 'worker:' + id, cwd: current!.cwd, remote: current!.remote },
      args.cols ?? 100,
      args.rows ?? 24,
      undefined,
      { worker: id, purpose: 'shell' },
    )
  }
  const terminal = listTerminals().find((t) => t.id === args.terminal && t.worker === id && t.purpose === 'shell')
  if (!terminal) throw Error('Terminal does not belong to this Worker')
  if (operation === 'read') return readTerminal(terminal.id, args.cursor ?? 0)
  if (operation === 'input') return inputTerminal(terminal.id, args.data ?? '')
  if (operation === 'resize') return resizeTerminal(terminal.id, args.cols, args.rows)
  if (operation === 'close') return closeTerminal(terminal.id)
  throw Error('Unknown Worker terminal operation')
}

const NO_ARG_COMMANDS = [
  'help', 'status', 'normal', 'skills', 'mcp', 'account', 'usage', 'config', 'ps', 'stop', 'history', 'export',
]
const BUILT_IN_COMMANDS = [
  'help', 'model', 'permissions', 'status', 'plan', 'normal', 'effort', 'fast', 'thinking',
  'new', 'fork', 'skills', 'mcp', 'account', 'usage', 'config', 'ps', 'stop', 'export', 'history',
]

export async function runWorkerCommand(
  id: string,
  text: string,
  clientMessageId: string = randomUUID(),
): Promise<any> {
  const value = get(id)
  const entry = hydrate(value)
  const match = text.trim().match(/^\/(\S+)(?:\s+([\s\S]*))?$/)
  if (!match) throw Error('A Worker command starts with /')
  const name = match[1]
  const argument = match[2]?.trim() ?? ''
  const catalog = workerSnapshot(id).commands
  const command = catalog.find((cmd) => cmd.name === name || cmd.aliases?.includes(name))
  if (!command) throw Error('This native Worker does not expose /' + name + '; use /help to see its real commands')
  if (argument && NO_ARG_COMMANDS.includes(command.name)) throw Error('Use /' + command.name + ' without arguments')
  if (command.name === 'compact' && value.engine === 'codex' && argument) throw Error('Use /compact without arguments')
  if (
    ['compact', 'review'].includes(command.name) ||
    (entry.session.commands.some((native) => native.name === command.name) &&
      !BUILT_IN_COMMANDS.includes(command.name))
  ) {
    return sendWorker(id, text, clientMessageId, undefined, undefined, true)
  }
  let data: any
  let panel: string | undefined
  switch (command.name) {
    case 'help':
      data = { commands: catalog }
      break
    case 'status':
      data = {
        worker: present(value),
        model: entry.session.model,
        effort: entry.effort,
        planMode: entry.info.planMode,
        fastMode: entry.info.fastMode,
        thinking: entry.info.thinking,
      }
      break
    case 'model': {
      if (!argument) {
        panel = 'config'
        data = { models: entry.session.models }
        break
      }
      const [model, effort, ...extra] = argument.split(/\s+/)
      if (extra.length) throw Error('Use /model MODEL [EFFORT]')
      data = await configureWorker(id, { model, ...(effort ? { effort } : {}) })
      break
    }
    case 'permissions':
      if (argument) data = await configureWorker(id, { permissionMode: argument as any })
      else panel = 'config'
      break
    case 'effort':
      if (argument) data = await configureWorker(id, { effort: argument === 'default' ? '' : argument })
      else panel = 'config'
      break
    case 'plan':
      data = await configureWorker(id, { planMode: true })
      if (argument) return sendWorker(id, argument, clientMessageId)
      break
    case 'normal':
      data = await configureWorker(id, { planMode: false })
      break
    case 'fast':
    case 'thinking':
      if (argument && argument !== 'status') {
        if (!['on', 'off'].includes(argument)) throw Error('Use /' + command.name + ' on|off|status')
        data = await configureWorker(id, { [command.name === 'fast' ? 'fastMode' : 'thinking']: argument === 'on' })
      } else {
        panel = 'config'
        data = workerSnapshot(id).configuration
      }
      break
    case 'skills':
    case 'mcp':
    case 'account':
    case 'usage':
    case 'config':
      panel = command.name
      data = await inspectWorker(id, command.name)
      break
    case 'ps':
      panel = 'background'
      data = await workerBackground(id)
      break
    case 'stop':
      data = await workerBackground(id, undefined, true)
      break
    case 'new':
      if (argument) throw Error('Use /new without arguments')
      data = await resetWorker(id, clientMessageId)
      break
    case 'fork':
      if (!argument) throw Error('Use /fork TITLE')
      data = await forkWorker(id, argument, clientMessageId)
      break
    case 'export':
      panel = 'export'
      data = await exportWorker(id)
      break
    case 'history':
      panel = 'history'
      data = workerHistory(id)
      break
  }
  return { handled: true, command: command.name, panel, data }
}

registerWorkerSlashRunner(runWorkerCommand)

export async function workerControlRequest(command: string, args: Record<string, any>) {
  validateApiArguments(command, args)
  const id = args.id
  switch (command) {
    case 'worker.commands':
      return workerSnapshot(id).commands.filter(
        (cmd) =>
          !args.filter ||
          (cmd.name + ' ' + cmd.description).toLocaleLowerCase().includes(args.filter.toLocaleLowerCase()),
      )
    case 'worker.command':
      return runWorkerCommand(id, args.text, args.clientMessageId)
    case 'worker.skill': {
      const catalog = await inspectWorker(id, 'skills')
      if (!catalog.data?.some((skill: any) => skill.name === args.name)) {
        throw Error('This native skill is not available in this Worker')
      }
      const value = get(id)
      const prompt = (value.engine === 'codex' ? '$' : '/') + args.name + (args.prompt ? ' ' + args.prompt : '')
      return sendWorker(id, prompt, args.clientMessageId, undefined, undefined, true)
    }
    case 'worker.inspect':
      return inspectWorker(id, args.section)
    case 'worker.background':
      return workerBackground(id)
    case 'worker.background-stop':
      return workerBackground(id, args.processId, true)
    case 'worker.steer':
      return steerWorker(id, args.text, args.expectedMessageId)
    case 'worker.reset':
      return resetWorker(id, args.clientRequestId)
    case 'worker.fork':
      return forkWorker(id, args.title, args.clientRequestId)
    case 'worker.history':
      return workerHistory(id, args.archive)
    case 'worker.export':
      return exportWorker(id, args.format, args.path)
    case 'worker.file':
      return workerFile(id, args.operation, { ...args, id: args.trashId })
    case 'worker.terminal':
      return workerTerminal(id, args.operation, args)
  }
  throw Error('Unknown Worker control')
}
