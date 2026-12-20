import {temporaryFile} from './file-snapshots'
import {downloadInfo} from './uploads'
import {isAppAdministrator} from './application-authority'
import {pruneDiskCacheDir,writeAtomicCacheFile} from './cache-lru'
import type fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {Worker} from 'node:worker_threads'
import {assetCatalog,assetReference,locateAsset} from './assets'
import {requestContext,withCaller} from './request-context'
import {previewWorkerPath} from './resources'
import {workspacePath,workspaceFiles} from './files'
import {liveChannelPost,projectChannelDocuments} from './channel-store'
import {APP_HOME} from '../shared/core-paths'
import type {AssetPreview} from '../shared/asset-schema'
import type {FileLocation} from '../shared/transfers'
import type {FileEndpoint} from './transfers'
const cache=new Map<string,AssetPreview>(),pending=new Map<string,Promise<AssetPreview>>(),waiting:Array<()=>void>=[]
let active=0,cacheBytes=0,closed=false,jobSeq=0
const POOL_CONCURRENCY=Math.min(4,Math.max(2,Math.floor((os.availableParallelism?.()??4)/2)))
const POOL_IDLE_MS=30_000
type PooledPreviewWorker={
 worker:Worker
 workerPath:string
 busy:boolean
 idleTimer?:ReturnType<typeof setTimeout>
 current?:{id:number;timer:ReturnType<typeof setTimeout>;resolve:(msg:any)=>void;reject:(err:Error)=>void}
}
const pool:PooledPreviewWorker[]=[]
function destroyPooledWorker(entry:PooledPreviewWorker,reason?:Error):void{
 if(entry.idleTimer){clearTimeout(entry.idleTimer);entry.idleTimer=undefined}
 const idx=pool.indexOf(entry)
 if(idx>=0)pool.splice(idx,1)
 const cur=entry.current
 entry.current=undefined
 if(cur){clearTimeout(cur.timer);cur.reject(reason??new Error('Preview renderer stopped'))}
 void entry.worker.terminate().catch(()=>{})
}
function releasePooledWorker(entry:PooledPreviewWorker):void{
 entry.busy=false
 entry.current=undefined
 if(closed){destroyPooledWorker(entry);return}
 if(entry.idleTimer)clearTimeout(entry.idleTimer)
 entry.idleTimer=setTimeout(()=>destroyPooledWorker(entry),POOL_IDLE_MS)
 entry.idleTimer.unref()
}
function acquirePooledWorker(workerPath:string):PooledPreviewWorker{
 const idle=pool.find(w=>!w.busy&&w.workerPath===workerPath)
 if(idle){
  if(idle.idleTimer){clearTimeout(idle.idleTimer);idle.idleTimer=undefined}
  idle.busy=true
  return idle
 }
 const worker=new Worker(workerPath,{workerData:{pool:true},stdout:true,stderr:true,resourceLimits:{maxOldGenerationSizeMb:384,stackSizeMb:8}})
 worker.stdout.resume();worker.stderr.resume();worker.unref()
 const entry:PooledPreviewWorker={worker,workerPath,busy:true}
 worker.on('message',(msg:any)=>{
  const cur=entry.current
  if(!cur||msg?.id!==cur.id)return
  clearTimeout(cur.timer)
  entry.current=undefined
  releasePooledWorker(entry)
  cur.resolve(msg)
 })
 worker.on('error',(err)=>{destroyPooledWorker(entry,err instanceof Error?err:new Error(String(err)))})
 worker.on('exit',(code)=>{if(pool.includes(entry))destroyPooledWorker(entry,new Error(`Preview renderer stopped (${code})`))})
 pool.push(entry)
 return entry
}
function runPreviewJob(workerPath:string,args:Record<string,unknown>):Promise<any>{
 return new Promise((resolve,reject)=>{
  let entry:PooledPreviewWorker
  try{entry=acquirePooledWorker(workerPath)}catch(err){reject(err instanceof Error?err:new Error('Preview renderer unavailable'));return}
  const id=++jobSeq
  const timer=setTimeout(()=>{
   destroyPooledWorker(entry,new Error('Cover generation timed out'))
  },25000)
  timer.unref()
  entry.current={id,timer,resolve,reject}
  entry.worker.postMessage({id,args})
 })
}
const PREVIEW_MAX_LOCAL_BYTES=256*1024*1024
const PREVIEW_MAX_BASE64_LENGTH=2_800_000
const PREVIEW_FORMATS=new Set([
 'pdf','html','htm','xhtml','md','markdown','txt',
 'png','jpg','jpeg','webp','gif','avif','bmp','svg',
 'epub','mobi','azw','azw3','kf8','doc','docx','odt','rtf','fb2',
 'py','js','mjs','cjs','ts','tsx','jsx','json','jsonc','yaml','yml','toml',
 'sh','bash','zsh','fish','css','scss','less','sql','rs','go','java','c',
 'cpp','cc','h','hpp','cs','rb','php','swift','kt','scala','lua','r','pl',
 'xml','csv','tsv','ini','conf','cfg','log','vue','svelte','astro','graphql','proto','tf'
])
const SENSITIVE_NAME_RE=/^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|authorized_keys|known_hosts|credentials|secrets?\.ya?ml|\.npmrc|\.pypirc|\.netrc)$/i
const SENSITIVE_EXT_RE=/\.(?:pem|key|p12|pfx|kdbx|asc|keystore|jks)$/i
const TEXTLESS_DOC_RE=/^(?:readme|license|copying|changelog|authors|notice)$/i
const TEXTLESS_CODE_RE=/^(?:dockerfile|makefile|gemfile|rakefile|procfile)$/i
const version=(stat:fs.Stats)=>createHash('sha256').update(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`).digest('hex').slice(0,24)
const fallback=(reason:string):AssetPreview=>({kind:'fallback',reason})
function isSensitivePreviewTarget(filePath:string):boolean{
 const base=path.basename(filePath)
 return SENSITIVE_NAME_RE.test(base)||SENSITIVE_EXT_RE.test(base)
}
function inferFormat(name:string,rawFormat:string):string{
 if(rawFormat)return rawFormat
 const base=path.basename(name)
 if(TEXTLESS_DOC_RE.test(base))return 'txt'
 if(TEXTLESS_CODE_RE.test(base))return 'sh'
 return ''
}
export const PREVIEW_DISK_CACHE_LIMITS={maxBytes:256*1024*1024,maxFiles:2500} as const
export function previewDiskCacheRoot():string{return path.join(APP_HOME,'preview-cache')}
function previewDiskCacheFile(filename:string,format:string):string{
 const digest=createHash('sha256').update(['v3',filename,format].join('|')).digest('hex')
 return path.join(previewDiskCacheRoot(),digest.slice(0,2),`${digest}.json`)
}
async function readDiskPreview(cacheFile:string,expectedVersion:string):Promise<AssetPreview|null>{
 try{
  const st=await fsp.lstat(cacheFile)
  if(!st.isFile()||st.isSymbolicLink())return null
  const parsed=JSON.parse(await fsp.readFile(cacheFile,'utf8'))
  if(!parsed||parsed.kind!=='image'||typeof parsed.data!=='string'||parsed.version!==expectedVersion)return null
  const now=new Date()
  void fsp.utimes(cacheFile,now,now).catch(()=>{})
  return {
   kind:'image',
   mimeType:typeof parsed.mimeType==='string'?parsed.mimeType:'image/png',
   data:parsed.data,
   ...(typeof parsed.width==='number'?{width:parsed.width}:{}),
   ...(typeof parsed.height==='number'?{height:parsed.height}:{}),
   ...(typeof parsed.pageCount==='number'?{pageCount:parsed.pageCount}:{}),
   version:expectedVersion
  }
 }catch{return null}
}
async function writeDiskPreview(cacheFile:string,value:AssetPreview):Promise<void>{
 if(value.kind!=='image'||!value.data||!value.version)return
 try{
  await writeAtomicCacheFile(cacheFile,JSON.stringify(value),0o600)
  void pruneDiskCacheDir(previewDiskCacheRoot(),PREVIEW_DISK_CACHE_LIMITS).catch(()=>{})
 }catch{/* Read-only or transient cache write errors never fail preview responses. */}
}
function remember(key:string,value:AssetPreview){cacheBytes-=cache.get(key)?.data?.length??0;cache.set(key,value);cacheBytes+=value.data?.length??0;while(cache.size>180||cacheBytes>28*1024*1024){const oldest=cache.keys().next().value!;cacheBytes-=cache.get(oldest)?.data?.length??0;cache.delete(oldest)}}
/** Reuse the Reader's pure bounded cover worker, not its library database or workspace selection. */
export async function assetPreview(id:string,call:(command:string,args:Record<string,any>)=>Promise<any>,resolve:(location:FileLocation,destination:boolean)=>FileEndpoint):Promise<AssetPreview>{
 if(!isAppAdministrator())throw Error('Only the user or Secretary may preview all company assets')
 if(closed)return fallback('Preview service is closed')
 const catalog=assetCatalog(),ref=assetReference(id)
 const allowRemoteAsset=ref.asset.startsWith('group:')||ref.asset.startsWith('channel:')||ref.asset.startsWith('published:channel:')
 if(catalog.mounts.find(mount=>mount.id===ref.asset)?.remote&&!allowRemoteAsset)return fallback('Remote original not fetched for a thumbnail')
 const {node}=await locateAsset(id,catalog,call)
 let location=node.location,format=inferFormat(node.name,path.extname(node.name).slice(1).toLowerCase())
 if(node.document){const post=liveChannelPost(node.document.postId),file=projectChannelDocuments(post).find(file=>file.id===node.document!.fileId);if(!file?.thumbnailMediaId)return fallback('No cached cover; the cloud original was not downloaded');location={channel:post.channel_id,path:post.id+'/'+file.thumbnailMediaId};format='png'}
 if(node.directory||!location)return fallback('Folder or virtual collection')
 if(isSensitivePreviewTarget(node.name))return fallback('Sensitive file content is not rendered in thumbnails')
 const end=resolve(location,false)
 return previewEndpoint(end,format,allowRemoteAsset)
}
async function previewEndpoint(end:FileEndpoint,format:string,allowRemote=false):Promise<AssetPreview>{
 if(isSensitivePreviewTarget(end.path))return fallback('Sensitive file content is not rendered in thumbnails')
 if(end.remote){
  if(!allowRemote)return fallback('Remote original not fetched for a thumbnail')
  const info=await downloadInfo(end),stamp=info.version??String(info.modifiedAt)+':'+info.bytes,key=JSON.stringify([end.remote,end.path,stamp,format]);if(cache.has(key))return cache.get(key)!;if(pending.has(key))return pending.get(key)!
  const task=temporaryFile(end,64*1024*1024,local=>previewEndpoint(local,format)).then(async value=>{const current=await downloadInfo(end);if((current.version??String(current.modifiedAt)+':'+current.bytes)!==stamp)return fallback('File changed; refresh to load its cover');const result={...value,version:stamp};if(value.kind==='image'){remember(key,result)}return result}).catch(cause=>fallback(cause.message)).finally(()=>pending.delete(key));pending.set(key,task);return task
 }
 if(!PREVIEW_FORMATS.has(format))return fallback('No preview for this file type')
 let filename:string,stat:fs.Stats
 try{filename=workspacePath(end.root,end.path);stat=await fsp.lstat(filename)}catch{return fallback('Source is no longer readable')}
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>PREVIEW_MAX_LOCAL_BYTES)return fallback('Preview size or file type limit')
 if(['png','jpg','jpeg','gif','webp'].includes(format)&&stat.size<=1024*1024){
  const stamp=version(stat),key=['img',filename,stamp,format].join('|')
  if(cache.has(key)){const value=cache.get(key)!;cache.delete(key);cache.set(key,value);return value}
  await end.validate?.('copy-info',{path:end.path})
  const image=workspaceFiles(end.root,'read-image',{path:end.path})
  const afterStat=await fsp.lstat(filename).catch(()=>null)
  if(!afterStat||afterStat.isSymbolicLink()||version(afterStat)!==stamp)return fallback('File changed; refresh to load its cover')
  const value:AssetPreview={kind:'image',mimeType:image.mimeType,data:image.data,version:stamp}
  remember(key,value)
  return value
 }
 let workerPath:string
 try{workerPath=previewWorkerPath()}catch{return fallback('Preview renderer is not available')}
 const stamp=version(stat),key=['v2',workerPath,filename,stamp,format].join('|'),diskFile=previewDiskCacheFile(filename,format),context=requestContext()
 await end.validate?.('copy-info',{path:end.path})
 if(cache.has(key)){const value=cache.get(key)!;cache.delete(key);cache.set(key,value);return value}
 if(pending.has(key))return pending.get(key)!
 const diskCached=await readDiskPreview(diskFile,stamp)
 if(diskCached){
  try{
   const currentStat=await fsp.lstat(filename)
   if(!currentStat.isSymbolicLink()&&version(currentStat)===stamp){remember(key,diskCached);return diskCached}
  }catch{return fallback('Source is no longer readable')}
 }
 if(pending.has(key))return pending.get(key)!
 const runOnce=()=>withCaller(context,async():Promise<AssetPreview>=>{
  try{
   const message=await runPreviewJob(workerPath,{workspace:end.root,filename:end.path,format,expectedVersion:stamp,page:1})
   await end.validate?.('copy-info',{path:end.path})
   const postStat=await fsp.lstat(filename).catch(()=>null)
   if(!postStat||postStat.isSymbolicLink()||version(postStat)!==stamp)return fallback('File changed; refresh to load its cover')
   const result=message?.result
   if(!result||result.kind!=='image'||result.mimeType!=='image/png'||result.contentBase64.length>PREVIEW_MAX_BASE64_LENGTH)return fallback(message?.error?.message??'Preview unavailable')
   const value:AssetPreview={kind:'image',mimeType:result.mimeType,data:result.contentBase64,width:result.width,height:result.height,pageCount:result.pageCount,version:stamp}
   remember(key,value);await writeDiskPreview(diskFile,value);return value
  }catch(err){
   const msg=err instanceof Error?err.message:String(err)
   if(msg==='Cover generation timed out')return fallback('Cover generation timed out')
   if(msg.startsWith('Preview renderer stopped'))return fallback('Preview renderer stopped')
   return fallback('Preview renderer unavailable')
  }
 })
 const task=(async():Promise<AssetPreview>=>{
  if(active>=POOL_CONCURRENCY)await new Promise<void>(resolve=>waiting.push(resolve));else active++
  try{
   if(closed)return fallback('Preview service is closed')
   const firstAttempt=await runOnce()
   if(firstAttempt.kind==='fallback'&&!closed&&(firstAttempt.reason==='Preview renderer stopped'||firstAttempt.reason==='Preview renderer unavailable')){
    return await runOnce()
   }
   return firstAttempt
  }finally{const next=waiting.shift();if(next)next();else active--}
 })().finally(()=>pending.delete(key))
 pending.set(key,task);return task
}
export async function closeAssetPreviews(){
 closed=true
 const activeWorkers=[...pool]
 pool.length=0
 for(const entry of activeWorkers){
  if(entry.idleTimer)clearTimeout(entry.idleTimer)
  if(entry.current){clearTimeout(entry.current.timer);entry.current.reject(new Error('Preview service is closed'));entry.current=undefined}
 }
 await Promise.all(activeWorkers.map(entry=>entry.worker.terminate().catch(()=>{})))
 await Promise.allSettled([...pending.values()])
 cache.clear();cacheBytes=0
}
