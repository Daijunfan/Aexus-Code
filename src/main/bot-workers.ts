import {quoteShape,validateQuote} from '../shared/message-quotes'
import {controlChanged} from './conversation-policy'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {APP_HOME} from '../shared/core-paths'
import type {ChatGroup,ChatMessage} from '../shared/chat-groups'
import type {BotFile,BotProvider} from '../shared/bot-workers'
import {DEFAULT_DOT_AVATAR} from '../shared/bot-workers'
import type {MessageAttachment} from '../shared/message-attachments'
import {attachmentPaths,attachmentInfo,fileMime} from '../shared/message-attachments'
import {imageDimensions} from './image-dimensions'
import {atomicJson,readJson} from './atomic-file'
import {readStore} from './store'
import {isAppAdministrator,requireAppAdministrator} from './application-authority'
import {requestContext,operatorContext,withCaller,callerEmployee} from './authorization'
import {catalog,catalogReadOnly,indexFile,messages,messagesReadOnly,saveChatMessages,flushGroupIfNotInFlight,cancelGroupPersist,restoreGroupFileFromDisk,reviveGroupCache,emitChatChange,advanceGroupRead} from './chat-group-store'
import {conversationFileEndpoint} from './conversation-workspaces'
import {workspaceFiles} from './files'
import {remoteFiles} from './tunnel'
import type {FileEndpoint} from './transfers'
import {SingleFlight} from './single-flight'
import {removeIndexedConversation} from './message-index-client'
import {emitCoreEvent} from './core-events'
import {botPage,isNativeBotTransportReady,remoteBots,remoteBotStatuses,remoteComposerOptions,remoteCreate,remoteMessages,remoteRead,remoteSend,remoteStop,remoteUpload,prepareRemote,syncBotChromeAuth,watchRemote,type RemoteBot,type RemoteMessage,type RemoteWatch} from './bot-bridge/client'
import type {BotStreamEvent} from './bot-bridge/transport'
import {manageBotRequest} from './bot-management'
import {getView,setView} from './presentation'
import type {NativeBotProfile} from '../shared/bot-management'
import type {ChatComposerChoice,ChatSkillRef} from '../shared/bot-skills'
import {packPromptWithSkills,unpackPackedSkillsPrompt} from '../shared/bot-skills'
import {ensureBotRuntime,ensureFreshBotWebViewAuth,getBotRuntime,readNativeClipboardImage} from './bot-bridge/bot-runtime'
import {BOT_BROWSER_HOMES,botBrowserUrl} from '../shared/bot-browser'
import {getNativeWebHost,validateNativeUrl} from './bot-bridge/native-host'
import {cachedComposerChoices,saveComposerChoices} from './bot-bridge/composer-cache'

const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const flights=new SingleFlight<any>(),watches=new Map<string,RemoteWatch>(),watchRetryTimers=new Map<string,ReturnType<typeof setTimeout>>(),watchRetryAttempts=new Map<string,number>(),syncing=new Set<string>()
const recentOutgoingByRequestId=new Map<string,string>()
function rememberOutgoingBotRequest(requestId:string,groupId:string){
 if(!requestId||!groupId)return
 recentOutgoingByRequestId.set(requestId,groupId)
 if(recentOutgoingByRequestId.size>500){
  const oldest=recentOutgoingByRequestId.keys().next().value
  if(oldest)recentOutgoingByRequestId.delete(oldest)
 }
}
const GROK_DIR_SYNC_INTERVAL_MS=12_000,GROK_STATUS_SYNC_INTERVAL_MS=4_000,BOT_STOP_GRACE_MS=8_000
let dirSyncTimer:ReturnType<typeof setTimeout>|null=null,statusSyncTimer:ReturnType<typeof setTimeout>|null=null,dotRepairTimer:ReturnType<typeof setTimeout>|null=null
const missingRemoteStrikes=new Map<string,number>()
const lastBotActivity=new Map<string,string|undefined>()
const recentlyStoppedBots=new Map<string,number>()
const streamListeners=new Set<(event:BotStreamEvent)=>void>()
let botStreamEmitter:(event:BotStreamEvent)=>void=(event)=>{emitCoreEvent({channel:'bot:stream',payload:event})}
export function setBotStreamEmitter(handler:(event:BotStreamEvent)=>void){botStreamEmitter=handler}
export function onBotStream(listener:(event:BotStreamEvent)=>void):()=>void{
 streamListeners.add(listener)
 return ()=>{streamListeners.delete(listener)}
}
export function emitBotStream(event:BotStreamEvent){
 try{botStreamEmitter(event)}catch{}
 for(const listener of streamListeners){
  try{listener(event)}catch{}
 }
}
export function followBot(botId:string,onEvent:(event:BotStreamEvent)=>void,signal?:AbortSignal):()=>void{
 requireBot(botId)
 void connect(botId).catch(()=>{})
 const unsub=onBotStream(event=>{
  if(event.botId===botId)onEvent(event)
 })
 const cleanup=()=>{
  unsub()
  if(signal&&onAbort)signal.removeEventListener('abort',onAbort)
 }
 let onAbort:(()=>void)|undefined
 if(signal){
  if(signal.aborted){cleanup();return cleanup}
  onAbort=()=>cleanup()
  signal.addEventListener('abort',onAbort,{once:true})
 }
 return cleanup
}
function clearWatchRetry(id:string){
 const timer=watchRetryTimers.get(id)
 if(timer){clearTimeout(timer);watchRetryTimers.delete(id)}
 watchRetryAttempts.delete(id)
}
const removedFile=path.join(APP_HOME,'bot-removed.json')
const removedBots=()=>readJson<Record<string,{group:ChatGroup;removedAt:number}>>(removedFile,()=>({}))
let stopped=true
export const botGroup=(id:unknown)=>typeof id==='string'?catalogReadOnly().groups.find(g=>g.id===id&&g.bot):undefined
export function requireBot(id:unknown){const g=botGroup(id);if(!g)throw Error('Unknown external Worker');if(!isAppAdministrator()&&!g.memberIds.includes(callerEmployee()!.id))throw Error('External Worker access required; ask the user or Secretary to grant it');return g}
export function botDirectTarget(command:string,args:Record<string,any>){return ['direct.send','direct.history','direct.send-status','direct.acknowledge'].includes(command)?botGroup(args.employee):undefined}
function mutate(id:string,fn:(g:ChatGroup)=>void,notify=true){const store=catalog(),g=store.groups.find(g=>g.id===id);if(!g?.bot)throw Error('External Worker no longer exists');fn(g);g.revision++;g.updatedAt=Date.now();atomicJson(indexFile,store,true,'background');if(notify)emitChatChange(id);return g}
function saveMessages(id:string,rows:ChatMessage[],changed:ChatMessage,incoming=false,updated=false){
 if(!botGroup(id))throw Error('External Worker no longer exists')
 saveChatMessages(id,rows,'coalesced')
 mutate(id,g=>{const latest=rows.at(-1)!;const resolvedLastAuthor=latest.author.kind==='operator'?'You':g.bot!.kind==='private'?g.name:latest.authorName;g.lastMessage={id:latest.id,sequence:latest.sequence,text:(latest.text||latest.attachments?.map(f=>f.name).join(', ')||'').slice(0,240),createdAt:latest.createdAt,author:latest.author,authorName:resolvedLastAuthor,...(latest.bot?.authorAgentId?{authorAgentId:latest.bot.authorAgentId}:{})};if(incoming)g.lastIncomingSequence=Math.max(g.lastIncomingSequence,changed.sequence)},!updated)
 emitChatChange(id,updated?changed.id:undefined,incoming?changed.id:undefined,updated?'metadata':undefined)
}
function sameStringArray(a?:string[],b?:string[]){
 if(!a&&!b)return true
 if(!a||!b||a.length!==b.length)return false
 return a.every((v,i)=>v===b[i])
}
function propagateBotRename(groupId:string,provider:BotProvider,nativeId:string|undefined,remoteId:string,previousName:string|undefined,nextName:string){
 const target=botGroup(groupId)
 if(target?.bot?.kind==='private'){
  const rows=messages(groupId)
  let msgUpdated=false
  for(const row of rows){
   if(row.author.kind==='agent'&&row.authorName!==nextName){row.authorName=nextName;msgUpdated=true}
  }
  if(msgUpdated){
   saveChatMessages(groupId,rows,'coalesced')
   emitChatChange(groupId,undefined,undefined,'metadata')
  }
  if(target.lastMessage?.author?.kind==='agent'&&target.lastMessage.authorName!==nextName){
   mutate(groupId,g=>{if(g.lastMessage?.author?.kind==='agent')g.lastMessage.authorName=nextName})
  }
  const memberIds=new Set([nativeId,remoteId].filter((v):v is string=>Boolean(v)))
  if(memberIds.size){
   for(const other of catalogReadOnly().groups){
    if(other.id===groupId||other.bot?.provider!==provider||other.bot.kind!=='group')continue
    const groupRows=messages(other.id)
    let otherMsgUpdated=false
    for(const row of groupRows){
     if(row.author.kind==='agent'&&row.bot?.authorAgentId&&memberIds.has(row.bot.authorAgentId)&&row.authorName!==nextName){
      row.authorName=nextName
      otherMsgUpdated=true
     }
    }
    if(otherMsgUpdated){
     saveChatMessages(other.id,groupRows,'coalesced')
     emitChatChange(other.id,undefined,undefined,'metadata')
    }
    const latestRow=groupRows.at(-1)
    const lastAgentId=other.lastMessage?.authorAgentId??latestRow?.bot?.authorAgentId
    const lastMatches=Boolean(other.lastMessage?.author?.kind==='agent'&&((lastAgentId&&memberIds.has(lastAgentId))||(previousName&&other.lastMessage.authorName===previousName)))
    if(lastMatches&&other.lastMessage!.authorName!==nextName){
     mutate(other.id,g=>{if(g.lastMessage?.author?.kind==='agent')g.lastMessage.authorName=nextName})
    }
   }
  }
 }
}
let quickDirRefreshTimer:NodeJS.Timeout|null=null
function scheduleQuickGrokDirectoryRefresh(){
 if(stopped||quickDirRefreshTimer||process.env.AEXUS_BOT_CHATS_FIXTURE==='1'||process.env.AEXUS_BOT_DISABLE_BOT_SYNC==='1')return
 quickDirRefreshTimer=setTimeout(()=>{
  quickDirRefreshTimer=null
  if(!stopped)void syncNativeGrokDirectoryAndWatches()
 },700)
 quickDirRefreshTimer.unref?.()
}
function importBot(remote:RemoteBot,options:{forceRemoteName?:boolean}={}){
 const current=catalog().groups.find(g=>g.bot?.provider===remote.provider&&(g.bot.remoteId===remote.id||Boolean(remote.nativeId&&g.bot.nativeId===remote.nativeId)||Boolean(remote.browserUrl&&g.bot.browserUrl===remote.browserUrl)))
 if(current){
  const curBot=current.bot!
  const previousName=current.name
  const nextName=options.forceRemoteName?remote.name:(curBot.displayName??remote.name)
  const nextNativeId=curBot.nativeId??remote.nativeId
  const nextBrowserUrl=remote.browserUrl??curBot.browserUrl
  const nextKind=remote.kind
  const nextParticipants=remote.participantIds!==undefined?remote.participantIds:curBot.participantIds
  const nextShape=remote.grokShape!==undefined?remote.grokShape:curBot.grokShape
  const nextColor=remote.grokColor!==undefined?remote.grokColor:curBot.grokColor
  const nextAvatarUrl=remote.avatarUrl!==undefined?remote.avatarUrl:curBot.avatarUrl
  const nextTitle=remote.title!==undefined?remote.title:curBot.title
  const nextDesc=remote.description!==undefined?remote.description:curBot.description
  const nextPrimary=remote.primary!==undefined?remote.primary:curBot.primary
  const nextTransport=remote.transport??curBot.transport
  const clearDisplayName=Boolean(options.forceRemoteName&&curBot.displayName!==undefined)
  const lastAuthorStale=Boolean(nextKind==='private'&&current.lastMessage?.author?.kind==='agent'&&current.lastMessage.authorName!==nextName)
  const changed=current.name!==nextName||clearDisplayName||lastAuthorStale||curBot.nativeId!==nextNativeId||curBot.browserUrl!==nextBrowserUrl||curBot.kind!==nextKind||!sameStringArray(curBot.participantIds,nextParticipants)||curBot.grokShape!==nextShape||curBot.grokColor!==nextColor||curBot.avatarUrl!==nextAvatarUrl||curBot.title!==nextTitle||curBot.description!==nextDesc||curBot.primary!==nextPrimary||curBot.transport!==nextTransport
  if(!changed)return current
  const updated=mutate(current.id,g=>{
   g.name=nextName
   const nextBot={...g.bot!,nativeId:nextNativeId,browserUrl:nextBrowserUrl,browserLinkConfirmed:remote.browserUrl&&remote.browserUrl!==g.bot!.browserUrl?undefined:g.bot!.browserLinkConfirmed,kind:nextKind,participantIds:nextParticipants,grokShape:nextShape,grokColor:nextColor,avatarUrl:nextAvatarUrl,title:nextTitle,description:nextDesc,primary:nextPrimary,transport:nextTransport}
   if(clearDisplayName)delete nextBot.displayName
   g.bot=nextBot
   if(nextKind==='private'&&g.lastMessage?.author?.kind==='agent')g.lastMessage.authorName=nextName
  })
  if(previousName!==nextName||lastAuthorStale){
   propagateBotRename(updated.id,remote.provider,nextNativeId,updated.bot!.remoteId,previousName,nextName)
  }
  return updated
 }
 const now=Date.now(),group:ChatGroup={id:'cg_'+randomUUID(),name:remote.name,ownerId:null,adminIds:[],memberIds:[],createdAt:now,updatedAt:now,revision:1,readSequence:0,lastIncomingSequence:0,bot:{provider:remote.provider,remoteId:remote.id,nativeId:remote.nativeId,browserUrl:remote.browserUrl,kind:remote.kind,role:'worker',participantIds:remote.participantIds,grokShape:remote.grokShape,grokColor:remote.grokColor,avatarUrl:remote.avatarUrl,title:remote.title,description:remote.description,primary:remote.primary,transport:remote.transport}}
 reviveGroupCache(group.id)
 const store=catalog();store.groups.push(group);atomicJson(indexFile,store,true);emitChatChange(group.id);return group
}
export function listBots(includeRemoved=false){if(includeRemoved)requireAppAdministrator();return [...catalog().groups.filter(g=>g.bot&&(isAppAdministrator()||g.memberIds.includes(callerEmployee()!.id))),...(includeRemoved?Object.values(removedBots()).map(r=>({...r.group,removed:true})):[])].map(g=>({...g,removed:'removed' in g&&g.removed===true?true:undefined,bot:{...g.bot!,localComputer:undefined},conversation:'group:'+g.id,directEmployeeId:g.bot!.kind==='private'?g.id:undefined,workerRole:'worker',automaticRoles:['secretary']}))}
function matchesNative(group:ChatGroup,profile:Pick<NativeBotProfile,'provider'|'nativeId'|'messagingId'>){return group.bot?.provider===profile.provider&&(group.bot.nativeId===profile.nativeId||group.bot.remoteId===profile.messagingId)}
const asRemote=(profile:NativeBotProfile,messagingId=profile.messagingId):RemoteBot=>({id:messagingId!,nativeId:profile.nativeId,name:profile.name,provider:profile.provider,kind:profile.kind,browserUrl:profile.browserUrl,participantIds:profile.members,grokShape:profile.grokShape,grokColor:profile.grokColor,avatarUrl:profile.avatarUrl,title:profile.title,description:profile.description,primary:profile.primary})
async function connectManagedBot(profile:NativeBotProfile){
 requireAppAdministrator()
 if(!profile.messagingId)throw Error('Native messaging room is unavailable')
 const removed=removedBots(),record=Object.values(removed).find(record=>matchesNative(record.group,profile))
 if(record&&!catalog().groups.some(group=>group.id===record.group.id)){
  const restored={...record.group,memberIds:[],ownerId:null,adminIds:[],mutes:{},bot:{...record.group.bot!,accessRevision:(record.group.bot!.accessRevision??1)+1}}
  const store=catalog();store.groups.push(restored);atomicJson(indexFile,store,true);delete removed[restored.id];atomicJson(removedFile,removed,true)
  restoreGroupFileFromDisk(restored.id)
 }
 const group=importBot(asRemote(profile));await syncMessages(group.id);await connect(group.id);requireAppAdministrator();return botGroup(group.id)!
}
export function botDirectRequest(command:string,args:Record<string,any>):any{
 const g=requireBot(args.employee)
 if(g.bot!.kind!=='private')throw Error('Use chat.* for native Grok groups')
 if(command==='direct.send')return sendBotMessage({...args,id:g.id})
 const all=messagesReadOnly(g.id),incoming=[...all].reverse().find(m=>m.author.kind==='agent'&&m.author.employeeId===g.id)
 if(command==='direct.send-status'){
  const principal=requestContext().principal,entry=all.find(m=>m.clientMessageId===args.clientMessageId&&JSON.stringify(m.author)===JSON.stringify(principal))
  if(!entry)throw Error('Unknown bot send receipt for this caller')
  return {status:entry.bot?.delivery,directMessageId:entry.id,clientMessageId:entry.clientMessageId,error:entry.bot?.error,executionFailure:entry.bot?.failure}
 }
 if(command==='direct.acknowledge'){
  requireAppAdministrator();const entry=all.find(m=>m.id===args.messageId);if(!entry)throw Error('Unknown private bot message')
  advanceGroupRead(g.id,entry.sequence);return {acknowledged:true,messageId:entry.id}
 }
 if(command==='direct.history'){
  const limit=args.limit??200;if(!Number.isInteger(limit)||limit<1||limit>500)throw Error('limit must be 1..500')
  let page=all.filter(m=>args.before===undefined||m.sequence<args.before)
  if(args.around){const i=page.findIndex(m=>m.id===args.around);if(i<0)throw Error('Unknown bot message');page=page.slice(Math.max(0,i-Math.floor(limit/2)),i+Math.ceil(limit/2))}else page=page.slice(-limit)
  const items=page.map(m=>{const sent=m.author.kind==='operator'||m.bot?.delivery!==undefined,media={images:m.attachments?.filter(a=>a.kind==='image').map(a=>a.path),files:m.attachments?.filter(a=>a.kind==='file')};return {role:sent?'user':'assistant',id:m.id,directSequence:m.sequence,createdAt:m.createdAt,author:m.author,...media,...(sent?{text:m.text}:{blocks:m.text?[{kind:'text',text:m.text}]:[]})}})
  return {items,revision:g.revision,readSequence:g.readSequence,latestIncoming:incoming?{messageId:incoming.id,sequence:incoming.sequence}:undefined,nextBefore:page.length&&all[0]?.sequence<page[0].sequence?page[0].sequence:null}
 }
 throw Error('Unknown external private command')
}
async function receive(id:string,message:RemoteMessage,bootstrap=false){
 const group=botGroup(id);if(!group||!message.text&&!message.files.length)return
 // Never allow a user echo whose requestId was dispatched to a DIFFERENT local bot group to contaminate this conversation.
 if(message.role==='user'&&message.requestId){
  const ownerGroupId=recentOutgoingByRequestId.get(message.requestId)
  if(ownerGroupId&&ownerGroupId!==id)return
 }
 const unpackedIncoming=message.role==='user'?unpackPackedSkillsPrompt(message.text):{skills:[],prompt:message.text,hadPackedSkills:false}
 const normalizedIncomingText=unpackedIncoming.hadPackedSkills?unpackedIncoming.prompt:message.text
 let all=messages(id),matched=all.find(m=>m.bot?.remoteId===message.id||message.role==='user'&&message.requestId&&m.bot?.requestId===message.requestId)
 const dot=group.bot!.provider==='dots',dotReply=dot&&message.role==='assistant'
 if(!matched&&message.role==='user'&&!message.files.length){
  const candidates=all.filter(row=>row.author.kind==='operator'&&(!row.bot?.remoteId||row.bot.remoteId===message.id||row.bot.remoteId===row.bot.requestId)&&!row.attachments?.length&&!row.replyTo&&!row.reply
   &&Math.abs(row.createdAt-message.createdAt)<120000&&(row.text.trim()===message.text.trim()||unpackedIncoming.hadPackedSkills&&row.text.trim()===normalizedIncomingText.trim()))
  if(candidates.length>=1)matched=candidates[candidates.length-1]
 }
 // A provider may briefly render just the caption while it hydrates media.
 if(dot && matched?.bot?.files){
  const cachedPhotos=matched.bot.files.filter(file=>file.id.startsWith('dot-image:') && file.bytes>0 && !message.files.some(incoming=>incoming.id===file.id))
  if(cachedPhotos.length)message.files=[...message.files,...cachedPhotos]
 }
 const repairImported=dot&&message.role==='user'&&matched?.clientMessageId==='remote:'+message.id&&matched.text!==message.text
 const hasBrokenAttachment=Boolean(matched?.attachments?.some(a=>a.kind==='file'&&a.bytes===0&&(a.name==='attachment'||a.mimeType==='application/octet-stream')))
 if(matched?.bot?.revision===message.revision&&!repairImported&&!hasBrokenAttachment&&!(dotReply&&matched.editedAt)&&(!message.turnId||matched.bot.turnId===message.turnId)||matched?.bot?.version&&message.version&&matched.bot.version>message.version)return
 // The provider's user echo updates an existing send receipt; it never impersonates a bot reply.
 if(matched&&message.role==='user'&&!(dot&&matched.clientMessageId==='remote:'+message.id&&message.files.length)){
  if(repairImported){matched.text=message.text;matched.editRevision=(matched.editRevision??0)+1}
  matched.bot={...matched.bot!,remoteId:message.id,revision:message.revision,version:message.version,turnId:message.turnId,delivery:'accepted',error:undefined,...(message.turnId&&group.bot!.issue?.turnId===message.turnId?{failure:group.bot!.issue}:{})};saveMessages(id,all,matched,false,repairImported)
  if(group.bot!.cursor!==message.cursor)mutate(id,g=>{g.bot!.cursor=message.cursor})
  return
 }
 const dimsByFileId=new Map<string,{width:number;height:number}>()
 for(const f of message.files){
  if(f.bytes===0||!f.mimeType||f.mimeType==='application/octet-stream'){
   try{
    const info=await remoteRead(group.bot!,f,0,65536)
    if(info.totalSize>0)f.bytes=info.totalSize
    if(info.mimeType&&info.mimeType!=='application/octet-stream'&&(!f.mimeType||f.mimeType==='application/octet-stream'))f.mimeType=info.mimeType
    if(f.name==='attachment'&&info.name&&info.name!=='attachment')f.name=info.name
    const dims=imageDimensions(info.data)
    if(dims)dimsByFileId.set(f.id,dims)
   }catch{}
  }
 }
 const files=message.files.map(f=>{
  const inferred=/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(f.name)?fileMime(f.name):undefined
  const mimeType=f.mimeType&&f.mimeType!=='application/octet-stream'?f.mimeType:(inferred??fileMime(f.name))
  return {...f,mimeType}
 })
 const attachments:MessageAttachment[]=files.map(f=>{
  const dims=f.mimeType.startsWith('image/')?dimsByFileId.get(f.id):undefined
  return {path:'@bot/'+message.id+'/'+hash(f.id).slice(0,24),name:f.name,bytes:f.bytes,mimeType:f.mimeType,kind:f.mimeType.startsWith('image/')?'image':'file',...(dims?{width:dims.width,height:dims.height}:{})}
 })
 all=messages(id);matched=all.find(m=>m.bot?.remoteId===message.id)
 if(matched?.bot?.revision===message.revision&&!hasBrokenAttachment&&!(dotReply&&matched.editedAt)||matched?.bot?.version&&message.version&&matched.bot.version>message.version)return
 if(message.role==='assistant'&&message.turnId)for(const row of all)if(row.bot?.turnId===message.turnId&&row.bot.failure)delete row.bot.failure
 const resolvedAuthorName=(()=>{
  if(message.role==='user')return 'You'
  if(group.bot!.kind==='private')return group.name
  if(message.authorAgentId){
   const member=catalogReadOnly().groups.find(g=>g.bot?.provider===group.bot!.provider&&(g.bot.nativeId===message.authorAgentId||g.bot.remoteId===message.authorAgentId))
   if(member?.name)return member.name
  }
  if(message.authorName?.trim())return message.authorName.trim()
  return group.name
 })()
 const enrichedIncomingSkills=unpackedIncoming.hadPackedSkills?(()=>{try{return getBotRuntime().skills.enrichRefs(unpackedIncoming.skills)}catch{return unpackedIncoming.skills}})():undefined
 const entry:ChatMessage=matched??{id:'gm_'+randomUUID(),sequence:(all.at(-1)?.sequence??0)+1,createdAt:message.createdAt,author:message.role==='user'?{kind:'operator'}:{kind:'agent',employeeId:id},authorName:resolvedAuthorName,text:normalizedIncomingText,...(enrichedIncomingSkills?.length?{skills:enrichedIncomingSkills}:{}),kind:'message',mentions:[],deliveries:[],clientMessageId:'remote:'+message.id,fingerprint:message.revision}
 entry.text=message.role==='user'&&matched?.skills?.length?matched.text:normalizedIncomingText;if(enrichedIncomingSkills?.length&&!entry.skills?.length)entry.skills=enrichedIncomingSkills;entry.authorName=resolvedAuthorName;entry.attachments=attachments;entry.bot={...matched?.bot,generating:message.generating,remoteId:message.id,revision:message.revision,version:message.version,files,requestId:message.requestId,turnId:message.turnId,...(message.authorAgentId?{authorAgentId:message.authorAgentId}:{}),...(message.role==='user'?{delivery:'accepted' as const}:{})}
 let isBackfill=false
 if(matched){entry.editRevision=(entry.editRevision??0)+1;if(dotReply)delete entry.editedAt}
 else {
  const last=all.at(-1)
  if(dot&&last&&typeof entry.createdAt==='number'&&typeof last.createdAt==='number'&&entry.createdAt<last.createdAt-60_000){
   // Older Dot backfill message: insert chronologically instead of appending below newer messages.
   isBackfill=true
   const insertAt=all.findIndex(row=>typeof row.createdAt==='number'&&row.createdAt>entry.createdAt)
   if(insertAt>=0)all.splice(insertAt,0,entry)
   else all.push(entry)
   for(let i=0;i<all.length;i++)all[i].sequence=i+1
  }else{
   all.push(entry)
  }
 }
 saveMessages(id,all,entry,message.role==='assistant'&&!bootstrap&&!matched&&!isBackfill,Boolean(matched||isBackfill))
 if(message.role==='assistant'&&!bootstrap&&!isBackfill){
  emitBotStream({botId:id,kind:'message',text:message.text,messageId:entry.id,...(message.authorAgentId?{activeAgentId:message.authorAgentId}:{}),...(resolvedAuthorName?{authorName:resolvedAuthorName}:{}),timestamp:Date.now()})
  if(!message.generating){
   emitBotStream({botId:id,kind:'done',messageId:entry.id,timestamp:Date.now()})
   if(group.bot!.provider==='grok')scheduleQuickGrokDirectoryRefresh()
  }
 }
 if(bootstrap)mutate(id,g=>{g.readSequence=Math.max(g.readSequence,entry.sequence);if(message.role==='assistant')g.lastIncomingSequence=Math.max(g.lastIncomingSequence,entry.sequence)})
 if(group.bot!.cursor!==message.cursor)mutate(id,g=>{g.bot!.cursor=message.cursor})
 if(message.role==='assistant'&&group.bot!.issue&&message.createdAt>=group.bot!.issue.at)mutate(id,g=>{delete g.bot!.issue})
}
async function syncMessages(id:string){
 if(syncing.has(id)||!botGroup(id)||messagesReadOnly(id).some(message=>message.bot?.delivery==='sending'))return
 syncing.add(id)
 try{
  const g=botGroup(id)!,existing=messages(id),known=new Set(existing.filter(m=>m.bot).map(m=>m.bot!.remoteId)),bootstrap=!g.bot!.initialized
  const repairIds=new Set(existing.filter(m=>m.bot?.remoteId&&m.attachments?.some(a=>a.kind==='file'&&a.bytes===0&&(a.name==='attachment'||a.mimeType==='application/octet-stream'))).map(m=>m.bot!.remoteId))
  const nativeReady=await isNativeBotTransportReady(g.bot!.provider,g.bot!)
  if(!g.bot!.browserUrl&&!nativeReady)return
  for(const m of await remoteMessages(g.bot!,known,false,repairIds.size?repairIds:undefined))await receive(id,m,bootstrap)
  if(!g.bot!.initialized||g.bot!.connection!=='connected'||g.bot!.error)mutate(id,g=>{g.bot!.initialized=true;g.bot!.connection='connected';delete g.bot!.error;delete g.bot!.issue})
 }catch(error){if(botGroup(id))mutate(id,g=>{g.bot!.connection='error';g.bot!.error=(error as Error).message});throw error}
 finally{syncing.delete(id)}
}
function scheduleWatchReconnect(id:string){
 if(stopped||watchRetryTimers.has(id)||!botGroup(id))return
 const attempt=watchRetryAttempts.get(id)??0
 const delay=Math.min(30000,2000*2**Math.min(attempt,4))
 watchRetryAttempts.set(id,attempt+1)
 const timer=setTimeout(()=>{
  watchRetryTimers.delete(id)
  if(!stopped&&botGroup(id))void connect(id).catch(()=>{})
 },delay)
 timer.unref?.()
 watchRetryTimers.set(id,timer)
}
async function connect(id:string){
 const g=botGroup(id)
 if(stopped||watches.has(id)||!g?.bot)return
 const nativeReady=await isNativeBotTransportReady(g.bot.provider,g.bot)
 if(!g.bot.browserUrl&&!nativeReady)return
 // Concurrent refresh/send calls await the same subscription becoming ready.
 return flights.run('watch:'+id,async()=>{
  if(stopped||watches.has(id)||!botGroup(id))return
  clearWatchRetry(id)
  try{
   const knownIds=new Set(messagesReadOnly(id).filter(m=>m.bot?.remoteId).map(m=>m.bot!.remoteId))
   const watch=watchRemote(
    botGroup(id)!.bot!,
    async m=>{
     // Never drop assistant replies while an outgoing user message is in flight (`delivery === 'sending'`).
     if(stopped)return
     if(m.role==='user'&&messagesReadOnly(id).some(message=>message.bot?.delivery==='sending'))return
     await withCaller(operatorContext(),()=>receive(id,m)).catch(e=>console.error('[Bot receive]',e.message))
    },
    ()=>{
     watches.get(id)?.close()
     watches.delete(id)
     // Never permanently kill a watch on transient errors: reconnect with backoff while bot is active.
     if(!stopped&&botGroup(id))scheduleWatchReconnect(id)
    },
    event=>{
     if(!stopped)emitBotStream({...event,botId:id})
    },
    knownIds,
   )
   if(stopped||!botGroup(id)){watch.close();watches.delete(id)}
   else{
    watches.set(id,watch);watchRetryAttempts.delete(id)
    if(watch.ready){
     await Promise.race([
      watch.ready.catch(()=>{}),
      new Promise<void>(resolve=>{const t=setTimeout(resolve,2500);t.unref?.()}),
     ])
    }
   }
  }catch{
   watches.delete(id)
   if(!stopped&&botGroup(id))scheduleWatchReconnect(id)
  }
 })
}
const skipNavigationLabel = (label?: string) =>
 /^(?:skip to (?:main )?content|跳[至到](?:主要)?(?:内容|正文))$/i.test(label?.trim() ?? '')

async function syncNativeGrokDirectoryAndWatches(){
 if(stopped||process.env.AEXUS_BOT_CHATS_FIXTURE==='1'||process.env.AEXUS_BOT_DISABLE_BOT_SYNC==='1')return
 try{
  const ready=await isNativeBotTransportReady('grok')
  if(!ready||stopped)return
  const remote=await remoteBots('grok',{fresh:true})
  if(stopped||!remote.length)return
  const removed=Object.values(removedBots())
  const remoteIds=new Set(remote.map(b=>b.nativeId||b.id))
  let dirChanged=false
  for(const bot of remote){
   const isRemoved=removed.some(r=>r.group.bot?.provider===bot.provider&&(r.group.bot.remoteId===bot.id||(bot.nativeId&&r.group.bot.nativeId===bot.nativeId)))
   if(isRemoved)continue
   const before=catalogReadOnly().groups.find(g=>g.bot?.provider===bot.provider&&(g.bot.remoteId===bot.id||(bot.nativeId&&g.bot.nativeId===bot.nativeId)))
   const prevRev=before?.revision??0
   const saved=importBot(bot)
   if(!before||saved.revision!==prevRev)dirChanged=true
   if(saved.bot?.nativeId)missingRemoteStrikes.delete(saved.bot.nativeId)
   // Keep real-time transcript watchers connected for all Grok bots AND Grok groups!
   if(!watches.has(saved.id)){
    void connect(saved.id).catch(()=>{})
   }
  }
  // Archive native Grok bots/groups that disappeared from two consecutive full remote directory polls.
  const localGrok=catalogReadOnly().groups.filter(g=>g.bot?.provider==='grok'&&g.bot.transport==='native'&&g.bot.nativeId&&!g.bot.remoteId.startsWith('browser_'))
  for(const g of localGrok){
   const nid=g.bot!.nativeId!
   if(remoteIds.has(nid)){
    missingRemoteStrikes.delete(nid)
    continue
   }
   const strikes=(missingRemoteStrikes.get(nid)??0)+1
   missingRemoteStrikes.set(nid,strikes)
   if(strikes>=2){
    missingRemoteStrikes.delete(nid)
    await withCaller(operatorContext(),()=>botRequest('bot.delete',{id:g.id})).catch(()=>{})
    dirChanged=true
   }
  }
  if(dirChanged){
   emitCoreEvent({channel:'bot:changed',payload:{provider:'grok',at:Date.now()}})
  }
 }catch{
  // Silent background real-time sync: never interrupt user work on transient network errors.
 }
}

async function pollNativeGrokStatuses(){
 if(stopped||process.env.AEXUS_BOT_CHATS_FIXTURE==='1'||process.env.AEXUS_BOT_DISABLE_BOT_SYNC==='1')return
 try{
  const grokGroups=catalogReadOnly().groups.filter(g=>g.bot?.provider==='grok'&&g.bot.transport!=='chrome_extension'&&(g.bot.nativeId||g.bot.remoteId))
  if(!grokGroups.length)return
  const ready=await isNativeBotTransportReady('grok')
  if(!ready||stopped)return
  const ids=[...new Set(grokGroups.map(g=>g.bot!.nativeId||g.bot!.remoteId).filter(id=>id&&!id.startsWith('browser_')))]
  if(!ids.length)return
  const statuses=await remoteBotStatuses('grok',ids)
  if(stopped||!statuses.length)return
  const byId=new Map(statuses.map(s=>[s.agentId,s]))
  for(const g of grokGroups){
   const key=g.bot!.nativeId||g.bot!.remoteId
   const st=byId.get(key)
   const stoppedAt=recentlyStoppedBots.get(g.id)
   const suppressAfterStop=Boolean(stoppedAt&&Date.now()-stoppedAt<BOT_STOP_GRACE_MS&&(!st?.updatedAtMs||st.updatedAtMs<=stoppedAt))
   const effectiveRunning=Boolean(st?.isRunning&&!suppressAfterStop)
   if(!st?.isRunning&&stoppedAt)recentlyStoppedBots.delete(g.id)
   const nextLive:NonNullable<ChatGroup['bot']>['liveState']=effectiveRunning?(st!.liveState??(st!.isComposingMessage?'streaming':'thinking')):'idle'
   const nextMember=effectiveRunning?st!.activeGroupMemberId:undefined
   const nextActivity=effectiveRunning?(st!.activity||undefined):undefined
   const prevActivity=lastBotActivity.get(g.id)
   const stateChanged=g.bot!.liveState!==nextLive||g.bot!.activeGroupMemberId!==nextMember||g.bot!.liveActivity!==nextActivity
   if(stateChanged||prevActivity!==nextActivity){
    if(nextActivity)lastBotActivity.set(g.id,nextActivity)
    else lastBotActivity.delete(g.id)
    if(stateChanged){
     mutate(g.id,saved=>{
      saved.bot!.liveState=nextLive
      if(nextMember)saved.bot!.activeGroupMemberId=nextMember
      else delete saved.bot!.activeGroupMemberId
      if(nextActivity)saved.bot!.liveActivity=nextActivity
      else delete saved.bot!.liveActivity
     })
    }
    if(nextLive==='thinking'||nextLive==='searching'||nextLive==='working'||nextLive==='streaming'){
     const activeMemberGroup=nextMember?catalogReadOnly().groups.find(m=>m.bot?.provider==='grok'&&(m.bot.nativeId===nextMember||m.bot.remoteId===nextMember)):undefined
     emitBotStream({botId:g.id,kind:'thinking',status:nextLive,...(nextMember?{activeAgentId:nextMember}:{}),...(activeMemberGroup?.name?{authorName:activeMemberGroup.name}:{}),...(nextActivity?{activity:nextActivity}:{}),timestamp:Date.now()})
    }else if(g.bot!.liveState&&g.bot!.liveState!=='idle'){
     emitBotStream({botId:g.id,kind:'done',timestamp:Date.now()})
    }
   }
  }
 }catch{
  // Silent live presence poll.
 }
}

function scheduleBackgroundBotSync(){
 if(stopped||process.env.AEXUS_BOT_CHATS_FIXTURE==='1'||process.env.AEXUS_BOT_DISABLE_BOT_SYNC==='1')return
 if(!dirSyncTimer){
  const runDir=async()=>{
   dirSyncTimer=null
   if(stopped)return
   await syncNativeGrokDirectoryAndWatches()
   if(!stopped){
    dirSyncTimer=setTimeout(()=>void runDir(),GROK_DIR_SYNC_INTERVAL_MS)
    dirSyncTimer.unref?.()
   }
  }
  dirSyncTimer=setTimeout(()=>void runDir(),1200)
  dirSyncTimer.unref?.()
 }
 if(!statusSyncTimer){
  const runStatus=async()=>{
   statusSyncTimer=null
   if(stopped)return
   await pollNativeGrokStatuses()
   if(!stopped){
    statusSyncTimer=setTimeout(()=>void runStatus(),GROK_STATUS_SYNC_INTERVAL_MS)
    statusSyncTimer.unref?.()
   }
  }
  statusSyncTimer=setTimeout(()=>void runStatus(),2400)
  statusSyncTimer.unref?.()
 }
 // One-time background self-heal for any Dot conversations that contain broken 0-byte placeholder attachments.
 if(!dotRepairTimer){
  dotRepairTimer=setTimeout(()=>{
   dotRepairTimer=null
   if(stopped)return
   for(const g of catalogReadOnly().groups){
    if(g.bot?.provider!=='dots')continue
    const hasBroken=messagesReadOnly(g.id).some(m=>m.attachments?.some(a=>a.kind==='file'&&a.bytes===0&&(a.name==='attachment'||a.mimeType==='application/octet-stream')))
    if(hasBroken)void syncMessages(g.id).catch(()=>{})
   }
  },2200)
  dotRepairTimer.unref?.()
 }
}

export function startBotWorkers(){
 stopped=false
 for(const group of catalog().groups){
  if(!group.bot)continue
  const dot=group.bot.provider==='dots'
  let name=group.name
  if(dot && !group.bot.displayName && skipNavigationLabel(name)){
   name='Dot'
   mutate(group.id,saved=>{
    saved.name=name
    if(saved.bot!.browserUrl)saved.bot!.browserUrl=botBrowserUrl('dots',saved.bot!.browserUrl!)
   })
  }
  if((group.bot.liveState&&group.bot.liveState!=='idle')||group.bot.liveActivity||group.bot.activeGroupMemberId){
   mutate(group.id,saved=>{saved.bot!.liveState='idle';delete saved.bot!.activeGroupMemberId;delete saved.bot!.liveActivity},false)
  }
  const all=messages(group.id)
  let changed=false
  for(const message of all){
   if(message.bot?.delivery==='sending'){
    message.bot.delivery='uncertain'
    message.bot.error='Core stopped before delivery confirmation; inspect the Chrome conversation before sending again'
    changed=true
   }
   if(message.bot?.generating){
    delete message.bot.generating
    changed=true
   }
   if(dot && message.author.kind==='agent' && message.author.employeeId===group.id &&
      skipNavigationLabel(message.authorName) && message.authorName!==name){
    message.authorName=name
    changed=true
   }
  }
  // Repair any Dot conversation whose historical backfill messages landed out of chronological order.
  if(dot && all.length>1){
   let outOfOrder=false
   for(let i=1;i<all.length;i++){
    if(typeof all[i].createdAt==='number'&&typeof all[i-1].createdAt==='number'&&all[i].createdAt<all[i-1].createdAt-60_000){
     outOfOrder=true
     break
    }
   }
   if(outOfOrder){
    const indexed=all.map((m,idx)=>({m,idx}))
    indexed.sort((a,b)=>(a.m.createdAt-b.m.createdAt)||(a.idx-b.idx))
    for(let i=0;i<indexed.length;i++){
     indexed[i].m.sequence=i+1
     all[i]=indexed[i].m
    }
    changed=true
    mutate(group.id,saved=>{
     saved.readSequence=Math.min(saved.readSequence,all.length)
     saved.lastIncomingSequence=all.length
    },false)
   }
  }
  if(changed && all.length)saveMessages(group.id,all,all.at(-1)!)
 }
 scheduleBackgroundBotSync()
}
export async function stopBotWorkers(){
 stopped=true
 if(dirSyncTimer){clearTimeout(dirSyncTimer);dirSyncTimer=null}
 if(quickDirRefreshTimer){clearTimeout(quickDirRefreshTimer);quickDirRefreshTimer=null}
 if(statusSyncTimer){clearTimeout(statusSyncTimer);statusSyncTimer=null}
 if(dotRepairTimer){clearTimeout(dotRepairTimer);dotRepairTimer=null}
 missingRemoteStrikes.clear()
 lastBotActivity.clear()
 recentlyStoppedBots.clear()
 for(const timer of watchRetryTimers.values())clearTimeout(timer);watchRetryTimers.clear();watchRetryAttempts.clear()
 for(const watch of watches.values())watch.close();watches.clear()
}
export async function botRequest(command:string,args:Record<string,any>):Promise<any>{
 if(command==='bot.list')return listBots(args.includeRemoved===true)
 if(command==='bot.skill-list'){
  const rt=await ensureBotRuntime()
  return {skills:rt.skills.list({query:typeof args.query==='string'?args.query:undefined,category:typeof args.category==='string'?args.category:undefined})}
 }
 if(command==='bot.skill-get'){
  const rt=await ensureBotRuntime()
  return rt.skills.get(String(args.id))
 }
 requireAppAdministrator()
 if(command==='bot.stop'){
  const group=requireBot(args.id)
  const stopNow=Date.now()
  recentlyStoppedBots.set(group.id,stopNow)
  const res=await remoteStop(group.bot!)
  if((group.bot!.liveState&&group.bot!.liveState!=='idle')||group.bot!.liveActivity||group.bot!.activeGroupMemberId){
   mutate(group.id,saved=>{saved.bot!.liveState='idle';delete saved.bot!.activeGroupMemberId;delete saved.bot!.liveActivity})
  }
  const all=messages(group.id)
  let msgsChanged=false
  for(const m of all){
   if(m.bot?.generating){delete m.bot.generating;msgsChanged=true}
  }
  const trailing=[...all].reverse().find(m=>(m.author.kind==='operator'||(m.author.kind==='agent'&&m.author.employeeId!==group.id))&&(m.bot?.delivery==='accepted'||m.bot?.delivery==='sending'))
  if(trailing?.bot&&!trailing.bot.stoppedAt){
   trailing.bot={...trailing.bot,stoppedAt:stopNow}
   msgsChanged=true
  }
  if(msgsChanged&&all.length)saveMessages(group.id,all,all.at(-1)!)
  lastBotActivity.delete(group.id)
  emitBotStream({botId:group.id,kind:'done',timestamp:stopNow})
  return {id:group.id,stopped:res.stopped}
 }
 if(command==='bot.follow'){
  const group=requireBot(args.id)
  void connect(group.id).catch(()=>{})
  if(group.bot!.provider==='dots'&&messagesReadOnly(group.id).some(m=>m.attachments?.some(a=>a.kind==='file'&&a.bytes===0&&(a.name==='attachment'||a.mimeType==='application/octet-stream')))){
   void syncMessages(group.id).catch(()=>{})
  }
  const all=messagesReadOnly(group.id)
  const latest=all.at(-1)
  return {botId:group.id,provider:group.bot!.provider,connected:watches.has(group.id)||group.bot!.connection==='connected',latestMessageId:latest?.id??null,count:all.length}
 }
 if(command==='bot.refresh'){
  const group=requireBot(args.id)
  const nativeReady=await isNativeBotTransportReady(group.bot!.provider,group.bot!)
  if(!group.bot!.browserUrl&&!nativeReady)throw Error('Link the official conversation in Chrome first.')
  if(args.background===true){
   if(!flights.has('refresh:'+group.id)){
    void flights.run('refresh:'+group.id,async()=>{await syncMessages(group.id);await connect(group.id)}).catch(()=>{})
   }
   return botGroup(group.id)
  }
  await flights.run('refresh:'+group.id,async()=>{await syncMessages(group.id);await connect(group.id)})
  return botGroup(group.id)
 }
 if(command==='bot.composer-options'){
  const {id,bot}=requireBot(args.id)
  const nativeReady=await isNativeBotTransportReady(bot!.provider,bot!)
  if(!bot?.browserUrl&&!nativeReady)throw Error('Link the official conversation in Chrome first.')
  const scope=JSON.stringify(['bot',id,bot!.provider,bot!.browserUrl??bot!.remoteId])
  const query=args.query??''
  if(args.refresh!==true){
   const cached=cachedComposerChoices(scope,args.trigger,query)
   if(cached.length>0||!nativeReady)return cached
  }
  const items=await remoteComposerOptions(bot!,args.trigger,query,args.refresh===true)
  return saveComposerChoices(scope,args.trigger,query,items)
 }
 if(command==='bot.browser-link'){
  if(args.id!==undefined){
   const group=requireBot(args.id),bot=group.bot!
   if(args.provider!==undefined||args.name!==undefined||args.kind!==undefined)throw Error('Choose an existing conversation or create a new link.')
   if(args.expectedRevision!==(bot.profileRevision??1))throw Error('Conversation settings changed. Open them again before saving.')
   const url=botBrowserUrl(bot.provider,args.url)
   if(catalogReadOnly().groups.some(other=>other.id!==group.id&&other.bot?.browserUrl===url))throw Error('This Chrome link belongs to another saved conversation.')
   await botPage(bot.provider,url,'surface',{confirmedLink:true})
   requireAppAdministrator()
   clearWatchRetry(group.id);watches.get(group.id)?.close();watches.delete(group.id)
   return mutate(group.id,saved=>{if(args.expectedRevision!==(saved.bot!.profileRevision??1))throw Error('Conversation settings changed. Open them again before saving.');saved.bot!.browserUrl=url;saved.bot!.browserLinkConfirmed=true;delete saved.bot!.issue;delete saved.bot!.error;saved.bot!.profileRevision=(saved.bot!.profileRevision??1)+1})
  }
  const provider=args.provider as BotProvider,kind=args.kind??'private',name=String(args.name??'').trim()
  if((provider!=='dots'&&provider!=='grok')||!name||kind==='group'&&provider!=='grok'||args.expectedRevision!==undefined)throw Error('Choose a provider, conversation type and name.')
  const url=botBrowserUrl(provider,args.url)
  await botPage(provider,url,'surface',{confirmedLink:true})
  requireAppAdministrator()
  const existing=listBots(true).find(group=>group.bot.browserUrl===url)
  if(existing)return existing.removed?await botRequest('bot.restore',{id:existing.id}):existing
  const now=Date.now(),group:ChatGroup={id:'cg_'+randomUUID(),name,ownerId:null,adminIds:[],memberIds:[],createdAt:now,updatedAt:now,revision:1,readSequence:0,lastIncomingSequence:0,bot:{provider,remoteId:'browser_'+randomUUID(),kind,role:'worker',browserUrl:url,browserLinkConfirmed:true}}
  reviveGroupCache(group.id)
  const store=catalog()
  store.groups.push(group)
  atomicJson(indexFile,store,true)
  emitChatChange(group.id)
  return group
 }
 if(command==='bot.browser-inspect'){
  const provider=args.provider as BotProvider
  return botPage(provider,args.url??BOT_BROWSER_HOMES[provider],'inspect',{match:args.match})
 }
 if(command==='bot.browser-reload'){
  const {extBridge}=await ensureBotRuntime()
  if(!extBridge.connected)throw Error('Connect the Aexus Chrome extension first.')
  return extBridge.reloadExtension()
 }
 if(command==='bot.browser-open'){
  if(args.id!==undefined&&args.provider!==undefined)throw Error('Choose a saved conversation or a provider.')
  const group=args.id===undefined?undefined:requireBot(args.id)
  const provider:BotProvider=group?.bot!.provider??args.provider
  if(provider!=='dots'&&provider!=='grok')throw Error('Choose Dot or Grok.')
  const url=botBrowserUrl(provider,group?.bot!.browserUrl??BOT_BROWSER_HOMES[provider])
  const {extBridge}=await ensureBotRuntime()
  if(!extBridge.connected){
   const nativeHost=getNativeWebHost()
   if(nativeHost?.isAvailable()){
    const nativeProvider=provider==='grok'?'grokbot':'dots'
    const res=await nativeHost.openAuthWindow(nativeProvider,url)
    return {opened:Boolean(res.opened),url:res.url||url,transport:'native_webview'}
   }
   throw Object.assign(Error('Connect the Aexus Chrome extension to open this webpage.'),{code:'BOT_CHROME_REQUIRED',status:503})
  }
  try {
   await extBridge.openBotPage(provider,url)
  } catch(cause) {
   if((cause as Error).message.includes('Unknown RPC method')) {
    throw Object.assign(Error('Reload Aexus Bot Chats Relay in chrome://extensions, then open the webpage again.'),{code:'BOT_CHROME_UPGRADE_REQUIRED',status:503})
   }
   throw cause
  }
  return {opened:true,url}
 }
 if(['bot.catalog','bot.profile','bot.connect','bot.configure','bot.members','bot.native-create','bot.control','bot.native-delete'].includes(command))return manageBotRequest(command,args,{
  connections:()=>listBots(true),
  updated:profile=>{const g=catalog().groups.find(g=>matchesNative(g,profile));if(g)importBot(asRemote(profile,g.bot!.remoteId),{forceRemoteName:command==='bot.configure'})},
  archive:async profile=>{for(const g of catalog().groups.filter(g=>matchesNative(g,profile)))await botRequest('bot.delete',{id:g.id})},
  connect:connectManagedBot
 })
 if(command==='bot.update'){
  const g=requireBot(args.id)
  if(args.expectedRevision!==(g.bot!.profileRevision??1))throw Error('Bot profile changed; reload before saving')
  if(typeof args.name!=='string'||!args.name.trim()||args.name.trim().length>80)throw Error('Choose a bot name up to 80 characters')
  const previousName=g.name,nextName=args.name.trim()
  const updated=mutate(g.id,saved=>{saved.name=nextName;saved.bot!.displayName=nextName;saved.bot!.profileRevision=(saved.bot!.profileRevision??1)+1;if(saved.bot!.kind==='private'&&saved.lastMessage?.author?.kind==='agent')saved.lastMessage.authorName=nextName})
  if(previousName!==nextName)propagateBotRename(updated.id,updated.bot!.provider,updated.bot!.nativeId,updated.bot!.remoteId,previousName,nextName)
  return updated
 }
 if(command==='bot.delete'){
  const removed=removedBots();if(removed[args.id]){cancelGroupPersist(String(args.id));const cur=getView();if(cur.chatId===args.id)setView({kind:'messages',shared:cur.shared});return {removed:true,id:args.id}}
  const g=requireBot(args.id),store=catalog();removed[g.id]={group:g,removedAt:Date.now()};atomicJson(removedFile,removed,true)
  clearWatchRetry(g.id);watches.get(g.id)?.close();watches.delete(g.id);flushGroupIfNotInFlight(g.id);cancelGroupPersist(g.id);store.groups=store.groups.filter(item=>item.id!==g.id);atomicJson(indexFile,store,true);removeIndexedConversation('group:'+g.id);emitChatChange(g.id);controlChanged('group:'+g.id)
  const cur=getView();if(cur.chatId===g.id)setView({kind:'messages',shared:cur.shared})
  return {removed:true,id:g.id}
 }
 if(command==='bot.restore'){
  if(botGroup(args.id))return botGroup(args.id)
  const removed=removedBots(),record=removed[args.id];if(!record?.group.bot)throw Error('Unknown removed bot')
  const group={...record.group,memberIds:[],ownerId:null,adminIds:[],mutes:{},bot:{...record.group.bot,accessRevision:(record.group.bot.accessRevision??1)+1}}
  const store=catalog();store.groups.push(group);atomicJson(indexFile,store,true);delete removed[args.id];atomicJson(removedFile,removed,true)
  restoreGroupFileFromDisk(group.id)
  emitChatChange(group.id);controlChanged('group:'+group.id);return botGroup(group.id)
 }
 if(command==='bot.sync'){
  const providers=await Promise.all((['dots','grok'] as BotProvider[]).map(async provider=>{
   try{const remote=await remoteBots(provider,{fresh:true}),removed=Object.values(removedBots()),bots=remote.filter(b=>!removed.some(r=>r.group.bot?.provider===b.provider&&(r.group.bot.remoteId===b.id||(b.nativeId&&r.group.bot.nativeId===b.nativeId))));for(const bot of bots){const saved=importBot(bot);if(provider==='grok'&&!watches.has(saved.id))void connect(saved.id).catch(()=>{})}return {provider,connected:true,count:bots.length}}
   catch(error){return {provider,connected:false,error:(error as Error).message}}
  }))
  emitCoreEvent({channel:'bot:changed',payload:{at:Date.now()}})
  return {providers,conversations:listBots()}
 }
 if(command==='bot.access'){
  let g=requireBot(args.id)
  if(args.employeeIds!==undefined){
   if(args.expectedRevision!==(g.bot!.accessRevision??1))throw Error('Bot access changed; reload before saving')
   if(!Array.isArray(args.employeeIds)||args.employeeIds.length>200||args.employeeIds.some((id:unknown)=>!readStore().sessions.some(c=>c.id===id&&!c.deleting)))throw Error('Choose existing employees')
   g=mutate(g.id,g=>{g.memberIds=[...new Set<string>(args.employeeIds)].filter(id=>readStore().sessions.find(c=>c.id===id)?.managementRole!=='secretary');g.bot!.accessRevision=(g.bot!.accessRevision??1)+1;g.adminIds=[];g.ownerId=null});controlChanged('group:'+g.id)
  }
  return {id:g.id,employeeIds:g.memberIds,revision:g.bot!.accessRevision??1,automaticRoles:['secretary'],employees:readStore().sessions.filter(c=>!c.deleting).map(c=>({id:c.id,title:c.title,role:c.managementRole??'employee',team:c.group}))}
 }
 if(command==='bot.appearance'){
  const g=requireBot(args.id)
  if(args.avatar!==undefined&&args.avatar!==DEFAULT_DOT_AVATAR)throw Error('Dot uses its fixed native OpenAI Codey animation; custom character overrides are unsupported.')
  if(args.avatar!==undefined&&g.bot!.provider!=='dots')throw Error('Grok uses its native appearance')
  if(args.expectedRevision!==undefined&&args.expectedRevision!==(g.bot!.appearanceRevision??1))throw Error('Bot appearance changed; reload before saving')
  return {id:g.id,avatar:g.bot!.provider==='dots'?DEFAULT_DOT_AVATAR:undefined,revision:g.bot!.appearanceRevision??1,editable:false,native:true,renderer:g.bot!.provider==='dots'?'openai-codey':'grok-native'}
 }
 if(command==='bot.create'||command==='bot.group-create'){
  if(typeof args.name!=='string'||!args.name.trim()||args.name.length>80||typeof args.clientRequestId!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(args.clientRequestId))throw Error('Provide a name and stable UUID clientRequestId')
  let members:string[]|undefined
  if(command==='bot.group-create'){
   const rawMembers=Array.isArray(args.members)?args.members:[]
   if(!rawMembers.length||rawMembers.length>50)throw Error('Choose 1–50 Grok bots')
   const nativeList=await remoteBots('grok').catch(()=>[])
   members=rawMembers.map((id:string)=>{
    const local=botGroup(id)
    if(local){
     if(local.bot!.provider!=='grok'||local.bot!.kind!=='private')throw Error('Choose native Grok bots')
     return local.bot!.nativeId||local.bot!.remoteId
    }
    const remoteMatch=nativeList.find(b=>b.kind==='private'&&(b.nativeId===id||b.id===id))
    if(remoteMatch)return remoteMatch.nativeId||remoteMatch.id
    throw Error('Choose native Grok bots')
   })
  }
  const file=path.join(APP_HOME,'bot-requests.json'),requests=readJson<Record<string,{fingerprint:string;id?:string}>>(file,()=>({})),key=args.clientRequestId,fingerprint=hash([command,args.name,args.description??'',members??null]),previous=requests[key]
  if(previous&&previous.fingerprint!==fingerprint)throw Error('Creation request ID already used with different arguments')
  if(previous?.id&&botGroup(previous.id))return botGroup(previous.id)
  if(previous?.id&&removedBots()[previous.id])throw Error('This bot was removed; use bot.restore to reconnect it')
  requests[key]={fingerprint};atomicJson(file,requests,true)
  return flights.run('create:'+key,async()=>{
   const existing=(await remoteBots('grok',{fresh:true})).find(b=>b.id===key||b.nativeId===key)
   if(existing&&(existing.name!==args.name.trim()||existing.kind!==(members?'group':'private')))throw Error('This remote creation identity belongs to another native conversation')
   const remote=existing??await remoteCreate(args.name.trim(),args.description??'',key,members),g=importBot(remote)
   const latest=readJson<typeof requests>(file,()=>({}));latest[key]={fingerprint,id:g.id};atomicJson(file,latest,true)
   emitCoreEvent({channel:'bot:changed',payload:{provider:'grok',at:Date.now()}})
   await syncMessages(g.id);await connect(g.id);return botGroup(g.id)
  })
 }
 if(command==='bot.webview-status'){
  const host=getNativeWebHost()
  return {nativeWebViewAvailable:Boolean(host?.isAvailable()),activeWebView:host?.getActiveViewState()??null}
 }
 if(command==='bot.webview-attach'){
  const host=getNativeWebHost()
  if(!host?.isAvailable())throw Object.assign(Error('In-app web view requires the desktop app.'),{code:'NATIVE_WEBVIEW_UNAVAILABLE',status:503})
  const bot=requireBot(String(args.id))
  const providerId=(args.providerId as string|undefined)??(bot.bot?.provider==='grok'?'grokbot':'dots')
  const rawUrl=(args.url as string|undefined)??bot.bot?.browserUrl
  const allowLoopback=process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW==='1'||process.env.AEXUS_BOT_HIDDEN==='1'
  let safeUrl:string|undefined
  if(rawUrl){
   const checked=validateNativeUrl(String(rawUrl),providerId,{allowLoopback})
   if(!checked.ok||!checked.normalized)throw Object.assign(Error(checked.reason||'Invalid provider URL.'),{code:'INVALID_NATIVE_URL',status:400})
   safeUrl=checked.normalized
  }
  await ensureFreshBotWebViewAuth(providerId).catch(()=>{})
  const state=await host.attachView({key:'bot:'+String(args.id),target:'bot',id:String(args.id),providerId,url:safeUrl,bounds:args.bounds})
  emitCoreEvent({channel:'bot:changed',payload:{kind:'webview',activeWebView:state}})
  return state
 }
 if(command==='bot.webview-bounds'){
  const host=getNativeWebHost()
  if(!host?.isAvailable())return null
  return await host.setBounds({x:args.x,y:args.y,width:args.width,height:args.height})
 }
 if(command==='bot.webview-detach'){
  const host=getNativeWebHost()
  if(!host?.isAvailable())return {detached:false}
  const result=await host.detachView(args.key)
  emitCoreEvent({channel:'bot:changed',payload:{kind:'webview',activeWebView:host.getActiveViewState()}})
  return result
 }
 if(command==='bot.webview-navigate'){
  const host=getNativeWebHost()
  if(!host?.isAvailable())throw Object.assign(Error('In-app web view is unavailable.'),{code:'NATIVE_WEBVIEW_UNAVAILABLE',status:503})
  const active=host.getActiveViewState()
  const key=args.key??active?.key
  if(!key)throw Error('No active web view to navigate; pass --key or attach a view first.')
  const providerId=active&&active.key===key?active.providerId:undefined
  const allowLoopback=process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW==='1'||process.env.AEXUS_BOT_HIDDEN==='1'
  const checked=validateNativeUrl(String(args.url),providerId,{allowLoopback})
  if(!checked.ok||!checked.normalized)throw Object.assign(Error(checked.reason||'Invalid provider URL.'),{code:'INVALID_NATIVE_URL',status:400})
  return await host.navigateView(String(key),checked.normalized)
 }
 if(command==='bot.auth-status'){
  const host=getNativeWebHost()
  const now=new Date().toISOString()
  const requested=args.providerId as string|undefined
  const list=requested?[requested]:['dots','grokbot']
  const providers:Record<string,unknown>={}
  for(const pid of list){
   providers[pid]=host?.isAvailable()?await host.getAuthStatus(pid):{providerId:pid,authenticated:false,state:'unavailable',checkedAt:now,detail:'In-app browser is unavailable in headless mode.'}
  }
  return {available:Boolean(host?.isAvailable()),providers}
 }
 if(command==='bot.auth-open'){
  const host=getNativeWebHost()
  if(!host?.isAvailable())throw Object.assign(Error('In-app sign-in requires the desktop app.'),{code:'NATIVE_WEBVIEW_UNAVAILABLE',status:503})
  const providerId=String(args.providerId)
  const allowLoopback=process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW==='1'||process.env.AEXUS_BOT_HIDDEN==='1'
  let safeUrl:string|undefined
  if(args.url){
   const checked=validateNativeUrl(String(args.url),providerId,{allowLoopback})
   if(!checked.ok||!checked.normalized)throw Object.assign(Error(checked.reason||'Invalid provider URL.'),{code:'INVALID_NATIVE_URL',status:400})
   safeUrl=checked.normalized
  }
  return await host.openAuthWindow(providerId,safeUrl)
 }
 if(command==='bot.sync-chrome-auth'){
  const requested=args.providerId as string|undefined
  const platforms:Array<'dots'|'grok'>=requested==='grok'||requested==='grokbot'?['grok']:requested==='dots'||requested==='chatgpt'?['dots']:['dots','grok']
  const results=await Promise.all(platforms.map(p=>syncBotChromeAuth(p,{force:true})))
  const host=getNativeWebHost()
  const nativeAuth:Record<string,unknown>={}
  if(host?.isAvailable()){
   for(const pid of ['dots','grokbot'] as const)nativeAuth[pid]=await host.getAuthStatus(pid).catch(()=>null)
  }
  emitCoreEvent({channel:'bot:changed',payload:{kind:'auth',providerId:requested,at:Date.now()}})
  return {ok:true as const,results,nativeAuth}
 }
 if(command==='bot.clipboard-image'){
  const image=await readNativeClipboardImage()
  return {ok:true as const,image}
 }
 if(command==='bot.skill-save'){
  const rt=await ensureBotRuntime()
  const saved=rt.skills.save({id:args.id?String(args.id):undefined,slug:String(args.slug),name:String(args.name),description:typeof args.description==='string'?args.description:undefined,instructions:String(args.instructions),icon:args.icon,accent:args.accent,category:typeof args.category==='string'?args.category:undefined,pinned:typeof args.pinned==='boolean'?args.pinned:undefined,expectedRevision:args.expectedRevision})
  emitCoreEvent({channel:'bot:changed',payload:{kind:'skills',skillId:saved.id,at:Date.now()}})
  return saved
 }
 if(command==='bot.skill-delete'){
  const rt=await ensureBotRuntime()
  const deleted=rt.skills.delete(String(args.id))
  emitCoreEvent({channel:'bot:changed',payload:{kind:'skills',skillId:deleted.id,at:Date.now()}})
  return deleted
 }
 throw Error('Unknown bot command')
}
function sourceFor(group:ChatGroup,value:string):FileEndpoint{
 if(value.startsWith('@workspace/'))return conversationFileEndpoint('group:'+group.id,value)
 if(!isAppAdministrator())throw Error('Upload own files with conversation.upload, then send their @workspace path')
 const root=path.join(APP_HOME,'chats','media',group.id)
 return {root,path:value}
}
async function endpointRead(source:FileEndpoint,operation:string,args:Record<string,unknown>){await source.validate?.(operation,args);return source.read?source.read(operation,args):source.remote?remoteFiles('bot-upload',source.remote,operation,args):workspaceFiles(source.root,operation,args)}
export async function sendBotMessage(args:Record<string,any>,internalOpts?:{assertAccess?:()=>void}):Promise<any>{
 const id=String(args.id??args.employee)
 const checkBot=()=>{const g=botGroup(id);if(!g)throw Error('Unknown external Worker');if(internalOpts?.assertAccess)internalOpts.assertAccess();else requireBot(id);return g}
 const g=checkBot(),principal=requestContext().principal,text=args.text??'',images=attachmentPaths(args.images),files=attachmentPaths(args.files),key=args.clientMessageId??requestContext().requestId
 const selections:ChatComposerChoice[]|undefined=args.composerSelections?.length?args.composerSelections:undefined
 if(selections)requireAppAdministrator()
 const attachedSkills:ChatSkillRef[]|undefined=Array.isArray(args.skills)&&args.skills.length
  ?args.skills
  :Array.isArray(args.skillIds)&&args.skillIds.length
   ?getBotRuntime().skills.resolveRefs(args.skillIds)
   :undefined
 if(typeof text!=='string'||text.length>64000||!text.trim()&&!images.length&&!files.length||images.length+files.length>16)throw Error('Provide text, images or files (at most 16)')
 if(typeof key!=='string'||!key.trim()||key.length>160)throw Error('Provide a stable clientMessageId')
 if(args.mode&&args.mode!=='enqueue'&&args.mode!=='send')throw Error('Native bot delivery supports send or enqueue, not steer')
 const quote=args.replyQuote===undefined?undefined:quoteShape(args.replyQuote),original=args.replyTo&&!args.crossReply?messages(id).find(m=>m.id===args.replyTo):undefined
 if(args.replyTo&&!args.crossReply&&!original)throw Error('Unknown bot reply target')
 if(quote&&!args.crossReply){if(!original)throw Error('A selected quote requires a reply target');validateQuote(original.text,quote)}
 const quoted=args.crossReply?.text??quote?.text,baseRemoteText=quoted?quoted.split('\n').map((s:string)=>'> '+s).join('\n')+'\n\n'+text:text
 const remoteText=attachedSkills?.length?packPromptWithSkills(baseRemoteText,attachedSkills):baseRemoteText
 const fingerprint=hash([text,images,files,args.replyTo??null,quote??null,args.crossReply??null,...(selections?[selections]:[]),...(attachedSkills?[attachedSkills.map(s=>s.slug)]:[])]),same=(m:ChatMessage)=>m.clientMessageId===key&&JSON.stringify(m.author)===JSON.stringify(principal),previous=messages(id).find(same)
 if(previous){if(previous.fingerprint!==fingerprint)throw Error('Client message ID already used with different content');return {message:previous,sent:previous.bot?.delivery==='accepted',status:previous.bot?.delivery,directMessageId:previous.id,clientMessageId:key}}
 const flightKey='send:'+id+':'+hash([principal,key])
 if(flights.has(flightKey)){await flights.get(flightKey);return sendBotMessage(args,internalOpts)}
 return flights.run(flightKey,async()=>{
  checkBot()
  recentlyStoppedBots.delete(id)
  const nativeReady=await isNativeBotTransportReady(g.bot!.provider,g.bot!)
  if(nativeReady){
   // Native protocol path: kick off the live watch without stalling message dispatch for 2.5s on cold WebSocket handshakes.
   if(!watches.has(id)){
    const watchPromise=connect(id).catch(()=>{})
    await Promise.race([
     watchPromise,
     new Promise<void>(resolve=>{const t=setTimeout(resolve,350);t.unref?.()}),
    ])
   }
  }else{
   await prepareRemote(g.bot!)
   await connect(id)
  }
  const requestId=randomUUID(),attachmentSources=[...images.map(p=>({p,kind:'image' as const})),...files.map(p=>({p,kind:'file' as const}))],prepared:Array<{descriptor:MessageAttachment;source:FileEndpoint;stat:any}>=[]
  rememberOutgoingBotRequest(requestId,id)
  for(const {p,kind} of attachmentSources){const source=sourceFor(g,p),info=await endpointRead(source,'copy-info',{path:source.path});prepared.push({source,stat:info,descriptor:attachmentInfo(p,info,kind)})}
  const all=messages(id)
  const entry:ChatMessage={id:'gm_'+randomUUID(),sequence:(all.at(-1)?.sequence??0)+1,createdAt:Date.now(),author:principal,authorName:callerEmployee()?.title??'You',text,...(attachedSkills?.length?{skills:attachedSkills}:{}),kind:'message',mentions:[],deliveries:[],clientMessageId:key,fingerprint,attachments:prepared.map(p=>p.descriptor),replyTo:args.crossReply?undefined:args.replyTo,...(quote?{replyQuote:quote}:{}),...(args.crossReply?{reply:args.crossReply}:{}),bot:{remoteId:requestId,revision:fingerprint,requestId,delivery:'sending'}}
  all.push(entry);saveMessages(id,all,entry)
  try{
   const uploads:Array<{path:string;name:string}>=[]
   for(const {descriptor,source,stat}of prepared){checkBot();const remotePath=await remoteUpload(g.bot!,{...descriptor,read:async(offset,length)=>{checkBot();const result=await endpointRead(source,'copy-read',{path:source.path,offset,length});return Buffer.from(result.data,'base64')}});const after=await endpointRead(source,'copy-info',{path:source.path});if(after.bytes!==stat.bytes||after.modifiedAt!==stat.modifiedAt)throw Error('Attachment changed while uploading; the bot message was not sent');uploads.push({path:remotePath,name:descriptor.name})}
   checkBot()
   const receipt=await remoteSend(g.bot!,remoteText,requestId,uploads,original?.bot?.remoteId,selections)
   // Re-read: an instant remote reply may have appended while the request was in flight.
   const current=messages(id),saved=current.find(m=>m.id===entry.id)!
   saved.bot={...saved.bot!,remoteId:saved.bot!.remoteId===requestId?receipt.id:saved.bot!.remoteId,delivery:'accepted'};saveMessages(id,current,saved)
   // Omit outgoing user `saved.id` from `thinking` so live assistant stream never collides with the user bubble.
   emitBotStream({botId:id,kind:'thinking',status:'thinking',timestamp:Date.now()})
   if(nativeReady){
    void connect(id).catch(()=>{})
    watches.get(id)?.wake(receipt.id)
   }else{
    void syncMessages(id).catch(()=>{});await connect(id)
    watches.get(id)?.wake(receipt.id)
   }
   return {message:saved,sent:true,status:'accepted',directMessageId:saved.id,clientMessageId:key}
  }catch(error){
   if(botGroup(id)){
    const current=messages(id),saved=current.find(m=>m.id===entry.id)
    // An uncertain network outcome is never retried automatically with a new remote identity.
    if(saved){saved.bot={...saved.bot!,delivery:'uncertain',error:(error as Error).message};saveMessages(id,current,saved)}
   }
   emitBotStream({botId:id,kind:'error',error:(error as Error).message,timestamp:Date.now()})
   throw error
  }
 })
}
export function readBotReplyAfter(groupId:string,sentMessageId:string):{status:'streaming'|'done'|'error'|'stopped';text:string;replyMessageId?:string;error?:string}|null{
 const g=botGroup(groupId);if(!g)return null
 const all=messages(groupId),idx=all.findIndex(m=>m.id===sentMessageId);if(idx<0)return null
 const sent=all[idx]
 if(sent.bot?.stoppedAt)return {status:'stopped',text:''}
 if(sent.bot?.error)return {status:'error',text:'',error:sent.bot.error}
 const isReply=(m:ChatMessage)=>!m.bot?.delivery&&(Boolean(m.bot?.remoteId)||m.author.kind==='agent'&&m.author.employeeId===groupId)
 const after=all.slice(idx+1)
 const nextUserIdx=after.findIndex(m=>!isReply(m))
 const windowMsgs=nextUserIdx>=0?after.slice(0,nextUserIdx):after
 const replies=windowMsgs.filter(isReply)
 if(!replies.length)return {status:'streaming',text:''}
 const combinedText=replies.map(m=>m.text).filter(Boolean).join('\n\n')
 const streaming=replies.some(m=>Boolean(m.bot?.generating))||g.bot?.liveState==='streaming'||g.bot?.liveState==='thinking'
 return {status:streaming?'streaming':'done',text:combinedText,replyMessageId:replies[replies.length-1].id}
}
export function botFileEndpoint(id:string,value:string):FileEndpoint{
 const g=requireBot(id),entry=messages(id).find(m=>m.attachments?.some(a=>a.path===value)),index=entry?.attachments?.findIndex(a=>a.path===value)??-1,file=entry?.bot?.files?.[index]
 if(!file)throw Error('Unknown published bot attachment')
 const context=requestContext()
 let metadata:ReturnType<typeof remoteRead>|undefined
 const info=()=>metadata??=remoteRead(g.bot!,file,0,1).then(value=>{if(!Number.isSafeInteger(value.totalSize)||value.totalSize<0)throw Error('Invalid bot attachment size');return value})
 return {root:'bot:'+id,path:value,name:file.name,read:(operation,args)=>withCaller(context,async()=>{
  requireBot(id);const metadata=await info()
  if(operation==='copy-info')return {exists:true,regular:true,directory:false,symlink:false,bytes:metadata.totalSize,modifiedAt:entry!.createdAt,mode:0o444}
  const data=await remoteRead(g.bot!,file,Number(args.offset??0),Number(args.length??262144));if(data.totalSize!==metadata.totalSize)throw Error('Bot attachment changed while reading')
  return {data:data.data.toString('base64'),bytes:data.data.length,mimeType:data.mimeType??file.mimeType,totalBytes:data.totalSize}
 })}
}
export async function readBotFile(args:Record<string,any>){
 const endpoint=await botFileEndpoint(args.id,args.path),operation=args.operation??'info'
 if(operation==='info')return endpoint.read!('copy-info',{})
 if(operation==='chunk')return endpoint.read!('copy-read',{offset:args.offset??0,length:262144})
 if(!['image','read'].includes(operation))throw Error('Unsupported bot attachment read')
 const info=await endpoint.read!('copy-info',{});if(info.bytes>10*1024*1024)throw Error('Download this attachment with conversation.download')
 const chunks:Buffer[]=[];let chunkMime:string|undefined
 for(let offset=0;offset<info.bytes;){const c=await endpoint.read!('copy-read',{offset,length:Math.min(262144,info.bytes-offset)});if(!c.bytes)throw Error('Attachment read was interrupted');if(c.mimeType&&c.mimeType!=='application/octet-stream')chunkMime=c.mimeType;chunks.push(Buffer.from(c.data,'base64'));offset+=c.bytes}
 const bytes=Buffer.concat(chunks),file=messages(args.id).flatMap(m=>m.attachments??[]).find(f=>f.path===args.path)!
 const resolvedMime=(file.mimeType&&file.mimeType!=='application/octet-stream'?file.mimeType:chunkMime)||file.mimeType
 return operation==='image'?{data:bytes.toString('base64'),mimeType:resolvedMime,bytes:bytes.length}:{content:bytes.toString('utf8'),bytes:bytes.length}
}
