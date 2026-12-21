import type {ChildProcess} from 'node:child_process'
import spawn from 'cross-spawn'
import {nativeWorkerEnv} from '../native-worker-env'
import {protocolJson} from '../protocol-lines'
import {spawnEmployeeProcess} from '../agent-process-isolation'
import {terminateTree} from '../platform'

export const DEFAULT_MAX_JSONL_LINE_BYTES=16*1024*1024
const BACKPRESSURE_HIGH_WATER_LINES=512

export type AcpPermission={
  sessionId:string
  toolCall:{toolCallId:string;title?:string;kind?:string;rawInput?:Record<string,unknown>}
  options:{optionId:string;kind:string}[]
}

export type JsonlRpcExitInfo={
  code:number|null
  signal:NodeJS.Signals|null
  stderr:string
  error:string
  unexpected:boolean
}

export type JsonlRpcMessageHelpers={
  isClosed:()=>boolean
  redact:(text:string)=>string
  sendRaw:(payload:unknown)=>void
  trySendRaw?:(payload:unknown)=>boolean
  failAll:(error:Error)=>void
}

export type JsonlRpcDecodedResponse<Id extends string|number=number>=
  |{matched:false}
  |{matched:true;id:Id;ok:true;result:any}
  |{matched:true;id:Id;ok:false;error:Error}

export type JsonlRpcCodec<Id extends string|number=number>={
  nextId:(sequence:number)=>Id
  encodeCall:(id:Id,method:string,params:Record<string,unknown>)=>unknown
  encodeNotify?:(method:string,params:Record<string,unknown>)=>unknown
  decodeResponse:(message:any,hasPending:(id:Id)=>boolean,redact:(text:string)=>string)=>JsonlRpcDecodedResponse<Id>
}

export type JsonlRpcClientOptions<Id extends string|number=number>={
  label:string
  command:string
  args:string[]
  cwd:string
  env:NodeJS.ProcessEnv
  nativeWorker?:boolean
  employeeId?:string
  secrets?:readonly (string|undefined|null)[]
  maxLineBytes?:number
  closedMessage?:string
  invalidJsonMessage?:string
  sigtermDelayMs?:number
  sigkillDelayMs?:number
  codec?:JsonlRpcCodec<Id>
  onProcess?:(child:ChildProcess)=>void
  onMessage?:(message:any,helpers:JsonlRpcMessageHelpers)=>void|Promise<void>
  onLineOverflow?:(error:Error)=>void
  onError?:(error:Error)=>void
  onExit?:(info:JsonlRpcExitInfo)=>void
  onAfterClose?:()=>Promise<void>|void
}

export type JsonlRpcClient={
  readonly child:ChildProcess
  alive:()=>boolean
  isClosed:()=>boolean
  redact:(text:string)=>string
  call:(method:string,params?:Record<string,unknown>,timeout?:number,onSubmitted?:()=>void)=>Promise<any>
  notify:(method:string,params?:Record<string,unknown>)=>void
  tryNotify:(method:string,params?:Record<string,unknown>)=>boolean
  sendRaw:(payload:unknown)=>void
  trySendRaw:(payload:unknown)=>boolean
  close:()=>Promise<void>
}

const tryNotifyByNotify=new WeakMap<(method:string,params?:Record<string,unknown>)=>void,(method:string,params?:Record<string,unknown>)=>boolean>()

export function tryNotifyRpc(
  client:{tryNotify?:(method:string,params?:Record<string,unknown>)=>boolean;notify:(method:string,params?:Record<string,unknown>)=>void},
  method:string,
  params:Record<string,unknown>={}
):boolean{
  if(typeof client.tryNotify==='function'){
    try{return client.tryNotify(method,params)}catch{return false}
  }
  const bound=tryNotifyByNotify.get(client.notify)
  if(bound)return bound(method,params)
  try{
    client.notify(method,params)
    return true
  }catch{
    return false
  }
}

export function collectEnvSecrets(env:NodeJS.ProcessEnv,extra:readonly (string|undefined|null)[]=[]):string[]{
  const set=new Set<string>()
  for(const item of extra){
    if(typeof item==='string'&&item.length>0)set.add(item)
  }
  for(const [name,value] of Object.entries(env)){
    if(/key|token|password|secret|auth|bearer|credential|cookie/i.test(name)&&typeof value==='string'&&value.length>=8)set.add(value)
  }
  return [...set].sort((a,b)=>b.length-a.length)
}

const defaultJsonRpcCodec:JsonlRpcCodec<number>={
  nextId:sequence=>sequence,
  encodeCall:(id,method,params)=>({jsonrpc:'2.0',id,method,params}),
  encodeNotify:(method,params)=>({jsonrpc:'2.0',method,params}),
  decodeResponse(message,hasPending,redact){
    if(message&&!message.method&&message.id!==undefined&&hasPending(message.id)){
      if(message.error){
        const detail=[message.error.message,message.error.data&&JSON.stringify(message.error.data)].filter(Boolean).join(': ')||JSON.stringify(message.error)
        const err=Object.assign(Error(redact(detail).slice(0,4096)),message.error.code!==undefined?{code:message.error.code}:{})
        return {matched:true,id:message.id,ok:false,error:err}
      }
      return {matched:true,id:message.id,ok:true,result:message.result}
    }
    return {matched:false}
  }
}

export function acpMessageHandler(handlers:{onUpdate?:(update:any,sessionId?:string)=>void;onPermission?:(request:AcpPermission)=>Promise<any>}){
  return (message:any,helpers:JsonlRpcMessageHelpers)=>{
    const safeSend=(payload:unknown)=>{
      if(helpers.trySendRaw){helpers.trySendRaw(payload);return}
      if(!helpers.isClosed()){try{helpers.sendRaw(payload)}catch{}}
    }
    const formatError=(error:unknown)=>{try{return String(error)}catch{return 'Unknown error'}}
    if(message.method&&message.id!==undefined){
      const reply=message.method==='session/request_permission'&&handlers.onPermission
        ?Promise.resolve().then(()=>handlers.onPermission!(message.params))
        :Promise.resolve({outcome:{outcome:'cancelled'}})
      void reply.then(
        result=>{safeSend({jsonrpc:'2.0',id:message.id,result})},
        error=>{safeSend({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:helpers.redact(formatError(error))}})}
      )
    }else if(message.method==='session/update'){
      handlers.onUpdate?.(message.params?.update,message.params?.sessionId)
    }
  }
}

/** Shared LF-framed JSONL stdio RPC process client with bounded chunked line scanning, secret redaction, backpressure, and clean process-tree shutdown. */
export function createJsonlRpcClient<Id extends string|number=number>(options:JsonlRpcClientOptions<Id>):JsonlRpcClient{
  const codec=(options.codec??defaultJsonRpcCodec) as JsonlRpcCodec<Id>
  const secrets=collectEnvSecrets(options.env,options.secrets)
  const redact=(text:string)=>secrets.reduce((value,secret)=>value.replaceAll(secret,'[redacted]'),text)
  const closedMessage=options.closedMessage??`${options.label} connection is closed`
  const invalidJsonMessage=options.invalidJsonMessage??`${options.label} emitted invalid ACP JSON`
  const maxLineBytes=options.maxLineBytes&&options.maxLineBytes>0?options.maxLineBytes:DEFAULT_MAX_JSONL_LINE_BYTES
  const maxQueuedBytes=Math.max(maxLineBytes*2,1024*1024)
  const sigtermDelayMs=options.sigtermDelayMs??0
  const sigkillDelayMs=options.sigkillDelayMs??2000

  const processOptions={
    cwd:options.cwd,
    env:options.nativeWorker?nativeWorkerEnv(options.env):options.env,
    stdio:['pipe','pipe','pipe'] as ['pipe','pipe','pipe'],
    windowsHide:true,
    detached:process.platform!=='win32'
  }
  const child=options.employeeId
    ?spawnEmployeeProcess(options.employeeId,options.command,options.args,processOptions)
    :spawn(options.command,options.args,processOptions)
  options.onProcess?.(child)

  let sequence=0
  let stderr=''
  let closed=false
  let closingRequested=false
  let closingPromise:Promise<void>|undefined
  let chunks:Buffer[]=[]
  let totalBytes=0
  let lineOverflowed=false
  let overflowError:Error|undefined
  let overflowKillTimer:ReturnType<typeof setTimeout>|undefined
  let paused=false
  let draining=false
  const lineQueue:string[]=[]
  let queuedBytes=0
  const pending=new Map<Id,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer?:ReturnType<typeof setTimeout>}>()

  const failAll=(error:Error)=>{
    for(const item of pending.values()){
      if(item.timer)clearTimeout(item.timer)
      item.reject(error)
    }
    pending.clear()
  }

  child.stdin?.on('error',error=>{
    closed=true
    const err=Error(redact(error.message))
    options.onError?.(err)
    failAll(err)
  })
  child.stdout?.on('error',error=>{
    closed=true
    const err=Error(redact(error.message))
    options.onError?.(err)
    failAll(err)
  })
  child.stderr?.on('data',data=>{stderr=redact(stderr+String(data)).slice(-4096)})
  child.once('error',error=>{
    closed=true
    const err=Error(redact(error.message))
    options.onError?.(err)
    failAll(err)
  })

  const exited=new Promise<void>(resolve=>{
    child.once('close',(code,signal)=>{
      if(overflowKillTimer){clearTimeout(overflowKillTimer);overflowKillTimer=undefined}
      const unexpected=!closingRequested
      closed=true
      const error=overflowError?overflowError.message:`${options.label} exited (${code}): ${stderr}`
      failAll(overflowError??Error(error))
      options.onExit?.({code,signal,stderr,error,unexpected})
      resolve()
    })
  })

  const isClosed=()=>closed||!child.stdin?.writable||child.stdin.destroyed||child.stdin.writableEnded

  const sendRaw=(payload:unknown)=>{
    if(isClosed())throw Error(closedMessage)
    const encoded=protocolJson(payload)+'\n'
    if(isClosed())throw Error(closedMessage)
    child.stdin!.write(encoded)
  }

  const trySendRaw=(payload:unknown):boolean=>{
    if(isClosed())return false
    try{
      sendRaw(payload)
      return true
    }catch{
      return false
    }
  }

  const helpers:JsonlRpcMessageHelpers={
    isClosed,
    redact,
    sendRaw,
    trySendRaw,
    failAll
  }

  const triggerOverflow=()=>{
    if(lineOverflowed)return
    lineOverflowed=true
    chunks=[]
    totalBytes=0
    lineQueue.length=0
    queuedBytes=0
    overflowError=Error(`${options.label} JSONL line exceeded maximum allowed size (${maxLineBytes} bytes)`)
    closed=true
    try{options.onLineOverflow?.(overflowError)}catch{}
    try{options.onError?.(overflowError)}catch{}
    failAll(overflowError)
    child.stdout?.pause()
    try{child.stdin?.end()}catch{}
    if(child.exitCode==null&&child.signalCode==null){
      terminateTree(child,false)
      overflowKillTimer=setTimeout(()=>terminateTree(child,true),sigkillDelayMs)
      overflowKillTimer.unref?.()
    }
  }

  const consume=(line:string):void|Promise<void>=>{
    let message:any
    try{message=JSON.parse(line)}catch{
      const err=Error(invalidJsonMessage)
      options.onError?.(err)
      failAll(err)
      return
    }
    const decoded=codec.decodeResponse(message,id=>pending.has(id),redact)
    if(decoded.matched){
      const item=pending.get(decoded.id)
      if(!item)return
      pending.delete(decoded.id)
      if(item.timer)clearTimeout(item.timer)
      if(decoded.ok)item.resolve(decoded.result)
      else item.reject(decoded.error)
      return
    }
    return options.onMessage?.(message,helpers)
  }

  const drainQueuedLines=async(initial?:Promise<void>)=>{
    if(draining)return
    draining=true
    try{
      if(initial)await initial
      let batch=0
      while(lineQueue.length>0&&!lineOverflowed){
        const nextLine=lineQueue.shift()!
        queuedBytes=Math.max(0,queuedBytes-Buffer.byteLength(nextLine,'utf8'))
        const maybePromise=consume(nextLine)
        if(maybePromise&&typeof (maybePromise as Promise<void>).then==='function'){
          await maybePromise
          batch=0
        }else if(++batch>=BACKPRESSURE_HIGH_WATER_LINES&&lineQueue.length>0){
          batch=0
          await new Promise<void>(resolve=>setImmediate(resolve))
        }
      }
    }catch(error){
      const err=error instanceof Error?error:Error(redact(String(error)))
      options.onError?.(err)
      failAll(err)
    }finally{
      draining=false
      if(lineQueue.length===0){
        paused=false
        if(!closed&&!lineOverflowed)child.stdout?.resume()
      }else if(!lineOverflowed){
        void drainQueuedLines()
      }
    }
  }

  const handleCompleteLine=(line:string,syncBudget:{count:number})=>{
    if(!line||lineOverflowed)return
    if(paused||syncBudget.count>=BACKPRESSURE_HIGH_WATER_LINES){
      const bytes=Buffer.byteLength(line,'utf8')
      if(queuedBytes+bytes>maxQueuedBytes){
        triggerOverflow()
        return
      }
      lineQueue.push(line)
      queuedBytes+=bytes
      if(!paused){
        paused=true
        child.stdout?.pause()
      }
      if(!draining)void drainQueuedLines()
      return
    }
    syncBudget.count++
    const maybePromise=consume(line)
    if(maybePromise&&typeof (maybePromise as Promise<void>).then==='function'){
      paused=true
      child.stdout?.pause()
      void drainQueuedLines(maybePromise)
    }
  }

  const extractMergedLine=(tail?:Buffer):string=>{
    if(tail&&tail.length>0){
      chunks.push(tail)
      totalBytes+=tail.length
    }
    const full=chunks.length===1?chunks[0]:Buffer.concat(chunks,totalBytes)
    chunks=[]
    totalBytes=0
    const endIdx=full.length>0&&full[full.length-1]===0x0d?full.length-1:full.length
    return endIdx>0?full.toString('utf8',0,endIdx):''
  }

  // JSONL framing is LF-only (0x0a never appears inside UTF-8 multi-byte continuations);
  // Unicode U+2028/U+2029 are valid JSON text and must not split lines.
  child.stdout?.on('data',(rawChunk:Buffer|string)=>{
    if(lineOverflowed)return
    const chunk=Buffer.isBuffer(rawChunk)?rawChunk:Buffer.from(rawChunk,'utf8')
    const syncBudget={count:0}
    let offset=0
    while(offset<chunk.length&&!lineOverflowed){
      const nl=chunk.indexOf(0x0a,offset)
      if(nl<0){
        const tailLen=chunk.length-offset
        if(totalBytes+tailLen>maxLineBytes){
          triggerOverflow()
          return
        }
        chunks.push(offset===0?chunk:chunk.subarray(offset))
        totalBytes+=tailLen
        break
      }
      const segLen=nl-offset
      if(totalBytes+segLen>maxLineBytes){
        triggerOverflow()
        return
      }
      let line:string
      if(chunks.length===0){
        const lineEnd=segLen>0&&chunk[nl-1]===0x0d?nl-1:nl
        line=lineEnd>offset?chunk.toString('utf8',offset,lineEnd):''
      }else{
        line=extractMergedLine(segLen>0?chunk.subarray(offset,nl):undefined)
      }
      offset=nl+1
      if(line)handleCompleteLine(line,syncBudget)
    }
  })
  child.stdout?.on('end',()=>{
    if(lineOverflowed||totalBytes===0)return
    if(totalBytes>maxLineBytes){
      triggerOverflow()
      return
    }
    const line=extractMergedLine()
    if(line)handleCompleteLine(line,{count:0})
  })

  const notify=(method:string,params:Record<string,unknown>={})=>{
    if(!codec.encodeNotify)throw Error(`${options.label} does not support notifications`)
    sendRaw(codec.encodeNotify(method,params))
  }

  const tryNotify=(method:string,params:Record<string,unknown>={}):boolean=>{
    if(!codec.encodeNotify||isClosed())return false
    try{
      return trySendRaw(codec.encodeNotify(method,params))
    }catch{
      return false
    }
  }
  tryNotifyByNotify.set(notify,tryNotify)

  return {
    child,
    alive:()=>!closed&&child.exitCode==null&&child.signalCode==null,
    isClosed,
    redact,
    call(method:string,params:Record<string,unknown>={},timeout=30000,onSubmitted?:()=>void):Promise<any>{
      return new Promise((resolve,reject)=>{
        const id=codec.nextId(++sequence)
        const timer=timeout>0
          ?setTimeout(()=>{pending.delete(id);reject(Error(`${options.label} ${method} timed out`))},timeout)
          :undefined
        pending.set(id,{resolve,reject,timer})
        try{
          sendRaw(codec.encodeCall(id,method,params))
          onSubmitted?.()
        }catch(error){
          pending.delete(id)
          if(timer)clearTimeout(timer)
          reject(error)
        }
      })
    },
    notify,
    tryNotify,
    sendRaw,
    trySendRaw,
    close():Promise<void>{
      return closingPromise??=(async()=>{
        closingRequested=true
        closed=true
        chunks=[]
        totalBytes=0
        lineQueue.length=0
        queuedBytes=0
        for(const item of pending.values()){
          if(item.timer){clearTimeout(item.timer);item.timer=undefined}
        }
        let termTimer:ReturnType<typeof setTimeout>|undefined
        let killTimer:ReturnType<typeof setTimeout>|undefined
        try{
          if(child.exitCode==null&&child.signalCode==null){
            try{child.stdin?.end()}catch{}
            if(sigtermDelayMs>0){
              termTimer=setTimeout(()=>terminateTree(child,false),sigtermDelayMs)
              termTimer.unref?.()
            }else{
              terminateTree(child,false)
            }
            killTimer=setTimeout(()=>terminateTree(child,true),sigkillDelayMs)
            killTimer.unref?.()
          }
          await exited
        }finally{
          if(termTimer)clearTimeout(termTimer)
          if(killTimer)clearTimeout(killTimer)
          if(overflowKillTimer){clearTimeout(overflowKillTimer);overflowKillTimer=undefined}
          failAll(Error(closedMessage))
          await options.onAfterClose?.()
        }
      })()
    }
  }
}
