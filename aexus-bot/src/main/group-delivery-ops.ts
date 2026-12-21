import {validateApiArguments} from './api-contract'
import {groupMessagePolicy} from '../shared/group-collaboration'
import {workspaceForMember} from './conversation-workspaces'
import {sharedUploadNotice} from '../shared/conversation-workspaces'
import {SingleFlight} from './single-flight'
import {nextDelivery,routeRecipients,type DeliveryPatch} from './delivery'
import {transcriptItemsReadOnly} from './transcripts'
import {attachmentPaths} from '../shared/message-attachments'
import type {MessageLayout} from '../shared/message-layout'
import {readStoreReadOnly,type Store} from './store'
import {authorize,requestContext,delegationFor,validateDelegation,isAppAdministrator,requireAppAdministrator} from './authorization'
import {employeeReady,type StoredSession} from '../shared/types'
import type {Delegation,PrincipalRef} from '../shared/management'
import {isBotChannel,retryableChatDelivery,steerableChatDelivery,effectiveChatMute,type ChatGroup,type ChatGroupView,type ChatMessage,type ChatDelivery,type ChatTaskContext,type ChatAcknowledgmentPolicy} from '../shared/chat-groups'
import {catalog,catalogReadOnly,persistCatalog,reconcileGroupUnread,messagesReadOnly,saveChatMessages,saveChatMessagesAsync,chatMessageIndex,chatMessageById,saveChatDelivery,emitChatChange as emit,type Catalog,type StoredChatGroup} from './chat-group-store'
import {canReadGroupMessage,groupMessageAudience,groupMessagePreview,projectGroupQuote} from './group-visibility'

export type PrepareGroupAttachments=(employee:string,groupId:string,message:ChatMessage)=>Promise<{images:string[];files:string[]}>
export type ActiveCardLookup=ReadonlyMap<string,{card:StoredSession;order:number}>

type GroupDeliveryHost={
 activeCardsById(store:Readonly<Store>):ActiveCardLookup
 requireGroupReadOnly(id:unknown,administrative?:boolean):StoredChatGroup
 project(group:ChatGroup,topicId?:string,store?:Readonly<Store>,cardById?:ActiveCardLookup):ChatGroupView
 append(
  group:ChatGroup,args:Record<string,any>,targets:string[],kind:ChatMessage['kind'],
  broadcast?:boolean,workTargets?:string[],acknowledgment?:boolean,
  card?:{pollId?:string;checklistId?:string},mode?:'enqueue'|'steer',
 ):Promise<{message:ChatMessage;created:boolean}>
}

let deliveryHost:GroupDeliveryHost|undefined
export function bindGroupDeliveryHost(host:GroupDeliveryHost):void{deliveryHost=host}
function requireHost():GroupDeliveryHost{
 if(!deliveryHost)throw Error('Group delivery host is not initialized')
 return deliveryHost
}

const idString=(value:unknown,label:string)=>{
 if(typeof value!=='string'||!value.trim()||value!==value.trim())throw Error('Provide a valid '+label)
 return value
}
const fields=(args:Record<string,any>,allowed:string[])=>{
 for(const key of Object.keys(args))if(args[key]!==undefined&&!allowed.includes(key))throw Error('Unknown chat field: '+key)
}
const authorEquals=(a:PrincipalRef,b:PrincipalRef)=>
 a.kind===b.kind&&(a.kind==='operator'||(b.kind==='agent'&&a.employeeId===b.employeeId))
const messageKey=(value:unknown)=>{
 const id=value===undefined?requestContext().requestId:idString(value,'client message ID')
 if(id.length>160)throw Error('Client message ID too long')
 return id
}

export function acknowledgmentPolicy(group:ChatGroup,_message:ChatMessage,delivery:ChatDelivery):ChatAcknowledgmentPolicy{
 const muted=effectiveChatMute(group,delivery.employeeId)!==undefined
 return {
  mode:delivery.mode??'work',required:'silent-only',acknowledged:delivery.readAt!==undefined,
  muted,deliveredAt:delivery.deliveredAt,readAt:delivery.readAt,ackMessageId:delivery.ackMessageId,
 }
}

/** Read-only policy for the execution gate; reading context is not itself an acknowledgment. */
export function chatAcknowledgmentPolicy(context:ChatTaskContext,employeeId:string):ChatAcknowledgmentPolicy{
 const group=catalogReadOnly().groups.find(g=>g.id===context.groupId)
 const message=chatMessageById(context.groupId,context.messageId)
 const delivery=message?.deliveries.find(d=>d.employeeId===employeeId)
 if(!group||!group.memberIds.includes(employeeId)||!message||!delivery){
  throw Error('Group membership or message routing is no longer valid')
 }
 return acknowledgmentPolicy(group,message,delivery)
}

export function updateChatDelivery(
 employeeId:string,
 context:ChatTaskContext|undefined,
 patch:DeliveryPatch,
 onlyPending=false,
):void{
 if(!context||!catalogReadOnly().groups.some(group=>group.id===context.groupId))return
 const message=chatMessageById(context.groupId,context.messageId)
 if(!message)return
 const delivIdx=message.deliveries.findIndex(item=>item.employeeId===employeeId)
 if(delivIdx<0)return
 const delivery=message.deliveries[delivIdx]
 const next=nextDelivery(delivery,patch,onlyPending)
 if(next)saveChatDelivery(context.groupId,message,delivIdx,next)
}

/** A group storage failure must not prevent private history persistence or engine cleanup. */
export function recordChatDelivery(...args:Parameters<typeof updateChatDelivery>):void{
 try{updateChatDelivery(...args)}catch(error){console.error('[Group delivery update failed]',(error as Error).message)}
}

/** Group context reaches only a frozen recipient's existing session, with the original sender. */
export function chatTaskPrompt(
 context:ChatTaskContext|undefined,
 employeeId:string,
 delegation:Delegation|undefined,
 text:string,
 reading=false,
 options?:{steered?:boolean},
):string{
 if(!context)return text
 const group=catalogReadOnly().groups.find(g=>g.id===context.groupId)
 const stored=chatMessageById(context.groupId,context.messageId)
 const delivery=stored?.deliveries.find(item=>item.employeeId===employeeId)
 const recipient={kind:'agent' as const,employeeId}
 if(!group||!group.memberIds.includes(employeeId)||!stored||!delivery||!canReadGroupMessage(stored,recipient)||!delegation||(!authorEquals(stored.author,delegation.requestedBy)&&!(delegation.groupRetry?.groupId===context.groupId&&delegation.groupRetry.messageId===context.messageId))){
  throw Error('Group membership or message routing is no longer valid')
 }
 const message=projectGroupQuote(group.id,stored,recipient)
 if(message.author.kind==='agent'&&!isAppAdministrator(message.author)&&!group.memberIds.includes(message.author.employeeId)){
  throw Error('Group sender is no longer a member')
 }
 const original=message.replyTo&&!message.reply?chatMessageById(group.id,message.replyTo):undefined
 if(message.replyQuote&&!message.reply&&!original)throw Error('Unknown group reply target')
 const addressedTo=[...new Set([...message.mentions,...(original?.author.kind==='agent'?[original.author.employeeId]:[]),...(delivery?.mode==='work'?[employeeId]:[])])].filter(id=>group.memberIds.includes(id))
 const reply=message.reply??(original?{id:original.id,author:original.author,authorName:original.authorName,text:message.replyQuote?.text??original.text,...(message.replyQuote?{quote:message.replyQuote}:{})}:undefined)
 const reassignMeta=delivery?.reassignedFrom?{reassignedFrom:delivery.reassignedFrom,...(delivery.reassignNote?{reassignNote:delivery.reassignNote}:{})}:undefined
 const rawAck=acknowledgmentPolicy(group,message,delivery)
 const acknowledgment=(options?.steered||(!reading&&(delivery.mode??'work')==='work'))&&!rawAck.acknowledged?{...rawAck,acknowledged:true}:rawAck
 const workReplyMeta=delivery?.mode==='work'&&!acknowledgment.muted?{replyTool:'aexus_bot_discussion_post',replyNote:'silent-only applies only to the read receipt; publish your visible group reply via aexus_bot_discussion_post or chat.post'}:{}
 return 'from [group: '+group.name+']\n[Group request]\n'+JSON.stringify({
  conversationType:'group',conversationId:group.id,groupId:group.id,groupName:group.name,
  messageId:message.id,sequence:message.sequence,sender:message.authorName,author:message.author,
  createdAt:message.createdAt,broadcast:!!message.broadcast,topicId:message.topicId??'general',
  ...(options?.steered?{steered:true}:{}),
  ...(message.pollId?{interactive:{command:'chat.poll-get',args:{id:group.id,pollId:message.pollId},voteCommand:'chat.poll-vote'}}:{}),
  ...(message.checklistId?{interactive:{command:'chat.checklist-get',args:{id:group.id,checklistId:message.checklistId},updateCommand:'chat.checklist-check'}}:{}),
  addressedTo,directlyAddressed:addressedTo.includes(employeeId),acknowledgment,...workReplyMeta,
  ...(reassignMeta?{reassignment:reassignMeta}:{}),...(reply?{replyTo:message.replyTo,reply}:{}),
 })+'\n'+sharedUploadNotice(text,message.attachments,message.attachments?.length?workspaceForMember('group:'+group.id,employeeId).root:undefined)+(delivery?.reassignNote?`\n[Handoff note]: ${delivery.reassignNote}`:'')
}

const sending=new SingleFlight<ChatMessage>()
const messageOpTails=new Map<string,Promise<unknown>>()

/** Per-message FIFO async mutex preventing concurrent retry/reassign/steer lost-update races. */
function withChatMessageOpLock<T>(messageId:string,work:()=>Promise<T>):Promise<T>{
 const prior=messageOpTails.get(messageId)??Promise.resolve()
 const next=prior.catch(()=>{}).then(async()=>{
  const inFlightSend=sending.get(messageId)
  if(inFlightSend)await inFlightSend.catch(()=>{})
  return work()
 })
 messageOpTails.set(messageId,next)
 void next.finally(()=>{if(messageOpTails.get(messageId)===next)messageOpTails.delete(messageId)}).catch(()=>{})
 return next
}

const chatContextFor=(groupId:string,message:Pick<ChatMessage,'id'|'topicId'>):ChatTaskContext=>({
 groupId,messageId:message.id,...(message.topicId&&message.topicId!=='general'?{topicId:message.topicId}:{}),
})

/** The shared lifecycle retains this source's membership, attachments and work policy. */
export function routeChatMessage(
 group:ChatGroup,
 message:ChatMessage,
 delegations:Map<string,Delegation>,
 _prepare?:PrepareGroupAttachments,
 recipientIds?:string[],
 mode:'enqueue'|'steer'='enqueue',
):Promise<ChatMessage>{
 const caller=requestContext(),context=chatContextFor(group.id,message)
 return sending.run(message.id,async()=>{
  await routeRecipients({
   context,
   recipients:message.deliveries.filter(delivery=>!recipientIds||recipientIds.includes(delivery.employeeId)),
   concurrency:3,
   scope:target=>({delegation:delegations.get(target.employeeId)??{requestedBy:message.author,requestId:caller.requestId,credentialHash:caller.credentialHash,groupNotice:{...context,employeeId:target.employeeId}}}),
   validate:(id,delegation)=>{validateDelegation(delegation,id);chatTaskPrompt(context,id,delegation,message.text)},
   input:()=>({text:message.text}),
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
   update:(id,patch,onlyPending)=>updateChatDelivery(id,context,patch,onlyPending),
  })
  return chatMessageIndex(group.id).byId.get(message.id)!
 })
}

export async function sendChatMessage(
 args:Record<string,any>,
 prepare?:PrepareGroupAttachments,
 recipientIds?:string[],
 card?:{pollId?:string;checklistId?:string},
):Promise<ChatMessage>{
 const host=requireHost()
 authorize('chat.send')
 fields(args,['id','text','mentions','mode','clientMessageId','replyTo','replyQuote','replyConversation','replyTextOnly','crossReply','images','files','layout','topicId'])
 const mode:'enqueue'|'steer'=args.mode===undefined?'enqueue':args.mode==='enqueue'||args.mode==='steer'?args.mode:(()=>{throw Error('Use enqueue or steer for group delivery mode')})()
 if(mode==='steer'){
  requireAppAdministrator()
  if(attachmentPaths(args.images).length||attachmentPaths(args.files).length)throw Error('Queue attachments instead of steering them')
  if(typeof args.text!=='string'||!args.text.trim())throw Error('Provide non-empty text to steer')
 }
 const store=readStoreReadOnly(),cardLookup=host.activeCardsById(store),group=host.project(host.requireGroupReadOnly(args.id),undefined,store,cardLookup),mention=args.mentions??[]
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
  const retried=(await host.append(group,args as Record<string,any>&{layout?:MessageLayout},mention==='all'?previous.mentions:[...new Set<string>(mention)],'message',!!previous.broadcast,[],false,card,mode)).message
  return sending.get(retried.id)??retried
 }
 const explicit=mention==='all'?group.memberIds:[...new Set<string>(mention)]
 for(const id of explicit)if(!group.memberIds.includes(id))throw Error('Mentioned employee is not a group member: '+id)
 const targets=groupMessageAudience(group,principal,explicit)??(broadcast?group.memberIds:[...new Set([...explicit,...(replyTarget?[replyTarget]:[])])])
 const delegations=new Map<string,Delegation>()
 for(const id of targets){
  const memberCard=cardLookup.get(id)?.card
  if(!memberCard||!employeeReady(memberCard))throw Error('Mentioned employee is not ready: '+id)
  delegations.set(id,delegationFor(id))
 }
 const appended=await host.append(group,args,explicit,'message',broadcast,targets,false,card,mode)
 if(!appended.created)return appended.message
 return routeChatMessage(group,appended.message,delegations,prepare,recipientIds,mode)
}

/** User/Secretary: promote a queued group message into active steer-capable recipient turns without republishing or duplicating queued work. */
export async function steerChatGroupMessage(args:Record<string,any>){
 const host=requireHost()
 authorize('chat.steer');requireAppAdministrator();validateApiArguments('chat.steer',args);fields(args,['id','messageId','employeeIds'])
 const targetMessageId=String(args.messageId)
 return withChatMessageOpLock(targetMessageId,async()=>{
  requestContext().signal?.throwIfAborted();authorize('chat.steer');requireAppAdministrator()
  const group=host.requireGroupReadOnly(args.id),idx=chatMessageIndex(group.id),all=idx.messages,at=idx.indexById.get(targetMessageId)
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
 })
}

/** Explicit recovery never republishes text/files or replays a recipient that already began a native turn. */
export async function retryChatMessage(args:Record<string,any>){
 const host=requireHost()
 authorize('chat.retry');requireAppAdministrator();fields(args,['id','messageId','employeeIds'])
 const targetMessageId=String(args.messageId)
 return withChatMessageOpLock(targetMessageId,async()=>{
  requestContext().signal?.throwIfAborted();authorize('chat.retry');requireAppAdministrator()
  const group=host.requireGroupReadOnly(args.id),idx=chatMessageIndex(group.id),all=idx.messages,at=idx.indexById.get(targetMessageId)
  const message=at!==undefined?all[at]:undefined
  if(group.bot)throw Error('External Worker delivery uses its native send receipt')
  if(!message||message.deletedAt||at===undefined||!canReadGroupMessage(message))throw Error('Restore the message before retrying deliveries')
  if(args.employeeIds!==undefined&&(!Array.isArray(args.employeeIds)||!args.employeeIds.length||args.employeeIds.some(id=>typeof id!=='string'||!message.deliveries.some(delivery=>delivery.employeeId===id))))throw Error('Choose original message recipients')
  const selected=message.deliveries.filter(delivery=>(!args.employeeIds||args.employeeIds.includes(delivery.employeeId))&&retryableChatDelivery(delivery))
  const retried:string[]=[],skipped:string[]=[],delegations=new Map<string,Delegation>(),caller=requestContext(),context=chatContextFor(group.id,message)
  for(const delivery of selected){
   const id=delivery.employeeId
   const seen=delivery.status!=='interrupted'&&transcriptItemsReadOnly(id).some(item=>item.role==='user'&&item.context?.origin?.kind==='group'&&item.context.origin.id===group.id&&item.context.origin.messageId===message.id)
   if(!group.memberIds.includes(id)||seen){skipped.push(id);continue}
   const delegation:Delegation={...(delivery.mode==='awareness'?{requestedBy:caller.principal,requestId:caller.requestId,credentialHash:caller.credentialHash,groupNotice:{...context,employeeId:id}}:delegationFor(id)),groupRetry:context}
   validateDelegation(delegation,id);chatTaskPrompt(context,id,delegation,message.text)
   delegations.set(id,delegation);retried.push(id)
  }
  if(!retried.length)return {message,retriedEmployeeIds:retried,skippedEmployeeIds:skipped}
  const updated:ChatMessage={...message,deliveries:message.deliveries.map(delivery=>retried.includes(delivery.employeeId)?{employeeId:delivery.employeeId,mode:delivery.mode,status:'pending',retry:{at:Date.now(),by:caller.principal,attempt:(delivery.retry?.attempt??0)+1,previousError:delivery.error}}:delivery)}
  const nextAll=all.slice();nextAll[at]=updated
  await saveChatMessagesAsync(group.id,nextAll);emit(group.id,undefined,updated.id,'receipt')
  const latest=chatMessageIndex(group.id).byId.get(updated.id)??updated
  const result=await routeChatMessage(group,latest,delegations,undefined,retried)
  return {message:result,retriedEmployeeIds:retried,skippedEmployeeIds:skipped}
 })
}

/** User/Secretary: explicitly hand off a group message task from one recipient to another ready group member. */
export async function reassignChatMessage(args:Record<string,any>){
 const host=requireHost()
 authorize('chat.reassign');requireAppAdministrator();fields(args,['id','messageId','fromEmployeeId','toEmployeeId','note'])
 const targetMessageId=String(args.messageId)
 return withChatMessageOpLock(targetMessageId,async()=>{
  requestContext().signal?.throwIfAborted();authorize('chat.reassign');requireAppAdministrator()
  const group=host.requireGroupReadOnly(args.id),idx=chatMessageIndex(group.id),all=idx.messages,at=idx.indexById.get(targetMessageId)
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
  if(existingTarget?.mode==='awareness'){
   const {cancelPendingAwarenessForUpgrade}=await import('./sessions')
   cancelPendingAwarenessForUpgrade(toId,context)
  }
  const nextTarget:ChatDelivery={
   employeeId:toId,mode:'work',status:'pending',reassignedFrom:fromId,reassignedAt:now,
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
  const latest=chatMessageIndex(group.id).byId.get(updated.id)??updated
  const delegations=new Map<string,Delegation>([[toId,delegation]])
  const result=await routeChatMessage(group,latest,delegations,undefined,[toId])
  return {message:result,fromEmployeeId:fromId,toEmployeeId:toId}
 })
}

/** Recover the summary projection, but never replay uncertain model requests after a restart. */
export function recoverChatDeliveries():void{
 let store:Catalog
 try{store=catalog()}catch(error){console.error('[Group catalog unavailable]',(error as Error).message);return}
 let indexChanged=false
 const effectiveTopicUnread=(group:ChatGroup):Record<string,number>=>{
  const out:Record<string,number>={}
  for(const [topic,seq] of Object.entries(group.topicIncoming??{general:group.lastIncomingSequence})){
   if(seq>Math.max(group.readSequence,group.topicRead?.[topic]??0))out[topic]=seq
  }
  return out
 }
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
  let groupDirty=false
  if(last&&group.lastMessage?.sequence!==last.sequence){group.lastMessage=groupMessagePreview(last);groupDirty=true}
  if(nextAll.length>0||group.lastIncomingSequence!==incoming){
   const probe:ChatGroup={...group,lastIncomingSequence:incoming,...(group.topicIncoming?{topicIncoming:{...group.topicIncoming}}:{}),...(group.readMessageIds?{readMessageIds:[...group.readMessageIds]}:{})}
   reconcileGroupUnread(probe,nextAll)
   const unreadDesynced=group.lastIncomingSequence!==incoming||probe.readSequence!==group.readSequence||JSON.stringify(probe.readMessageIds??[])!==JSON.stringify(group.readMessageIds??[])||JSON.stringify(effectiveTopicUnread(probe))!==JSON.stringify(effectiveTopicUnread(group))
   if(unreadDesynced){
    group.lastIncomingSequence=incoming;group.readSequence=probe.readSequence;group.topicIncoming=probe.topicIncoming;group.readMessageIds=probe.readMessageIds;groupDirty=true
   }
  }
  if(groupDirty){group.revision++;indexChanged=true}
 }catch(error){console.error('[Group history unavailable]',group.id,(error as Error).message)}}
 if(indexChanged)persistCatalog(store.groups,'background')
}
