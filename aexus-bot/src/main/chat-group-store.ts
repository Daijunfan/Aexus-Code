import {createHistoryWriter} from './history-writer'
import {groupHasUnread} from '../shared/chat-groups'
import {removeIndexedConversation} from './message-index-client'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {join} from 'node:path'
import {APP_HOME} from '../shared/protocol'
import {
  atomicWriteSerializedJson,
  clearBackgroundSync,
  deepFreeze,
  invalidateCachedJsonFile,
  readJson,
  readJsonImmutable,
} from './atomic-file'
import {ReadCache,fileVersion} from './read-cache'
import type {ChatGroup,ChatMessage,ChatDelivery} from '../shared/chat-groups'
import type {PrincipalRef} from '../shared/management'

export const directory=join(APP_HOME,'chats');export const indexFile=join(directory,'groups.json')
export type ChatChangeKind='published'|'receipt'|'metadata'|'removed'|'restored'
let emitter:(id:string,editedMessageId?:string,messageId?:string,kind?:ChatChangeKind)=>void=()=>{}
export function setChatEmitter(handler:typeof emitter){emitter=handler}
export const emitChatChange=(id:string,editedMessageId?:string,messageId?:string,kind?:ChatChangeKind)=>emitter(id,editedMessageId,messageId,kind)
/** Shared user watermark, independent of employee delivery/work receipts. */
export function advanceGroupRead(id:string,sequence:number,topicId?:string,exactIds?:string[]){
 const roGroup=catalogReadOnly().groups.find(group=>group.id===id);if(!roGroup)return undefined
 if(!exactIds){
  if(topicId){if((roGroup.topicRead?.[topicId]??0)>=sequence)return roGroup.readSequence}
  else if(roGroup.readSequence>=sequence)return roGroup.readSequence
 }
 let nextReadSequence=roGroup.readSequence
 const updated=mutateCatalogGroup(id,group=>{
  if(exactIds){
   const prevRead=group.readSequence,prevIds=JSON.stringify(group.readMessageIds??[]),prevIncoming=JSON.stringify(group.topicIncoming??null)
   const idx=chatMessageIndex(id),seen=new Set(group.readMessageIds??[])
   for(const messageId of exactIds){const message=idx.byId.get(messageId);if(message&&message.author.kind==='agent'&&!message.bot?.delivery)seen.add(message.id)}
   group.readMessageIds=[...seen];reconcileGroupUnread(group,idx.messages as ChatMessage[])
   nextReadSequence=group.readSequence
   if(group.readSequence===prevRead&&JSON.stringify(group.readMessageIds??[])===prevIds&&JSON.stringify(group.topicIncoming??null)===prevIncoming)return false
  }else if(topicId){
   group.topicRead??={}
   if((group.topicRead[topicId]??0)>=sequence){nextReadSequence=group.readSequence;return false}
   group.topicRead[topicId]=sequence
   if(!groupHasUnread(group))group.readSequence=Math.max(group.readSequence,group.lastIncomingSequence)
   nextReadSequence=group.readSequence
  }else{
   if(group.readSequence>=sequence){nextReadSequence=group.readSequence;return false}
   group.readSequence=sequence
   nextReadSequence=group.readSequence
  }
  group.revision++;group.updatedAt=Date.now()
  return true
 })
 if(!updated)return undefined
 if(updated!==roGroup)emitChatChange(id)
 return nextReadSequence
}
/** Removing a message dismisses its unread marker without changing any employee delivery receipt. */
export function reconcileGroupUnread(group:ChatGroup,all:readonly ChatMessage[]){
 const seen=new Set(group.readMessageIds??[]),incoming:Record<string,number>={general:0};let first=Infinity
 for(const message of all){const topic=message.topicId??'general';if(message.author.kind!=='agent'||message.bot?.delivery||message.deletedAt||message.sequence<=Math.max(group.readSequence,group.topicRead?.[topic]??0)||seen.has(message.id))continue;incoming[topic]=Math.max(incoming[topic]??0,message.sequence);first=Math.min(first,message.sequence)}
 group.topicIncoming=incoming;group.readSequence=Math.max(group.readSequence,first===Infinity?group.lastIncomingSequence:first-1)
 group.readMessageIds=all.filter(message=>seen.has(message.id)&&message.sequence>Math.max(group.readSequence,group.topicRead?.[message.topicId??'general']??0)).map(message=>message.id)
}
export type StoredChatGroup=ChatGroup&{creation?:{caller:PrincipalRef;key:string;fingerprint:string}}
export type Catalog={version:1;groups:StoredChatGroup[]}
const emptyCatalog=():Catalog=>({version:1,groups:[]})
const isGroupCatalog=(value:unknown):boolean=>!!value&&typeof value==='object'&&(value as Catalog).version===1&&Array.isArray((value as Catalog).groups)&&(value as Catalog).groups.every(group=>!!group&&typeof group.id==='string'&&/^cg_[a-f0-9-]{36}$/.test(group.id)&&typeof group.name==='string'&&Array.isArray(group.memberIds)&&group.memberIds.every(id=>typeof id==='string')&&(group.ownerId===undefined||group.ownerId===null||typeof group.ownerId==='string')&&(group.adminIds===undefined||Array.isArray(group.adminIds)&&group.adminIds.every(id=>typeof id==='string'))&&(group.silent===undefined||typeof group.silent==='boolean')&&Number.isSafeInteger(group.revision)&&Number.isSafeInteger(group.readSequence)&&Number.isSafeInteger(group.lastIncomingSequence)&&(group.mutes===undefined||!!group.mutes&&typeof group.mutes==='object'&&!Array.isArray(group.mutes)&&Object.values(group.mutes).every(until=>until===null||Number.isSafeInteger(until)&&until>0)))
export const catalog=()=>readJson<Catalog>(indexFile,emptyCatalog,isGroupCatalog)
export const catalogReadOnly=()=>readJsonImmutable<Catalog>(indexFile,emptyCatalog,isGroupCatalog)
const groupJsonCache=new WeakMap<object,string>()
function serializeStoredGroup(group:StoredChatGroup):string{
 let hit=groupJsonCache.get(group)
 if(hit!==undefined)return hit
 hit=JSON.stringify(group)
 groupJsonCache.set(group,hit)
 return hit
}
export function persistCatalog(nextGroups:readonly StoredChatGroup[],sync:boolean|'background'='background'):Catalog{
 const frozenGroups=nextGroups.map(g=>Object.isFrozen(g)?g:deepFreeze(g))
 const frozenCatalog=Object.freeze({version:1 as const,groups:Object.freeze(frozenGroups) as unknown as StoredChatGroup[]})
 const body='{"version":1,"groups":['+frozenGroups.map(serializeStoredGroup).join(',')+']}\n'
 atomicWriteSerializedJson(indexFile,body,true,sync,frozenCatalog)
 return frozenCatalog
}
/** Clone and persist only the single mutated group entry while reusing frozen siblings in O(1). */
export function mutateCatalogGroup(
 id:string,
 change:(group:StoredChatGroup)=>boolean|void,
 sync:boolean|'background'='background',
):StoredChatGroup|undefined{
 const current=catalogReadOnly()
 const idx=current.groups.findIndex(group=>group.id===id)
 if(idx<0)return undefined
 const draft=structuredClone(current.groups[idx])
 if(change(draft)===false)return current.groups[idx]
 const frozenGroup=deepFreeze(draft)
 const nextGroups=current.groups.slice()
 nextGroups[idx]=frozenGroup
 persistCatalog(nextGroups,sync)
 return frozenGroup
}
const idString=(value:unknown,label:string)=>{if(typeof value!=='string'||!value.trim()||value!==value.trim())throw Error('Provide a valid '+label);return value}
export const groupId=(value:unknown)=>{const id=idString(value,'group ID');if(!/^cg_[a-f0-9-]{36}$/.test(id))throw Error('Invalid chat group ID');return id}
export const historyFile=(id:string)=>join(directory,groupId(id)+'.json')
const emptyMessages=():ChatMessage[]=>[]
const isChatMessageList=(value:unknown):boolean=>Array.isArray(value)&&value.every(message=>message&&typeof message.id==='string'&&Number.isSafeInteger(message.sequence)&&message.sequence>0&&typeof message.text==='string'&&(message.broadcast===undefined||message.broadcast===true)&&(message.editRevision===undefined||Number.isSafeInteger(message.editRevision)&&message.editRevision>=0)&&(message.editedAt===undefined||Number.isSafeInteger(message.editedAt)&&message.editedAt>=0)&&['operator','agent'].includes(message.author?.kind)&&(message.author.kind!=='agent'||typeof message.author.employeeId==='string')&&Array.isArray(message.mentions)&&Array.isArray(message.deliveries)&&message.deliveries.every((delivery:ChatDelivery)=>delivery&&typeof delivery.employeeId==='string'&&(delivery.mode===undefined||delivery.mode==='work'||delivery.mode==='awareness')&&['pending','routing','queued','running','completed','failed','interrupted'].includes(delivery.status)))

const chatMessageJsonCache=new WeakMap<object,string>()
function serializeChatMessage(msg:ChatMessage):string{
 let hit=chatMessageJsonCache.get(msg)
 if(hit!==undefined)return hit
 hit=JSON.stringify(msg)
 chatMessageJsonCache.set(msg,hit)
 return hit
}
function serializeChatMessageArray(list:readonly ChatMessage[]):string{
 if(!list.length)return '[]\n'
 const parts=new Array<string>(list.length)
 for(let i=0;i<list.length;i++)parts[i]=serializeChatMessage(list[i])
 return '['+parts.join(',')+']\n'
}

type GroupMessagesRecord={
 list:readonly ChatMessage[]
 dirty:boolean
 diskVer:string
 memRevision:number
 generation:number
}

const groupMessagesRecords=new Map<string,GroupMessagesRecord>()
const lastCommittedGroupRecords=new Map<string,GroupMessagesRecord>()
const groupGenerations=new Map<string,number>()
const lastDeletedGroupGen=new Map<string,number>()
const lastCancelledGroupGen=new Map<string,number>()
const groupWriter=createHistoryWriter({
 records:groupMessagesRecords, file:historyFile, writeSync:(id,record)=>writeGroupMessagesSync(id,record.list),
 serialize:record=>serializeChatMessageArray(record.list), frozen:record=>record.list,
 generation:currentGroupGeneration,deleted:isGroupDeleted,deletedSince:wasGroupDeletedSince,cancelled:isGroupCancelled,
})
const {timers:pendingGroupTimers,inFlight:inFlightWrites,cancel:cancelGroupTimer,schedule:scheduleGroupWriteTimer}=groupWriter
const messageIndexCache=new ReadCache<ChatMessageIndex>(64,64*1024*1024)
let nextGroupMemRevision=0

function bumpGroupGeneration(gid:string):number{
 const next=(groupGenerations.get(gid)??0)+1
 groupGenerations.set(gid,next)
 return next
}
function currentGroupGeneration(gid:string):number{
 return groupGenerations.get(gid)??0
}
function isGroupDeleted(gid:string):boolean{
 const delGen=lastDeletedGroupGen.get(gid)
 return delGen!==undefined&&delGen===currentGroupGeneration(gid)
}
function isGroupCancelled(gid:string):boolean{
 const cancelGen=lastCancelledGroupGen.get(gid)
 return cancelGen!==undefined&&cancelGen===currentGroupGeneration(gid)
}
function isGroupCancelledOrDeleted(gid:string):boolean{
 return isGroupDeleted(gid)||isGroupCancelled(gid)
}
function wasGroupDeletedSince(gid:string,gen:number):boolean{
 return (lastDeletedGroupGen.get(gid)??0)>gen
}
type FailedAsyncDelta={addedIds:Set<string>;mutatedById:Map<string,{failedJson:string;baseline:ChatMessage}>}
type ActiveAsyncGroupState={rollbackRecord:GroupMessagesRecord|undefined;baselineList:readonly ChatMessage[];failedDeltas:FailedAsyncDelta[];chain:Promise<void>;invalidated:boolean}
type PendingAsyncBatch={promise:Promise<void>;isDeferred:boolean;deferredList?:readonly ChatMessage[];memRevision:number}

const pendingImmediateBatches=new Map<string,PendingAsyncBatch>()
const inFlightAsyncStates=new Map<string,ActiveAsyncGroupState>()

function pruneCleanGroupRecords():void{
 if(groupMessagesRecords.size>64){
  for(const [gid,rec] of groupMessagesRecords){
   if(groupMessagesRecords.size<=48)break
   if(rec.dirty||pendingGroupTimers.has(gid)||inFlightWrites.has(gid)||inFlightAsyncStates.has(gid))continue
   groupMessagesRecords.delete(gid)
  }
 }
 if(lastCommittedGroupRecords.size>64){
  for(const gid of lastCommittedGroupRecords.keys()){
   if(lastCommittedGroupRecords.size<=48)break
   if(pendingGroupTimers.has(gid)||inFlightWrites.has(gid)||inFlightAsyncStates.has(gid)||pendingImmediateBatches.has(gid))continue
   lastCommittedGroupRecords.delete(gid)
  }
 }
}

function invalidateAsyncGroupState(gid:string):void{
 pendingImmediateBatches.delete(gid);lastCommittedGroupRecords.delete(gid)
 const active=inFlightAsyncStates.get(gid);if(active)active.invalidated=true
}

/**
 * Cancel pending coalesced group persistence, evict in-memory state, advance
 * generation, and mark this groupId cancelled so in-flight writes never commit.
 */
export function cancelGroupPersist(id:string):number{
 const gid=groupId(id)
 cancelGroupTimer(gid)
 invalidateAsyncGroupState(gid)
 const file=historyFile(gid)
 clearBackgroundSync(file)
 groupMessagesRecords.delete(gid)
 messageIndexCache.delete(gid)
 const gen=bumpGroupGeneration(gid)
 lastCancelledGroupGen.set(gid,gen)
 return gen
}

/**
 * Cancel pending/in-flight persistence, advance generation, mark tombstone,
 * and safely remove the group's history file (and `.previous` backup) from disk
 * with post-flight anti-zombie cleanup.
 */
export function deleteGroupFileSafe(id:string):void{
 const gid=groupId(id)
 void removeIndexedConversation('group:'+gid)
 invalidateAsyncGroupState(gid)
 groupMessagesRecords.delete(gid)
 messageIndexCache.delete(gid)
 const gen=bumpGroupGeneration(gid)
 lastDeletedGroupGen.set(gid,gen)
 lastCancelledGroupGen.set(gid,gen)
 groupWriter.remove(gid)
}

/**
 * Clear deletion/cancellation tombstones, advance generation so any prior
 * in-flight async writes are invalidated, and evict stale in-memory caches.
 */
export function reviveGroupCache(id:string):number{
 const gid=groupId(id)
 cancelGroupTimer(gid)
 invalidateAsyncGroupState(gid)
 const file=historyFile(gid)
 invalidateCachedJsonFile(file)
 groupMessagesRecords.delete(gid)
 messageIndexCache.delete(gid)
 lastDeletedGroupGen.delete(gid)
 lastCancelledGroupGen.delete(gid)
 const gen=bumpGroupGeneration(gid)
 void removeIndexedConversation('group:'+gid)
 return gen
}

/**
 * Revive a group's history after trash restoration or explicit disk import,
 * clearing tombstones, bumping generation, and immediately reloading disk state.
 */
export function restoreGroupFileFromDisk(id:string):readonly ChatMessage[]{
 const gid=groupId(id)
 const gen=reviveGroupCache(gid)
 const file=historyFile(gid)
 const curVer=fileVersion(file)
 const loaded=readJsonImmutable<ChatMessage[]>(file,emptyMessages,isChatMessageList)
 if(curVer!=='missing'){
  for(let i=0;i<loaded.length;i++)serializeChatMessage(loaded[i])
  const rec:GroupMessagesRecord={
   list:loaded,
   dirty:false,
   diskVer:curVer,
   memRevision:++nextGroupMemRevision,
   generation:gen,
  }
  groupMessagesRecords.set(gid,rec)
  lastCommittedGroupRecords.set(gid,{...rec})
  pruneCleanGroupRecords()
 }
 emitChatChange(gid,undefined,undefined,'restored')
 return loaded
}

/** Freeze only newly added/replaced ChatMessage objects; already-frozen items short-circuit in O(1). */
function freezeDeltaMessageArray(list:readonly ChatMessage[]):readonly ChatMessage[]{
 if(Object.isFrozen(list)){
  let allFrozen=true
  for(let i=0;i<list.length;i++){if(!Object.isFrozen(list[i])){allFrozen=false;break}}
  if(allFrozen)return list
 }
 const copy=list.slice()
 for(let i=0;i<copy.length;i++){
  const item=copy[i]
  if(!Object.isFrozen(item))deepFreeze(item)
 }
 return Object.freeze(copy)
}

function writeGroupMessagesSync(gid:string,frozenList:readonly ChatMessage[]):void{
 cancelGroupTimer(gid)
 const gen=bumpGroupGeneration(gid)
 lastDeletedGroupGen.delete(gid)
 lastCancelledGroupGen.delete(gid)
 const file=historyFile(gid)
 const contents=serializeChatMessageArray(frozenList)
 const newVer=atomicWriteSerializedJson(file,contents,true,'background',frozenList)
 const rec:GroupMessagesRecord={
  list:frozenList,
  dirty:false,
  diskVer:newVer,
  memRevision:++nextGroupMemRevision,
  generation:gen,
 }
 groupMessagesRecords.delete(gid)
 groupMessagesRecords.set(gid,rec)
 lastCommittedGroupRecords.set(gid,{...rec})
 const active=inFlightAsyncStates.get(gid)
 if(active){
  active.rollbackRecord={...rec}
  active.baselineList=frozenList
  active.failedDeltas.length=0
 }
 pruneCleanGroupRecords()
}

function stageDirtyGroupRecord(gid:string,frozen:readonly ChatMessage[],bypassDeferred=false):void{
 if(!bypassDeferred){
  const pending=pendingImmediateBatches.get(gid)
  if(pending?.isDeferred){
   pending.deferredList=frozen
   pending.memRevision=++nextGroupMemRevision
   return
  }
 }
 const gen=bumpGroupGeneration(gid)
 const prev=groupMessagesRecords.get(gid)
 groupMessagesRecords.delete(gid)
 groupMessagesRecords.set(gid,{
  list:frozen,
  dirty:true,
  diskVer:prev?.diskVer??'missing',
  memRevision:++nextGroupMemRevision,
  generation:gen,
 })
 pruneCleanGroupRecords()
}

export function saveChatMessages(id:string,list:readonly ChatMessage[],mode:'sync'|'coalesced'='coalesced'):void{
 const gid=groupId(id)
 const frozen=freezeDeltaMessageArray(list)
 if(mode==='sync'){
  writeGroupMessagesSync(gid,frozen)
  return
 }
 stageDirtyGroupRecord(gid,frozen)
 if(!pendingImmediateBatches.get(gid)?.isDeferred)scheduleGroupWriteTimer(gid,16)
}

function resolveCommittedGroupBaseline(gid:string):GroupMessagesRecord|undefined{
 const cur=groupMessagesRecords.get(gid)
 if(cur&&!cur.dirty){const snap={...cur};lastCommittedGroupRecords.set(gid,snap);return snap}
 const committed=lastCommittedGroupRecords.get(gid)
 if(committed)return {...committed}
 const file=historyFile(gid),curVer=fileVersion(file)
 if(curVer!=='missing'&&!isGroupCancelledOrDeleted(gid)){
  const loaded=readJsonImmutable<ChatMessage[]>(file,emptyMessages,isChatMessageList)
  for(let i=0;i<loaded.length;i++)serializeChatMessage(loaded[i])
  const snap:GroupMessagesRecord={list:loaded,dirty:false,diskVer:curVer,memRevision:++nextGroupMemRevision,generation:currentGroupGeneration(gid)}
  lastCommittedGroupRecords.set(gid,snap)
  return {...snap}
 }
 return undefined
}

function sanitizeListAfterFailedDeltas(list:readonly ChatMessage[],deltas:readonly FailedAsyncDelta[]):readonly ChatMessage[]{
 if(!deltas.length)return list
 let current=list
 for(const delta of deltas){
  let changed=false;const next:ChatMessage[]=[]
  for(let i=0;i<current.length;i++){
   const item=current[i]
   if(delta.addedIds.has(item.id)){changed=true;continue}
   const mutated=delta.mutatedById.get(item.id)
   if(mutated&&serializeChatMessage(item)===mutated.failedJson){next.push(mutated.baseline);changed=true}
   else next.push(item)
  }
  if(changed)current=freezeDeltaMessageArray(next)
 }
 return current
}

async function executeAsyncGroupWrite(
 gid:string,
 activeState:ActiveAsyncGroupState,
 staged:GroupMessagesRecord,
):Promise<void>{
 if(activeState.invalidated||isGroupCancelledOrDeleted(gid))throw Error('Group write was cancelled')
 if(!staged.dirty)return
 try{
  await groupWriter.enqueue(gid,true)
  if(activeState.invalidated||isGroupCancelledOrDeleted(gid))throw Error('Group write was cancelled')
  const latest=groupMessagesRecords.get(gid)
  const committedSnap=latest&&!latest.dirty?{...latest}:{...staged,dirty:false,diskVer:fileVersion(historyFile(gid))}
  lastCommittedGroupRecords.set(gid,committedSnap)
  activeState.rollbackRecord=latest?{...latest}:committedSnap
  activeState.baselineList=activeState.rollbackRecord.list
  activeState.failedDeltas.length=0
 }catch(error){
  const baselineById=new Map<string,ChatMessage>()
  for(let i=0;i<activeState.baselineList.length;i++)baselineById.set(activeState.baselineList[i].id,activeState.baselineList[i])
  const addedIds=new Set<string>()
  const mutatedById=new Map<string,{failedJson:string;baseline:ChatMessage}>()
  for(let i=0;i<staged.list.length;i++){
   const m=staged.list[i],base=baselineById.get(m.id)
   if(!base)addedIds.add(m.id)
   else if(serializeChatMessage(m)!==serializeChatMessage(base)){
    mutatedById.set(m.id,{failedJson:serializeChatMessage(m),baseline:base})
   }
  }
  if(addedIds.size>0||mutatedById.size>0){
   activeState.failedDeltas.push({addedIds,mutatedById})
  }
  const cur=groupMessagesRecords.get(gid)
  if(cur===staged){
   groupMessagesRecords.delete(gid)
   if(activeState.rollbackRecord){
    groupMessagesRecords.set(gid,{...activeState.rollbackRecord,generation:bumpGroupGeneration(gid)})
    if(activeState.rollbackRecord.dirty)scheduleGroupWriteTimer(gid)
   }else{
    bumpGroupGeneration(gid)
   }
  }else if(cur&&cur.dirty&&!activeState.invalidated&&!isGroupCancelledOrDeleted(gid)){
   const cleaned=sanitizeListAfterFailedDeltas(cur.list,activeState.failedDeltas)
   if(cleaned!==cur.list){
    stageDirtyGroupRecord(gid,cleaned,true)
    scheduleGroupWriteTimer(gid)
   }
  }
  throw error
 }
}

// Same-turn appends share a commit. Publish only after the actual disk write succeeds.
export function saveChatMessagesAsync(id:string,list:readonly ChatMessage[]):Promise<void>{
 const gid=groupId(id),frozen=freezeDeltaMessageArray(list)
 const existingPending=pendingImmediateBatches.get(gid)
 if(existingPending){
  if(existingPending.isDeferred){
   existingPending.deferredList=frozen
   existingPending.memRevision=++nextGroupMemRevision
  }else{
   stageDirtyGroupRecord(gid,frozen,true)
   cancelGroupTimer(gid)
  }
  return existingPending.promise
 }
 const existingActive=inFlightAsyncStates.get(gid)
 if(existingActive&&!existingActive.invalidated){
  const prevChain=existingActive.chain
  const pending:PendingAsyncBatch={
   promise:Promise.resolve(),
   isDeferred:true,
   deferredList:frozen,
   memRevision:++nextGroupMemRevision,
  }
  const batch=nextTurn().then(async()=>{
   if(pendingImmediateBatches.get(gid)===pending)pendingImmediateBatches.delete(gid)
   const targetRaw=pending.deferredList??frozen
   await prevChain.catch(()=>{})
   if(existingActive.invalidated||isGroupCancelledOrDeleted(gid))throw Error('Group write was cancelled')
   const sanitized=sanitizeListAfterFailedDeltas(targetRaw,existingActive.failedDeltas)
   stageDirtyGroupRecord(gid,sanitized,true)
   cancelGroupTimer(gid)
   const staged=groupMessagesRecords.get(gid)
   if(!staged||existingActive.invalidated||isGroupCancelledOrDeleted(gid))throw Error('Group write was cancelled')
   await executeAsyncGroupWrite(gid,existingActive,staged)
  }).finally(()=>{
   if(inFlightAsyncStates.get(gid)===existingActive&&existingActive.chain===batch){
    inFlightAsyncStates.delete(gid)
   }
  })
  pending.promise=batch
  existingActive.chain=batch
  pendingImmediateBatches.set(gid,pending)
  return batch
 }
 const cur=groupMessagesRecords.get(gid)
 const rollbackRecord=cur?{...cur}:resolveCommittedGroupBaseline(gid)
 const activeState:ActiveAsyncGroupState={
  rollbackRecord,
  baselineList:rollbackRecord?.list??emptyMessages(),
  failedDeltas:[],
  chain:Promise.resolve(),
  invalidated:false,
 }
 stageDirtyGroupRecord(gid,frozen,true)
 cancelGroupTimer(gid)
 const pending:PendingAsyncBatch={
  promise:Promise.resolve(),
  isDeferred:false,
  memRevision:++nextGroupMemRevision,
 }
 const batch=nextTurn().then(async()=>{
  if(pendingImmediateBatches.get(gid)===pending)pendingImmediateBatches.delete(gid)
  const staged=groupMessagesRecords.get(gid)
  if(!staged||activeState.invalidated||isGroupCancelledOrDeleted(gid))throw Error('Group write was cancelled')
  await executeAsyncGroupWrite(gid,activeState,staged)
 }).finally(()=>{
  if(inFlightAsyncStates.get(gid)===activeState&&activeState.chain===batch){
   inFlightAsyncStates.delete(gid)
  }
 })
 pending.promise=batch
 activeState.chain=batch
 inFlightAsyncStates.set(gid,activeState)
 pendingImmediateBatches.set(gid,pending)
 return batch
}

export function flushGroupIfNotInFlight(id:string){groupWriter.flushIfIdle(groupId(id))}
export function flushChatMessagesSync(id?:string){groupWriter.flushSync(id?groupId(id):undefined)}
export const flushAllPendingChatGroups=groupWriter.flush
export const flushChatGroups=flushAllPendingChatGroups


function readAuthoritativeGroupMessages(id:string):{list:readonly ChatMessage[];version:string}{
 const gid=groupId(id),file=historyFile(gid)
 if(isGroupDeleted(gid)){
  if(inFlightWrites.has(gid))return {list:emptyMessages(),version:'missing'}
  if(fileVersion(file)==='missing')return {list:emptyMessages(),version:'missing'}
  reviveGroupCache(gid)
 }else if(isGroupCancelled(gid)&&!inFlightWrites.has(gid)){
  if(catalogReadOnly().groups.some(group=>group.id===gid)){
   lastCancelledGroupGen.delete(gid)
   bumpGroupGeneration(gid)
  }
 }
 const pendingAsync=pendingImmediateBatches.get(gid)
 if(pendingAsync?.isDeferred&&pendingAsync.deferredList){
  return {list:pendingAsync.deferredList,version:`mem:${gid}:${pendingAsync.memRevision}`}
 }
 const cached=groupMessagesRecords.get(gid)
 if(cached){
  if(cached.dirty)return {list:cached.list,version:`mem:${gid}:${cached.memRevision}`}
  const curVer=fileVersion(file)
  if(curVer===cached.diskVer){
   lastCommittedGroupRecords.set(gid,{...cached})
   return {list:cached.list,version:curVer}
  }
  groupMessagesRecords.delete(gid)
  lastCommittedGroupRecords.delete(gid)
 }
 const curVer=fileVersion(file)
 const loaded=readJsonImmutable<ChatMessage[]>(file,emptyMessages,isChatMessageList)
 if(curVer!=='missing'&&!isGroupCancelledOrDeleted(gid)){
  for(let i=0;i<loaded.length;i++)serializeChatMessage(loaded[i])
  const rec:GroupMessagesRecord={
   list:loaded,
   dirty:false,
   diskVer:curVer,
   memRevision:++nextGroupMemRevision,
   generation:currentGroupGeneration(gid),
  }
  groupMessagesRecords.set(gid,rec)
  lastCommittedGroupRecords.set(gid,{...rec})
  pruneCleanGroupRecords()
 }
 return {list:loaded,version:curVer}
}

export function chatHistoryVersion(id:string):string{
 return readAuthoritativeGroupMessages(id).version
}

export const messages=(id:string)=>structuredClone(readAuthoritativeGroupMessages(id).list) as ChatMessage[]
export const messagesReadOnly=(id:string)=>readAuthoritativeGroupMessages(id).list as ChatMessage[]

// Receipt changes keep IDs and positions stable. A different history array otherwise
// gets a fresh index, including after a disk replacement, restore or edit.
const positions=new WeakMap<readonly ChatMessage[],ReadonlyMap<string,number>>()
function messagePositions(list:readonly ChatMessage[]){
 const cached=positions.get(list)
 if(cached)return cached
 const index=new Map<string,number>()
 for(let i=0;i<list.length;i++)index.set(list[i].id,i)
 positions.set(list,index)
 return index
}
export function chatMessageById(id:string,messageId:string){
 const {list}=readAuthoritativeGroupMessages(id)
 const at=messagePositions(list).get(messageId)
 return at===undefined?undefined:list[at]
}

/** Replace only a receipt. No previous snapshot or in-flight writer can see this change. */
export function saveChatDelivery(id:string,message:ChatMessage,recipient:number,next:ChatDelivery){
 const {list}=readAuthoritativeGroupMessages(id)
 const index=messagePositions(list),at=index.get(message.id)
 if(at===undefined||list[at]!==message)throw Error('Group message changed before receipt update')
 const deliveries=[...message.deliveries],updated=[...list]
 deliveries[recipient]=next
 updated[at]=deepFreeze({...message,deliveries})
 positions.set(updated,index)
 stageDirtyGroupRecord(id,Object.freeze(updated))
 scheduleGroupWriteTimer(id)
 emitChatChange(id,undefined,message.id,'receipt')
}

/** Atomically patch one published message entry without cloning or clobbering concurrent receipt updates. */
export function patchGroupMessageField(
 id:string,
 messageId:string,
 patchFn:(current:ChatMessage)=>ChatMessage|null,
 kind:ChatChangeKind='metadata',
):ChatMessage|undefined{
 const gid=groupId(id)
 const {list}=readAuthoritativeGroupMessages(gid)
 const index=messagePositions(list),at=index.get(messageId)
 if(at===undefined)return undefined
 const current=list[at]
 const patched=patchFn(current)
 if(!patched||patched===current)return current
 const updated=list.slice()
 const frozen=deepFreeze(patched)
 updated[at]=frozen
 positions.set(updated,index)
 stageDirtyGroupRecord(gid,Object.freeze(updated))
 scheduleGroupWriteTimer(gid)
 emitChatChange(gid,messageId,undefined,kind)
 return frozen
}

export type ChatMessageIndex={
 readonly version:string
 readonly messages:readonly ChatMessage[]
 readonly byId:ReadonlyMap<string,ChatMessage>
 readonly indexById:ReadonlyMap<string,number>
 readonly byTopic:ReadonlyMap<string,readonly ChatMessage[]>
 readonly topicIndexById:ReadonlyMap<string,number>
 readonly replyCounts:ReadonlyMap<string,number>
 readonly monotonicSequences:boolean
}
function buildChatMessageIndex(version:string,list:readonly ChatMessage[]):ChatMessageIndex{
 const byId=new Map<string,ChatMessage>(),indexById=messagePositions(list),byTopic=new Map<string,ChatMessage[]>(),topicIndexById=new Map<string,number>()
 let monotonicSequences=true,prevSeq=-1,hasReply=false
 for(let i=0;i<list.length;i++){
  const m=list[i]
  if(m.sequence<=prevSeq)monotonicSequences=false
  prevSeq=m.sequence
  if(m.replyTo&&!m.deletedAt)hasReply=true
  byId.set(m.id,m)
  const topic=m.topicId??'general'
  let bucket=byTopic.get(topic)
  if(!bucket){bucket=[];byTopic.set(topic,bucket)}
  topicIndexById.set(m.id,bucket.length)
  bucket.push(m)
 }
 const replyCounts=hasReply?threadReplyCounts(list,byId):new Map<string,number>()
 return {version,messages:list,byId,indexById,byTopic,topicIndexById,replyCounts,monotonicSequences}
}
// Count descendants only through visible parent chains. A missing or hidden
// parent starts a separate thread. Increasing sequence numbers rule out cycles.
export function threadReplyCounts(list:readonly ChatMessage[],byId?:ReadonlyMap<string,ChatMessage>){
 const counts=new Map<string,number>(),roots=new Map<string,string>()
 for(const item of list){
  if(!item.replyTo||item.deletedAt)continue
  byId??=new Map(list.map(message=>[message.id,message]))
  const parent=byId.get(item.replyTo)
  if(!parent||parent.sequence>=item.sequence)continue
  let root=parent
  while(root.replyTo&&!roots.has(root.id)){
   const next=byId.get(root.replyTo)
   if(!next||next.sequence>=root.sequence)break
   root=next
  }
  const id=roots.get(root.id)??root.id
  roots.set(item.id,id)
  counts.set(id,(counts.get(id)??0)+1)
 }
 return counts
}
export function chatMessageIndex(id:string):ChatMessageIndex{
 const gid=groupId(id)
 const {list,version}=readAuthoritativeGroupMessages(gid)
 return messageIndexCache.get(
  gid,
  version,
  ()=>buildChatMessageIndex(version,list),
  entry=>Math.max(256,entry.messages.length*256),
 )
}
/** Count consecutive Agent-authored ancestors along a replyTo chain to bound Bot-to-Bot seminar relays. */
export function computeAgentRelayDepth(byId:ReadonlyMap<string,ChatMessage>,replyTo?:string,crossReply?:unknown):number{
 if(!replyTo||crossReply)return 0
 let depth=0,cursor:string|undefined=replyTo
 const seen=new Set<string>()
 while(cursor&&!seen.has(cursor)){
  seen.add(cursor)
  const parent=byId.get(cursor)
  if(!parent||parent.author.kind!=='agent')break
  if(parent.deliveries.some(d=>d.mode==='work'))depth++
  cursor=parent.replyTo
 }
 return depth
}
/**
 * Unified Bot-to-Bot seminar relay depth combining explicit replyTo ancestor chain
 * AND causal Agent-to-Agent relay waves since the most recent human (operator) message
 * in the same topic. Parallel sibling replies to an operator message share wave 0/1
 * instead of summing N independent responses, while sequential ping-pong or star-reply
 * loops break cleanly at MAX_AGENT_RELAY_DEPTH.
 */
export function effectiveAgentRelayDepth(
 idx:ChatMessageIndex,
 topicId?:string,
 replyTo?:string,
 crossReply?:unknown,
 beforeSequence?:number,
 senderEmployeeId?:string,
):number{
 const replyChainDepth=computeAgentRelayDepth(idx.byId,replyTo,crossReply)
 const resolvedTopic=(topicId??(replyTo&&!crossReply?idx.byId.get(replyTo)?.topicId:undefined))??'general'
 const bucket=idx.byTopic.get(resolvedTopic)??[]
 let startIdx=bucket.length
 for(let i=bucket.length-1;i>=0;i--){
  const m=bucket[i]
  if(beforeSequence!==undefined&&m.sequence>=beforeSequence)continue
  if(m.deletedAt||m.notice)continue
  if(m.author.kind==='operator')break
  startIdx=i
 }
 const incomingWaveByAgent=new Map<string,number>()
 const authoredRelaysByAgent=new Map<string,number>()
 const messageWaveById=new Map<string,number>()
 let maxCausalWave=0
 for(let i=startIdx;i<bucket.length;i++){
  const m=bucket[i]
  if(beforeSequence!==undefined&&m.sequence>=beforeSequence)continue
  if(m.deletedAt||m.notice||m.author.kind!=='agent')continue
  const authorId=m.author.employeeId
  const parentWave=!crossReply&&m.replyTo?messageWaveById.get(m.replyTo)??0:0
  const senderWave=Math.max(incomingWaveByAgent.get(authorId)??0,parentWave)
  const hasRelay=m.deliveries.some(d=>d.mode==='work')
  if(hasRelay){
   const emittedWave=senderWave+1
   messageWaveById.set(m.id,emittedWave)
   maxCausalWave=Math.max(maxCausalWave,emittedWave)
   authoredRelaysByAgent.set(authorId,(authoredRelaysByAgent.get(authorId)??0)+1)
   for(const d of m.deliveries){
    if(d.mode==='work'&&d.employeeId!==authorId){
     incomingWaveByAgent.set(d.employeeId,Math.max(incomingWaveByAgent.get(d.employeeId)??0,emittedWave))
    }
   }
  }else{
   messageWaveById.set(m.id,senderWave)
  }
 }
 if(senderEmployeeId){
  const parentWave=!crossReply&&replyTo?messageWaveById.get(replyTo)??0:0
  const senderCausalDepth=Math.max(
   incomingWaveByAgent.get(senderEmployeeId)??0,
   authoredRelaysByAgent.get(senderEmployeeId)??0,
   parentWave,
  )
  return Math.max(replyChainDepth,senderCausalDepth)
 }
 return Math.max(replyChainDepth,maxCausalWave)
}
