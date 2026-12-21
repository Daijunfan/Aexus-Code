import {validateMessageImages} from '../shared/message-inline-images'
import {synthesizeLayoutText,validateMessageLayout} from '../shared/message-layout'
import {imageDimensions} from './image-dimensions'
import {normalizeGroupStorageInput,prepareGroupStorage} from './group-storage'
import {assertGroupNotMigrating} from './storage-migration'
import {validateApiArguments} from './api-contract'
import {groupDetails} from '../shared/group-collaboration'
import {groupCollaborationVersion,groupContentAnnotations,validateGroupDraftScope as validateTopic,requireGroupPosting} from './group-collaboration'
import {BOT_WORKER_GUIDANCE} from '../shared/bot-workers'
import {botGroup,botRequest,readBotFile} from './bot-workers'
import {requireConversation,moderateConversation,controlChanged} from './conversation-policy'
import {groupRole,type NoticeReceipt} from '../shared/conversation-controls'
import {sharedAttachmentPaths,sharedAttachments,conversationFileEndpoint,workspaceForMember,sharedFileIO} from './conversation-workspaces'
import {WORKSPACE_FILE_PREFIX} from '../shared/conversation-workspaces'
import {removeIndexedConversation} from './message-index-client'
import {withGroupFileMutation} from './group-file-mutations'
import fs from 'node:fs'
import {workspaceFiles} from './files'
import {attachmentPaths,attachmentInfo,type MessageAttachment} from '../shared/message-attachments'
import {quoteShape,validateQuote} from '../shared/message-quotes'
import {randomUUID,createHash} from 'node:crypto'
import {join} from 'node:path'
import {readJson} from './atomic-file'
import {readStoreReadOnly,type Store} from './store'
import {authorize,canControl,callerEmployee,requestContext,delegationFor,validateDelegation,isAppAdministrator,requireAppAdministrator} from './authorization'
import {employeeReady,type StoredSession} from '../shared/types'
import type {Delegation,PrincipalRef} from '../shared/management'
import {GROUP_PUBLISH_POLICY,MAX_AGENT_RELAY_DEPTH,groupHasUnread,isBotChannel,effectiveChatMute,emptyAgentPost,type ChatGroup,type ChatGroupView,type ChatMessage,type ChatPostResponse,type ChatRoutingNote,type ChatAcknowledgment} from '../shared/chat-groups'
export {effectiveChatMute} from '../shared/chat-groups'
import {directory,catalogReadOnly,mutateCatalogGroup,persistCatalog,groupId,chatHistoryVersion,messagesReadOnly,saveChatMessages,saveChatMessagesAsync,flushGroupIfNotInFlight,cancelGroupPersist,reviveGroupCache,chatMessageIndex,chatMessageById,threadReplyCounts,saveChatDelivery,effectiveAgentRelayDepth,advanceGroupRead,emitChatChange as emit,type Catalog,type StoredChatGroup} from './chat-group-store'
import {recordGroupReply,acknowledgeGroupReplies} from './reply-receipts'
import {effectiveGroupMessagePolicy,filterGroupAudience,canReadGroupMessage,groupMessageAudience,groupMessagePreview,projectGroupQuote,visibleGroupMessages} from './group-visibility'
import {
  acknowledgmentPolicy,
  bindGroupDeliveryHost,
  chatAcknowledgmentPolicy,
  chatTaskPrompt,
  reassignChatMessage,
  recordChatDelivery,
  recoverChatDeliveries,
  retryChatMessage,
  routeChatMessage,
  sendChatMessage,
  steerChatGroupMessage,
  updateChatDelivery,
  type ActiveCardLookup,
  type PrepareGroupAttachments,
} from './group-delivery-ops'
export {setChatEmitter} from './chat-group-store'
export {
  chatAcknowledgmentPolicy,
  chatTaskPrompt,
  reassignChatMessage,
  recordChatDelivery,
  recoverChatDeliveries,
  retryChatMessage,
  sendChatMessage,
  steerChatGroupMessage,
  updateChatDelivery,
}
const idString=(value:unknown,label:string)=>{if(typeof value!=='string'||!value.trim()||value!==value.trim())throw Error('Provide a valid '+label);return value}
const operator=requireAppAdministrator
const fields=(args:Record<string,any>,allowed:string[])=>{for(const key of Object.keys(args))if(args[key]!==undefined&&!allowed.includes(key))throw Error('Unknown chat field: '+key)}
const activeCardLookupCache=new WeakMap<readonly StoredSession[],ActiveCardLookup>()
function activeCardsById(store:Readonly<Store>):ActiveCardLookup{
 let hit=activeCardLookupCache.get(store.sessions)
 if(hit)return hit
 const map=new Map<string,{card:StoredSession;order:number}>()
 let order=0
 for(const card of store.sessions){
  if(!card.deleting)map.set(card.id,{card,order:order++})
 }
 activeCardLookupCache.set(store.sessions,map)
 return map
}
function groupMemberCards(group:Pick<ChatGroup,'memberIds'>,cardById:ActiveCardLookup):StoredSession[]{
 const matched:Array<{card:StoredSession;order:number}>=[]
 const seen=new Set<string>()
 for(const id of group.memberIds){
  if(seen.has(id))continue
  seen.add(id)
  const hit=cardById.get(id)
  if(hit)matched.push(hit)
 }
 if(matched.length>1)matched.sort((a,b)=>a.order-b.order)
 return matched.map(item=>item.card)
}
function findGroup(store:Catalog,id:unknown){
 const group=store.groups.find(group=>group.id===groupId(id));if(!group)throw Error('Unknown chat group')
 const caller=callerEmployee();if(caller&&!isAppAdministrator()&&!group.memberIds.includes(caller.id))throw Error('Not a member of this chat group')
 return group
}
function requireGroupReadOnly(id:unknown,_administrative=false){return findGroup(catalogReadOnly(),id)}
function project(group:ChatGroup,topicId?:string,store:Readonly<Store>=readStoreReadOnly(),cardById:ActiveCardLookup=activeCardsById(store)):ChatGroupView{
 const cards=groupMemberCards(group,cardById)
 const {creation,joinReceipts,...value}=group as StoredChatGroup
 if(value.lastMessage&&!canReadGroupMessage(value.lastMessage)){
  const last=visibleGroupMessages(group.id).at(-1)
  value.lastMessage=last?groupMessagePreview(last):undefined
 }
 return {...value,memberIds:cards.map(card=>card.id),members:cards.map(card=>({conversationRole:groupRole(group,card.id),id:card.id,title:card.title,managementRole:card.managementRole??'employee',avatar:card.avatar,engine:card.engine,mutedUntil:effectiveChatMute(group,card.id)})),...(topicId?{readSequence:Math.max(group.readSequence,group.topicRead?.[topicId]??0)}:{}),unread:topicId?(group.topicIncoming?.[topicId]??(topicId==='general'?group.lastIncomingSequence:0))>Math.max(group.readSequence,group.topicRead?.[topicId]??0):groupHasUnread(group)}
}
function mutateGroup(id:string,change:(group:ChatGroup)=>void){
 const updated=mutateCatalogGroup(id,group=>{change(group);group.revision++;group.updatedAt=Date.now()});if(!updated)throw Error('Unknown chat group')
 emit(id);return updated
}
function memberIds(input:unknown,store:Readonly<Store>=readStoreReadOnly()){
 if(!Array.isArray(input)||input.some(id=>typeof id!=='string'))throw Error('Members must be an array of employee IDs')
 const ids=[...new Set(input)]
 if(ids.length>200)throw Error('A group supports up to 200 employees')
 const activeIds=activeCardsById(store)
 for(const id of ids)if(!activeIds.has(id))throw Error('Unknown employee: '+id)
 return ids
}
export function listChatGroups(args:Record<string,any>={}){
 authorize('chat.list')
 fields(args,['kind'])
 if(args.kind!==undefined&&args.kind!=='group'&&args.kind!=='channel')throw Error('Choose group or channel')
 const caller=callerEmployee(),store=readStoreReadOnly(),cardById=activeCardsById(store),admin=isAppAdministrator()
 return catalogReadOnly().groups.filter(group=>{
  if(!admin&&caller&&!group.memberIds.includes(caller.id))return false
  if(args.kind!==undefined){
   if(group.bot)return false
   return (group.kind??'group')===args.kind
  }
  return true
 }).map(group=>project(group,undefined,store,cardById))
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
 const current=catalogReadOnly();if(key){const accepted=current.groups.find(value=>value.creation?.key===key&&JSON.stringify(value.creation!.caller)===JSON.stringify(principal));if(accepted){if(accepted.creation!.fingerprint!==fingerprint)throw Error('clientRequestId already used with different group settings');return project(requireGroupReadOnly(accepted.id))}}
 reviveGroupCache(group.id);group.storage=storage;persistCatalog([...current.groups,group],'background');emit(group.id);return project(group)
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
 authorize('chat.delete',{id});requireConversation('group:'+id,'owner');const group=requireGroupReadOnly(id,true),nextGroups=catalogReadOnly().groups.filter(item=>item.id!==group.id)
 flushGroupIfNotInFlight(group.id)
 cancelGroupPersist(group.id)
 persistCatalog(nextGroups,'background');removeIndexedConversation('group:'+group.id);emit(group.id);controlChanged('group:'+group.id);return {removed:true,id:group.id}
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
export function readChatMessage(id:string,messageId:string){
 authorize('chat.history')
 const group=requireGroupReadOnly(id,true),message=chatMessageById(group.id,messageId)
 return message&&canReadGroupMessage(message)?projectGroupQuote(group.id,message):undefined
}
function historyPage(group:ChatGroup,page:readonly ChatMessage[],visible:readonly ChatMessage[],allCounts?:ReadonlyMap<string,number>){
 if(!page.length)return []
 const counts=allCounts??threadReplyCounts(visible),annotation=groupContentAnnotations(group)
 return page.map(m=>({...projectGroupQuote(group.id,m),...annotation(m.id),...(counts.has(m.id)?{replyCount:counts.get(m.id)}:{})}))
}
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
 const filtered=filterGroupAudience(source,actor)
 let pageRaw:readonly ChatMessage[],nextBefore:number|null
 if(args.around!==undefined){
  let index=-1
  if(filtered!==source){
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
 return {messages:historyPage(group,pageRaw,filtered,filtered===source?idx.replyCounts:undefined),nextBefore}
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
 const visible=filterGroupAudience(source,actor)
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
 return {messages:historyPage(group,pageRaw,visible,visible===source?idx.replyCounts:undefined),total:matches.length,nextBefore}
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
bindGroupDeliveryHost({activeCardsById,requireGroupReadOnly,project,append})

async function appendMessage(group:ChatGroup,args:Record<string,any>,targets:string[],kind:ChatMessage['kind'],broadcast=false,workTargets:string[]=[],acknowledgment=false,card?:{pollId?:string;checklistId?:string},mode:'enqueue'|'steer'='enqueue'){
 const principal=requestContext().principal,clientMessageId=messageKey(args.clientMessageId),quote=args.replyQuote===undefined?undefined:quoteShape(args.replyQuote)
 const fingerprintFor=(text:string,attachments:Pick<MessageAttachment,'path'|'bytes'|'kind'>[],layout?:import('../shared/message-layout').MessageLayout,legacyView=false)=>createHash('sha256').update(JSON.stringify([text,broadcast?[]:[...targets].sort(),kind,args.replyTo??null,...(legacyView?[null]:[]),...(quote?[quote]:[]),...(args.replyConversation?[args.replyConversation,!!args.replyTextOnly]:[]),...(attachments.length?[attachments.map(file=>[file.path,file.bytes,file.kind])]:[]),...(layout?[layout]:[]),...(args.topicId&&args.topicId!=='general'?[args.topicId]:[]),...(card?[card]:[]),...(mode==='steer'?['steer']:[])])).digest('hex')
 if(principal.kind==='agent'&&(args.images?.length||args.files?.length)){
  const ref='group:'+group.id
  args={...args,images:sharedAttachmentPaths(ref,args.images),files:sharedAttachmentPaths(ref,args.files)}
 }
 const previous=messagesReadOnly(group.id).find(message=>message.clientMessageId===clientMessageId&&authorEquals(message.author,principal))
 if(previous){
  const paths=[...attachmentPaths(args.images).map(path=>({path,kind:'image' as const})),...attachmentPaths(args.files).map(path=>({path,kind:'file' as const}))]
  const original=paths.length?(previous.attachments??readJson<Record<string,{message:ChatMessage}>>(join(directory,group.id+'-removed.json'),()=>({}))[previous.id]?.message.attachments??[]):[],snapshot=paths.map((file,index)=>({...file,bytes:original[index]?.bytes??0}))
  const retryLayout=validateMessageLayout(args.layout,attachmentPaths(args.images).length,attachmentPaths(args.files).length)
  const rawRetryText=typeof args.text==='string'?args.text:''
  const text=messageText(synthesizeLayoutText(rawRetryText,retryLayout),paths.length>0,!isAppAdministrator(principal)?GROUP_PUBLISH_POLICY.maxCharacters:64000)
  if(previous.fingerprint!==fingerprintFor(text,snapshot,retryLayout)&&previous.fingerprint!==fingerprintFor(text,snapshot,retryLayout,true))throw Error('Client message ID already used with different content')
  return {message:previous,created:false}
 }
 if(args.images?.length||args.files?.length)assertGroupNotMigrating(group.id)
 const attachments=await groupAttachments(group.id,args.images,args.files)
 group=requireGroupReadOnly(group.id)
 const imageCount=attachments.filter(file=>file.kind==='image').length
 const layout=validateMessageLayout(args.layout,imageCount,attachments.length-imageCount)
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
  mutateCatalogGroup(group.id,current=>{
   if(!current.lastMessage)return false
   current.lastMessage.text=Array.from(text||updated.attachments!.map(file=>file.name).join(', ')).slice(0,240).join('')
   current.lastMessage.author=updated.author
   current.revision++
  },'background')
 }
 emit(group.id,updated.id);return updated
}
function acknowledgeDelivery(group:ChatGroup,messageId:unknown,employeeId:string,ackMessageId?:string):ChatAcknowledgment{
 const message=chatMessageById(group.id,idString(messageId,'request message ID'))
 const delivIdx=message?.deliveries.findIndex(d=>d.employeeId===employeeId)??-1
 const delivery=message?.deliveries[delivIdx]
 if(!message||!delivery)throw Error('Only a routed recipient can acknowledge this group request')
 const changed=delivery.readAt===undefined||delivery.deliveredAt===undefined||!!ackMessageId&&!delivery.ackMessageId,now=Date.now()
 const deliveredAt=delivery.deliveredAt??now,readAt=delivery.readAt??now,finalAckId=delivery.ackMessageId??ackMessageId
 if(changed)saveChatDelivery(group.id,message,delivIdx,{...delivery,deliveredAt,readAt,...(finalAckId?{ackMessageId:finalAckId}:{})})
 return {acknowledged:true,groupId:group.id,messageId:message.id,employeeId,deliveredAt,readAt,...(finalAckId?{ackMessageId:finalAckId}:{})}
}
const MAX_CACHED_ROUTING_NOTES=1024
const cachedPostRoutingNotes=new Map<string,ChatRoutingNote[]>()
function rememberPostRoutingNotes(messageId:string,notes:ChatRoutingNote[]){
 if(!notes.length)return
 cachedPostRoutingNotes.delete(messageId)
 cachedPostRoutingNotes.set(messageId,notes)
 if(cachedPostRoutingNotes.size>MAX_CACHED_ROUTING_NOTES){
  const oldest=cachedPostRoutingNotes.keys().next().value
  if(oldest!==undefined)cachedPostRoutingNotes.delete(oldest)
 }
}
export async function postChatMessage(args:Record<string,any>,acknowledgment=false,prepare?:PrepareGroupAttachments,card?:{pollId?:string;checklistId?:string}):Promise<ChatPostResponse>{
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
 const store=readStoreReadOnly(),cardLookup=activeCardsById(store),projected=project(group,undefined,store,cardLookup)
 const senderCard=principal.kind==='agent'?cardLookup.get(principal.employeeId)?.card:undefined
 const isIdempotentRetry=typeof args.clientMessageId==='string'&&messagesReadOnly(group.id).some(m=>m.clientMessageId===args.clientMessageId&&authorEquals(m.author,principal))
 if(principal.kind==='agent'&&!isIdempotentRetry){
  if(!senderCard||!employeeReady(senderCard))throw Error('Sender employee is not ready')
  if(!isAppAdministrator(principal)&&effectiveChatMute(group,principal.employeeId)!==undefined)throw Error('You are muted in this group; reading and private work remain available')
 }
 for(const id of explicitMentions)if(!projected.memberIds.includes(id))throw Error('Mentioned employee is not a group member: '+id)
 const workTargets:string[]=[]
 const routingNotes:ChatRoutingNote[]=[]
 if(!isIdempotentRetry&&!group.bot&&!isBotChannel(group)&&explicitMentions.length&&kind!=='message'&&!acknowledgment){
  if(principal.kind==='agent'&&effectiveGroupMessagePolicy(group).employeeMessages==='user-and-author'){
   for(const targetId of explicitMentions){
    routingNotes.push({
     employeeId:targetId,
     reason:targetId===principal.employeeId?'self-mention':'policy-user-and-author',
    })
   }
  }else if(groupMessageAudience(group,principal,explicitMentions)?.length!==0){
   const senderCanRelay=principal.kind==='operator'||(!!senderCard&&employeeReady(senderCard)&&(isAppAdministrator(principal)||effectiveChatMute(group,principal.employeeId)===undefined))
   if(senderCanRelay){
    const idx=chatMessageIndex(group.id)
    const agentRelayDepth=effectiveAgentRelayDepth(
     idx,
     typeof args.topicId==='string'?args.topicId:undefined,
     typeof args.replyTo==='string'?args.replyTo:undefined,
     args.crossReply,
     undefined,
     principal.kind==='agent'?principal.employeeId:undefined,
    )
    for(const targetId of explicitMentions){
     if(principal.kind==='agent'&&targetId===principal.employeeId){
      routingNotes.push({employeeId:targetId,reason:'self-mention'})
      continue
     }
     const targetCard=cardLookup.get(targetId)?.card
     if(!targetCard||!employeeReady(targetCard)){
      routingNotes.push({employeeId:targetId,reason:'not-ready'})
      continue
     }
     if(effectiveChatMute(group,targetId)!==undefined){
      routingNotes.push({employeeId:targetId,reason:'muted'})
      continue
     }
     if(principal.kind==='agent'&&!canControl(principal,targetId)){
      const role=targetCard.managementRole
      if((role!==undefined&&role!=='employee')||isAppAdministrator({kind:'agent',employeeId:targetId})){
       routingNotes.push({employeeId:targetId,reason:'cross-authority'})
       continue
      }
     }
     if(agentRelayDepth>=MAX_AGENT_RELAY_DEPTH){
      routingNotes.push({employeeId:targetId,reason:'relay-depth-exceeded'})
      continue
     }
     workTargets.push(targetId)
    }
   }
  }
 }
 const appended=await append(group,args,explicitMentions,kind,false,workTargets,acknowledgment,card),message=appended.message
 if(principal.kind==='agent'&&args.replyTo&&!args.crossReply&&chatMessageIndex(group.id).byId.get(String(args.replyTo))?.deliveries.some(delivery=>delivery.employeeId===principal.employeeId))acknowledgeDelivery(group,args.replyTo,principal.employeeId,message.id)
 if(appended.created){
  rememberPostRoutingNotes(message.id,routingNotes)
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
  return routingNotes.length?{...message,routingNotes}:message
 }
 const initialNotes=cachedPostRoutingNotes.get(message.id)
 return initialNotes?.length?{...message,routingNotes:initialNotes}:message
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
/** Static notice publication never routes employee deliveries or invokes an engine. */
export function publishGroupNotice(id:string,text:string,publisherId:string,notice:NoticeReceipt){
 const group=requireConversation('group:'+id,'admin',{kind:'agent',employeeId:publisherId}).group!,all=messagesReadOnly(id),messageId='gm_'+notice.occurrenceId
 let message=all.find(message=>message.id===messageId)
 if(!message){const card=readStoreReadOnly().sessions.find(card=>card.id===publisherId&&!card.deleting)!,author={kind:'agent' as const,employeeId:publisherId},audience=groupMessageAudience(group,author,[]);message={id:messageId,sequence:(all.at(-1)?.sequence??0)+1,createdAt:Date.now(),author,authorName:card.title,authorAvatar:card.avatar??(card.engine==='codex'?'robot':'cat'),...(card.color?{authorColor:card.color}:{}),text,...(audience!==undefined?{audience}:{}),...(groupDetails(group.details,group.id).autoDeleteSeconds?{expiresAt:Date.now()+groupDetails(group.details,group.id).autoDeleteSeconds*1000}:{}),kind:'message',mentions:[],deliveries:[],notice,clientMessageId:notice.occurrenceId,fingerprint:createHash('sha256').update(text).digest('hex')};saveChatMessages(id,[...all,message],'coalesced')}
 const published=message
 if(!group.lastMessage||group.lastMessage.sequence<published.sequence)mutateGroup(id,value=>{value.lastMessage=groupMessagePreview(published);value.topicIncoming??={general:value.lastIncomingSequence};value.topicIncoming.general=Math.max(value.topicIncoming.general??0,published.sequence);value.lastIncomingSequence=Math.max(value.lastIncomingSequence,published.sequence)})
 emit(id,undefined,messageId,'published');return published
}
