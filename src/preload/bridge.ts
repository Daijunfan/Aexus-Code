import type { IpcRenderer, IpcRendererEvent, WebUtils } from 'electron'
import type { AgentsApi } from '../renderer/src/api'
import type {
  NativeImageDragEndEvent,
  NativeImageDragPrepareRequest,
  NativeImageDragPrepareResult,
  NativeImageDragRequest,
} from '../shared/native-drag'
import type { Request, Response } from '../shared/protocol'

function stripInvokeErrorPrefix(error: unknown): string {
  const raw =
    typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message
      : String(error)
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

function unwrapIpcReply<T>(reply: Response): T {
  // Error custom properties are dropped by contextBridge; plain values retain Core codes.
  if (!reply.ok) {
    throw {
      message: reply.error,
      ...(reply.code ? { code: reply.code } : {}),
    }
  }
  return reply.data as T
}

export function createAexusBotQuitBridge(
  ipcRenderer: IpcRenderer,
  channelPrefix = '',
): { onState: (handler: (state: any) => void) => () => void } {
  const target = `${channelPrefix}desktop:quit-state`
  return {
    onState: (handler: (state: any) => void) => {
      const listener = (_e: IpcRendererEvent, payload: unknown) => handler(payload)
      ipcRenderer.on(target, listener)
      return () => {
        ipcRenderer.off(target, listener)
      }
    },
  }
}

export function createAexusBotPreloadApi(
  ipcRenderer: IpcRenderer,
  webUtils: WebUtils,
  channelPrefix = '',
): AgentsApi {
  const ch = (name: string) => `${channelPrefix}${name}`
  const on = (channel: string, handler: (payload: any) => void) => {
    const target = ch(channel)
    const listener = (_e: IpcRendererEvent, payload: unknown) => handler(payload)
    ipcRenderer.on(target, listener)
    return () => {
      ipcRenderer.off(target, listener)
    }
  }
  const platform: AgentsApi['platform'] =
    typeof process !== 'undefined' && process.platform === 'darwin'
      ? 'macos'
      : typeof process !== 'undefined' && process.platform === 'win32'
        ? 'windows'
        : 'linux'

  return {
    mode: 'desktop',
    platform,
    filePath: (file: File) => webUtils.getPathForFile(file),
    rendererReady: () => ipcRenderer.send(ch('renderer:ready')),
    call: <T = any>(cmd: Request['cmd'], args?: Request['args']): Promise<T> =>
      ipcRenderer.invoke(ch('api:request'), { cmd, args }).then(
        (reply: Response) => unwrapIpcReply<T>(reply),
        (error: unknown) => {
          throw { message: stripInvokeErrorPrefix(error) }
        },
      ),
    snapshot: (cmd: string, args: Request['args'], base?: string): Promise<unknown> =>
      ipcRenderer.invoke(ch('api:request'), { cmd, args, snapshot: { version: 1, base } }).then(
        (reply: Response) => unwrapIpcReply(reply),
        (error: unknown) => {
          throw { message: stripInvokeErrorPrefix(error) }
        },
      ),
    onEvent: (handler: (event: any) => void) => on('api:event', handler),
    onUiRequest: (handler: (request: any) => void) => on('ui:request', handler),
    answerUi: (answer: unknown) => ipcRenderer.send(ch('ui:response'), answer),
    openExternal: (url: string) => ipcRenderer.invoke(ch('shell:openExternal'), url),
    prepareImageDrag: (request: NativeImageDragPrepareRequest): Promise<NativeImageDragPrepareResult> =>
      ipcRenderer.invoke(ch('desktop:prepare-image-drag'), request),
    startImageDrag: (request: NativeImageDragRequest) =>
      ipcRenderer.send(ch('desktop:start-image-drag'), request),
    onImageDragEnd: (handler: (event: NativeImageDragEndEvent) => void) =>
      on('desktop:image-drag-end', handler),
  }
}
