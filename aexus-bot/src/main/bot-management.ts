import path from 'node:path'
import {createHash} from 'node:crypto'
import {APP_HOME} from '../shared/protocol'
import type {BotProvider} from '../shared/bot-workers'
import type {BotCatalog,BotCatalogProvider,NativeBotProfile,NativeBotSummary,NativeBotPatch,NativeBotAction} from '../shared/bot-management'
import type {ChatGroup} from '../shared/chat-groups'
import {requireAppAdministrator,requestContext} from './authorization'
import {atomicJson,readJson} from './atomic-file'
import {SingleFlight} from './single-flight'
import {nativeAccountKeyAsync,readNativeCatalog,readNativeProfile,configureNative,setNativeMembers,createNativeProfile,connectNativeProfile,controlNative,deleteNative} from './bot-bridge/catalog'
import {emitCoreEvent} from './core-events'

type Connection=ChatGroup&{removed?:boolean}
type NativeIdentity=Pick<NativeBotProfile,'provider'|'nativeId'|'messagingId'>
type Dependencies={connections:()=>Connection[];connect:(profile:NativeBotProfile)=>Promise<ChatGroup>;archive:(profile:NativeIdentity)=>Promise<void>;updated:(profile:NativeBotProfile)=>void}
type SavedCatalog={account:string;checkedAt:number;complete:boolean;items:NativeBotProfile[]}
export type Mutation={
 fingerprint:string
 state:'dispatching'|'uncertain'|'rejected'|'complete'
 result?:unknown
 target?:NativeIdentity
 createdAt?:number
 updatedAt?:number
}
export const MUTATION_TERMINAL_TTL_MS=7*24*60*60*1000
export const MAX_MUTATION_RECORDS=500
export const EMERGENCY_MAX_MUTATION_RECORDS=2000
const resolveMutationFile=()=>path.join(process.env.AEXUS_BOT_HOME||APP_HOME,'native-bot-mutations.json')
const reads=new SingleFlight<SavedCatalog>(),queues=new Map<string,Promise<unknown>>()

function isTerminalMutation(entry:Mutation|undefined):boolean{
 return Boolean(entry&&(entry.state==='complete'||entry.state==='rejected'))
}
function mutationTimestamp(entry:Mutation|undefined):number{
 const ts=entry?.updatedAt??entry?.createdAt??0
 return typeof ts==='number'&&Number.isFinite(ts)?ts:0
}
export function pruneMutationRecords(records:Record<string,Mutation>,now=Date.now(),preserveKey?:string):Record<string,Mutation>{
 for(const [key,entry] of Object.entries(records)){
  if(key===preserveKey)continue
  if(!entry||typeof entry!=='object'){
   delete records[key]
   continue
  }
  if(isTerminalMutation(entry)&&now-mutationTimestamp(entry)>MUTATION_TERMINAL_TTL_MS){
   delete records[key]
  }
 }
 let total=Object.keys(records).length
 if(total>MAX_MUTATION_RECORDS){
  const terminals=Object.entries(records)
   .filter(([key,entry])=>key!==preserveKey&&isTerminalMutation(entry))
   .sort((a,b)=>mutationTimestamp(a[1])-mutationTimestamp(b[1]))
  for(const [key] of terminals){
   if(total<=MAX_MUTATION_RECORDS)break
   delete records[key]
   total-=1
  }
 }
 if(total>EMERGENCY_MAX_MUTATION_RECORDS){
  const uncertains=Object.entries(records)
   .filter(([key,entry])=>key!==preserveKey&&entry?.state==='uncertain')
   .sort((a,b)=>mutationTimestamp(a[1])-mutationTimestamp(b[1]))
  for(const [key] of uncertains){
   if(total<=EMERGENCY_MAX_MUTATION_RECORDS)break
   delete records[key]
   total-=1
  }
 }
 return records
}
const canonical=(value:any):any=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
const same=(a:string[],b:string[])=>JSON.stringify(a.slice().sort())===JSON.stringify(b.slice().sort())
const match=(connection:Connection,profile:NativeBotProfile)=>connection.bot?.provider===profile.provider&&(connection.bot.nativeId===profile.nativeId||connection.bot.remoteId===profile.messagingId)
async function guard(provider:BotProvider,account:string){requireAppAdministrator();if((await nativeAccountKeyAsync(provider))!==account)throw Error('The native account changed. Refresh the directory before continuing.')}
function serial<T>(key:string,work:()=>Promise<T>):Promise<T>{const previous=queues.get(key)??Promise.resolve(),next=previous.catch(()=>{}).then(work);queues.set(key,next);void next.finally(()=>{if(queues.get(key)===next)queues.delete(key)}).catch(()=>{});return next}
async function directory(provider:BotProvider,fresh=false){
 const account=await nativeAccountKeyAsync(provider)
 if(fresh)await reads.get(provider+':'+account)?.catch(()=>{})
 return reads.run(provider+':'+account,async()=>{const value=await readNativeCatalog(provider,{fresh});await guard(provider,account);const snapshot={...value,account,checkedAt:Date.now()};return snapshot})
}
async function profile(provider:BotProvider,id:string,fresh=false){const account=await nativeAccountKeyAsync(provider),value=await readNativeProfile(provider,id,{fresh});await guard(provider,account);return {value,account}}
function editable(item:NativeBotProfile,action:NativeBotAction){if(!item.canManage||!item.actions.includes(action))throw Error('This native account does not support or permit '+action+' for this item')}
function version(item:NativeBotProfile,expected:unknown){if(expected!==item.version)throw Error('Native profile changed. Refresh its settings before saving; your draft is retained.')}
async function waitForProfile(provider:BotProvider,id:string,predicate:(item:NativeBotProfile)=>boolean){
 for(let attempt=0;attempt<8;attempt++){const item=await readNativeProfile(provider,id,{fresh:true});if(predicate(item))return item;await new Promise(resolve=>setTimeout(resolve,250))}
 throw Error('The native platform has not confirmed the requested change. Refresh its state before retrying.')
}
async function catalog(deps:Dependencies):Promise<BotCatalog>{
 const connections=deps.connections(),providers:BotCatalogProvider[]=[],items:NativeBotSummary[]=[]
 await Promise.all((['dots','grok'] as BotProvider[]).map(async provider=>{
  let snapshot:SavedCatalog|undefined,error:string|undefined
  try{snapshot=await directory(provider)}catch(cause){error=(cause as Error).message}
  requireAppAdministrator()
  providers.push({provider,available:!!snapshot,stale:false,complete:snapshot?.complete??false,checkedAt:snapshot?.checkedAt,error,bots:snapshot?.items.filter(item=>item.kind==='private').length,groups:provider==='grok'?snapshot?.items.filter(item=>item.kind==='group').length:undefined,canCreateBot:Boolean(snapshot?.complete),canCreateGroup:Boolean(snapshot?.complete&&provider==='grok')})
  for(const item of snapshot?.items??[]){const {description,threadId,...summary}=item,connection=connections.find(connection=>match(connection,item));items.push({...summary,descriptionPreview:description.slice(0,180),...(connection?{connectionId:connection.id,localName:connection.name,removed:connection.removed===true}:{})})}
 }))
 providers.sort((a,b)=>a.provider.localeCompare(b.provider));items.sort((a,b)=>a.provider.localeCompare(b.provider)||a.kind.localeCompare(b.kind)||a.name.localeCompare(b.name))
 return {providers,items,totals:{bots:items.filter(item=>item.kind==='private').length,groups:items.filter(item=>item.kind==='group').length,connected:items.filter(item=>item.connectionId&&!item.removed).length,complete:providers.every(provider=>provider.available&&provider.complete)}}
}
/** A confirmed native write does not become a failed write because a directory refresh is unavailable. */
async function refreshAfterMutation<T extends object>(provider:BotProvider,account:string,result:T):Promise<T&{directorySyncPending?:boolean}>{
 try{await directory(provider,true)}catch{await guard(provider,account);emitCoreEvent({channel:'bot:changed',payload:{provider,at:Date.now()}});return {...result,directorySyncPending:true}}
 await guard(provider,account);emitCoreEvent({channel:'bot:changed',payload:{provider,at:Date.now()}});return result
}
async function durable<T>(provider:BotProvider,requestId:string,parameters:unknown,work:()=>Promise<T>,target?:NativeIdentity):Promise<T>{
 const account=await nativeAccountKeyAsync(provider),principal=requestContext().principal,key=hash([principal,provider,requestId]),fingerprint=hash([account,parameters])
 return serial('request:'+key,async()=>{
  const mutationFile=resolveMutationFile()
  await guard(provider,account);const records=readJson<Record<string,Mutation>>(mutationFile,()=>({})),previous=records[key]
  if(previous){if(previous.fingerprint!==fingerprint)throw Error('Native request ID already used with different parameters');if(previous.state==='complete')return previous.result as T;if(previous.state!=='rejected')throw Object.assign(Error('The previous native request has an unknown outcome. Refresh the native directory before taking another action; it was not replayed.'),{code:'NATIVE_BOT_UNCERTAIN'})}
  const startedAt=Date.now(),createdAt=previous?.createdAt??startedAt
  records[key]={fingerprint,state:'dispatching',createdAt,updatedAt:startedAt,...(target?{target:{provider:target.provider,nativeId:target.nativeId,messagingId:target.messagingId}}:{})}
  pruneMutationRecords(records,startedAt,key);atomicJson(mutationFile,records,true)
  try{
   const result=await work();await guard(provider,account)
   const completedAt=Date.now(),latest=readJson<Record<string,Mutation>>(mutationFile,()=>({})),cur=latest[key]
   latest[key]={...cur,fingerprint,state:'complete',result,createdAt:cur?.createdAt??createdAt,updatedAt:completedAt}
   pruneMutationRecords(latest,completedAt,key);atomicJson(mutationFile,latest,true);return result
  }catch(error){
   const failedAt=Date.now(),latest=readJson<Record<string,Mutation>>(mutationFile,()=>({})),status=(error as any)?.status,cur=latest[key]
   const nextState:Mutation['state']=status>=400&&status<500&&status!==409?'rejected':'uncertain'
   latest[key]={...cur,fingerprint,state:nextState,createdAt:cur?.createdAt??createdAt,updatedAt:failedAt}
   pruneMutationRecords(latest,failedAt,key);atomicJson(mutationFile,latest,true)
   if(nextState==='uncertain'&&error instanceof Error)Object.assign(error,{code:'NATIVE_BOT_UNCERTAIN'});throw error
  }
 })
}
async function previousMutation(provider:BotProvider,requestId:string,parameters:Record<string,any>,deps:Dependencies){
 const account=await nativeAccountKeyAsync(provider),key=hash([requestContext().principal,provider,requestId])
 await queues.get('request:'+key)?.catch(()=>{})
 const mutationFile=resolveMutationFile()
 const records=readJson<Record<string,Mutation>>(mutationFile,()=>({})),previous=records[key]
 if(!previous)return
 await guard(provider,account);if(previous.fingerprint!==hash([account,parameters]))throw Error('Native request ID already used with different parameters')
 if(previous.state==='rejected')return
 if(previous.state==='complete')return {result:previous.result}
 let result:unknown
 // Grok assigns the requested UUID; Dot allocates an unrelated identity and must never be matched by name.
 if(provider==='grok'&&(parameters.command==='bot.native-create'||parameters.command==='bot.create'||parameters.command==='bot.group-create'||parameters.command==='bot.control'&&parameters.action==='duplicate')){
  try{
   const found=(await directory(provider,true)).items.find(item=>item.nativeId===requestId)
   if(found)result=(parameters.command==='bot.create'||parameters.command==='bot.group-create')?await deps.connect(found):found
  }catch{}
 }else if(parameters.command==='bot.native-delete'&&previous.target){
  let remaining:SavedCatalog|undefined
  try{remaining=await directory(provider,true)}catch{}
  if(remaining?.complete&&!remaining.items.some(item=>item.nativeId===parameters.nativeId)){
   await guard(provider,account);await deps.archive(previous.target);result={deleted:true,provider,nativeId:parameters.nativeId,historyRetained:true}
  }
 }
 await guard(provider,account)
 if(result!==undefined){
  const resolvedAt=Date.now(),latest=readJson<Record<string,Mutation>>(mutationFile,()=>({})),cur=latest[key]??previous
  latest[key]={...cur,state:'complete',result,createdAt:cur.createdAt??resolvedAt,updatedAt:resolvedAt}
  pruneMutationRecords(latest,resolvedAt,key);atomicJson(mutationFile,latest,true);return {result}
 }
 throw Object.assign(Error('The previous native request has an unknown outcome. Refresh the directory before continuing; it was not replayed.'),{code:'NATIVE_BOT_UNCERTAIN'})
}

export async function manageBotRequest(command:string,args:Record<string,any>,deps:Dependencies):Promise<any>{
 requireAppAdministrator()
 if(command==='bot.catalog')return catalog(deps)
 if(command==='bot.create'||command==='bot.group-create'){
  const connections=deps.connections()
  if(typeof args.name!=='string'||!args.name.trim()||args.name.length>80||typeof args.clientRequestId!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(args.clientRequestId)){
   throw Error('Provide a name and stable UUID clientRequestId')
  }
  const kind=command==='bot.group-create'?'group':'private'
  let members:string[]=[]
  if(command==='bot.group-create'){
   const rawMembers=Array.isArray(args.members)?args.members:[]
   if(!rawMembers.length||rawMembers.length>50)throw Error('Choose 1–50 Grok bots')
   const available=await directory('grok').catch(()=>null)
   members=rawMembers.map((id:string)=>{
    const local=connections.find(c=>!c.removed&&c.id===id)
    if(local){
     if(local.bot?.provider!=='grok'||local.bot.kind!=='private')throw Error('Choose native Grok bots')
     return local.bot.nativeId||local.bot.remoteId
    }
    const remoteMatch=available?.items.find(b=>b.kind==='private'&&(b.nativeId===id||b.messagingId===id))
    if(remoteMatch)return remoteMatch.nativeId
    throw Error('Choose native Grok bots')
   })
  }
  const params={command,name:args.name.trim(),description:args.description??'',members:kind==='group'?members:null}
  const previous=await previousMutation('grok',args.clientRequestId,params,deps)
  if(previous){
   const prevGroup=previous.result as ChatGroup
   const live=connections.find(c=>c.id===prevGroup?.id)
   if(live?.removed)throw Error('This bot was removed; use bot.restore to reconnect it')
   if(live)return live
  }
  const account=await nativeAccountKeyAsync('grok')
  const group=await durable('grok',args.clientRequestId,params,async()=>{
   let existing:NativeBotProfile|undefined
   try{existing=(await directory('grok',true)).items.find(b=>b.nativeId===args.clientRequestId||b.messagingId===args.clientRequestId)}catch{}
   if(existing&&(existing.name!==args.name.trim()||existing.kind!==kind)){
    throw Error('This remote creation identity belongs to another native conversation')
   }
   const created=existing??(await createNativeProfile('grok',{name:args.name.trim(),description:args.description??'',kind,members,requestId:args.clientRequestId}))
   return await deps.connect(created)
  })
  return refreshAfterMutation('grok',account,group)
 }
 const provider=args.provider as BotProvider
 if(command==='bot.native-create'){
  const previous=await previousMutation(provider,args.clientRequestId,{command,...args},deps);if(previous)return previous.result
  const kind=args.kind??'private',members=args.members??[]
  if(kind==='group'&&(provider!=='grok'||!members.length))throw Error('Native groups require at least one Grok bot')
  if(kind==='private'&&members.length)throw Error('Bot members are only supported for Grok groups')
  if(kind==='group'){
   let available=await directory(provider)
   if(!available.complete||members.some((id:string)=>!available.items.some(item=>item.nativeId===id&&item.kind==='private'))){
    available=await directory(provider,true)
   }
   if(!available.complete)throw Error('Refresh the complete native directory before choosing members')
   if(members.some((id:string)=>!available.items.some(item=>item.nativeId===id&&item.kind==='private')))throw Error('Choose actual native Grok bot IDs, not Aexus employee IDs')
  }
  const account=await nativeAccountKeyAsync(provider),created=await durable(provider,args.clientRequestId,{command,...args},()=>createNativeProfile(provider,{name:args.name.trim(),description:args.description??'',kind,members,requestId:args.clientRequestId,...(args.title?{title:String(args.title).trim()}:{}),...(args.grokShape?{grokShape:String(args.grokShape).trim()}:{}),...(args.grokColor?{grokColor:String(args.grokColor).trim()}:{})}));return refreshAfterMutation(provider,account,created)
 }
 const target=String(args.nativeId)
 if(command==='bot.control'||command==='bot.native-delete'){const previous=await previousMutation(provider,args.clientRequestId,{command,...args},deps);if(previous)return previous.result}
 if(command==='bot.profile')return (await profile(provider,target)).value
 return serial('profile:'+provider+':'+target,async()=>{
  if(command==='bot.control'||command==='bot.native-delete'){const previous=await previousMutation(provider,args.clientRequestId,{command,...args},deps);if(previous)return previous.result}
  const current=command==='bot.connect'?await profile(provider,target).catch(()=>profile(provider,target,true)):await profile(provider,target),item=current.value
  if(command==='bot.connect'){
   const connected=await connectNativeProfile(item);await guard(provider,current.account);const result=await deps.connect(connected);await guard(provider,current.account);return result
  }
  if(command==='bot.configure'){
   const patch=args.patch as NativeBotPatch;if(!Object.keys(patch).length)throw Error('Choose at least one native profile field')
   editable(item,Object.keys(patch).every(key=>key==='name')?'rename':'configure')
   if(patch.name!==undefined&&!patch.name.trim())throw Error('Choose a native name')
   const desired=Object.fromEntries(Object.entries(patch).map(([key,value])=>[key,key==='name'?(value as string).trim():value])),matches=(value:NativeBotProfile)=>Object.entries(desired).every(([key,field])=>(value as any)[key]===field)
   if(matches(item)){deps.updated(item);return refreshAfterMutation(provider,current.account,item)}
   version(item,args.expectedVersion);await guard(provider,current.account);await configureNative(item,desired);const saved=await waitForProfile(provider,target,matches);await guard(provider,current.account);deps.updated(saved);return refreshAfterMutation(provider,current.account,saved)
  }
  if(command==='bot.members'){
   editable(item,'members');const available=await directory(provider),candidates=available.items.filter(value=>value.kind==='private').map(value=>({nativeId:value.nativeId,name:value.name,grokShape:value.grokShape,grokColor:value.grokColor}))
   if(args.members===undefined)return {profile:item,candidates}
   if(!available.complete)throw Error('The native member directory is incomplete. Refresh it before saving.')
   const members=args.members as string[];if(members.some(id=>!candidates.some(value=>value.nativeId===id)))throw Error('Choose actual native Grok bot IDs, not Aexus employee IDs')
   if(same(item.members,members)){deps.updated(item);return refreshAfterMutation(provider,current.account,{profile:item,candidates})}
   version(item,args.expectedVersion);await guard(provider,current.account);await setNativeMembers(item,members);const saved=await waitForProfile(provider,target,value=>same(value.members,members));await guard(provider,current.account);deps.updated(saved);return refreshAfterMutation(provider,current.account,{profile:saved,candidates})
  }
  if(command==='bot.control'){
   const action=args.action as NativeBotAction;editable(item,action);version(item,args.expectedVersion)
   if(action==='new-conversation'&&args.confirmNativeId!==target)throw Error('Confirm the exact native ID before starting a fresh conversation')
   const result=await durable(provider,args.clientRequestId,{command,...args},async()=>{
    await guard(provider,current.account);const result=await controlNative(item,action,args.clientRequestId)
    const saved=result?.nativeId?await readNativeProfile(provider,result.nativeId):action==='pause'||action==='resume'?await waitForProfile(provider,target,value=>value.paused===(action==='pause')):action==='primary'?await waitForProfile(provider,target,value=>value.primary===true):await readNativeProfile(provider,target)
    await guard(provider,current.account);deps.updated(saved);return saved
   });return refreshAfterMutation(provider,current.account,result)
  }
  if(command==='bot.native-delete'){
   editable(item,'delete');version(item,args.expectedVersion);if(args.confirmNativeId!==target)throw Error('Confirm the exact native ID before deleting the native bot or group')
   return durable(provider,args.clientRequestId,{command,...args},async()=>{
    await guard(provider,current.account);await deleteNative(item);const remaining=await directory(provider,true);if(!remaining.complete||remaining.items.some(value=>value.nativeId===target))throw Error('Native deletion has not been confirmed. Refresh before retrying.')
    await guard(provider,current.account);await deps.archive(item);return {deleted:true,provider,nativeId:target,historyRetained:true}
   },item)
  }
  throw Error('Unknown native bot management command')
 })
}
