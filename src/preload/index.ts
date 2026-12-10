import { contextBridge, ipcRenderer,webUtils } from 'electron'
import type { IpcRendererEvent } from 'electron'
import type { Request, Response } from '../shared/protocol'
import type { NativeImageDragEndEvent, NativeImageDragPrepareRequest, NativeImageDragPrepareResult, NativeImageDragRequest } from '../shared/native-drag'

function on(channel: string, handler: (payload: any) => void) {
  const listener = (_e: IpcRendererEvent, payload: unknown) => handler(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.off(channel, listener)
}
contextBridge.exposeInMainWorld('agentsDesktopQuit',{onState:(handler:(state:any)=>void)=>on('desktop:quit-state',handler)})

contextBridge.exposeInMainWorld('agents', {
  mode: 'desktop',
  platform: process.platform==='darwin'?'macos':process.platform==='win32'?'windows':'linux',
  filePath: (file:File) => webUtils.getPathForFile(file),
  rendererReady: () => ipcRenderer.send('renderer:ready'),
  call: (cmd: Request['cmd'], args?: Request['args']) => ipcRenderer.invoke('api:request', { cmd, args }).then((reply:Response)=>{
    // Error custom properties are dropped by contextBridge; plain values retain Core codes.
    if(!reply.ok)throw {message:reply.error,...(reply.code?{code:reply.code}:{})}
    return reply.data
  },error=>{throw {message:error.message.replace(/^Error invoking remote method 'api:request': (?:Error: )?/,'')}}),
  snapshot: (cmd:string,args:Request['args'],base?:string)=>ipcRenderer.invoke('api:request',{cmd,args,snapshot:{version:1,base}}).then((reply:Response)=>{if(!reply.ok)throw {message:reply.error,...(reply.code?{code:reply.code}:{})};return reply.data},error=>{throw {message:error.message.replace(/^Error invoking remote method 'api:request': (?:Error: )?/,'')}}),
  onEvent: (handler: (event: any) => void) => on('api:event', handler),
  onUiRequest: (handler: (request: any) => void) => on('ui:request', handler),
  answerUi: (answer: unknown) => ipcRenderer.send('ui:response', answer),
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  prepareImageDrag: (request: NativeImageDragPrepareRequest): Promise<NativeImageDragPrepareResult> =>
    ipcRenderer.invoke('desktop:prepare-image-drag', request),
  startImageDrag: (request: NativeImageDragRequest) => ipcRenderer.send('desktop:start-image-drag', request),
  onImageDragEnd: (handler: (event: NativeImageDragEndEvent) => void) => on('desktop:image-drag-end', handler)
})
