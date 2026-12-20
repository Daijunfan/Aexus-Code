import {randomUUID} from 'node:crypto'
import type {ChannelCollector} from '../shared/channels'
import {all,one,run} from './channel-store'
import {requireAppAdministrator} from './authorization'
import {cloudHostTarget} from './cloud-hosts'

export type ChannelStorageSettings={collectorId:string;hostId:string;directory:string;retentionDays:null;platformCapacityBytes:Record<string,number>}
type Job={id:string;operation:string;args:Record<string,any>;collector:string;state:'queued'|'sent';resolve:(result:any)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}
const jobs=new Map<string,Job>(),listeners=new Set<()=>void>()
const fail=(text:string,code='CHANNEL_STORAGE_UNAVAILABLE',status=503)=>Object.assign(Error(text),{code,status})
export function channelStorageSettings():ChannelStorageSettings|undefined{const value=one("SELECT value FROM metadata WHERE key='content_storage'")?.value;return value?{...JSON.parse(value),retentionDays:null,platformCapacityBytes:{telegram:1e12,x:1e12,youtube:1e12,zhihu:1e12,linkedin:1e12,reddit:1e12}}:undefined}
export function isHostReferencedByChannelStorage(hostId:string):boolean{
 const target=typeof hostId==='string'?hostId.trim():''
 if(!target)return false
 if(channelStorageSettings()?.hostId===target)return true
 for(const row of all('SELECT config FROM channel_storage')){
  try{
   const parsed=JSON.parse(String(row.config))
   if(parsed?.kind==='remote'&&typeof parsed.hostId==='string'&&parsed.hostId.trim()===target)return true
  }catch{}
 }
 for(const row of all('SELECT config FROM channel_engines')){
  try{
   const parsed=JSON.parse(String(row.config))
   if(parsed?.kind==='external'&&typeof parsed.fileStorage?.hostId==='string'&&parsed.fileStorage.hostId.trim()===target)return true
  }catch{}
 }
 return false
}
export function configureChannelStorage(patch?:Record<string,any>){
 requireAppAdministrator()
 if(patch){
  if(Object.keys(patch).some(key=>!['collectorId','hostId','directory'].includes(key))||!one("SELECT id FROM collectors WHERE id=? AND revoked_at IS NULL AND source_ids='\"all\"'",patch.collectorId))throw fail('Choose an active storage collector','INVALID_CHANNEL_STORAGE',400)
  const target=cloudHostTarget(patch.hostId,patch.directory)
  const value:ChannelStorageSettings={collectorId:patch.collectorId,hostId:patch.hostId,directory:target.directory,retentionDays:null,platformCapacityBytes:{telegram:1e12,x:1e12,youtube:1e12,zhihu:1e12,linkedin:1e12,reddit:1e12}}
  run("INSERT INTO metadata VALUES('content_storage',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify(value))
 }
 return {policy:'memory-unless-saved',storage:channelStorageSettings()??null}
}
export function channelStorageRpc<T=any>(operation:string,args:Record<string,any>={},timeout=25000):Promise<T>{
 const storage=channelStorageSettings();if(!storage)return Promise.reject(fail('Configure the channel storage server before loading news'))
 const activity=one('SELECT last_seen_at FROM collector_activity WHERE collector_id=?',storage.collectorId)
 if(activity?.last_seen_at&&Date.now()-activity.last_seen_at>90000)return Promise.reject(fail('Channel storage collector is offline; inspect channel.subscription-status and channel.settings before retrying. Nothing was cached on this Mac'))
 return new Promise((resolve,reject)=>{
  const id=randomUUID(),timer=setTimeout(()=>{jobs.delete(id);reject(fail('Channel storage server did not respond; nothing was cached on this Mac'))},timeout);timer.unref?.()
  jobs.set(id,{id,operation,args,collector:storage.collectorId,state:'queued',resolve,reject,timer})
  const next=listeners.values().next().value;if(next)next()
 })
}
function storageCollector(collector:ChannelCollector){if(collector.sourceIds!=='all'||channelStorageSettings()?.collectorId!==collector.id)throw fail('This collector is not the channel storage server','STORAGE_FORBIDDEN',403)}
export async function exchangeChannelStorage(collector:ChannelCollector,args:Record<string,any>){
 storageCollector(collector)
 if(Object.keys(args).some(key=>key!=='waitMs')||args.waitMs!==undefined&&(!Number.isInteger(args.waitMs)||args.waitMs<0||args.waitMs>15000))throw fail('Invalid storage wait','INVALID_REQUEST',400)
 const queued=()=>[...jobs.values()].filter(job=>job.collector===collector.id&&job.state==='queued').sort((a,b)=>Number(['asset-put','assets-import','write'].includes(a.operation))-Number(['asset-put','assets-import','write'].includes(b.operation)))
 if(!queued().length&&args.waitMs)await new Promise<void>(resolve=>{const done=()=>{clearTimeout(timer);listeners.delete(done);resolve()},timer=setTimeout(done,args.waitMs);timer.unref?.();listeners.add(done)})
 storageCollector(collector);const available=queued()
 if(!available.length)return {jobs:[]}
 const share=Math.max(1,Math.min(16,Math.ceil(available.length/Math.max(1,listeners.size+1))))
 const batch=available.slice(0,share)
 for(const job of batch)job.state='sent'
 if(available.length>batch.length){const next=listeners.values().next().value;if(next)next()}
 return {jobs:batch.map(job=>({id:job.id,operation:job.operation,args:job.args}))}
}
export function completeChannelStorage(collector:ChannelCollector,args:Record<string,any>){
 storageCollector(collector)
 if(Array.isArray(args.results)){
  if(Object.keys(args).some(key=>key!=='results')||args.results.length>64)throw fail('Invalid storage batch response','INVALID_REQUEST',400)
  let accepted=0
  for(const entry of args.results){
   if(!entry||typeof entry!=='object'||Array.isArray(entry)||Object.keys(entry).some(key=>!['id','result','error'].includes(key)))throw fail('Unknown storage response field','INVALID_REQUEST',400)
   const job=jobs.get(entry.id);if(!job)continue
   if(job.collector!==collector.id||job.state!=='sent')throw fail('Storage result belongs to another request','STORAGE_FORBIDDEN',403)
   jobs.delete(entry.id);clearTimeout(job.timer);accepted++
   entry.error?job.reject(fail(String(entry.error))):job.resolve(entry.result)
  }
  return {accepted:accepted>0,count:accepted}
 }
 if(Object.keys(args).some(key=>!['id','result','error'].includes(key)))throw fail('Unknown storage response field','INVALID_REQUEST',400)
 const job=jobs.get(args.id);if(!job)return {accepted:false}
 if(job.collector!==collector.id||job.state!=='sent')throw fail('Storage result belongs to another request','STORAGE_FORBIDDEN',403)
 jobs.delete(args.id);clearTimeout(job.timer)
 args.error?job.reject(fail(String(args.error))):job.resolve(args.result)
 return {accepted:true}
}
export function closeChannelStorageTransport(){for(const job of jobs.values()){clearTimeout(job.timer);job.reject(fail('Channel storage connection closed'))}jobs.clear();for(const wake of listeners)wake();listeners.clear()}
export async function waitForChannelStorageCollectorOnline(signal?:AbortSignal,maxWaitMs=35000):Promise<boolean>{
 const storage=channelStorageSettings();if(!storage)return true
 const isFresh=()=>{const activity=one('SELECT last_seen_at FROM collector_activity WHERE collector_id=?',storage.collectorId);return !activity?.last_seen_at||Date.now()-Number(activity.last_seen_at)<=45000}
 if(isFresh())return true
 const deadline=Date.now()+maxWaitMs
 while(Date.now()<deadline){
  if(signal?.aborted)return false
  await new Promise<void>(resolve=>{const onAbort=()=>{clearTimeout(t);resolve()};const t=setTimeout(()=>{signal?.removeEventListener('abort',onAbort);resolve()},500);t.unref?.();signal?.addEventListener('abort',onAbort,{once:true})})
  if(!channelStorageSettings()||isFresh())return true
 }
 return isFresh()
}
