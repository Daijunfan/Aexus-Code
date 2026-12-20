import {groupMessagePolicy,type GroupMessagePolicy} from '../shared/group-collaboration'
import type {ChatGroup,ChatMessage} from '../shared/chat-groups'
import type {PrincipalRef} from '../shared/management'
import {isAppAdministrator} from './application-authority'
import {chatMessageById,messagesReadOnly} from './chat-group-store'
import {requestContext} from './request-context'

export function effectiveGroupMessagePolicy(group:Pick<ChatGroup,'kind'|'details'>):GroupMessagePolicy{
 return groupMessagePolicy(group.details?.messagePolicy??(group.kind==='channel'?{employeeMessages:'user-and-author',userMessages:'everyone'}:undefined))
}

export function groupMessageAudience(group:ChatGroup,sender:PrincipalRef,mentions:readonly string[]):string[]|undefined{
 const policy=effectiveGroupMessagePolicy(group)
 if(sender.kind==='agent')return policy.employeeMessages==='user-and-author'?[]:undefined
 return policy.userMessages==='mentioned'?mentions.filter(id=>group.memberIds.includes(id)):undefined
}

type Audience={audience?:readonly string[];author?:PrincipalRef}
function memberCanRead(message:Audience,employeeId:string){
 return !message.audience||message.author?.kind==='agent'&&message.author.employeeId===employeeId||message.audience.includes(employeeId)
}
export function canReadGroupMessage(message:Audience,actor=requestContext().principal){
 return actor.kind==='operator'||memberCanRead(message,actor.employeeId)||isAppAdministrator(actor)
}

/** Snapshot administrator status once per synchronous pass, never across requests. */
export function filterGroupAudience(rows:readonly ChatMessage[],actor=requestContext().principal){
 if(actor.kind==='operator'||isAppAdministrator(actor))return rows
 const visible=rows.filter(message=>memberCanRead(message,actor.employeeId))
 return visible.length===rows.length?rows:visible
}
export function visibleGroupMessages(id:string,actor=requestContext().principal){
 return filterGroupAudience(messagesReadOnly(id),actor)
}

/** Copy only the quote information the destination reader can see. */
export function projectGroupQuote(groupId:string,message:ChatMessage,actor=requestContext().principal):ChatMessage{
 if(!message.replyTo&&!message.reply||isAppAdministrator(actor))return message
 const source=message.reply?.conversation
 if(source&&!source.startsWith('group:'))return message
 const origin=chatMessageById(source?.slice(6)??groupId,message.reply?.id??message.replyTo!)
 if(!origin||canReadGroupMessage(origin,actor))return message
 const {replyTo:_target,reply:_reply,replyQuote:_quote,...visible}=message
 return visible
}

export function groupMessagePreview(message:ChatMessage):NonNullable<ChatGroup['lastMessage']>{
 const text=message.text||message.visualCards?.[0]?.title||message.attachments?.map(file=>file.name).join(', ')||''
 return {id:message.id,sequence:message.sequence,text:message.deletedAt?'':Array.from(text).slice(0,240).join(''),
  createdAt:message.createdAt,author:message.author,authorName:message.authorName,
  ...(message.deletedAt?{removed:true}:{}),...(message.audience!==undefined?{audience:message.audience}:{})}
}
