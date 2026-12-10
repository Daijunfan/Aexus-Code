import {createWebApi} from './web/transport'
import type { Request } from '../../shared/protocol'
import type { NativeImageDragEndEvent, NativeImageDragPrepareRequest, NativeImageDragPrepareResult, NativeImageDragRequest } from '../../shared/native-drag'
import {VIEW_MUTATIONS} from '../../shared/app-views'

export type AgentsApi = {
  readonly mode?:'desktop'|'web'
  readonly platform?:'macos'|'linux'|'windows'
  filePath(file:File):string
  rendererReady(): void
  call<T = any>(cmd: Request['cmd'], args?: Request['args']): Promise<T>
  snapshot?(cmd:string,args:Request['args'],base?:string):Promise<unknown>
  onEvent(handler: (event: { channel: string; payload: any }) => void): () => void
  onUiRequest(handler: (request: { id: string; op: string; args: Record<string, unknown> }) => void): () => void
  answerUi(answer: { id: string; data?: unknown; error?: string }): void
  openExternal(url: string): Promise<void>
  prepareImageDrag?(request: NativeImageDragPrepareRequest): Promise<NativeImageDragPrepareResult>
  startImageDrag?(request: NativeImageDragRequest): void
  onImageDragEnd?(handler: (event: NativeImageDragEndEvent) => void): () => void
}
declare global { interface Window { agents: AgentsApi } }
const desktop=window.agents
const transport:AgentsApi = desktop?{...desktop,call:async<T>(cmd:Request['cmd'],args?:Request['args']):Promise<T>=>{
  try{return await desktop.call<T>(cmd,args)}catch(error){
    if(error instanceof Error)throw error
    const failure=error as {message?:string;code?:string}
    throw Object.assign(new Error(failure?.message??String(error)),failure?.code?{code:failure.code}:{})
  }
}}:createWebApi()
type QueuedNavigation = {
  coalescableSelect: boolean
  run: () => Promise<unknown>
  waiters: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }>
}
let navigationInFlight = false
const navigationQueue: QueuedNavigation[] = []
function drainNavigationQueue(): void {
  if (navigationInFlight || navigationQueue.length === 0) return
  navigationInFlight = true
  const entry = navigationQueue.shift()!
  void entry.run().then(
    (value) => {
      for (const waiter of entry.waiters) waiter.resolve(value)
    },
    (error) => {
      for (const waiter of entry.waiters) waiter.reject(error)
    },
  ).finally(() => {
    navigationInFlight = false
    drainNavigationQueue()
  })
}
const rpcCounts: Record<string, number> = {}
function recordRpc(cmd: string, args?: Request['args']): void {
  rpcCounts[cmd] = (rpcCounts[cmd] ?? 0) + 1
  if (cmd === 'session.list' && (args as { live?: boolean } | undefined)?.live) {
    rpcCounts['session.list:live'] = (rpcCounts['session.list:live'] ?? 0) + 1
  }
}
if (typeof window !== 'undefined') {
  ;(window as unknown as { __aexusRpcStats?: { counts: Record<string, number> } }).__aexusRpcStats = {
    counts: rpcCounts,
  }
}

export const api:AgentsApi={...transport,get platform(){return transport.platform},snapshot:transport.snapshot?(cmd,args,base)=>{recordRpc(cmd,args);return transport.snapshot!(cmd,args,base)}:undefined,call:<T>(cmd:Request['cmd'],args?:Request['args']):Promise<T>=>{
  recordRpc(cmd,args)
  const send=()=>transport.call<T>(cmd,args)
  if(!VIEW_MUTATIONS.has(cmd))return send()
  const coalescableSelect=cmd==='view.select'&&!args?.toggleNavigation
  return new Promise<T>((resolve,reject)=>{
    const tail=navigationQueue[navigationQueue.length-1]
    if(coalescableSelect&&tail?.coalescableSelect){
      tail.run=send
      tail.waiters.push({resolve:resolve as (value:unknown)=>void,reject})
    }else{
      navigationQueue.push({
        coalescableSelect,
        run:send,
        waiters:[{resolve:resolve as (value:unknown)=>void,reject}],
      })
      drainNavigationQueue()
    }
  })
}}
if(!window.agents)window.agents=api
