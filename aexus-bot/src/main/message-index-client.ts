import fs from 'node:fs'
import path from 'node:path'
import {Worker} from 'node:worker_threads'
import {APP_HOME} from '../shared/core-paths'
import {applicationRoot} from './resources'
import type {MessageSource,IndexUpdate,searchMessageIndex,galleryMessageIndex} from './message-index'
import type {MessagePreferences} from '../shared/messenger'

export type IndexKind='search'|'gallery'
export type IndexOptions<K extends IndexKind>=K extends 'search'?Parameters<typeof searchMessageIndex>[0]:Parameters<typeof galleryMessageIndex>[0]
export type IndexResult<K extends IndexKind>=K extends 'search'?ReturnType<typeof searchMessageIndex>:ReturnType<typeof galleryMessageIndex>

const DRAIN_TIMEOUT_MS=5000
const CLOSE_ACK_TIMEOUT_MS=3000
const isEphemeralSourceId=(id:string)=>id.startsWith('channel:')
let worker:Worker|undefined,sequence=0,lifecycleGen=0,closing:Promise<void>|undefined,terminatingWorker:Worker|undefined
const active=new Set<Promise<unknown>>()
let syncTail:Promise<unknown>=Promise.resolve()
let pendingSyncCount=0
let durableSynced=false
const syncedVersions=new Map<string,string>()
const pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void}>()
let rpcStats={versionsCalls:0,syncCalls:0,queryCalls:0}
const compactPrefsCache=new WeakMap<object,Record<string,MessagePreferences>>()

export function getMessageClientRpcStats(){
 return {...rpcStats}
}

function compactScopePreferences(preferences:Record<string,MessagePreferences>):Record<string,MessagePreferences>{
 if(!preferences||typeof preferences!=='object')return {}
 const cached=compactPrefsCache.get(preferences)
 if(cached)return cached
 const out:Record<string,MessagePreferences>={}
 for(const key in preferences){
  if(!Object.prototype.hasOwnProperty.call(preferences,key))continue
  const value=preferences[key]
  if(!value)continue
  if(value.saved||value.pinned||value.hidden){
   out[key]={
    ...(value.saved?{saved:true}:{}),
    ...(value.pinned?{pinned:true}:{}),
    ...(value.hidden?{hidden:true}:{}),
   }
  }
 }
 if(Object.isFrozen(preferences))compactPrefsCache.set(preferences,out)
 return out
}

function extractSignalAndOptions<K extends IndexKind>(
 options:IndexOptions<K>,
 signalOption?:AbortSignal|{signal?:AbortSignal},
):{cleanOptions:IndexOptions<K>;signal?:AbortSignal}{
 const argSignal=
  signalOption instanceof AbortSignal
   ?signalOption
   :signalOption&&typeof signalOption==='object'
    ?signalOption.signal
    :undefined
 if(options&&typeof options==='object'&&'signal' in options){
  const {signal:optSignal,...rest}=options as Record<string,unknown>&{signal?:AbortSignal}
  return {
   cleanOptions:rest as IndexOptions<K>,
   signal:argSignal??(optSignal instanceof AbortSignal?optSignal:undefined),
  }
 }
 return {cleanOptions:options,signal:argSignal}
}

function raceWithAbort<T>(promise:Promise<T>,signal?:AbortSignal):Promise<T>{
 if(!signal)return promise
 if(signal.aborted)return Promise.reject(signal.reason??Error('Message index query aborted'))
 return new Promise<T>((resolve,reject)=>{
  const onAbort=()=>reject(signal.reason??Error('Message index query aborted'))
  signal.addEventListener('abort',onAbort,{once:true})
  promise.then(
   value=>{
    signal.removeEventListener('abort',onAbort)
    resolve(value)
   },
   err=>{
    signal.removeEventListener('abort',onAbort)
    reject(err)
   },
  )
 })
}

function current(){
 if(worker)return worker
 const sibling=path.join(__dirname,'message-index-worker.js')
 const entry=fs.existsSync(sibling)?sibling:path.join(applicationRoot(),'out/main/message-index-worker.js')
 const next=new Worker(entry);worker=next
 const fail=(error:Error)=>{
  if(worker!==next)return
  worker=undefined
  durableSynced=false
  syncedVersions.clear()
  for(const req of pending.values())req.reject(error)
  pending.clear()
 }
 next.on('error',fail)
 next.on('exit',code=>{
  if(worker!==next)return
  worker=undefined
  durableSynced=false
  syncedVersions.clear()
  if(!pending.size)return
  const err=terminatingWorker===next?Error('Message index worker closed'):Error('Message index worker stopped ('+code+')')
  for(const req of pending.values())req.reject(err)
  pending.clear()
 })
 next.on('message',({id,result,error})=>{
  const req=pending.get(id);if(!req)return
  pending.delete(id)
  if(!pending.size)next.unref()
  error?req.reject(Error(error)):req.resolve(result)
 })
 next.unref();return next
}

function request<T=unknown>(operation:string,args:Record<string,unknown>={},expectedGen=lifecycleGen):Promise<T>{
 if(operation!=='close'&&expectedGen!==lifecycleGen)return Promise.reject(Error('Message index is closing'))
 if(operation==='versions')rpcStats.versionsCalls++
 else if(operation==='sync')rpcStats.syncCalls++
 else if(operation==='search'||operation==='gallery')rpcStats.queryCalls++
 const target=current(),id=++sequence;target.ref()
 return new Promise((resolve,reject)=>{
  pending.set(id,{resolve,reject})
  try{target.postMessage({id,operation,args})}catch(error){pending.delete(id);if(!pending.size)target.unref();reject(error)}
 })
}

function trackActive<T>(promise:Promise<T>):Promise<T>{
 active.add(promise)
 void promise.finally(()=>active.delete(promise)).catch(()=>{})
 return promise
}

/** Source reads and authorization stay in Core; warm read-only queries pipeline concurrently without redundant sync RPCs. */
export function queryMessageIndex<K extends IndexKind>(
 kind:K,
 sources:MessageSource[],
 preferences:Record<string,MessagePreferences>,
 options:IndexOptions<K>,
 signalOption?:AbortSignal|{signal?:AbortSignal},
):Promise<IndexResult<K>>{
 if(closing)return Promise.reject(Error('Message index is closing'))
 const {cleanOptions,signal}=extractSignalAndOptions(options,signalOption)
 if(signal?.aborted)return Promise.reject(signal.reason??Error('Message index query aborted'))
 const gen=lifecycleGen
 const ids=sources.map(source=>source.id)
 const compactPreferences=compactScopePreferences(preferences)

 // Fast concurrent read path when all requested source versions are already synced and no mutation is in flight.
 if(pendingSyncCount===0&&sources.every(source=>syncedVersions.get(source.id)===source.version)){
  return raceWithAbort(trackActive(request<IndexResult<K>>(kind,{ids,preferences:compactPreferences,options:cleanOptions},gen)),signal)
 }

 pendingSyncCount++
 const syncStep=syncTail.then(async()=>{
  if(signal?.aborted)return
  const unsynced=sources.filter(source=>syncedVersions.get(source.id)!==source.version)
  if(!unsynced.length)return
  const upgradingToDurable=!durableSynced&&sources.some(source=>!isEphemeralSourceId(source.id))
  const versionIds=upgradingToDurable
   ?[...new Set([...unsynced.map(source=>source.id),...[...syncedVersions.keys()].filter(isEphemeralSourceId)])]
   :unsynced.map(source=>source.id)
  const versions=await request<Record<string,string>>('versions',{ids:versionIds},gen)
  if(upgradingToDurable){
   for(const [sid,cachedVer] of [...syncedVersions.entries()]){
    if(isEphemeralSourceId(sid)&&versions[sid]!==cachedVer){
     syncedVersions.delete(sid)
    }
   }
  }
  for(const [sid,ver] of Object.entries(versions)){
   if(!syncedVersions.has(sid))syncedVersions.set(sid,ver)
   if(!isEphemeralSourceId(sid))durableSynced=true
  }
  const toSync=upgradingToDurable
   ?sources.filter(source=>syncedVersions.get(source.id)!==source.version)
   :unsynced
  const batch:IndexUpdate[]=[]
  let count=0
  const flush=async()=>{
   if(!batch.length)return
   const toSend=batch.splice(0,batch.length)
   count=0
   await request('sync',{batch:toSend},gen)
   for(const item of toSend){
    syncedVersions.set(item.id,item.version)
    if(!isEphemeralSourceId(item.id))durableSynced=true
   }
  }
  for(const source of toSync){
   if(signal?.aborted)break
   if(versions[source.id]===source.version||syncedVersions.get(source.id)===source.version){
    syncedVersions.set(source.id,source.version)
    if(!isEphemeralSourceId(source.id))durableSynced=true
    continue
   }
   const rows=source.read()
   batch.push({id:source.id,version:source.version,rows})
   count+=rows.length
   if(batch.length>=32||count>=512){
    await flush()
   }
  }
  await flush()
 }).finally(()=>{
  pendingSyncCount=Math.max(0,pendingSyncCount-1)
 })
 syncTail=syncStep.catch(()=>{})
 const query=syncStep.then(()=>{
  if(signal?.aborted)throw (signal.reason??Error('Message index query aborted'))
  return request<IndexResult<K>>(kind,{ids,preferences:compactPreferences,options:cleanOptions},gen)
 })
 return raceWithAbort(trackActive(query),signal)
}

export function removeIndexedConversation(id:string):Promise<void>{
 syncedVersions.delete(id)
 if(closing||!worker&&!fs.existsSync(path.join(APP_HOME,'cache/message-index.sqlite')))return Promise.resolve()
 const gen=lifecycleGen
 pendingSyncCount++
 const removal=syncTail.then(async()=>{
  syncedVersions.delete(id)
  await request<void>('remove',{id},gen)
  syncedVersions.delete(id)
 }).catch(error=>{
  if(!closing&&gen===lifecycleGen)console.error('[Message index invalidation]',(error as Error).message)
 }).finally(()=>{
  pendingSyncCount=Math.max(0,pendingSyncCount-1)
 })
 syncTail=removal
 return trackActive(removal)
}

export function closeMessageIndex():Promise<void>{
 return closing??=(async()=>{
  const deadline=Date.now()+DRAIN_TIMEOUT_MS
  while(active.size>0){
   const waitMs=deadline-Date.now()
   if(waitMs<=0)break
   const batch=[...active]
   let drainTimer:NodeJS.Timeout|undefined
   await Promise.race([
    Promise.allSettled(batch),
    new Promise<void>(resolve=>{drainTimer=setTimeout(resolve,waitMs);drainTimer.unref?.()}),
   ]).finally(()=>clearTimeout(drainTimer))
   if(Date.now()>=deadline)break
  }
  lifecycleGen+=1
  durableSynced=false
  syncedVersions.clear()
  if(!worker)return
  const target=worker;let timer:NodeJS.Timeout|undefined
  await Promise.race([
   request('close').catch(()=>{}),
   new Promise<void>(resolve=>{timer=setTimeout(resolve,CLOSE_ACK_TIMEOUT_MS);timer.unref?.()}),
  ]).finally(()=>clearTimeout(timer))
  terminatingWorker=target
  try{
   await target.terminate()
  }finally{
   if(terminatingWorker===target)terminatingWorker=undefined
  }
  if(worker===target){
   worker=undefined
   durableSynced=false
   syncedVersions.clear()
   for(const req of pending.values())req.reject(Error('Message index worker closed'))
   pending.clear()
  }
 })().finally(()=>{closing=undefined})
}
