import {rejectUndeliveredSend} from './private-send-receipts'
import {createHistoryWriter} from './history-writer'
import {validateMessageImages} from '../shared/message-inline-images'
import {synthesizeLayoutText,validateMessageLayout} from '../shared/message-layout'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {
 DIRECT_ATTACHMENT_PREFIX,
 type DirectClearResult,
 type DirectEntry,
 type DirectFileItem,
 type DirectFilePage,
 type DirectHistory,
 type DirectReplyReference,
 type DirectSearchItem,
 type DirectSearchPage,
 type DirectStorageInfo,
} from '../shared/direct-messages'
import {messageLinks,messageReply,messagePreview} from '../shared/messages'
import {attachmentPaths,attachmentInfo,type MessageAttachment} from '../shared/message-attachments'
import type {Item,MessageReply} from '../shared/types'
import type {PrincipalRef} from '../shared/management'
import type {MessageQuote} from '../shared/message-quotes'
import {validateApiArguments} from './api-contract'
import {
 atomicWriteSerializedJson,
 clearBackgroundSync,
 deepFreeze,
 invalidateCachedJsonFile,
 readJsonImmutable,
} from './atomic-file'
import {authorize,callerEmployee,isAppAdministrator,requestContext} from './authorization'
import {readStoreReadOnly} from './store'
import {employeeIndex} from './employee-index'
import {employeeWorkspace,executionEmployee} from './workspaces'
import {workspaceFiles} from './files'
import {remoteFiles} from './tunnel'
import {fileVersion,ReadCache} from './read-cache'
import {SingleFlight} from './single-flight'
import type {FileEndpoint} from './transfers'
import {
 type AttachmentSource,
 type DirectStateEntry as Entry,
 type DirectLedgerState as State,
 buildCopiedDirectEntries,
 buildSourceAvailabilityLookup,
 clearDirectDirectoryStatsCache,
 countAvailableSourcesAsync,
 directRootDirectory,
 directoryStats,
 directoryStatsAsync,
 invalidateDirectSourceAvailability,
 materializeDirectSendAttachments,
 materializeLegacyDirectAttachmentsWithMerge,
 mediaDirectory,
 resolveDirectAttachmentSource,
 sameBinding,
 uploadLocation,
 uploadsDirectory,
} from './direct-messages-media'

export {invalidateDirectSourceAvailability}

const directory=directRootDirectory
const boot=randomUUID()
const pending=new SingleFlight<Entry>()
export const directDirectory=directory
export const directMediaRoot=(employee:string)=>mediaDirectory(employee)
let emit:(employee:string)=>void=()=>{}
let published:(employee:string,reference:DirectReplyReference)=>void=()=>{}
let acknowledged:(employee:string,reference:DirectReplyReference)=>void=()=>{}
let cleared:(employee:string)=>void=()=>{}
export function setDirectEmitter(handler:typeof emit){emit=handler}
export function setDirectReplyHandlers(posted:typeof published,read:typeof acknowledged){published=posted;acknowledged=read}
export function setDirectClearHandler(handler:typeof cleared){cleared=handler}

const file=(employee:string)=>path.join(directory,employee+'.json')
const isDirectState=(value:unknown):boolean=>(value as State)?.version===1&&Array.isArray((value as State)?.entries)
const emptyDirectState=():State=>({version:1,revision:0,readSequence:0,entries:[]})

type DirectStateRecord={
 state:State
 dirty:boolean
 diskVer:string
 memRevision:number
 generation:number
}
const DIRECT_COALESCE_MS=16
const directEntryJsonCache=new WeakMap<object,string>()

/** Per-employee async write tail serializing async read-modify-write DM flows. */
const directWriteTails=new Map<string,Promise<unknown>>()
export function enqueueDirectWrite<T>(employeeId:string,task:()=>Promise<T>|T):Promise<T>{
 const prior=directWriteTails.get(employeeId)
 if(!prior){
  let syncResult:Promise<T>|T
  try{
   syncResult=task()
  }catch(error){
   return Promise.reject(error)
  }
  if(syncResult&&typeof (syncResult as PromiseLike<T>).then==='function'){
   const tracked=Promise.resolve(syncResult)
   const tail=tracked.then(()=>undefined,()=>undefined).finally(()=>{
    if(directWriteTails.get(employeeId)===tail)directWriteTails.delete(employeeId)
   })
   directWriteTails.set(employeeId,tail)
   return tracked
  }
  return Promise.resolve(syncResult)
 }
 const run=prior.then(()=>task(),()=>task())
 const tail=run.then(()=>undefined,()=>undefined).finally(()=>{
  if(directWriteTails.get(employeeId)===tail)directWriteTails.delete(employeeId)
 })
 directWriteTails.set(employeeId,tail)
 return run
}

export function serializeDirectEntry(entry:Entry):string{
 let hit=directEntryJsonCache.get(entry)
 if(hit!==undefined)return hit
 hit=JSON.stringify(entry)
 if(Object.isFrozen(entry))directEntryJsonCache.set(entry,hit)
 return hit
}

export function serializeDirectState(value:State):string{
 const {entries,...rest}=value
 let entriesJson='[]'
 if(entries.length>0){
  const parts=new Array<string>(entries.length)
  for(let i=0;i<entries.length;i++)parts[i]=serializeDirectEntry(entries[i])
  entriesJson='['+parts.join(',')+']'
 }
 const envelope=JSON.stringify(rest)
 return (envelope==='{}'?`{"entries":${entriesJson}}`:`${envelope.slice(0,-1)},"entries":${entriesJson}}`)+'\n'
}

function freezeDirectState(value:State):State{
 if(Object.isFrozen(value)&&Object.isFrozen(value.entries)){
  let allFrozen=true
  for(let i=0;i<value.entries.length;i++){if(!Object.isFrozen(value.entries[i])){allFrozen=false;break}}
  if(allFrozen)return value
 }
 const entries=value.entries.slice()
 for(let i=0;i<entries.length;i++){
  const entry=entries[i]
  if(!Object.isFrozen(entry))deepFreeze(entry)
  serializeDirectEntry(entry)
 }
 Object.freeze(entries)
 return Object.freeze({...value,entries})
}

const shallowEditableDirectState=(frozen:State):State=>({...frozen,entries:frozen.entries.slice()})

const directRecords=new Map<string,DirectStateRecord>()
const directGenerations=new Map<string,number>()
const lastDeletedDirectGen=new Map<string,number>()
const directWriter=createHistoryWriter({
 records:directRecords,file,writeSync:(id,record)=>writeDirectSync(id,record.state),serialize:record=>serializeDirectState(record.state),
 frozen:record=>record.state,
 generation:currentDirectGeneration,deleted:isDirectDeleted,deletedSince:wasDirectDeletedSince,
})
const {timers:pendingDirectTimers,inFlight:inFlightDirectWrites,cancel:cancelDirectTimer,schedule:scheduleDirectWriteTimer}=directWriter
let nextDirectMemRevision=0

function bumpDirectGeneration(employee:string):number{
 const next=(directGenerations.get(employee)??0)+1
 directGenerations.set(employee,next)
 return next
}
function currentDirectGeneration(employee:string):number{
 return directGenerations.get(employee)??0
}
function isDirectDeleted(employee:string):boolean{
 const delGen=lastDeletedDirectGen.get(employee)
 return delGen!==undefined&&delGen===currentDirectGeneration(employee)
}
function wasDirectDeletedSince(employee:string,gen:number):boolean{
 return (lastDeletedDirectGen.get(employee)??0)>gen
}
function pruneCleanDirectRecords():void{
 if(directRecords.size<=64)return
 for(const [emp,rec] of directRecords){
  if(directRecords.size<=48)break
  if(rec.dirty||pendingDirectTimers.has(emp)||inFlightDirectWrites.has(emp))continue
  directRecords.delete(emp)
 }
}

export function cancelDirectPersist(employee:string):number{
 cancelDirectTimer(employee)
 clearBackgroundSync(file(employee))
 directRecords.delete(employee)
 invalidateDirectSourceAvailability(employee)
 return bumpDirectGeneration(employee)
}

export function deleteDirectFileSafe(employee:string):void{
 directRecords.delete(employee)
 clearDirectDirectoryStatsCache()
 invalidateDirectSourceAvailability(employee)
 lastDeletedDirectGen.set(employee,bumpDirectGeneration(employee))
 directWriter.remove(employee)
 emit(employee)
}

export function reviveDirectCache(employee:string):number{
 cancelDirectTimer(employee)
 const target=file(employee)
 invalidateCachedJsonFile(target)
 directRecords.delete(employee)
 clearDirectDirectoryStatsCache()
 invalidateDirectSourceAvailability(employee)
 lastDeletedDirectGen.delete(employee)
 return bumpDirectGeneration(employee)
}

export function restoreDirectFileFromDisk(employee:string):State{
 const gen=reviveDirectCache(employee)
 const target=file(employee)
 const curVer=fileVersion(target)
 const loaded=readJsonImmutable<State>(target,emptyDirectState,isDirectState)
 if(curVer!=='missing'){
  const frozen=freezeDirectState(loaded)
  directRecords.set(employee,{
   state:frozen,
   dirty:false,
   diskVer:curVer,
   memRevision:++nextDirectMemRevision,
   generation:gen,
  })
  pruneCleanDirectRecords()
  emit(employee)
  return shallowEditableDirectState(frozen)
 }
 emit(employee)
 return shallowEditableDirectState(loaded)
}

export function invalidateDirectConversationCache(employee?:string):void{
 clearDirectDirectoryStatsCache()
 invalidateDirectSourceAvailability(employee)
 if(employee){
  if(fs.existsSync(file(employee))){
   restoreDirectFileFromDisk(employee)
  }else{
   reviveDirectCache(employee)
   emit(employee)
  }
  return
 }
 const targets=new Set<string>([
  ...directRecords.keys(),
  ...lastDeletedDirectGen.keys(),
  ...pendingDirectTimers.keys(),
 ])
 try{
  if(fs.existsSync(directory)){
   for(const name of fs.readdirSync(directory)){
    const m=/^([a-z0-9_-]+)\.json$/i.exec(name)
    if(m)targets.add(m[1])
   }
  }
 }catch{}
 for(const emp of targets){
  if(fs.existsSync(file(emp))){
   restoreDirectFileFromDisk(emp)
  }else{
   reviveDirectCache(emp)
   emit(emp)
  }
 }
}

function writeDirectSync(employee:string,value:State):void{
 cancelDirectTimer(employee)
 const gen=bumpDirectGeneration(employee)
 lastDeletedDirectGen.delete(employee)
 invalidateDirectSourceAvailability(employee)
 const target=file(employee)
 const frozen=freezeDirectState(value)
 const contents=serializeDirectState(frozen)
 const newVer=atomicWriteSerializedJson(target,contents,true,'background',frozen)
 directRecords.delete(employee)
 directRecords.set(employee,{
  state:frozen,
  dirty:false,
  diskVer:newVer,
  memRevision:++nextDirectMemRevision,
  generation:gen,
 })
 pruneCleanDirectRecords()
}

export const flushDirectIfNotInFlight=directWriter.flushIfIdle
export const flushDirectMessagesSync=directWriter.flushSync
export const flushAllPendingDirectMessages=directWriter.flush
export const flushDirectMessages=flushAllPendingDirectMessages

export const directVersion=(employee:string):string=>{
 const target=file(employee)
 let curVer:string|undefined
 const getVer=()=>(curVer??=fileVersion(target))
 if(isDirectDeleted(employee)){
  if(inFlightDirectWrites.has(employee))return 'deleted'
  if(getVer()==='missing')return 'missing'
  reviveDirectCache(employee)
 }
 const rec=directRecords.get(employee)
 if(rec){
  if(rec.dirty)return `mem:${boot}:${employee}:${rec.memRevision}`
  const ver=getVer()
  if(ver===rec.diskVer)return ver
  directRecords.delete(employee)
  return ver
 }
 return getVer()
}

const state=(employee:string,readOnly=false):State=>{
 const target=file(employee)
 let curVer:string|undefined
 const getVer=()=>(curVer??=fileVersion(target))
 if(isDirectDeleted(employee)){
  if(inFlightDirectWrites.has(employee))return readOnly?deepFreeze(emptyDirectState()):emptyDirectState()
  if(getVer()==='missing')return readOnly?deepFreeze(emptyDirectState()):emptyDirectState()
  reviveDirectCache(employee)
 }
 const rec=directRecords.get(employee)
 if(rec){
  if(rec.dirty||getVer()===rec.diskVer){
   return readOnly?rec.state:shallowEditableDirectState(rec.state)
  }
  directRecords.delete(employee)
 }
 const ver=getVer()
 const loaded=readJsonImmutable<State>(target,emptyDirectState,isDirectState)
 const frozen=ver!=='missing'?freezeDirectState(loaded):loaded
 if(ver!=='missing'&&!isDirectDeleted(employee)){
  directRecords.set(employee,{
   state:frozen,
   dirty:false,
   diskVer:ver,
   memRevision:++nextDirectMemRevision,
   generation:currentDirectGeneration(employee),
  })
  pruneCleanDirectRecords()
 }
 return readOnly?frozen:shallowEditableDirectState(frozen)
}

export function readDirectStateReadOnly(employee:string):Readonly<State>{
 return state(employee,true)
}

export function sourceAvailabilityLookup(employee:string):(entry:Entry,reference:string)=>boolean{
 return buildSourceAvailabilityLookup(employee,directVersion(employee))
}

function save(employee:string,value:State,mode:'coalesced'|'sync'|boolean|'background'='coalesced'){
 value.revision++
 invalidateDirectSourceAvailability(employee)
 if(mode==='sync'||mode===true){
  writeDirectSync(employee,value)
  emit(employee)
  return
 }
 const frozen=freezeDirectState(value)
 const gen=bumpDirectGeneration(employee)
 const prev=directRecords.get(employee)
 directRecords.delete(employee)
 directRecords.set(employee,{
  state:frozen,
  dirty:true,
  diskVer:prev?.diskVer??'missing',
  memRevision:++nextDirectMemRevision,
  generation:gen,
 })
 pruneCleanDirectRecords()
 scheduleDirectWriteTimer(employee,DIRECT_COALESCE_MS)
 emit(employee)
}

function card(employee:string){const value=employeeIndex().get(employee);if(!value||value.deleting)throw Error('Unknown employee conversation');return value}
function readable(employee:string){card(employee);authorize('session.transcript',{employee},employee)}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const directSendKey=(value:string)=>'direct:'+hash(value)
const sameAuthor=(a:PrincipalRef,b:PrincipalRef)=>a.kind===b.kind&&(a.kind==='operator'||b.kind==='agent'&&a.employeeId===b.employeeId)
const binding=(employee:string)=>{const c=executionEmployee(readStoreReadOnly(),card(employee));return JSON.stringify([c.cwd,c.remote??null])}
const effectiveDeliveryState=(entry:Entry)=>entry.delivery?(entry.delivery.boot!==boot&&['preparing','queued'].includes(entry.delivery.state)?'interrupted':entry.delivery.state):undefined
const isUnsentDirectEntry=(entry:Entry)=>{const s=effectiveDeliveryState(entry);return s==='preparing'||s==='queued'||s==='interrupted'}

const body=(entry:Entry):Item=>{
 const images=entry.attachments.filter(attachment=>attachment.kind==='image')
 const dimsEntries=images.filter(a=>typeof a.width==='number'&&typeof a.height==='number').map(a=>[a.path,{width:a.width!,height:a.height!}] as const)
 const media={images:images.map(attachment=>attachment.path),imageNames:images.length?Object.fromEntries(images.map(attachment=>[attachment.path,attachment.name])):undefined,...(dimsEntries.length?{imageDimensions:Object.fromEntries(dimsEntries)}:{}),files:entry.attachments.filter(attachment=>attachment.kind==='file'),...(entry.layout?{layout:entry.layout}:{}),...(entry.visualCards?.length?{visualCards:entry.visualCards}:{})}
 const deliveryState=effectiveDeliveryState(entry)
 return entry.author.kind==='operator'||entry.delivery
 ?{role:'user',id:entry.id,directSequence:entry.sequence,createdAt:entry.createdAt,author:entry.author,text:entry.text,...media,...(entry.capabilityGrants?{capabilityGrants:entry.capabilityGrants}:{}),reply:entry.reply,outbound:entry.outbound,delivery:entry.delivery?{state:deliveryState!,error:entry.delivery.error}:undefined}
 :{role:'assistant',id:entry.id,questionId:entry.questionId,author:entry.author,directSequence:entry.sequence,createdAt:entry.createdAt,blocks:entry.text?[{kind:'text',text:entry.text}]:[],...media,reply:entry.reply}
}

/** Public items are an independent ledger, never a projection of native Agent history. */
export function directItems(employee:string){readable(employee);return state(employee,true).entries.map(body)}
/** Internal read-only snapshot for authorized clone extraction (caller already authorized card.clone). */
export function readDirectItemsForClone(employee:string):Item[]{return state(employee,true).entries.map(body)}

/** Copy published direct-message history independently for a cloned employee without mutating the source. */
export function copyDirectHistory(sourceId:string,targetId:string):{count:number;lastEntryId?:string}{
 const sourceState=state(sourceId,true)
 if(!sourceState.entries.length)return {count:0}
 const copiedEntries=buildCopiedDirectEntries(sourceId,targetId,sourceState.entries,boot,effectiveDeliveryState)
 const last=copiedEntries[copiedEntries.length-1]
 const targetState:State={version:1,revision:1,readSequence:last?.sequence??0,entries:copiedEntries}
 writeDirectSync(targetId,targetState)
 return {count:copiedEntries.length,lastEntryId:last?.id}
}

/** Materialize any legacy workspace-bound DM attachments locally before migrating an employee off-host/folder. */
export async function materializeLegacyDirectAttachments(employee:string):Promise<number>{
 return enqueueDirectWrite(employee,()=>materializeLegacyDirectAttachmentsWithMerge(employee,{
  readStateReadOnly:(emp)=>state(emp,true),
  readEditableState:(emp)=>state(emp,false),
  writeDirectSync,
 }))
}

/** Remove a target employee's direct-message ledger and copied media (rollback or cleanup). */
export function deleteDirectHistory(employee:string):void{
 deleteDirectFileSafe(employee)
 invalidateDirectSourceAvailability(employee)
 fs.rmSync(mediaDirectory(employee),{recursive:true,force:true})
 fs.rmSync(uploadsDirectory(employee),{recursive:true,force:true})
}

export function directPublishedEntry(employee:string,id:string){
 readable(employee);const entry=state(employee,true).entries.find(e=>e.id===id);if(!entry)throw Error('Private message is unavailable')
 return {id:entry.id,sequence:entry.sequence,createdAt:entry.createdAt,author:entry.author,text:entry.text,attachments:entry.attachments,reply:entry.reply}
}

// Retain small inbox previews independently of the much larger editable history cache.
const previews=new ReadCache<ReturnType<typeof summarize>>(2048,2*1024*1024)
export function directSummary(employee:string){
 return previews.get(employee,directVersion(employee),()=>summarize(state(employee,true)),value=>Buffer.byteLength(JSON.stringify(value)))
}
function summarize(value:State){
 let incoming:Entry|undefined,preview:ReturnType<typeof messagePreview>|undefined
 for(let i=value.entries.length-1;i>=0;i--){
  const entry=value.entries[i]
  if(!incoming&&!entry.delivery&&entry.author.kind==='agent')incoming=entry
  if(!preview&&!isUnsentDirectEntry(entry)){
   const candidate=messagePreview([body(entry)])
   if(candidate.hasMessages)preview=candidate
  }
  if(incoming&&preview)break
 }
 preview??={text:'',role:null,updatedAt:null,hasMessages:false}
 return {...preview,unread:!!incoming&&incoming.sequence>value.readSequence,latestIncoming:incoming?{messageId:incoming.id,sequence:incoming.sequence}:undefined,readSequence:value.readSequence,revision:value.revision}
}

export function directHistory(args:{employee:string;limit?:number;before?:number;around?:string}):DirectHistory{
 readable(args.employee);const value=state(args.employee,true),limit=args.limit??200
 if(!Number.isInteger(limit)||limit<1||limit>500)throw Error('limit must be 1..500')
 let entries=value.entries.filter(e=>args.before===undefined||e.sequence<args.before)
 if(args.around){const index=entries.findIndex(e=>e.id===args.around);if(index<0)throw Error('Private message is unavailable');const start=Math.max(0,index-Math.floor(limit/2));entries=entries.slice(start,start+limit)}else entries=entries.slice(-limit)
 let latestIncoming:{messageId:string;sequence:number}|undefined
 for(let i=value.entries.length-1;i>=0;i--){const entry=value.entries[i];if(!entry.delivery&&entry.author.kind==='agent'){latestIncoming={messageId:entry.id,sequence:entry.sequence};break}}
 return {items:entries.map(body),revision:value.revision,latestIncoming,readSequence:value.readSequence,nextBefore:entries.length&&value.entries[0].sequence<entries[0].sequence?entries[0].sequence:null,hasNewer:entries.length>0&&value.entries[value.entries.length-1].sequence>entries[entries.length-1].sequence}
}

export function directReply(employee:string,id:string,quote?:MessageQuote):MessageReply{
 readable(employee);const entry=state(employee,true).entries.find(e=>e.id===id),reply=entry&&messageReply(body(entry),quote)
 if(!reply)throw Error('Private reply target is unavailable')
 return {...reply,conversation:'employee:'+employee,conversationTitle:card(employee).title}
}

export function directUploadEndpoint(employee:string,reference:string):FileEndpoint{
 readable(employee);const target=uploadLocation(employee,reference),context=requestContext()
 return {root:target.root,path:target.name,name:target.name,validate:async()=>{
  authorize('session.transcript',{employee},employee,context)
  const info=workspaceFiles(target.root,'copy-info',{path:target.name})
  if(!info.exists||!info.regular||info.symlink)throw Error('Staged private upload is unavailable')
 }}
}

/** Private media is always materialized under APP_HOME/direct on Mac, decoupled from workspace. */
function attachments(employee:string,id:string,images:unknown,files:unknown){
 return materializeDirectSendAttachments(employee,id,images,files,{
  signal:requestContext().signal,
  assertReadable:readable,
  resolveExistingEndpoint:directFileEndpoint,
  resolveExecutionTarget:(emp)=>{
   const roStore=readStoreReadOnly(),c=executionEmployee(roStore,card(emp)),root=employeeWorkspace(roStore,c.cwd,c.id)
   return {root,remote:c.remote??undefined,binding:JSON.stringify([c.cwd,c.remote??null])}
  },
  currentBinding:binding,
 })
}

async function append(employee:string,args:Record<string,any>,author:PrincipalRef,incoming:boolean){
 readable(employee);const rawText=args.text??'',images=attachmentPaths(args.images),files=attachmentPaths(args.files),key=args.clientMessageId
 if(typeof rawText!=='string')throw Error('Provide text, images or files')
 const layout=validateMessageLayout(args.layout,images.length,files.length)
 const text=synthesizeLayoutText(rawText,layout)
 if(text.length>(incoming?100000:64000)||!text.trim()&&!images.length&&!files.length)throw Error('Provide text, images or files')
 if(typeof key!=='string'||!key||key!==key.trim()||key.length>160)throw Error('Provide a stable clientMessageId')
 validateMessageImages(text,images.length,layout)
 const fingerprint=hash([text,images,files,layout??null,args.replyTo??null,args.replyQuote??null,args.replyConversation??null,...(args.capabilityGrants?.length?[args.capabilityGrants]:[])]),find=()=>state(employee,true).entries.find(e=>sameAuthor(e.author,author)&&!!e.delivery===incoming&&e.clientMessageId===key),previous=find()
 if(previous){if(previous.fingerprint!==fingerprint||args.retryMessageId!==undefined&&args.retryMessageId!==previous.id)throw Error('Client message ID already used for different private content');return previous}
 if(args.retryMessageId!==undefined){
  if(!incoming||author.kind!=='operator')throw Error('Only the operator can retry a private message')
  const value=state(employee),index=value.entries.findIndex(entry=>entry.id===args.retryMessageId)
  const stale=value.entries[index],delivery=stale&&effectiveDeliveryState(stale)
  if(delivery!=='failed'&&delivery!=='interrupted')throw Error('Only failed or interrupted private inputs can be retried')
  // The UI sends snapshot references on retry, not the original workspace paths.
  const paths=(kind:'image'|'file')=>stale.attachments.filter(file=>file.kind===kind).map(file=>file.path)
  if(stale.fingerprint!==fingerprint&&(stale.text!==text||hash([images,files])!==hash([paths('image'),paths('file')])))throw Error('Retry content does not match the original private message')
  const entry:Entry={...stale,author,clientMessageId:key,fingerprint,createdAt:Date.now(),sequence:value.entries.at(-1)!.sequence+1,
   delivery:{state:'preparing',boot},outbound:undefined,nativeTaskId:undefined}
  value.entries.splice(index,1)
  value.entries.push(entry)
  save(employee,value)
  return entry
 }
 const result=await pending.run(employee+'/'+hash([author,key,incoming]),async()=>{
  const known=find();if(known){if(known.fingerprint!==fingerprint)throw Error('Client message ID already used for different private content');return known}
  const id='dm_'+randomUUID()
  try{
   const media=await attachments(employee,id,images,files)
   authorize(incoming?'direct.send':'direct.post',{employee},employee);readable(employee)
   const reply=args.resolvedReply??(args.replyTo?directReply(employee,args.replyTo,args.replyQuote):undefined),value=state(employee),initialDeliveryState=args.initialDeliveryState==='queued'?'queued':'preparing',entry:Entry={id,sequence:(value.entries.at(-1)?.sequence??0)+1,createdAt:Date.now(),author,text,clientMessageId:key,fingerprint,...media,...(incoming&&author.kind==='operator'&&args.capabilityGrants?.length?{capabilityGrants:args.capabilityGrants}:{}),...(layout?{layout}:{}),...(reply?{reply}:{}),...(incoming?{delivery:{state:initialDeliveryState,boot}}:{})}
   value.entries.push(entry);save(employee,value);if(!incoming)published(employee,{messageId:entry.id,sequence:entry.sequence});return entry
  }catch(error){fs.rmSync(path.join(directory,'media',employee,id),{recursive:true,force:true});throw error}
 });if(result.fingerprint!==fingerprint)throw Error('Client message ID already used for different private content');return result
}

export async function postDirectMessage(args:Record<string,any>){
 for(const key of Object.keys(args))if(!['text','images','files','layout','replyTo','replyQuote','clientMessageId'].includes(key))throw Error('Unknown direct.post field: '+key)
 const principal=requestContext().principal;if(principal.kind!=='agent')throw Error('direct.post publishes the authenticated employee’s own private reply; use direct.send for user input')
 const entry=await append(principal.employeeId,args,principal,false);return {sent:true,id:entry.id,sequence:entry.sequence,conversation:'employee:'+principal.employeeId,createdAt:entry.createdAt,attachments:entry.attachments,...(entry.layout?{layout:entry.layout}:{})}
}

export function linkDirectQuestion(employee:string,messageId:string,questionId:string){const value=state(employee),index=value.entries.findIndex(entry=>entry.id===messageId);if(index<0)throw Error('Question publication is unavailable');value.entries[index]={...value.entries[index],questionId};save(employee,value)}

export async function publishDirectVisual(
 employee:string,
 options:{
  text?:string
  pngBuffers?:Array<{name:string;buffer:Buffer;mimeType?:string}>
  visualCards?:import('../shared/visual-cards').MessageVisualCard[]
  clientMessageId?:string
 },
){
 card(employee)
 const principal=requestContext().principal
 const admin=isAppAdministrator(principal)
 if(principal.kind==='agent'&&!admin&&principal.employeeId!==employee)throw Error('Employees may only publish visual cards to their own private conversation')
 readable(employee)
 const text=(options.text??'').trim()
 const cards=options.visualCards??[]
 const pngs=options.pngBuffers??[]
 if(!text&&!cards.length&&!pngs.length)throw Error('Provide text, image or visual card content')
 const key=options.clientMessageId??('visual_'+randomUUID())
 const existing=state(employee,true).entries.find(e=>sameAuthor(e.author,principal)&&e.clientMessageId===key)
 if(existing)return {sent:true,id:existing.id,sequence:existing.sequence,conversation:'employee:'+employee,createdAt:existing.createdAt,attachments:existing.attachments,visualCards:existing.visualCards??[]}
 const id='dm_'+randomUUID()
 const folder=path.join(mediaDirectory(employee),id)
 const storedAttachments:MessageAttachment[]=[]
 const sources:Record<string,AttachmentSource>={}
 try{
  if(pngs.length){
   fs.mkdirSync(folder,{recursive:true,mode:0o700})
   for(const [index,item] of pngs.entries()){
    const fileUuid=randomUUID()+'.png'
    const target=path.join(folder,fileUuid)
    await fs.promises.writeFile(target,item.buffer,{mode:0o600})
    const stat=workspaceFiles(folder,'copy-info',{path:fileUuid})
    const ref=DIRECT_ATTACHMENT_PREFIX+id+'/'+fileUuid
    const safeName=(item.name||`snapshot-${index+1}.png`).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g,'_')
    const descriptor={...attachmentInfo(safeName,stat,'image',item.mimeType??'image/png'),path:ref}
    storedAttachments.push(descriptor)
    sources[ref]={root:folder,path:fileUuid,name:descriptor.name,bytes:Number(stat.bytes),modifiedAt:Number(stat.modifiedAt)}
   }
  }
  const value=state(employee)
  const resolvedCards=cards.map(c=>({
   ...c,
   images:c.images?.map((img,idx)=>img.path||!storedAttachments[idx]?img:{...img,path:storedAttachments[idx].path}),
  }))
  const fingerprint=hash([text,storedAttachments.map(a=>a.path),resolvedCards.map(c=>c.id)])
  const entry:Entry={
   id,
   sequence:(value.entries.at(-1)?.sequence??0)+1,
   createdAt:Date.now(),
   author:principal,
   text,
   attachments:storedAttachments,
   sources,
   ...(resolvedCards.length?{visualCards:resolvedCards}:{}),
   clientMessageId:key,
   fingerprint,
  }
  value.entries.push(entry)
  save(employee,value)
  if(principal.kind==='agent')published(employee,{messageId:entry.id,sequence:entry.sequence})
  return {sent:true,id:entry.id,sequence:entry.sequence,conversation:'employee:'+employee,createdAt:entry.createdAt,attachments:entry.attachments,visualCards:entry.visualCards??[]}
 }catch(error){
  fs.rmSync(folder,{recursive:true,force:true})
  throw error
 }
}

export function updateDirectVisualCard(
 employee:string,
 messageId:string,
 cardId:string,
 patch:(card:import('../shared/visual-cards').MessageVisualCard)=>import('../shared/visual-cards').MessageVisualCard,
){
 const value=state(employee)
 const index=value.entries.findIndex(e=>e.id===messageId)
 const entry=index>=0?value.entries[index]:undefined
 if(!entry?.visualCards?.length)return false
 let changed=false
 const nextCards=entry.visualCards.map(c=>{
  if(c.id!==cardId)return c
  changed=true
  return patch(c)
 })
 if(changed){
  value.entries[index]={...entry,visualCards:nextCards}
  save(employee,value)
 }
 return changed
}

export async function prepareDirectInput(employee:string,args:Record<string,any>){if(!isAppAdministrator())throw Error('Only the user or Secretary may send private user input');return append(employee,args,requestContext().principal,true)}
export function updateDirectInput(employee:string,id:string,patch:Partial<DirectEntry>){const value=state(employee),index=value.entries.findIndex(e=>e.id===id&&e.delivery);if(index<0)return;value.entries[index]={...value.entries[index],...patch};save(employee,value)}
export function dispatchDirectInput(employee:string,id:string,taskId:string){
 const value=state(employee),index=value.entries.findIndex(e=>e.id===id&&e.delivery)
 if(index<0)return
 const current=value.entries[index],wasQueued=current.delivery?.state==='queued',notLast=index<value.entries.length-1
 const nextSequence=notLast?(value.entries.at(-1)!.sequence+1):current.sequence
 const updated:Entry={...current,sequence:nextSequence,createdAt:wasQueued||notLast?Date.now():current.createdAt,nativeTaskId:taskId,outbound:{...current.outbound,taskId}}
 if(notLast){value.entries.splice(index,1);value.entries.push(updated)}else value.entries[index]=updated
 save(employee,value)
}
export function directDelivery(employee:string,id:string,status:NonNullable<DirectEntry['delivery']>['state'],error?:string){
 const value=state(employee),index=value.entries.findIndex(e=>e.id===id&&e.delivery)
 if(index<0)return
 const current=value.entries[index].delivery
 if(status==='accepted'&&current?.state==='failed')return
 if(status==='queued'&&current&&['accepted','failed','interrupted'].includes(current.state))return
 if(current?.state===status&&current.boot===boot&&(current.error??undefined)===(error??undefined))return
 value.entries[index]={...value.entries[index],...(status==='preparing'?{outbound:undefined,nativeTaskId:undefined}:{}),delivery:{state:status,boot,...(error?{error}:{})}}
 save(employee,value)
}
export function failUndeliveredDirectInput(employee:string,taskId:string,error:string){
 const entry=state(employee,true).entries.find(item=>item.outbound?.taskId===taskId)
 if(!entry?.delivery||entry.outbound?.deliveredAt!==undefined||['failed','interrupted'].includes(entry.delivery.state))return
 directDelivery(employee,entry.id,'failed',error)
 rejectUndeliveredSend(employee,directSendKey(entry.clientMessageId),entry.author,taskId,error)
}
export function recordDirectReceipt(employee:string,taskId:string,stage:'delivered'|'read'){
 const value=state(employee),index=value.entries.findIndex(e=>e.outbound?.taskId===taskId);if(index<0)return
 const entry=value.entries[index]
 if(stage==='delivered'?entry.outbound?.deliveredAt!==undefined:entry.outbound?.readAt!==undefined)return
 value.entries[index]={...entry,outbound:{...entry.outbound!,deliveredAt:entry.outbound!.deliveredAt??Date.now(),...(stage==='read'?{readAt:entry.outbound!.readAt??Date.now()}:{})}};save(employee,value)
}
export function advanceDirectRead(employee:string,reference:DirectReplyReference){
 const ro=state(employee,true),entry=ro.entries.find(e=>e.id===reference.messageId&&e.sequence===reference.sequence&&!e.delivery&&e.author.kind==='agent'&&e.author.employeeId===employee)
 if(!entry)return false;if(ro.readSequence<entry.sequence){const value=state(employee);value.readSequence=entry.sequence;save(employee,value,'background')}return true
}
export function acknowledgeDirect(args:{employee:string;messageId:string}){
 if(!isAppAdministrator())throw Error('Only the user or Secretary may acknowledge private messages');readable(args.employee)
 const entry=state(args.employee,true).entries.find(e=>e.id===args.messageId&&!e.delivery&&e.author.kind==='agent');if(!entry)throw Error('Incoming private message is unavailable')
 const reference={messageId:entry.id,sequence:entry.sequence};advanceDirectRead(args.employee,reference);acknowledged(args.employee,reference);return {acknowledged:true,...reference}
}

export function directFileEndpoint(employee:string,reference:string):FileEndpoint & Pick<MessageAttachment,'workspacePath'|'hostWorkspacePath'>{
 readable(employee)
 const entry=state(employee,true).entries.find(e=>e.sources&&Object.hasOwn(e.sources,reference))
 const rawSource=entry?.sources?.[reference],attachment=entry?.attachments.find(file=>file.path===reference)
 if(!rawSource)throw Error('Only published private attachments are readable')
 const source=resolveDirectAttachmentSource(employee,reference,rawSource)
 const context=requestContext()
 return {...source,workspacePath:attachment?.workspacePath,hostWorkspacePath:attachment?.hostWorkspacePath,validate:async()=>{
  authorize('session.transcript',{employee},employee,context);if(source.binding&&!sameBinding(binding(employee),source.binding))throw Error('The attachment’s execution host or workspace changed')
  const info=source.remote?await remoteFiles('direct-file-'+employee,source.remote,'copy-info',{path:source.path}):workspaceFiles(source.root,'copy-info',{path:source.path})
  if(!info.regular||info.bytes!==source.bytes||Math.abs(Number(info.modifiedAt)-Number(source.modifiedAt))>2)throw Error('Published attachment is unavailable or changed; ask the sender to publish it again')
 }}
}

const attachmentHashId=(value:string)=>'attachment:'+createHash('sha256').update(value).digest('hex').slice(0,32)
const entryRole=(entry:Entry):'user'|'assistant'=>entry.author.kind==='operator'||!!entry.delivery?'user':'assistant'

function resolveTargetEmployee(employee?:unknown){
 if(typeof employee==='string'&&employee.trim())return employee.trim()
 const caller=callerEmployee(requestContext().principal);if(caller)return caller.id
 throw Error('Specify --employee')
}

export function directFiles(args:Record<string,any>):DirectFilePage{
 validateApiArguments('direct.files',args)
 const employee=resolveTargetEmployee(args.employee);readable(employee)
 const query=(args.query??'').trim().toLocaleLowerCase(),kind=args.kind??'all',author=args.author??'all',sort=args.sort??'newest',offset=args.offset??0,limit=args.limit??100
 const isAvailable=sourceAvailabilityLookup(employee)
 const files:DirectFileItem[]=[]
 for(const entry of state(employee,true).entries){
  const role=entryRole(entry)
  if(author==='you'&&role!=='user'||author==='employee'&&role!=='assistant')continue
  for(const att of entry.attachments){
   if(kind!=='all'&&att.kind!==kind)continue
   if(query&&!att.name.toLocaleLowerCase().includes(query)&&!att.mimeType.toLocaleLowerCase().includes(query))continue
   const attachmentId=attachmentHashId(att.path),available=isAvailable(entry,att.path)
   files.push({id:attachmentId,path:att.path,name:att.name,kind:att.kind,mimeType:att.mimeType,bytes:att.bytes,available,messageId:entry.id,sequence:entry.sequence,createdAt:entry.createdAt,author:entry.author,read:{command:att.kind==='image'?'workspace.image':'workspace.read',args:{employee,path:att.path}},download:{command:'conversation.download',args:{conversation:'employee:'+employee,entryId:entry.id,attachmentId}}})
  }
 }
 files.sort((a,b)=>sort==='name'?a.name.localeCompare(b.name)||(b.sequence-a.sequence):sort==='size'?(b.bytes-a.bytes)||(b.sequence-a.sequence)||a.name.localeCompare(b.name):(b.createdAt-a.createdAt)||(b.sequence-a.sequence)||a.name.localeCompare(b.name))
 const totalBytes=files.reduce((sum,item)=>sum+(item.available?item.bytes:0),0),page=files.slice(offset,offset+limit)
 return {employee,conversation:'employee:'+employee,storageLocation:'mac-local',workspaceDecoupled:true,files:page,total:files.length,totalBytes,nextOffset:offset+page.length<files.length?offset+page.length:null}
}

export function directSearch(args:Record<string,any>):DirectSearchPage{
 validateApiArguments('direct.search',args)
 const employee=resolveTargetEmployee(args.employee);readable(employee)
 const query=(args.query??'').trim().toLocaleLowerCase(),filter=args.filter??'all',author=args.author??'all',from=args.from as number|undefined,to=args.to as number|undefined,offset=args.offset??0,limit=args.limit??50
 if(from!==undefined&&to!==undefined&&from>to)throw Error('Choose a valid date range')
 const items:DirectSearchItem[]=[]
 for(const entry of state(employee,true).entries){
  if(isUnsentDirectEntry(entry))continue
  const role=entryRole(entry),links=messageLinks(entry.text)
  if(author==='you'&&role!=='user'||author==='employee'&&role!=='assistant')continue
  if(from!==undefined&&entry.createdAt<from||to!==undefined&&entry.createdAt>to)continue
  const hasMedia=entry.attachments.some(att=>att.kind==='image'||att.mimeType.startsWith('video/')),hasAudio=entry.attachments.some(att=>att.mimeType.startsWith('audio/')),hasFiles=entry.attachments.some(att=>att.kind==='file'),hasLinks=links.length>0
  if(filter==='media'&&!hasMedia||filter==='audio'&&!hasAudio||filter==='files'&&!hasFiles||filter==='links'&&!hasLinks)continue
  if(query&&![entry.text,...entry.attachments.map(att=>att.name),...links].join(' ').toLocaleLowerCase().includes(query))continue
  items.push({id:entry.id,sequence:entry.sequence,createdAt:entry.createdAt,author:entry.author,role,text:entry.text,attachments:entry.attachments,links,...(entry.reply?{reply:entry.reply}:{})})
 }
 items.sort((a,b)=>(b.createdAt-a.createdAt)||(b.sequence-a.sequence))
 const page=items.slice(offset,offset+limit)
 return {employee,conversation:'employee:'+employee,items:page,total:items.length,nextOffset:offset+page.length<items.length?offset+page.length:null}
}

export function directStorage(args:Record<string,any>):DirectStorageInfo{
 validateApiArguments('direct.storage',args)
 const employee=resolveTargetEmployee(args.employee);readable(employee)
 const value=state(employee,true),media=directoryStats(mediaDirectory(employee)),uploads=directoryStats(uploadsDirectory(employee)),ledger=file(employee)
 const ledgerStat=fs.lstatSync(ledger,{throwIfNoEntry:false})
 const ledgerBytes=ledgerStat?ledgerStat.size:(directRecords.get(employee)?.dirty?Buffer.byteLength(serializeDirectState(value)):0)
 const isAvailable=sourceAvailabilityLookup(employee)
 const fileCount=value.entries.reduce((n,entry)=>n+entry.attachments.filter(att=>isAvailable(entry,att.path)).length,0)
 return {employee,conversation:'employee:'+employee,storageLocation:'mac-local',workspaceDecoupled:true,messageCount:value.entries.length,fileCount,mediaBytes:media.bytes,uploadStagingBytes:uploads.bytes,ledgerBytes,totalBytes:media.bytes+uploads.bytes+ledgerBytes,revision:value.revision}
}

/** Async twin of directStorage for callers that must never block the Core thread. */
export async function directStorageAsync(args:{employee:string}):Promise<DirectStorageInfo>{
 validateApiArguments('direct.storage',args)
 const employee=resolveTargetEmployee(args.employee);readable(employee)
 const value=state(employee,true),ledger=file(employee)
 const [media,uploads,ledgerStat,fileCount]=await Promise.all([directoryStatsAsync(mediaDirectory(employee)),directoryStatsAsync(uploadsDirectory(employee)),fs.promises.lstat(ledger).catch(()=>undefined),countAvailableSourcesAsync(value.entries,employee)])
 const ledgerBytes=ledgerStat?ledgerStat.size:(directRecords.get(employee)?.dirty?Buffer.byteLength(serializeDirectState(value)):0)
 return {employee,conversation:'employee:'+employee,storageLocation:'mac-local',workspaceDecoupled:true,messageCount:value.entries.length,fileCount,mediaBytes:media.bytes,uploadStagingBytes:uploads.bytes,ledgerBytes,totalBytes:media.bytes+uploads.bytes+ledgerBytes,revision:value.revision}
}

export function directClear(args:Record<string,any>):DirectClearResult{
 if(!isAppAdministrator())throw Error('Only the user or Secretary may clear private chat history')
 validateApiArguments('direct.clear',args)
 const employee=String(args.employee);readable(employee)
 const scope=(args.scope??'all') as 'all'|'files',value=state(employee)
 const mediaBefore=directoryStats(mediaDirectory(employee)),ledger=file(employee),ledgerBefore=fs.lstatSync(ledger,{throwIfNoEntry:false})?.size??0
 const removedFiles=Math.max(mediaBefore.files,value.entries.reduce((n,entry)=>n+entry.attachments.length,0))
 fs.rmSync(mediaDirectory(employee),{recursive:true,force:true})
 clearDirectDirectoryStatsCache()
 invalidateDirectSourceAvailability(employee)
 let removedMessages=0
 if(scope==='all'){
  removedMessages=value.entries.length
  value.entries=[];value.readSequence=0
  save(employee,value,'sync');cleared(employee)
 }else{
  const beforeCount=value.entries.length
  const next:Entry[]=[]
  for(const entry of value.entries){
   if(!entry.text.trim())continue
   if(entry.attachments.length||entry.sources){const cleaned:Entry={...entry,attachments:[]};delete cleaned.sources;next.push(cleaned)}
   else next.push(entry)
  }
  removedMessages=beforeCount-next.length
  value.entries=next
  if(removedFiles>0||removedMessages>0)save(employee,value,'sync')
 }
 const ledgerAfter=fs.lstatSync(ledger,{throwIfNoEntry:false})?.size??0
 return {cleared:true,employee,scope,removedMessages,removedFiles,freedBytes:mediaBefore.bytes+Math.max(0,ledgerBefore-ledgerAfter),workspaceUntouched:true}
}
