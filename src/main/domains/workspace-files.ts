import { basename } from 'node:path'
import { DIRECT_ATTACHMENT_PREFIX, DIRECT_UPLOAD_PREFIX } from '../../shared/direct-messages'
import { apiDocumentation, canReadEmployee, requestContext } from '../authorization'
import { assetInfo } from '../asset-details'
import { assetNaming } from '../asset-naming'
import { assetPreview } from '../asset-previews'
import { assetLocation, assetReference, assetRequest } from '../assets'
import { sharedFileIO } from '../conversation-workspaces'
import type { DomainModule } from '../core/dispatch/types'
import { directFileEndpoint, directUploadEndpoint } from '../direct-messages'
import { openLocalWorkspaceFile, revealWorkspaceFile } from '../file-reveal'
import { generateFileThumbnail } from '../file-thumbnails'
import { workspaceFiles } from '../files'
import { ensureEmployeeBootstrap, provisionWorkspace } from '../plugins/documents'
import { assertNotRemoving, listLive, sessionInfo } from '../sessions'
import { sharedDirectory } from '../shared-directory'
import { readStoreReadOnly } from '../store'
import { closeTerminal, inputTerminal, listTerminals, openTerminal, readTerminal, resizeTerminal } from '../terminals'
import { cancelTransfer, getTransfer, listTransfers, startTransfer } from '../transfers'
import { remoteFiles } from '../tunnel'
import { abortUpload, beginUpload, commitUpload, downloadChunk, downloadInfo, saveDownload, uploadChunk } from '../uploads'
import { workspacePdf } from '../workspace-pdf'
import { employeeWorkspace, executionEmployee, suggestStoragePath } from '../workspaces'
import { assertSafeLocalDestination, closeForWorkspaceChange, fileEndpoint, workspaceContext } from './shared-helpers'

async function handleAssetQuery(cmd: string, a: Record<string, any>, s: (v: unknown) => string, handleRequest: (req: { cmd: string; args?: Record<string, any> }) => Promise<any>) {
  if (cmd === 'assets.file') {
    const ref = assetReference(s(a.id), a.path)
    a.id = ref.asset
    a.path = ref.path
  }
  if (cmd === 'assets.file' && String(a.id).startsWith('published:') && !(String(a.id).startsWith('published:channel:') && a.operation === 'list')) {
    if (!['list', 'read', 'image', 'info', 'chunk'].includes(a.operation)) {
      throw Error('Published attachments are read-only; copy them to a workspace to edit')
    }
    const end = fileEndpoint(assetLocation(s(a.id), s(a.path || '.')), false)
    const op = ({ image: 'read-image', info: 'copy-info', chunk: 'copy-read' } as Record<string, string>)[a.operation] ?? a.operation
    return sharedFileIO(end, op, { path: end.path, offset: a.offset ?? 0, length: 262144, hidden: a.hidden })
  }
  if (cmd === 'assets.file' && ['info', 'chunk'].includes(a.operation)) {
    const end = fileEndpoint(assetLocation(s(a.id), s(a.path || '.')), false)
    const op = a.operation === 'info' ? 'copy-info' : 'copy-read'
    const args = { path: end.path, offset: a.offset ?? 0, length: 262144 }
    await end.validate?.(op, args)
    return sharedFileIO(end, op, args)
  }
  return assetRequest(cmd, a, (c, args) => handleRequest({ cmd: c, args }), async (ref, args) => {
    const end = fileEndpoint(ref, false)
    if (!end.remote) throw Error('Remote inventory requires a remote workspace')
    return remoteFiles('asset-index-' + String(ref.employee ?? ref.conversation), end.remote, 'inventory', args)
  })
}

async function handleWorkspaceFileOp(cmd: string, a: Record<string, any>) {
  if (a.employee && (String(a.path).startsWith(DIRECT_ATTACHMENT_PREFIX) || String(a.path).startsWith(DIRECT_UPLOAD_PREFIX))) {
    const isUpload = String(a.path).startsWith(DIRECT_UPLOAD_PREFIX)
    const operation = cmd === 'workspace.image' ? 'read-image' : cmd === 'workspace.read' ? 'read' : undefined
    if (!operation) throw Error('Published private attachments are read-only')
    const end = isUpload ? directUploadEndpoint(a.employee, a.path) : directFileEndpoint(a.employee, a.path)
    await end.validate?.(operation, { path: end.path })
    return end.remote ? remoteFiles('direct-image-' + a.employee, end.remote, operation, { path: end.path }) : workspaceFiles(end.root, operation, { path: end.path })
  }
  if (a.shared) {
    if (a.employee) throw Error('共享文件夹不能同时指定员工')
    return workspaceFiles(sharedDirectory(), cmd === 'workspace.image' ? 'read-image' : cmd.split('.')[1], a)
  }
  const store = readStoreReadOnly()
  const saved = a.employee ? store.sessions.find((c) => c.id === a.employee) : undefined
  const card = saved ? executionEmployee(store, saved) : undefined
  if (card?.remote) return remoteFiles(card.id, card.remote, cmd === 'workspace.image' ? 'read-image' : cmd.split('.')[1], a)
  return workspaceFiles(workspaceContext(a).root, cmd === 'workspace.image' ? 'read-image' : cmd.split('.')[1], a)
}

export const workspaceFilesDomain: DomainModule = {
  name: 'workspace-files',
  handlers: {
    'shared.info': () => ({ path: sharedDirectory() }),
    'transfer.download-save': async ({ args: a, s, askRenderer }) => {
      const source = fileEndpoint(a.from, false)
      let targetPath = a.path
      let overwrite = a.overwrite === true
      if (targetPath === undefined) {
        if (requestContext().principal.kind !== 'operator') {
          throw Error('Secretary must specify an explicit download destination path')
        }
        const selected = (await askRenderer('save-file', { name: source.name ?? basename(s(a.from?.path)) })) as { path: string | null }
        targetPath = selected.path
        overwrite = true
        if (!targetPath) return { saved: false }
      }
      const destination = s(targetPath)
      assertSafeLocalDestination(destination)
      return saveDownload(source, destination, overwrite)
    },
    'transfer.upload-begin': ({ args: a, s }) => beginUpload(a.to, fileEndpoint(a.to, true), s(a.name), Number(a.bytes)),
    'transfer.upload-chunk': ({ args: a, s }) => uploadChunk(s(a.id), Number(a.offset), s(a.data)),
    'transfer.upload-commit': ({ args: a, s }) => commitUpload(s(a.id)),
    'transfer.upload-abort': ({ args: a, s }) => abortUpload(s(a.id)),
    'transfer.open-local': ({ args: a }) => openLocalWorkspaceFile(fileEndpoint(a.from, false)),
    'transfer.file-thumbnail': ({ args: a }) => generateFileThumbnail(fileEndpoint(a.from, false)),
    'transfer.download-info': ({ args: a }) => downloadInfo(fileEndpoint(a.from, false)),
    'transfer.download-chunk': ({ args: a }) => downloadChunk(fileEndpoint(a.from, false), Number(a.offset), a.modifiedAt),
    'transfer.start': ({ args: a }) => startTransfer(a.from, a.to, fileEndpoint(a.from, false), fileEndpoint(a.to, true)),
    'transfer.list': () => listTransfers(),
    'transfer.get': ({ args: a, s }) => getTransfer(s(a.id)),
    'transfer.cancel': ({ args: a, s }) => cancelTransfer(s(a.id)),
    'assets.naming': ({ args: a }) =>
      assetNaming(
        a,
        async (ids) => {
          if (listTransfers().some((job) => ['queued', 'running'].includes(job.state))) {
            throw Error('Finish active file transfers before migrating directories')
          }
          for (const live of listLive()) {
            const info = sessionInfo(live.id)
            if (info && ids.includes(info.cardId!) && info.busy) throw Error('员工正在工作，请等待空闲再迁移目录')
          }
          for (const id of ids) await closeForWorkspaceChange(id)
        },
        async (mount, operation, args) => {
          const end = fileEndpoint({ ...mount.scope, path: '.' }, false)
          if (!end.remote) throw Error('Expected a remote workspace')
          return remoteFiles('asset-naming-' + mount.id, end.remote, operation, args)
        },
      ),
    'assets.info': ({ args: a, s, handleRequest }) => assetInfo(s(a.id), (cmd, args) => handleRequest({ cmd, args }), fileEndpoint),
    'assets.preview': ({ args: a, s, handleRequest }) => assetPreview(s(a.id), (cmd, args) => handleRequest({ cmd, args }), fileEndpoint),
    'assets.browse': ({ cmd, args: a, s, handleRequest }) => handleAssetQuery(cmd, a, s, handleRequest),
    'assets.tree': ({ cmd, args: a, s, handleRequest }) => handleAssetQuery(cmd, a, s, handleRequest),
    'assets.children': ({ cmd, args: a, s, handleRequest }) => handleAssetQuery(cmd, a, s, handleRequest),
    'assets.search': ({ cmd, args: a, s, handleRequest }) => handleAssetQuery(cmd, a, s, handleRequest),
    'assets.locate': ({ cmd, args: a, s, handleRequest }) => handleAssetQuery(cmd, a, s, handleRequest),
    'assets.file': ({ cmd, args: a, s, handleRequest }) => handleAssetQuery(cmd, a, s, handleRequest),
    'workspace.reveal': ({ args: a }) => revealWorkspaceFile(fileEndpoint(a.from, false)),
    'workspace.suggest': ({ args: a }) => suggestStoragePath(readStoreReadOnly(), a),
    'workspace.choose': ({ args: a, askRenderer }) => askRenderer('choose-folder', { path: a.path }),
    'workspace.pdf': ({ args: a }) => workspacePdf(a, fileEndpoint),
    'workspace.image': ({ cmd, args: a }) => handleWorkspaceFileOp(cmd, a),
    'workspace.list': ({ cmd, args: a }) => handleWorkspaceFileOp(cmd, a),
    'workspace.read': ({ cmd, args: a }) => handleWorkspaceFileOp(cmd, a),
    'workspace.write': ({ cmd, args: a }) => handleWorkspaceFileOp(cmd, a),
    'workspace.mkdir': ({ cmd, args: a }) => handleWorkspaceFileOp(cmd, a),
    'workspace.move': ({ cmd, args: a }) => handleWorkspaceFileOp(cmd, a),
    'workspace.trash': ({ cmd, args: a }) => handleWorkspaceFileOp(cmd, a),
    'workspace.restore': ({ cmd, args: a }) => handleWorkspaceFileOp(cmd, a),
    'workspace.docs': ({ args: a }) => {
      const context = workspaceContext(a)
      return a.employee
        ? ensureEmployeeBootstrap(context.store.sessions.find((c) => c.id === a.employee)!, context.store)
        : context.settings.mode === 'cloud'
          ? { mode: 'cloud', workspace: context.root, documentation: apiDocumentation().catalogRoot }
          : provisionWorkspace(context.root, context.settings)
    },
    'terminal.open': ({ args: a }) => {
      const store = readStoreReadOnly()
      const card = store.sessions.find((c) => c.id === a.employee)
      if (!card) throw new Error('Unknown employee')
      assertNotRemoving(card.id)
      employeeWorkspace(store, card.cwd, card.id)
      return openTerminal(executionEmployee(store, card), Number(a.cols ?? 100), Number(a.rows ?? 24))
    },
    'terminal.list': ({ args: a }) =>
      listTerminals(a.employee).filter((terminal) => !terminal.worker && canReadEmployee(requestContext().principal, terminal.employee)),
    'terminal.read': ({ args: a, s }) => readTerminal(s(a.id), Number(a.cursor ?? 0)),
    'terminal.input': ({ args: a, s }) => inputTerminal(s(a.id), s(a.data ?? '')),
    'terminal.resize': ({ args: a, s }) => resizeTerminal(s(a.id), Number(a.cols), Number(a.rows)),
    'terminal.close': ({ args: a, s }) => closeTerminal(s(a.id)),
  },
}
