import {validateMessageImages} from '../shared/message-inline-images'
import {synthesizeLayoutText,validateMessageLayout} from '../shared/message-layout'
import {imageDimensions} from './image-dimensions'
import {normalizeGroupStorageInput,prepareGroupStorage} from './group-storage'
import {assertGroupNotMigrating} from './storage-migration'
import {validateApiArguments} from './api-contract'
import {groupDetails,groupMessagePolicy} from '../shared/group-collaboration'
import {groupCollaborationVersion,groupContentAnnotations,validateGroupDraftScope as validateTopic,requireGroupPosting} from './group-collaboration'
import {BOT_WORKER_GUIDANCE} from '../shared/bot-workers'
import {botGroup,botRequest,readBotFile} from './bot-workers'
import {requireConversation,conversationPolicy,moderateConversation,controlChanged} from './conversation-policy'
import {groupRole,type NoticeReceipt} from '../shared/conversation-controls'
import {sharedAttachments,conversationFileEndpoint,workspaceForMember,sharedFileIO} from './conversation-workspaces'
import {WORKSPACE_FILE_PREFIX,sharedUploadNotice} from '../shared/conversation-workspaces'
import {removeIndexedConversation} from './message-index-client'
import {SingleFlight} from './single-flight'
import {nextDelivery,routeRecipients} from './delivery'
import {transcriptItemsReadOnly} from './transcripts'
import {withGroupFileMutation} from './group-file-mutations'
import fs from 'node:fs'
import {workspaceFiles} from './files'
import {attachmentPaths,attachmentInfo,type MessageAttachment} from '../shared/message-attachments'
import {quoteShape,validateQuote} from '../shared/message-quotes'
import {randomUUID,createHash} from 'node:crypto'
import {join} from 'node:path'
import {atomicJson,readJson} from './atomic-file'
import {readStoreReadOnly,type Store} from './store'
import {authorize,canControl,callerEmployee,requestContext,delegationFor,validateDelegation,isAppAdministrator,requireAppAdministrator} from './authorization'
import {employeeReady} from '../shared/types'
import type {Delegation,PrincipalRef} from '../shared/management'
import {GROUP_PUBLISH_POLICY,MAX_AGENT_RELAY_DEPTH,groupHasUnread,isBotChannel,retryableChatDelivery,steerableChatDelivery,effectiveChatMute,emptyAgentPost,type ChatGroup,type ChatGroupView,type ChatMessage,type ChatDelivery,type ChatTaskContext,type ChatAcknowledgment,type ChatAcknowledgmentPolicy} from '../shared/chat-groups'
export {effectiveChatMute} from '../shared/chat-groups'
import {directory,indexFile,catalog,catalogReadOnly,groupId,chatHistoryVersion,messagesReadOnly,saveChatMessages,saveChatMessagesAsync,flushGroupIfNotInFlight,cancelGroupPersist,reviveGroupCache,chatMessageIndex,effectiveAgentRelayDepth,advanceGroupRead,emitChatChange as emit,type Catalog,type StoredChatGroup} from './chat-group-store'
import {recordGroupReply,acknowledgeGroupReplies} from './reply-receipts'
import {canReadGroupMessage,groupMessageAudience,groupMessagePreview,projectGroupQuote,visibleGroupMessages} from './group-visibility'
export {setChatEmitter} from './chat-group-store'
const idString=(value:unknown,label:string)=>{if(typeof value!=='string'||!value.trim()||value!==value.trim())throw Error('Provide a valid '+label);return value}
const operator=requireAppAdministrator
const fields=(args:Record<string,any>,allowed:string[])=>{for(const key of Object.keys(args))if(args[key]!==undefined&&!allowed.includes(key))throw Error('Unknown chat field: '+key)}
function findGroup(store:Catalog,id:unknown){
 const group=store.groups.find(group=>group.id===groupId(id));if(!group)throw Error('Unknown chat group')
 const caller=callerEmployee();if(caller&&!isAppAdministrator()&&!group.memberIds.includes(caller.id))throw Error('Not a member of this chat group')
 return group
}
function requireGroup(id:unknown,administrative=false){return findGroup(catalog(),id)}
function requireGroupReadOnly(id:unknown,administrative=false){return findGroup(catalogReadOnly(),id)}
function project(group:ChatGroup,topicId?:string,store:Readonly<Store>=readStoreReadOnly()):ChatGroupView{
 const memberSet=new Set(group.memberIds)
 const cards=store.sessions.filter(card=>!card.deleting&&memberSet.has(card.id))
 const {creation,joinReceipts,...value}=group as StoredChatGroup
 if(value.lastMessage&&!canReadGroupMessage(value.lastMessage)){
  const last=visibleGroupMessages(group.id).at(-1)
  value.lastMessage=last?groupMessagePreview(last):undefined
 }
 return {...value,memberIds:cards.map(card=>card.id),members:cards.map(card=>({conversationRole:groupRole(group,card.id),id:card.id,title:card.title,managementRole:card.managementRole??'employee',avatar:card.avatar,engine:card.engine,mutedUntil:effectiveChatMute(group,card.id)})),...(topicId?{readSequence:Math.max(group.readSequence,group.topicRead?.[topicId]??0)}:{}),unread:topicId?(group.topicIncoming?.[topicId]??(topicId==='general'?group.lastIncomingSequence:0))>Math.max(group.readSequence,group.topicRead?.[topicId]??0):groupHasUnread(group)}
}
function mutateGroup(id:string,change:(group:ChatGroup)=>void){
 const store=catalog(),group=store.groups.find(group=>group.id===id);if(!group)throw Error('Unknown chat group')
 change(group);group.revision++;group.updatedAt=Date.now();atomicJson(indexFile,store,true,'background');emit(id);return group
}
function memberIds(input:unknown,store:Readonly<Store>=readStoreReadOnly()){
 if(!Array.isArray(input)||input.some(id=>typeof id!=='string'))throw Error('Members must be an array of employee IDs')
 const ids=[...new Set(input)]
 if(ids.length>200)throw Error('A group supports up to 200 employees')
 const activeIds=new Set(store.sessions.filter(card=>!card.deleting).map(card=>card.id))
 for(const id of ids)if(!activeIds.has(id))throw Error('Unknown employee: '+id)
 return ids
}
export function listChatGroups(args:Record<string,any>={}){
 authorize('chat.list')
 fields(args,['kind'])
 if(args.kind!==undefined&&args.kind!=='group'&&args.kind!=='channel')throw Error('Choose group or channel')
 const caller=callerEmployee(),store=readStoreReadOnly(),admin=isAppAdministrator()
 return catalogReadOnly().groups.filter(group=>{
  if(!admin&&caller&&!group.memberIds.includes(caller.id))return false
  if(args.kind!==undefined){
   if(group.bot)return false
   return (group.kind??'group')===args.kind
  }
  return true
 }).map(group=>project(group,undefined,store))
}
export function getChatGroup(id:unknown,topicId?:string){authorize('chat.get');const group=requireGroupReadOnly(id,true);if(topicId)validateTopic(group.id,topicId);return project(group,topicId)}
const groupCreations=new Map<string,{fingerprint:string;promise:Promise<ChatGroupView>}>()
export async function createChatGroup(args:Record<string,any>){
 authorize('chat.create');validateApiArguments('chat.create',args);fields(args,['name','members','ownerId','kind','clientRequestId','storage','hostId','storageDir','folderName'])
 const kind:'group'|'channel'=args.kind==='channel'?'channel':'group'
 if(args.kind!==undefined&&args.kind!=='group'&&args.kind!=='channel')throw Error('Choose group or channel')
 const name=idString(args.name,kind==='channel'?'channel name':'group name');if(name.length>80)throw Error(kind==='channel'?'Channel name is too long':'Group name is too long')
 const ids=memberIds(args.members??[]);if(!ids.length)throw Error('Choose at least one employee')
 const storageInput=normalizeGroupStorageInput(args)
 if(storageInput)operator()
 const principal=requestContext().principal,ownerId=args.ownerId??(!isAppAdministrator(principal)&&principal.kind==='agent'?principal.employeeId:ids[0]);if(!ids.includes(ownerId))throw Error('Choose an Owner from the selected Agent members');if(!isAppAdministrator(principal)&&principal.kind==='agent'&&ownerId!==principal.employeeId)throw Error('Agent creators must be their new group Owner')
 const store=catalogReadOnly(),key=args.clientRequestId,fingerprint=createHash('sha256').update(JSON.stringify([kind,name,ids,ownerId,...(storageInput?[[storageInput.mode,storageInput.hostId??null,storageInput.directory??null,storageInput.folderName??null]]:[])])).digest('hex')
 if(key!==undefined){if(typeof key!=='string'||!key.trim()||key.length>160)throw Error('clientRequestId must be 1–160 characters');const previous=store.groups.find(group=>group.creation?.key===key&&JSON.stringify(group.creation.caller)===JSON.stringify(principal));if(previous){if(previous.creation!.fingerprint!==fingerprint)throw Error('clientRequestId already used with different group settings');return project(requireGroupReadOnly(previous.id))}}
 const pendingKey=key?JSON.stringify([principal,key]):undefined,pending=pendingKey?groupCreations.get(pendingKey):undefined
 if(pending){if(pending.fingerprint!==fingerprint)throw Error('clientRequestId already used with different group settings');return pending.promise}
 const create=async()=>{
 const now=Date.now(),id='cg_'+randomUUID(),channelDetails=kind==='channel'?{...groupDetails(undefined,id),messagePolicy:{employeeMessages:'user-and-author' as const,userMessages:'everyone' as const}}:undefined
 const group:StoredChatGroup={id,...(kind==='channel'?{kind,details:channelDetails}:{}),ownerId,adminIds:[],name,memberIds:ids,createdAt:now,updatedAt:now,revision:1,readSequence:0,lastIncomingSequence:0,...(key?{creation:{caller:principal,key,fingerprint}}:{})}
 const storage=await prepareGroupStorage(group.id,name,storageInput,kind);authorize('chat.create');if(storageInput)operator();memberIds(ids);if(!isAppAdministrator(principal)&&principal.kind==='agent'&&ownerId!==principal.employeeId)throw Error('Agent creators must own their group')
 const current=catalog();if(key){const accepted=current.groups.find(value=>value.creation?.key===key&&JSON.stringify(value.creation!.caller)===JSON.stringify(principal));if(accepted){if(accepted.creation!.fingerprint!==fingerprint)throw Error('clientRequestId already used with different group settings');return project(requireGroupReadOnly(accepted.id))}}
 reviveGroupCache(group.id);group.storage=storage;current.groups.push(group);atomicJson(indexFile,current,true,'background');emit(group.id);return project(group)
 };const promise=create();if(pendingKey)groupCreations.set(pendingKey,{fingerprint,promise});try{return await promise}finally{if(pendingKey)groupCreations.delete(pendingKey)}
}
export function updateChatGroup(args:Record<string,any>){
 authorize('chat.update',{id:args.id});requireConversation('group:'+args.id,'admin');fields(args,['id','name','members','expectedRevision']);const current=requireGroupReadOnly(args.id,true)
 if(args.expectedRevision!==undefined&&args.expectedRevision!==current.revision)throw Error('Group changed; reload before saving')
 const name=args.name===undefined?current.name:idString(args.name,'group name');if(name.length>80)throw Error('Group name is too long')
 if(current.bot)throw Error('Use bot.access to change external Worker authorization; native Grok membership is separate')
 const store=readStoreReadOnly(),ids=memberIds(args.members??project(current,undefined,store).memberIds,store)
 if(ids.some(id=>current.bannedIds?.includes(id)))throw Error('Unban this employee before adding membership')
 if(current.ownerId&&current.memberIds.includes(current.ownerId)&&store.sessions.some(card=>card.id===current.ownerId&&!card.deleting)&&!ids.includes(current.ownerId))throw Error('Transfer ownership before removing the Owner')
 const result=project(mutateGroup(current.id,group=>{if(group.name!==name)group.details={...groupDetails(group.details,group.id),revision:groupDetails(group.details,group.id).revision+1};if(JSON.stringify(group.memberIds)!==JSON.stringify(ids))group.policyRevision=(group.policyRevision??1)+1;group.name=name;group.memberIds=ids;group.adminIds=group.adminIds?.filter(id=>ids.includes(id));group.mutes=Object.fromEntries(Object.entries(group.mutes??{}).filter(([id])=>id==='all'||ids.includes(id)))}),undefined,store);controlChanged('group:'+current.id);return result
}
export function muteChatMember(args:Record<string,any>){
 authorize('chat.mute',{id:args.id});fields(args,['id','member','muted','durationSeconds','expectedRevision'])
 const current=requireConversation('group:'+args.id,'admin');moderateConversation({conversation:current.conversation,member:args.member,muted:args.muted,durationSeconds:args.durationSeconds,expectedRevision:args.expectedRevision??current.revision});return project(requireGroupReadOnly(args.id))
}
export function deleteChatGroup(id:unknown){
 if(botGroup(id))return botRequest('bot.delete',{id})
 authorize('chat.delete',{id});requireConversation('group:'+id,'owner');const group=requireGroupReadOnly(id,true),store=catalog();store.groups=store.groups.filter(item=>item.id!==group.id)
 flushGroupIfNotInFlight(group.id)
 cancelGroupPersist(group.id)
 // Keep the conversation file recoverable; employees and private histories are untouched.
 atomicJson(indexFile,store,true,'background');removeIndexedConversation('group:'+group.id);emit(group.id);controlChanged('group:'+group.id);return {removed:true,id:group.id}
}
/** Uploaded group media stays separate from every employee workspace. */
export function groupMediaRoot(id:unknown){
 const group=requireGroupReadOnly(id,true),root=join(directory,'media',group.id);fs.mkdirSync(root,{recursive:true})
 if(fs.lstatSync(join(directory,'media')).isSymbolicLink()||fs.lstatSync(root).isSymbolicLink())throw Error('Group media directory cannot be a symlink')
 return fs.realpathSync(root)
}
export async function groupAttachment(args:Record<string,any>){
 authorize('chat.file',args);if(botGroup(args.id)&&typeof args.path==='string'&&args.path.startsWith('@bot/'))return readBotFile(args);const shared=typeof args.path==='string'&&args.path.startsWith(WORKSPACE_FILE_PREFIX)?conversationFileEndpoint('group:'+args.id,args.path):undefined;const root=shared?.root??groupMediaRoot(args.id)
 if(typeof args.path!=='string'||!args.path)throw Error('Choose a group attachment')
 if(args.path.split(/[\\/]/).some(part=>part.toLowerCase()==='.margin-reader'))throw Error('Reader metadata is managed through the plugin')
 if(requestContext().principal.kind==='agent'){
  const published=messagesReadOnly(String(args.id)).filter(message=>message.attachments?.some(file=>file.path===args.path))
  if((published.length||!isAppAdministrator())&&!published.some(message=>canReadGroupMessage(message)))throw Error('Only visible published group attachments are readable')
 }
 const operation=args.operation??'info'
 if(!['info','image','read','chunk'].includes(operation))throw Error('Unknown attachment operation')
 const result=shared?await sharedFileIO(shared,({info:'copy-info',image:'read-image',read:'read',chunk:'copy-read'} as Record<string,string>)[operation],{path:shared.path,offset:Number(args.offset??0),length:262144}):workspaceFiles(root,({info:'copy-info',image:'read-image',read:'read',chunk:'copy-read'} as Record<string,string>)[operation],{path:args.path,offset:Number(args.offset??0),length:262144})
 return operation==='info'&&result&&typeof result==='object'?{...result,remote:Boolean(shared?.remote)}:result
}
async function groupAttachments(id:string,images:unknown,files:unknown):Promise<MessageAttachment[]>{
 const photos=attachmentPaths(images),documents=attachmentPaths(files)
 if(!photos.length&&!documents.length)return []
 if(requestContext().principal.kind==='agent')return sharedAttachments('group:'+id,images,files)
 operator();const root=groupMediaRoot(id)
 const file=async(value:string,kind:'image'|'file')=>{if(value.split(/[\\/]/).some(part=>part.toLowerCase()==='.margin-reader'))throw Error('Reader metadata is not a shared attachment');const end=value.startsWith(WORKSPACE_FILE_PREFIX)?conversationFileEndpoint('group:'+id,value):{root,path:value};const img=kind==='image'?await sharedFileIO(end,'read-image',{path:end.path}):undefined;const dims=img?(typeof img.width==='number'&&typeof img.height==='number'?{width:img.width,height:img.height}:typeof img.data==='string'?imageDimensions(Buffer.from(img.data,'base64')):undefined):undefined;return attachmentInfo(value,await sharedFileIO(end,'copy-info',{path:end.path}),kind,img?.mimeType,dims)}
 return Promise.all([...photos.map(value=>file(value,'image')),...documents.map(value=>file(value,'file'))])
}
export function chatMessagesVersion(id:unknown){authorize('chat.history');const group=requireGroupReadOnly(id,true),actor=requestContext().principal;return chatHistoryVersion(group.id)+':'+groupCollaborationVersion(group.id)+(actor.kind==='agent'?':'+actor.employeeId:'')}
export function readChatMessages(id:unknown){authorize('chat.history');const group=requireGroupReadOnly(id,true);return visibleGroupMessages(group.id).map(message=>projectGroupQuote(group.id,message))}
function upperBoundBefore(list:readonly ChatMessage[],before:number):number{
 let lo=0,hi=list.length
 while(lo<hi){
  const mid=(lo+hi)>>>1
  if(list[mid].sequence<before)lo=mid+1
  else hi=mid
 }
 return lo
}
export function chatHistory(args:Record<string,any>){
 authorize('chat.history');validateApiArguments('chat.history',args);fields(args,['id','before','limit','around','topicId']);const group=requireGroupReadOnly(args.id,true),limit=args.limit??50,before=args.before??Infinity
 if(!Number.isInteger(limit)||limit<1||limit>100||before!==Infinity&&(!Number.isSafeInteger(before)||before<1))throw Error('Invalid history cursor or limit (1–100)')
 if(args.around!==undefined&&args.before!==undefined)throw Error('Choose around or before, not both')
 if(args.topicId)validateTopic(group.id,args.topicId)
 const idx=chatMessageIndex(group.id)
 const source=args.topicId?(idx.byTopic.get(args.topicId)??[]):idx.messages,actor=requestContext().principal
 const filtered=isAppAdministrator(actor)?source:source.filter(message=>canReadGroupMessage(message,actor))
 let pageRaw:readonly ChatMessage[],nextBefore:number|null
 if(args.around!==undefined){
  let index=-1
  if(!isAppAdministrator(actor)){
   index=filtered.findIndex(message=>message.id===args.around)
  }else if(args.topicId){
   const target=idx.byId.get(args.around)
   if(target&&(target.topicId??'general')===args.topicId)index=idx.topicIndexById.get(args.around)??-1
  }else{
   index=idx.indexById.get(args.around)??-1
  }
  if(index<0)throw Error('Unknown group message')
  const start=Math.max(0,index-Math.floor(limit/2));pageRaw=filtered.slice(start,start+limit);nextBefore=start?pageRaw[0].sequence:null
 }else if(before===Infinity){
  pageRaw=filtered.slice(-limit);nextBefore=filtered.length>pageRaw.length?pageRaw[0].sequence:null
 }else if(idx.monotonicSequences){
  const endIdx=upperBoundBefore(filtered,before)
  pageRaw=filtered.slice(Math.max(0,endIdx-limit),endIdx)
  nextBefore=endIdx>pageRaw.length?pageRaw[0].sequence:null
 }else{
  const all=filtered.filter(message=>message.sequence<before)
  pageRaw=all.slice(-limit);nextBefore=all.length>pageRaw.length?pageRaw[0].sequence:null
 }
 if(!pageRaw.length)return {messages:[],nextBefore}
 const visibleCounts=new Map<string,number>()
 if(!isAppAdministrator(actor))for(const message of filtered)if(message.replyTo)visibleCounts.set(message.replyTo,(visibleCounts.get(message.replyTo)??0)+1)
 const counts=isAppAdministrator(actor)?idx.replyCounts:visibleCounts
 const annotation=groupContentAnnotations(group)
 return {messages:pageRaw.map(message=>({...projectGroupQuote(group.id,message,actor),...annotation(message.id),...(counts.has(message.id)?{replyCount:counts.get(message.id)}:{})})),nextBefore}
}
export function chatSearch(args:Record<string,any>){
 authorize('chat.search');validateApiArguments('chat.search',args);fields(args,['id','query','authorId','hasMedia','topicId','before','limit'])
 const group=requireGroupReadOnly(args.id,true),limit=args.limit??30,before=args.before??Infinity
 if(!Number.isInteger(limit)||limit<1||limit>100||before!==Infinity&&(!Number.isSafeInteger(before)||before<1))throw Error('Invalid search cursor or limit (1–100)')
 const needle=typeof args.query==='string'?args.query.trim().toLocaleLowerCase():''
 const authorId=typeof args.authorId==='string'&&args.authorId.trim()?args.authorId.trim():undefined
 const hasMedia=args.hasMedia as 'any'|'image'|'file'|undefined
 if(!needle&&!authorId&&!hasMedia)throw Error('Provide query, authorId, or hasMedia (or use chat.history)')
 if(args.topicId)validateTopic(group.id,args.topicId)
 const idx=chatMessageIndex(group.id),source=args.topicId?(idx.byTopic.get(args.topicId)??[]):idx.messages,actor=requestContext().principal
 const visible=isAppAdministrator(actor)?source:source.filter(message=>canReadGroupMessage(message,actor))
 const matches=visible.filter(message=>{
  if(message.deletedAt)return false
  if(authorId){
   const actual=message.author.kind==='operator'?'operator':message.author.employeeId
   if(actual!==authorId)return false
  }
  if(hasMedia){
   const atts=message.attachments??[]
   if(hasMedia==='any'&&!atts.length&&!(message.visualCards?.length))return false
   if(hasMedia==='image'&&!atts.some(file=>file.kind==='image'))return false
   if(hasMedia==='file'&&!atts.some(file=>file.kind==='file'))return false
  }
  if(needle){
   const inText=(message.text??'').toLocaleLowerCase().includes(needle)
   const inAuthor=(message.authorName??'').toLocaleLowerCase().includes(needle)
   const inFiles=(message.attachments??[]).some(file=>file.name.toLocaleLowerCase().includes(needle)||file.path.toLocaleLowerCase().includes(needle))
   const inCards=(message.visualCards??[]).some(card=>(card.title??'').toLocaleLowerCase().includes(needle)||(card.subtitle??'').toLocaleLowerCase().includes(needle))
   if(!inText&&!inAuthor&&!inFiles&&!inCards)return false
  }
  return true
 })
 const scoped=before===Infinity?matches:matches.filter(message=>message.sequence<before)
 const pageRaw=scoped.slice(-limit),nextBefore=scoped.length>pageRaw.length?pageRaw[0].sequence:null
 if(!pageRaw.length)return {messages:[],total:matches.length,nextBefore}
 const visibleCounts=new Map<string,number>()
 if(!isAppAdministrator(actor))for(const message of visible)if(message.replyTo)visibleCounts.set(message.replyTo,(visibleCounts.get(message.replyTo)??0)+1)
 const counts=isAppAdministrator(actor)?idx.replyCounts:visibleCounts
 const annotation=groupContentAnnotations(group)
 return {messages:pageRaw.map(message=>({...projectGroupQuote(group.id,message,actor),...annotation(message.id),...(counts.has(message.id)?{replyCount:counts.get(message.id)}:{})})),total:matches.length,nextBefore}
}
function authorEquals(a:PrincipalRef,b:PrincipalRef){return a.kind===b.kind&&(a.kind==='operator'||b.kind==='agent'&&a.employeeId===b.employeeId)}
function messageKey(value:unknown){
 const id=value===undefined?requestContext().requestId:idString(value,'client message ID');if(id.length>160)throw Error('Client message ID too long');return id
}
function messageText(value:unknown,hasAttachments:boolean,max:number){
 if(typeof value!=='string'||!value&&!hasAttachments)throw Error('Provide a message or attachment')
 if(value!==value.trim())throw Error('Remove leading/trailing whitespace from text before publishing')
 if(Array.from(value).length>max)throw Error('Message exceeds '+max+' characters; keep group updates concise')
 return value
}
const append=(...args:Parameters<typeof appendMessage>)=>args[1].images?.length||args[1].files?.length?withGroupFileMutation('group:'+args[0].id,()=>appendMessage(...args)):appendMessage(...args)
async function appendMessage(group:ChatGroup,args:Record<string,any>,targets:string[],kind:ChatMessage['kind'],broadcast=false,workTargets:string[]=[],acknowledgment=false,card?:{pollId?:string;checklistId?:string},mode:'enqueue'|'steer'='enqueue'){
 const principal=requestContext().principal,clientMessageId=messageKey(args.clientMessageId),quote=args.replyQuote===undefined?undefined:quoteShape(args.replyQuote)
 const fingerprintFor=(text:string,attachments:Pick<MessageAttachment,'path'|'bytes'|'kind'>[],layout?:import('../shared/message-layout').MessageLayout)=>createHash('sha256').update(JSON.stringify([text,broadcast?[]:[...targets].sort(),kind,args.replyTo??null,...(quote?[quote]:[]),...(args.replyConversation?[args.replyConversation,!!args.replyTextOnly]:[]),...(attachments.length?[attachments.map(file=>[file.path,file.bytes,file.kind])]:[]),...(layout?[layout]:[]),...(args.topicId&&args.topicId!=='general'?[args.topicId]:[]),...(card?[card]:[]),...(mode==='steer'?['steer']:[])])).digest('hex')
 const previous=messagesReadOnly(group.id).find(message=>message.clientMessageId===clientMessageId&&authorEquals(message.author,principal))
 if(previous){
  const paths=[...attachmentPaths(args.images).map(path=>({path,kind:'image' as const})),...attachmentPaths(args.files).map(path=>({path,kind:'file' as const}))]
  const original=paths.length?(previous.attachments??readJson<Record<string,{message:ChatMessage}>>(join(directory,group.id+'-removed.json'),()=>({}))[previous.id]?.message.attachments??[]):[],snapshot=paths.map((file,index)=>({...file,bytes:original[index]?.bytes??0}))
  const retryLayout=validateMessageLayout(args.layout,attachmentPaths(args.images).length)
  const rawRetryText=typeof args.text==='string'?args.text:''
  const text=messageText(synthesizeLayoutText(rawRetryText,retryLayout),paths.length>0,!isAppAdministrator(principal)?GROUP_PUBLISH_POLICY.maxCharacters:64000)
  if(previous.fingerprint!==fingerprintFor(text,snapshot,retryLayout))throw Error('Client message ID already used with different content')
  return {message:previous,created:false}
 }
 if(args.images?.length||args.files?.length)assertGroupNotMigrating(group.id)
 const attachments=await groupAttachments(group.id,args.images,args.files)
 group=requireGroupReadOnly(group.id)
 const imageCount=attachments.filter(file=>file.kind==='image').length
 const layout=validateMessageLayout(args.layout,imageCount)
 const rawText=typeof args.text==='string'?args.text:''
 const synthesized=synthesizeLayoutText(rawText,layout)
 const text=messageText(synthesized,attachments.length>0,!isAppAdministrator(principal)?GROUP_PUBLISH_POLICY.maxCharacters:64000)
 validateMessageImages(text,imageCount,layout)
 const idx=chatMessageIndex(group.id),all=idx.messages,fingerprint=fingerprintFor(text,attachments,layout)
 const concurrent=all.find(message=>message.clientMessageId===clientMessageId&&authorEquals(message.author,principal))
 if(concurrent){if(concurrent.fingerprint!==fingerprint)throw Error('Client message ID already used with different content');return {message:concurrent,created:false}}
 const inheritedTopic=args.replyTo&&!args.crossReply?idx.byId.get(String(args.replyTo))?.topicId:undefined
 const topicId=requireGroupPosting(group,{...args,topicId:args.topicId??inheritedTopic,...card})
 if(!attachments.length&&!isAppAdministrator(principal)&&principal.kind==='agent'&&emptyAgentPost(synthesized))throw Error('Public replies require nonempty text')
 if(!isAppAdministrator(principal)&&principal.kind==='agent'&&effectiveChatMute(group,principal.employeeId)!==undefined)throw Error('You are muted in this group; reading and private work remain available')
 if(args.crossReply&&!isAppAdministrator(principal))throw Error('Only the user may quote another conversation')
 const original=args.replyTo===undefined||args.crossReply?undefined:idx.byId.get(String(args.replyTo))
 if(args.replyTo!==undefined&&!args.crossReply&&(!original||original.deletedAt||!canReadGroupMessage(original,principal)))throw Error('Unknown group reply target')
 if(original&&args.topicId!==undefined&&(original.topicId??'general')!==args.topicId)throw Error('Replies stay in the original topic')
 if(quote&&!args.crossReply){if(!original)throw Error('A selected quote requires a reply message');validateQuote(original.text,quote)}
 const audience=groupMessageAudience(group,principal,targets)
 const authorCard=callerEmployee()
 const authorVisual=authorCard?{authorAvatar:authorCard.avatar??(authorCard.engine==='codex'?'robot':'cat'),...(authorCard.color?{authorColor:authorCard.color}:{})}:{}
 const message:ChatMessage={id:'gm_'+randomUUID(),sequence:(all.at(-1)?.sequence??0)+1,createdAt:Date.now(),author:principal,authorName:authorCard?.title??'You',...authorVisual,text,...(audience!==undefined?{audience}:{}),...(groupDetails(group.details,group.id).autoDeleteSeconds?{expiresAt:Date.now()+groupDetails(group.details,group.id).autoDeleteSeconds*1000}:{}),...(topicId?{topicId}:{}),...card,...(attachments.length?{attachments}:{}),...(layout?{layout}:{}),kind,mentions:broadcast?[]:targets,...(broadcast?{broadcast:true as const}:{}),...(acknowledgment?{acknowledgmentOf:args.replyTo}:{}),deliveries:isBotChannel(group)?[]:project(group).memberIds.filter(id=>(principal.kind!=='agent'||id!==principal.employeeId)&&(audience===undefined||audience.includes(id))).map(employeeId=>({employeeId,mode:workTargets.includes(employeeId)?'work':'awareness',status:'pending'})),replyTo:args.replyTo,...(args.crossReply?{reply:args.crossReply}:{}),...(quote?{replyQuote:quote}:{}),clientMessageId,fingerprint}
 await saveChatMessagesAsync(group.id,[...all,message])
 if(principal.kind==='agent')recordGroupReply(principal.employeeId,{groupId:group.id,messageId:message.id,sequence:message.sequence,topicId:message.topicId})
 mutateGroup(group.id,value=>{value.lastMessage=groupMessagePreview(message);if(principal.kind==='agent'){value.topicIncoming??={general:value.lastIncomingSequence};value.topicIncoming[message.topicId??'general']=message.sequence;value.lastIncomingSequence=message.sequence}})
 emit(group.id,undefined,message.id,'published')
 return {message,created:true}
}
/** Corrections change published text only; accepted tasks retain their original queued prompt. */
export function editChatMessage(args:Record<string,any>):ChatMessage{
 authorize('chat.edit');operator();if(botGroup(args.id))throw Error('Native bot messages cannot be edited through a local-only operation');fields(args,['id','messageId','text','expectedRevision'])
 if(!Number.isSafeInteger(args.expectedRevision)||args.expectedRevision<0)throw Error('Provide a non-negative expected message revision')
 const group=requireGroupReadOnly(args.id),idx=chatMessageIndex(group.id),all=idx.messages,messageId=idString(args.messageId,'message ID'),at=idx.indexById.get(messageId)
 const message=at!==undefined?all[at]:undefined
 if(!message||at===undefined||!canReadGroupMessage(message))throw Error('Unknown group message')
 if(message.deletedAt)throw Error('Restore the message before editing');if(message.pollId||message.checklistId||message.questionId)throw Error('Edit this card through its dedicated settings')
 if(message.author.kind!=='operator')throw Error('Only messages authored by the user can be edited')
 const text=messageText(args.text,!!message.attachments?.length,64000)
 if(text===message.text)return message
 if(args.expectedRevision!==(message.editRevision??0))throw Error('Message changed; reload before saving')
 const updated:ChatMessage={...message,text,editRevision:(message.editRevision??0)+1,editedAt:Date.now()}
 const nextAll=all.slice()
 nextAll[at]=updated
 saveChatMessages(group.id,nextAll,'sync')
 if(group.lastMessage?.id===updated.id){
  const store=catalog(),current=store.groups.find(item=>item.id===group.id)!
  current.lastMessage!.text=Array.from(text||updated.attachments!.map(file=>file.name).join(', ')).slice(0,240).join('');current.lastMessage!.author=updated.author;current.revision++
  atomicJson(indexFile,store,true,'background')
 }
 emit(group.id,updated.id);return updated
}
function acknowledgmentPolicy(group:ChatGroup,message:ChatMessage,delivery:ChatDelivery):ChatAcknowledgmentPolicy{
 const muted=effectiveChatMute(group,delivery.employeeId)!==undefined
 return {mode:delivery.mode??'work',required:'silent-only',acknowledged:delivery.readAt!==undefined,muted,deliveredAt:delivery.deliveredAt,readAt:delivery.readAt,ackMessageId:delivery.ackMessageId}
}
/** Read-only policy for the execution gate; reading context is not itself an acknowledgment. */
export function chatAcknowledgmentPolicy(context:ChatTaskContext,employeeId:string):ChatAcknowledgmentPolicy{
 const group=catalogReadOnly().groups.find(group=>group.id===context.groupId),message=chatMessageIndex(context.groupId).byId.get(context.messageId),delivery=message?.deliveries.find(delivery=>delivery.employeeId===employeeId)
 if(!group||!group.memberIds.includes(employeeId)||!message||!delivery)throw Error('Group membership or message routing is no longer valid')
 return acknowledgmentPolicy(group,message,delivery)
}
function acknowledgeDelivery(group:ChatGroup,messageId:unknown,employeeId:string,ackMessageId?:string):ChatAcknowledgment{
 const idx=chatMessageIndex(group.id),all=idx.messages,id=idString(messageId,'request message ID'),at=idx.indexById.get(id)
 const message=at!==undefined?all[at]:undefined,delivIdx=message?message.deliveries.findIndex(d=>d.employeeId===employeeId):-1
 const delivery=delivIdx>=0&&message?message.deliveries[delivIdx]:undefined
 if(!message||!delivery||at===undefined)throw Error('Only a routed recipient can acknowledge this group request')
 const changed=delivery.readAt===undefined||delivery.deliveredAt===undefined||!!ackMessageId&&!delivery.ackMessageId,now=Date.now()
 const deliveredAt=delivery.deliveredAt??now,readAt=delivery.readAt??now,finalAckId=delivery.ackMessageId??ackMessageId
 if(changed){
  const nextDeliveries=message.deliveries.slice()
  nextDeliveries[delivIdx]={...delivery,deliveredAt,readAt,...(finalAckId?{ackMessageId:finalAckId}:{})}
  const nextAll=all.slice()
  nextAll[at]={...message,deliveries:nextDeliveries}
  saveChatMessages(group.id,nextAll,'coalesced')
  emit(group.id,undefined,message.id,'receipt')
 }
 return {acknowledged:true,groupId:group.id,messageId:message.id,employeeId,deliveredAt,readAt,...(finalAckId?{ackMessageId:finalAckId}:{})}
}
export async function postChatMessage(args:Record<string,any>,acknowledgment=false,prepare?:PrepareGroupAttachments,card?:{pollId?:string;checklistId?:string}){
 authorize('chat.post')
 if(args.text===null)throw Error('Null publication is not supported')
 fields(args,['id','text','kind','mentions','replyTo','replyQuote','replyConversation','replyTextOnly','crossReply','images','files','layout','clientMessageId','topicId'])
 const {crossReply:_crossReply,...publicArgs}=args
 validateApiArguments('chat.post',Object.fromEntries(Object.entries(publicArgs).filter(([,value])=>value!==undefined)))
 const group=requireGroupReadOnly(args.id),kind=args.kind??'summary'
 if(group.bot)throw Error('External Worker delivery uses its native send receipt')
 if(kind==='message')operator();else if(!GROUP_PUBLISH_POLICY.kinds.includes(kind))throw Error('Use summary, decision, blocker, question or result')
 const principal=requestContext().principal
 if(isBotChannel(group)&&principal.kind==='operator')throw Error('Channels are read-only for users; employees publish here, and you can message them in a group or private chat')
 if(args.mentions!==undefined&&(!Array.isArray(args.mentions)||args.mentions.length>200||args.mentions.some((id:unknown)=>typeof id!=='string'||!id.trim()||id!==id.trim())))throw Error('Mentions must be an array of employee IDs')
 const explicitMentions=args.mentions?[...new Set<string>(args.mentions)]:[]
 const store=readStoreReadOnly(),projected=project(group,undefined,store)
 const cardById=new Map(store.sessions.filter(c=>!c.deleting).map(c=>[c.id,c]))
 const senderCard=principal.kind==='agent'?cardById.get(principal.employeeId):undefined
 const isIdempotentRetry=typeof args.clientMessageId==='string'&&messagesReadOnly(group.id).some(m=>m.clientMessageId===args.clientMessageId&&authorEquals(m.author,principal))
 if(principal.kind==='agent'&&!isIdempotentRetry){
  if(!senderCard||!employeeReady(senderCard))throw Error('Sender employee is not ready')
  if(!isAppAdministrator(principal)&&effectiveChatMute(group,principal.employeeId)!==undefined)throw Error('You are muted in this group; reading and private work remain available')
 }
 for(const id of explicitMentions)if(!projected.memberIds.includes(id))throw Error('Mentioned employee is not a group member: '+id)
 let workTargets:string[]=[]
 if(!group.bot&&!isBotChannel(group)&&explicitMentions.length&&kind!=='message'&&!acknowledgment&&groupMessageAudience(group,principal,explicitMentions)?.length!==0){
  const senderCanRelay=principal.kind==='operator'||(!!senderCard&&employeeReady(senderCard)&&(isAppAdministrator(principal)||effectiveChatMute(group,principal.employeeId)===undefined))
  if(senderCanRelay){
   const idx=chatMessageIndex(group.id)
   const agentRelayDepth=effectiveAgentRelayDepth(
    idx,
    typeof args.topicId==='string'?args.topicId:undefined,
    typeof args.replyTo==='string'?args.replyTo:undefined,
    args.crossReply,
   )
   if(agentRelayDepth<MAX_AGENT_RELAY_DEPTH){
    workTargets=explicitMentions.filter(targetId=>{
     if(principal.kind==='agent'&&targetId===principal.employeeId)return false
     const targetCard=cardById.get(targetId)
     if(!targetCard||!employeeReady(targetCard)||effectiveChatMute(group,targetId)!==undefined)return false
     if(principal.kind==='agent'&&!canControl(principal,targetId)){
      const role=targetCard.managementRole
      if((role!==undefined&&role!=='employee')||isAppAdministrator({kind:'agent',employeeId:targetId}))return false
     }
     return true
    })
   }
  }
 }
 const appended=await append(group,args,explicitMentions,kind,false,workTargets,acknowledgment,card),message=appended.message
 if(principal.kind==='agent'&&args.replyTo&&!args.crossReply&&chatMessageIndex(group.id).byId.get(String(args.replyTo))?.deliveries.some(delivery=>delivery.employeeId===principal.employeeId))acknowledgeDelivery(group,args.replyTo,principal.employeeId,message.id)
 if(appended.created){
  const delegations=new Map<string,Delegation>()
  const failedTargets=new Set<string>()
  if(workTargets.length){
   const caller=requestContext()
   for(const targetId of workTargets){
    try{
     if(principal.kind==='agent'&&!canControl(principal,targetId)){
      const relayDelegation:Delegation={requestedBy:principal,requestId:caller.requestId,credentialHash:caller.credentialHash,groupRelay:{groupId:group.id,messageId:message.id,employeeId:targetId}}
      validateDelegation(relayDelegation,targetId)
      delegations.set(targetId,relayDelegation)
     }else{
      delegations.set(targetId,delegationFor(targetId,caller))
     }
    }catch(error){
     failedTargets.add(targetId)
     recordChatDelivery(targetId,{groupId:group.id,messageId:message.id},{status:'failed',error:(error as Error).message})
    }
   }
  }
  const activeRecipientIds=failedTargets.size?message.deliveries.filter(d=>!failedTargets.has(d.employeeId)).map(d=>d.employeeId):undefined
  void routeChatMessage(group,message,delegations,prepare,activeRecipientIds).catch(error=>console.error('[Group publication delivery failed]',(error as Error).message))
 }
 return message
}
export async function publishGroupVisual(
 groupId:string,
 options:{
  text?:string
  pngBuffers?:Array<{name:string;buffer:Buffer;mimeType?:string}>
  visualCards?:import('../shared/visual-cards').MessageVisualCard[]
  clientMessageId?:string
  kind?:ChatMessage['kind']
 },
){
 authorize('chat.post')
 const group=requireGroupReadOnly(groupId)
 assertGroupNotMigrating(group.id)
 const principal=requestContext().principal
 if(isBotChannel(group)&&principal.kind==='operator')throw Error('Channels are read-only for users; employees publish here, and you can message them in a group or private chat')
 if(!isAppAdministrator(principal)&&principal.kind==='agent'&&effectiveChatMute(group,principal.employeeId)!==undefined)throw Error('You are muted in this group; reading and private work remain available')
 const text=(options.text??'').trim()
 const cards=options.visualCards??[]
 const pngs=options.pngBuffers??[]
 if(!text&&!cards.length&&!pngs.length)throw Error('Provide text, image or visual card content')
 const clientMessageId=messageKey(options.clientMessageId)
 const existing=messagesReadOnly(group.id).find(m=>m.clientMessageId===clientMessageId&&authorEquals(m.author,principal))
 if(existing)return existing
 const msgId='gm_'+randomUUID()
 const storedAttachments:MessageAttachment[]=[]
 if(pngs.length){
  if(!group.bot){
   for(const [index,item] of pngs.entries()){
    const safeName=(item.name||`snapshot-${index+1}.png`).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g,'_')
    const rel='visuals/'+msgId+'-'+(index+1)+'-'+safeName
    const end=conversationFileEndpoint('group:'+group.id,rel,true)
    await sharedFileIO(end,'write',{path:rel,contentBase64:item.buffer.toString('base64'),create:true})
    const stat=await sharedFileIO(end,'copy-info',{path:rel})
    const dims=imageDimensions(item.buffer)
    storedAttachments.push({...attachmentInfo(safeName,stat,'image',item.mimeType??'image/png',dims),path:WORKSPACE_FILE_PREFIX+rel})
   }
  }else{
   const mediaRoot=groupMediaRoot(group.id)
   const visualDir=join(mediaRoot,'visuals')
   fs.mkdirSync(visualDir,{recursive:true})
   for(const [index,item] of pngs.entries()){
    const safeName=(item.name||`snapshot-${index+1}.png`).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g,'_')
    const rel='visuals/'+msgId+'-'+(index+1)+'-'+safeName
    const full=join(mediaRoot,rel)
    await fs.promises.writeFile(full,item.buffer,{mode:0o600})
    const stat=workspaceFiles(mediaRoot,'copy-info',{path:rel})
    const dims=imageDimensions(item.buffer)
    storedAttachments.push({...attachmentInfo(safeName,stat,'image',item.mimeType??'image/png',dims),path:rel})
   }
  }
 }
 const resolvedCards=cards.map(c=>({
  ...c,
  images:c.images?.map((img,idx)=>img.path||!storedAttachments[idx]?img:{...img,path:storedAttachments[idx].path}),
 }))
 const all=messagesReadOnly(group.id)
 const audience=groupMessageAudience(requireGroupReadOnly(group.id),principal,[])
 const kind:ChatMessage['kind']=options.kind??(principal.kind==='operator'?'message':'summary')
 const fingerprint=createHash('sha256').update(JSON.stringify([text,storedAttachments.map(a=>a.path),resolvedCards.map(c=>c.id),kind])).digest('hex')
 const authorCard=callerEmployee()
 const authorVisual=authorCard?{authorAvatar:authorCard.avatar??(authorCard.engine==='codex'?'robot':'cat'),...(authorCard.color?{authorColor:authorCard.color}:{})}:{}
 const message:ChatMessage={
  id:msgId,
  sequence:(all.at(-1)?.sequence??0)+1,
  createdAt:Date.now(),
  author:principal,
  authorName:authorCard?.title??'You',
  ...authorVisual,
  text,
  ...(storedAttachments.length?{attachments:storedAttachments}:{}),
  ...(resolvedCards.length?{visualCards:resolvedCards}:{}),
  kind,
  mentions:[],
  ...(audience!==undefined?{audience}:{}),
  deliveries:!isBotChannel(group)&&audience===undefined?project(group).memberIds.filter(id=>principal.kind!=='agent'||id!==principal.employeeId).map(employeeId=>({employeeId,mode:'awareness',status:'pending'})):[],
  clientMessageId,
  fingerprint,
 }
 await saveChatMessagesAsync(group.id,[...all,message])
 if(principal.kind==='agent')recordGroupReply(principal.employeeId,{groupId:group.id,messageId:message.id,sequence:message.sequence})
 mutateGroup(group.id,value=>{
  value.lastMessage=groupMessagePreview(message)
  if(principal.kind==='agent'){
   value.topicIncoming??={general:value.lastIncomingSequence}
   value.topicIncoming.general=message.sequence
   value.lastIncomingSequence=message.sequence
  }
 })
 emit(group.id,undefined,message.id,'published')
 return message
}
export function updateGroupVisualCard(
 groupId:string,
 messageId:string,
 cardId:string,
 patch:(card:import('../shared/visual-cards').MessageVisualCard)=>import('../shared/visual-cards').MessageVisualCard,
){
 const idx=chatMessageIndex(groupId),all=idx.messages,at=idx.indexById.get(messageId)
 const message=at!==undefined?all[at]:undefined
 if(!message?.visualCards?.length||at===undefined)return false
 let changed=false
 const visualCards=message.visualCards.map(c=>{
  if(c.id!==cardId)return c
  changed=true
  return patch(c)
 })
 if(changed){
  const nextAll=all.slice()
  nextAll[at]={...message,visualCards}
  saveChatMessages(groupId,nextAll,'coalesced')
  emit(groupId,messageId)
 }
 return changed
}
export function acknowledgeChat(args:Record<string,any>){
 authorize('chat.acknowledge');operator();validateApiArguments('chat.acknowledge',args);fields(args,['id','messageId','topicId','messageIds','exact']);const group=requireGroupReadOnly(args.id),idx=chatMessageIndex(group.id);if(args.messageIds!==undefined){if(args.topicId)throw Error('Choose a topic watermark or an exact message set');if(args.messageId!==undefined)throw Error('Choose messageId or messageIds');const ids=[...new Set<string>(args.messageIds)];if(ids.some(id=>!idx.byId.has(id)))throw Error('Unknown group message');const max=Math.max(...ids.map(id=>idx.byId.get(id)!.sequence));advanceGroupRead(group.id,max,undefined,ids);acknowledgeGroupReplies(group.id,max,undefined,ids);return {acknowledged:true,messageIds:ids}}const message=idx.byId.get(String(args.messageId))
 if(!message)throw Error('Unknown group message')
 if(args.topicId&&(message.topicId??'general')!==args.topicId)throw Error('Message is not in this topic')
 const sequence=advanceGroupRead(group.id,message.sequence,args.topicId,args.exact?[message.id]:undefined)!
 acknowledgeGroupReplies(group.id,args.topicId||args.exact?message.sequence:sequence,args.topicId,args.exact?[message.id]:undefined)
 return {acknowledged:true,messageId:message.id}
}
export function chatContext(args:Record<string,any>){
 authorize('chat.context');fields(args,['id','messageId']);const group=project(requireGroupReadOnly(args.id,true)),idx=chatMessageIndex(group.id),all=visibleGroupMessages(group.id).slice(-20).map(message=>projectGroupQuote(group.id,message))
 const selected=args.messageId===undefined?undefined:idx.byId.get(args.messageId);if(args.messageId!==undefined&&(!selected||!canReadGroupMessage(selected)))throw Error('Unknown group message')
 const message=selected?projectGroupQuote(group.id,selected):undefined
 if(group.bot)return {group,message,policy:{guidance:BOT_WORKER_GUIDANCE},recentMessages:all.slice(-20),privateDetails:'External Worker native history; no Company employee context or credentials are injected.'}
 const caller=callerEmployee(),delivery=caller&&message?.deliveries.find(delivery=>delivery.employeeId===caller.id)
 return {group,message,...(!caller||group.memberIds.includes(caller.id)?{workspace:workspaceForMember('group:'+group.id,caller?.id)}:{}),policy:GROUP_PUBLISH_POLICY,...(message&&delivery?{acknowledgment:acknowledgmentPolicy(group,message,delivery)}:{}),recentMessages:all.slice(-20),privateDetails:'Use the original employee conversation for full work details. Group membership never grants access to other private conversations.'}
}
export function updateChatDelivery(employeeId:string,context:ChatTaskContext|undefined,patch:Partial<ChatDelivery>,onlyPending=false){
 if(!context||!catalogReadOnly().groups.some(group=>group.id===context.groupId))return
 const idx=chatMessageIndex(context.groupId),all=idx.messages,at=idx.indexById.get(context.messageId)
 const message=at!==undefined?all[at]:undefined
 if(!message||at===undefined)return
 const delivIdx=message.deliveries.findIndex(item=>item.employeeId===employeeId)
 if(delivIdx<0)return
 const delivery=message.deliveries[delivIdx]
 const next=nextDelivery(delivery,patch,onlyPending);if(!next)return
 const nextDeliveries=message.deliveries.slice()
 nextDeliveries[delivIdx]={...delivery,...next}
 const nextAll=all.slice()
 nextAll[at]={...message,deliveries:nextDeliveries}
 saveChatMessages(context.groupId,nextAll,'coalesced')
 emit(context.groupId,undefined,context.messageId,'receipt')
}
/** Group context reaches only a frozen recipient's existing session, with the original sender. */
export function chatTaskPrompt(context:ChatTaskContext|undefined,employeeId:string,delegation:Delegation|undefined,text:string,reading=false,options?:{steered?:boolean}){
 if(!context)return text
 const group=catalogReadOnly().groups.find(group=>group.id===context.groupId),idx=chatMessageIndex(context.groupId),stored=idx.byId.get(context.messageId)
 const recipient={kind:'agent' as const,employeeId}
 if(!group||!group.memberIds.includes(employeeId)||!stored?.deliveries.some(delivery=>delivery.employeeId===employeeId)||!canReadGroupMessage(stored,recipient)||!delegation||!authorEquals(stored.author,delegation.requestedBy)&&!(delegation.groupRetry?.groupId===context.groupId&&delegation.groupRetry.messageId===context.messageId))throw Error('Group membership or message routing is no longer valid')
 const message=projectGroupQuote(group.id,stored,recipient)
 if(message.author.kind==='agent'&&!isAppAdministrator(message.author)&&!group.memberIds.includes(message.author.employeeId))throw Error('Group sender is no longer a member')
 // append validated this immutable quote; a later source correction must not invalidate accepted work.
 if(message.replyQuote&&!message.reply&&(!message.replyTo||!idx.byId.has(message.replyTo)))throw Error('Unknown group reply target')
 const original=message.replyTo&&!message.reply?idx.byId.get(message.replyTo):undefined
 const delivery=message.deliveries.find(item=>item.employeeId===employeeId)
 const addressedTo=[...new Set([...message.mentions,...(original?.author.kind==='agent'?[original.author.employeeId]:[]),...(delivery?.mode==='work'?[employeeId]:[])])].filter(id=>group.memberIds.includes(id))
 const reply=message.reply??(original?{id:original.id,author:original.author,authorName:original.authorName,text:message.replyQuote?.text??original.text,...(message.replyQuote?{quote:message.replyQuote}:{})}:undefined)
 const reassignMeta=delivery?.reassignedFrom?{reassignedFrom:delivery.reassignedFrom,...(delivery.reassignNote?{reassignNote:delivery.reassignNote}:{})}:undefined
 const rawAck=chatAcknowledgmentPolicy(context,employeeId)
 const acknowledgment=options?.steered&&!rawAck.acknowledged?{...rawAck,acknowledged:true}:rawAck
 const workReplyMeta=delivery?.mode==='work'&&!acknowledgment.muted?{replyTool:'aexus_bot_discussion_post',replyNote:'silent-only applies only to the read receipt; publish your visible group reply via aexus_bot_discussion_post or chat.post'}:{}
 const base='from [group: '+group.name+']\n[Group request]\n'+JSON.stringify({conversationType:'group',conversationId:group.id,groupId:group.id,groupName:group.name,messageId:message.id,sequence:message.sequence,sender:message.authorName,author:message.author,createdAt:message.createdAt,broadcast:!!message.broadcast,topicId:message.topicId??'general',...(options?.steered?{steered:true}:{}),...(message.pollId?{interactive:{command:'chat.poll-get',args:{id:group.id,pollId:message.pollId},voteCommand:'chat.poll-vote'}}:{}),...(message.checklistId?{interactive:{command:'chat.checklist-get',args:{id:group.id,checklistId:message.checklistId},updateCommand:'chat.checklist-check'}}:{}),addressedTo,directlyAddressed:addressedTo.includes(employeeId),acknowledgment,...workReplyMeta,...(reassignMeta?{reassignment:reassignMeta}:{}),...(reply?{replyTo:message.replyTo,reply}:{})})+'\n'+text+(delivery?.reassignNote?`\n[Handoff note]: ${delivery.reassignNote}`:'')
 if(reading)return base
 return base
}
type PrepareGroupAttachments=(employee:string,groupId:string,message:ChatMessage)=>Promise<{images:string[];files:string[]}>
const sending=new SingleFlight<ChatMessage>()
const chatContextFor=(groupId:string,message:Pick<ChatMessage,'id'|'topicId'>):ChatTaskContext=>({groupId,messageId:message.id,...(message.topicId&&message.topicId!=='general'?{topicId:message.topicId}:{})})
/** The shared lifecycle retains this source's membership, attachments and work policy. */
function routeChatMessage(group:ChatGroup,message:ChatMessage,delegations:Map<string,Delegation>,prepare?:PrepareGroupAttachments,recipientIds?:string[],mode:'enqueue'|'steer'='enqueue'):Promise<ChatMessage>{
 const caller=requestContext(),context=chatContextFor(group.id,message)
 return sending.run(message.id,async()=>{
  await routeRecipients({context,recipients:message.deliveries.filter(delivery=>!recipientIds||recipientIds.includes(delivery.employeeId)),concurrency:3,
   scope:target=>({delegation:delegations.get(target.employeeId)??{requestedBy:message.author,requestId:caller.requestId,credentialHash:caller.credentialHash,groupNotice:{...context,employeeId:target.employeeId}}}),
   validate:(id,delegation)=>{validateDelegation(delegation,id);chatTaskPrompt(context,id,delegation,message.text)},
   input:()=>({text:sharedUploadNotice(message.text,message.attachments)}),
   ...(mode==='steer'?{
    steer:async(id,delegation,input)=>{
     const {canSteerGroupMember,steerChatMessage}=await import('./sessions')
     if(!canSteerGroupMember(id,group.id,context.topicId).ok)return null
     validateDelegation(delegation,id)
     const prompt=chatTaskPrompt(context,id,delegation,input.text,false,{steered:true})
     try{return await steerChatMessage(id,context,prompt,input.text,delegation)}
     catch{return null}
    }
   }:{}),
   update:(id,patch,onlyPending)=>updateChatDelivery(id,context,patch,onlyPending)
  })
  return chatMessageIndex(group.id).byId.get(message.id)!
 })
}
export async function sendChatMessage(args:Record<string,any>,prepare?:PrepareGroupAttachments,recipientIds?:string[],card?:{pollId?:string;checklistId?:string}):Promise<ChatMessage>{
 authorize('chat.send');fields(args,['id','text','mentions','mode','clientMessageId','replyTo','replyQuote','replyConversation','replyTextOnly','crossReply','images','files','layout','topicId'])
 const mode:'enqueue'|'steer'=args.mode===undefined?'enqueue':args.mode==='enqueue'||args.mode==='steer'?args.mode:(()=>{throw Error('Use enqueue or steer for group delivery mode')})()
 if(mode==='steer'){
  requireAppAdministrator()
  if(attachmentPaths(args.images).length||attachmentPaths(args.files).length)throw Error('Queue attachments instead of steering them')
  if(typeof args.text!=='string'||!args.text.trim())throw Error('Provide non-empty text to steer')
 }
 const store=readStoreReadOnly(),group=project(requireGroupReadOnly(args.id),undefined,store),mention=args.mentions??[]
 if(isBotChannel(group))throw Error('Channels are read-only for users; employees publish here, and you can message them in a group or private chat')
 if(mention!=='all'&&(!Array.isArray(mention)||mention.some(id=>typeof id!=='string')))throw Error('Mentions must be employee IDs or all')
 const principal=requestContext().principal,clientId=messageKey(args.clientMessageId),inputBroadcast=isAppAdministrator(principal)&&Array.isArray(mention)&&mention.length===0
 const idx=chatMessageIndex(group.id),history=idx.messages,previous=history.find(message=>message.clientMessageId===clientId&&authorEquals(message.author,principal))
 const original=args.replyTo&&!args.crossReply?idx.byId.get(String(args.replyTo)):undefined
 const mentionedOnly=principal.kind==='operator'&&groupMessagePolicy(group.details?.messagePolicy).userMessages==='mentioned'
 const replyTarget=!mentionedOnly&&isAppAdministrator(principal)&&original?.author.kind==='agent'&&group.memberIds.includes(original.author.employeeId)?original.author.employeeId:undefined
 const broadcast=inputBroadcast&&!replyTarget&&!mentionedOnly
 if(previous){
  if(previous.broadcast&&!inputBroadcast)throw Error('Client message ID already used with different content')
  const retried=(await append(group,args,mention==='all'?previous.mentions:[...new Set<string>(mention)],'message',!!previous.broadcast,[],false,card,mode)).message
  return sending.get(retried.id)??retried
 }
 const explicit=mention==='all'?group.memberIds:[...new Set<string>(mention)]
 for(const id of explicit)if(!group.memberIds.includes(id))throw Error('Mentioned employee is not a group member: '+id)
 const targets=groupMessageAudience(group,principal,explicit)??(broadcast?group.memberIds:[...new Set([...explicit,...(replyTarget?[replyTarget]:[])])])
 const delegations=new Map<string,Delegation>()
 for(const id of targets){
  const card=store.sessions.find(card=>card.id===id&&!card.deleting)
  if(!card||!employeeReady(card))throw Error('Mentioned employee is not ready: '+id)
  delegations.set(id,delegationFor(id))
 }
 const appended=await append(group,args,explicit,'message',broadcast,targets,false,card,mode)
 if(!appended.created)return appended.message
 return routeChatMessage(group,appended.message,delegations,prepare,recipientIds,mode)
}
/** User/Secretary: promote a queued group message into active steer-capable recipient turns without republishing or duplicating queued work. */
export async function steerChatGroupMessage(args:Record<string,any>){
 authorize('chat.steer');requireAppAdministrator();validateApiArguments('chat.steer',args);fields(args,['id','messageId','employeeIds'])
 const pending=sending.get(String(args.messageId));if(pending)await pending
 requestContext().signal?.throwIfAborted();authorize('chat.steer');requireAppAdministrator()
 const group=requireGroupReadOnly(args.id),idx=chatMessageIndex(group.id),all=idx.messages,at=idx.indexById.get(String(args.messageId))
 const message=at!==undefined?all[at]:undefined
 if(group.bot)throw Error('External Worker delivery does not support steering')
 if(isBotChannel(group))throw Error('Channels are read-only for users and do not support steering')
 if(!message||message.deletedAt||at===undefined||!canReadGroupMessage(message))throw Error('Restore the message before steering deliveries')
 if(message.attachments?.length)throw Error('Queue attachments instead of steering them')
 if(!message.text.trim())throw Error('Provide non-empty text to steer')
 if(args.employeeIds!==undefined&&(!Array.isArray(args.employeeIds)||!args.employeeIds.length||args.employeeIds.some(id=>typeof id!=='string'||!message.deliveries.some(delivery=>delivery.employeeId===id))))throw Error('Choose original message recipients')
 const requested=message.deliveries.filter(delivery=>!args.employeeIds||args.employeeIds.includes(delivery.employeeId))
 const {canSteerGroupMember,steerChatMessage}=await import('./sessions')
 const steeredEmployeeIds:string[]=[],skippedEmployeeIds:string[]=[],skipped:{employeeId:string;reason:string}[]=[]
 const caller=requestContext(),context=chatContextFor(group.id,message)
 for(const delivery of requested){
  const id=delivery.employeeId
  if(!steerableChatDelivery(delivery)){
   if(args.employeeIds){
    skippedEmployeeIds.push(id)
    skipped.push({employeeId:id,reason:delivery.mode==='awareness'?'Awareness recipients cannot be steered':'Delivery is '+delivery.status+', not queued'})
   }
   continue
  }
  if(!group.memberIds.includes(id)){skippedEmployeeIds.push(id);skipped.push({employeeId:id,reason:'No longer a group member'});continue}
  const check=canSteerGroupMember(id,group.id,context.topicId)
  if(!check.ok){skippedEmployeeIds.push(id);skipped.push({employeeId:id,reason:check.reason});continue}
  try{
   const delegation:Delegation={...delegationFor(id),groupRetry:context}
   validateDelegation(delegation,id)
   const prompt=chatTaskPrompt(context,id,delegation,message.text,false,{steered:true})
   const steered=await steerChatMessage(id,context,prompt,message.text,delegation,{queueId:delivery.queueId,requireQueued:true})
   const now=Date.now()
   updateChatDelivery(id,context,{status:steered.settled?.status??'running',...(steered.settled?.error?{error:steered.settled.error}:{}),sessionId:steered.sessionId,taskId:steered.taskId,deliveredAt:now,readAt:now,steeredAt:now,steeredBy:caller.principal})
   steeredEmployeeIds.push(id)
  }catch(error){
   skippedEmployeeIds.push(id)
   skipped.push({employeeId:id,reason:(error as Error).message})
  }
 }
 return {message:chatMessageIndex(group.id).byId.get(message.id)??message,steeredEmployeeIds,skippedEmployeeIds,skipped}
}
/** Explicit recovery never republishes text/files or replays a recipient that already began a native turn. */
export async function retryChatMessage(args:Record<string,any>){
 authorize('chat.retry');requireAppAdministrator();fields(args,['id','messageId','employeeIds'])
 const pending=sending.get(String(args.messageId));if(pending)await pending
 requestContext().signal?.throwIfAborted();authorize('chat.retry');requireAppAdministrator()
 const group=requireGroupReadOnly(args.id),idx=chatMessageIndex(group.id),all=idx.messages,at=idx.indexById.get(String(args.messageId))
 const message=at!==undefined?all[at]:undefined
 if(group.bot)throw Error('External Worker delivery uses its native send receipt')
 if(!message||message.deletedAt||at===undefined||!canReadGroupMessage(message))throw Error('Restore the message before retrying deliveries')
 if(args.employeeIds!==undefined&&(!Array.isArray(args.employeeIds)||!args.employeeIds.length||args.employeeIds.some(id=>typeof id!=='string'||!message.deliveries.some(delivery=>delivery.employeeId===id))))throw Error('Choose original message recipients')
 const selected=message.deliveries.filter(delivery=>(!args.employeeIds||args.employeeIds.includes(delivery.employeeId))&&retryableChatDelivery(delivery))
 const retried:string[]=[],skipped:string[]=[],delegations=new Map<string,Delegation>(),caller=requestContext(),context=chatContextFor(group.id,message)
 for(const delivery of selected){
  const id=delivery.employeeId,seen=delivery.status!=='interrupted'&&transcriptItemsReadOnly(id).some(item=>item.role==='user'&&item.context?.origin?.kind==='group'&&item.context.origin.id===group.id&&item.context.origin.messageId===message.id)
  if(!group.memberIds.includes(id)||seen){skipped.push(id);continue}
  const delegation:Delegation={...(delivery.mode==='awareness'?{requestedBy:caller.principal,requestId:caller.requestId,credentialHash:caller.credentialHash,groupNotice:{...context,employeeId:id}}:delegationFor(id)),groupRetry:context}
  validateDelegation(delegation,id);chatTaskPrompt(context,id,delegation,message.text)
  delegations.set(id,delegation);retried.push(id)
 }
 if(!retried.length)return {message,retriedEmployeeIds:retried,skippedEmployeeIds:skipped}
 const updated:ChatMessage={...message,deliveries:message.deliveries.map(delivery=>retried.includes(delivery.employeeId)?{employeeId:delivery.employeeId,mode:delivery.mode,status:'pending',retry:{at:Date.now(),by:caller.principal,attempt:(delivery.retry?.attempt??0)+1,previousError:delivery.error}}:delivery)}
 const nextAll=all.slice();nextAll[at]=updated
 await saveChatMessagesAsync(group.id,nextAll);emit(group.id,undefined,updated.id,'receipt')
 const result=await routeChatMessage(group,updated,delegations,undefined,retried)
 return {message:result,retriedEmployeeIds:retried,skippedEmployeeIds:skipped}
}
/** User/Secretary: explicitly hand off a group message task from one recipient to another ready group member. */
export async function reassignChatMessage(args:Record<string,any>){
 authorize('chat.reassign');requireAppAdministrator();fields(args,['id','messageId','fromEmployeeId','toEmployeeId','note'])
 const pending=sending.get(String(args.messageId));if(pending)await pending
 requestContext().signal?.throwIfAborted();authorize('chat.reassign');requireAppAdministrator()
 const group=requireGroupReadOnly(args.id),idx=chatMessageIndex(group.id),all=idx.messages,at=idx.indexById.get(String(args.messageId))
 const message=at!==undefined?all[at]:undefined
 if(group.bot)throw Error('External Worker delivery does not support employee reassignment')
 if(!message||message.deletedAt||at===undefined||!canReadGroupMessage(message))throw Error('Restore the message before reassigning deliveries')
 const fromId=idString(args.fromEmployeeId,'source employee ID'),toId=idString(args.toEmployeeId,'target employee ID')
 if(fromId===toId)throw Error('Choose a different group member to reassign to')
 const fromDelivery=message.deliveries.find(delivery=>delivery.employeeId===fromId)
 if(!fromDelivery)throw Error('Source employee is not a recipient of this message')
 if(!group.memberIds.includes(toId))throw Error('Target employee is not a member of this group: '+toId)
 if(!canReadGroupMessage(message,{kind:'agent',employeeId:toId}))throw Error('The target is outside this message’s audience. Send a new message mentioning them.')
 const targetCard=readStoreReadOnly().sessions.find(card=>card.id===toId&&!card.deleting)
 if(!targetCard||!employeeReady(targetCard))throw Error('Target employee is not ready: '+toId)
 const note=typeof args.note==='string'&&args.note.trim()?args.note.trim().slice(0,500):undefined
 const caller=requestContext(),now=Date.now(),context=chatContextFor(group.id,message)
 const delegation:Delegation={...delegationFor(toId),groupRetry:context}
 validateDelegation(delegation,toId)
 const existingTarget=message.deliveries.find(delivery=>delivery.employeeId===toId)
 const nextTarget:ChatDelivery={
  employeeId:toId,
  mode:'work',
  status:'pending',
  reassignedFrom:fromId,
  reassignedAt:now,
  ...(note?{reassignNote:note}:{}),
  retry:{at:now,by:caller.principal,attempt:(existingTarget?.retry?.attempt??0)+1,...(fromDelivery.error?{previousError:fromDelivery.error}:{})},
 }
 let nextDeliveries=message.deliveries.map(delivery=>{
  if(delivery.employeeId===fromId)return {...delivery,reassignedTo:toId,reassignedAt:now}
  if(delivery.employeeId===toId)return nextTarget
  return delivery
 })
 if(!existingTarget)nextDeliveries=[...nextDeliveries,nextTarget]
 const nextMentions=message.mentions.includes(toId)?message.mentions:[...message.mentions,toId]
 const updated:ChatMessage={...message,deliveries:nextDeliveries,mentions:nextMentions}
 const nextAll=all.slice();nextAll[at]=updated
 await saveChatMessagesAsync(group.id,nextAll)
 chatTaskPrompt(context,toId,delegation,updated.text)
 emit(group.id,undefined,updated.id,'receipt')
 const delegations=new Map<string,Delegation>([[toId,delegation]])
 const result=await routeChatMessage(group,updated,delegations,undefined,[toId])
 return {message:result,fromEmployeeId:fromId,toEmployeeId:toId}
}
/** A group storage failure must not prevent private history persistence or engine cleanup. */
export function recordChatDelivery(...args:Parameters<typeof updateChatDelivery>){
 try{updateChatDelivery(...args)}catch(error){console.error('[Group delivery update failed]',(error as Error).message)}
}
/** Recover the summary projection, but never replay uncertain model requests after a restart. */
export function recoverChatDeliveries(){
 let store:Catalog
 try{store=catalog()}catch(error){console.error('[Group catalog unavailable]',(error as Error).message);return}
 let indexChanged=false
 for(const group of store.groups){try{
  const ro=messagesReadOnly(group.id)
  let changed=false
  const nextAll=ro.map(message=>{
   if(!message.deliveries.some(d=>['pending','routing','queued','running'].includes(d.status)))return message
   changed=true
   return {...message,deliveries:message.deliveries.map(d=>['pending','routing','queued','running'].includes(d.status)?{...d,status:'interrupted' as const,error:'Core restarted while running. Click Retry to resume.'}:d)}
  })
  if(changed)saveChatMessages(group.id,nextAll,'coalesced')
  const last=nextAll.at(-1)
  let incoming=0
  for(let i=nextAll.length-1;i>=0;i--){if(nextAll[i].author.kind==='agent'){incoming=nextAll[i].sequence;break}}
  if(last&&(group.lastMessage?.sequence!==last.sequence||group.lastIncomingSequence!==incoming)){
   group.lastMessage=groupMessagePreview(last);group.lastIncomingSequence=incoming;group.revision++;indexChanged=true
  }
 }catch(error){console.error('[Group history unavailable]',group.id,(error as Error).message)}}
 if(indexChanged)atomicJson(indexFile,store,true,'background')
}

/** Static notice publication never routes employee deliveries or invokes an engine. */
export function publishGroupNotice(id:string,text:string,publisherId:string,notice:NoticeReceipt){
 const group=requireConversation('group:'+id,'admin',{kind:'agent',employeeId:publisherId}).group!,all=messagesReadOnly(id),messageId='gm_'+notice.occurrenceId
 let message=all.find(message=>message.id===messageId)
 if(!message){const card=readStoreReadOnly().sessions.find(card=>card.id===publisherId&&!card.deleting)!,author={kind:'agent' as const,employeeId:publisherId},audience=groupMessageAudience(group,author,[]);message={id:messageId,sequence:(all.at(-1)?.sequence??0)+1,createdAt:Date.now(),author,authorName:card.title,authorAvatar:card.avatar??(card.engine==='codex'?'robot':'cat'),...(card.color?{authorColor:card.color}:{}),text,...(audience!==undefined?{audience}:{}),...(groupDetails(group.details,group.id).autoDeleteSeconds?{expiresAt:Date.now()+groupDetails(group.details,group.id).autoDeleteSeconds*1000}:{}),kind:'message',mentions:[],deliveries:[],notice,clientMessageId:notice.occurrenceId,fingerprint:createHash('sha256').update(text).digest('hex')};saveChatMessages(id,[...all,message],'coalesced')}
 const published=message
 if(!group.lastMessage||group.lastMessage.sequence<published.sequence)mutateGroup(id,value=>{value.lastMessage=groupMessagePreview(published);value.topicIncoming??={general:value.lastIncomingSequence};value.topicIncoming.general=Math.max(value.topicIncoming.general??0,published.sequence);value.lastIncomingSequence=Math.max(value.lastIncomingSequence,published.sequence)})
 emit(id,undefined,messageId,'published');return published
}
