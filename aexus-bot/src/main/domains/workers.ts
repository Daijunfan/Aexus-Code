import { validateApiArguments } from '../api-contract'
import { isAppAdministrator } from '../application-authority'
import type { DomainModule } from '../core/dispatch/types'
import {
  configureWorker,
  createWorker,
  dequeueWorker,
  inputWorker,
  interruptWorker,
  listWorkers,
  readWorker,
  resizeWorker,
  respondWorker,
  saveWorkerDraft,
  sendWorker,
  startWorker,
  stopWorker,
  workerEngines,
  workerFile,
  workerFileEndpoint,
  workerSnapshot,
} from '../native-workers'
import { beginUpload } from '../uploads'

export const workersDomain: DomainModule = {
  name: 'workers',
  handlers: {
    'worker.upload-begin': async ({ cmd, args: a, s }) => {
      if (!isAppAdministrator()) throw Error('Only the user or Secretary may upload client files')
      validateApiArguments(cmd, a)
      const directory = '.agents-attachments'
      if (!(await workerFile(s(a.id), 'info', { path: directory })).exists) {
        await workerFile(s(a.id), 'mkdir', { path: directory })
      }
      return beginUpload({ worker: s(a.id), path: directory }, workerFileEndpoint(s(a.id), directory), s(a.name), Number(a.bytes), true)
    },
    'worker.create': ({ args: a, s }) =>
      createWorker({ employee: a.employee, engine: s(a.engine), title: a.title, cwd: a.cwd, clientRequestId: a.clientRequestId }),
    'worker.list': ({ args: a }) => listWorkers(a.employee),
    'worker.engines': () => workerEngines(),
    'worker.snapshot': ({ args: a, s }) => workerSnapshot(s(a.id)),
    'worker.send': ({ args: a, s }) => sendWorker(s(a.id), s(a.text), a.clientMessageId, a.images, a.files),
    'worker.dequeue': ({ args: a, s }) => dequeueWorker(s(a.id), s(a.messageId)),
    'worker.respond': ({ args: a, s }) => respondWorker(s(a.id), s(a.requestId), s(a.decision), a.answers, a.form),
    'worker.configure': ({ cmd, args: a, s }) => {
      validateApiArguments(cmd, a)
      const { id, ...changes } = a
      return configureWorker(s(id), changes)
    },
    'worker.start': ({ args: a, s }) => startWorker(s(a.id), a.cols, a.rows),
    'worker.read': ({ args: a, s }) => readWorker(s(a.id), Number(a.cursor ?? 0), Number(a.waitMs ?? 0)),
    'worker.input': ({ args: a, s }) => inputWorker(s(a.id), s(a.data ?? ''), a.terminal),
    'worker.draft': ({ args: a, s }) => saveWorkerDraft(s(a.id), a.text, a.expectedRevision, a.newAttempt === true, a.images, a.files),
    'worker.resize': ({ args: a, s }) => resizeWorker(s(a.id), Number(a.cols), Number(a.rows)),
    'worker.interrupt': ({ args: a, s }) => interruptWorker(s(a.id), a.expectedMessageId),
    'worker.stop': ({ args: a, s }) => stopWorker(s(a.id)),
    'worker.remove': ({ args: a, s }) => stopWorker(s(a.id), true),
  },
}
