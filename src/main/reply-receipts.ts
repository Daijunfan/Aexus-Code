import {isAppAdministrator} from './application-authority'
import {createHash} from 'node:crypto'
import {readStoreReadOnly,transactStore,STORE_NO_WRITE,type Store} from './store'
import {employeeReady,type Item,type GroupReplyReference} from '../shared/types'
import {catalogReadOnly,messagesReadOnly,advanceGroupRead} from './chat-group-store'
import {advanceDirectRead,directSummary} from './direct-messages'
import type {DirectReplyReference} from '../shared/direct-messages'

const replyId=(taskId:string|undefined,itemId:string,text:string)=>createHash('sha256').update(JSON.stringify([taskId,itemId,text])).digest('hex')
// Only the active turn and its latest explicit group publication are linked.
// No text matching, copied transcripts or per-message read history is needed.
const turns=new Map<string,{id:string;groupReply?:GroupReplyReference;directReply?:DirectReplyReference}>()
export function beginReplyTurn(employeeId:string,taskId:string){turns.set(employeeId,{id:taskId})}
export function endReplyTurn(employeeId:string,taskId?:string){if(!taskId||turns.get(employeeId)?.id===taskId)turns.delete(employeeId)}
export function recordGroupReply(employeeId:string,reference:GroupReplyReference){const turn=turns.get(employeeId);if(turn)turn.groupReply=reference}
export function recordDirectReply(employeeId:string,reference:DirectReplyReference){const turn=turns.get(employeeId);if(turn)turn.directReply=reference}
/** Apply the group watermark to one already-read store snapshot; the caller commits once. */
function markGroupRepliesRead(store:Store,groupId:string,sequence:number,topicId?:string,exactIds?:string[]){
 const history=messagesReadOnly(groupId);let changed=false
 for(const card of store.sessions){const reply=card.lastReply,reference=reply?.groupReply;if(card.deleting||!reply||reply.readAt||reference?.groupId!==groupId||reference.sequence>sequence)continue
  if(!history.some(message=>message.id===reference.messageId&&message.sequence===reference.sequence&&(!topicId||(message.topicId??'general')===topicId)&&(!exactIds||exactIds.includes(message.id))&&message.author.kind==='agent'&&message.author.employeeId===card.id))continue
  card.lastReply={...reply,readAt:Date.now()};if(reply.directReply)advanceDirectRead(card.id,reply.directReply);changed=true
 }
 return changed
}
export function acknowledgeDirectReply(employeeId:string,reference:DirectReplyReference){
 transactStore(store=>{
  const card=store.sessions.find(c=>c.id===employeeId),reply=card?.lastReply
  if(!card||!reply?.directReply||reply.directReply.sequence>reference.sequence)return STORE_NO_WRITE
  let changed=false
  if(!reply.readAt){card.lastReply={...reply,readAt:Date.now()};changed=true}
  if(reply.groupReply&&catalogReadOnly().groups.some(g=>g.id===reply.groupReply!.groupId)){
   advanceGroupRead(reply.groupReply.groupId,reply.groupReply.sequence,reply.groupReply.topicId??'general')
   if(markGroupRepliesRead(store,reply.groupReply.groupId,reply.groupReply.sequence,reply.groupReply.topicId??'general'))changed=true
  }
  return changed?true:STORE_NO_WRITE
 })
}
export function acknowledgeGroupReplies(groupId:string,sequence:number,topicId?:string,exactIds?:string[]){
 transactStore(store=>markGroupRepliesRead(store,groupId,sequence,topicId,exactIds)?true:STORE_NO_WRITE)
}

/** Publish once per completed visible answer, never for tools/thinking/onboarding. */
export function publishReply(employeeId:string,items:Item[],turnKey?:string){
  let answer:{itemId:string;text:string}|undefined
  for(let i=items.length-1;i>=0&&!answer;i--){
    const item=items[i];if(item.role==='user')break
    if(item.role!=='assistant')continue
    for(let j=item.blocks.length-1;j>=0;j--){
      const block=item.blocks[j]
      if(block.kind==='text'&&block.text.trim()){answer={itemId:item.id,text:block.text.trim()};break}
    }
  }
  const turn=turns.get(employeeId),directReply=turn&&turn.id===turnKey?turn.directReply:undefined
  if(!answer&&directReply){for(let i=items.length-1;i>=0;i--){const item=items[i];if(item.role==='user')break;if(item.role==='assistant'){answer={itemId:item.id,text:'Private message sent'};break}}}
  if(!answer)return
  const id=replyId(turnKey,answer.itemId,answer.text)
  const paragraphs=answer.text.split(/\n\s*\n/).filter(text=>text.trim()&&!/^```\s*$/.test(text.trim()))
  const paragraph=paragraphs.at(-1)??answer.text,characters=Array.from(paragraph)
  // The full answer remains in transcripts; the persisted floor preview is bounded.
  const text=characters.length>4000?'…'+characters.slice(-4000).join(''):paragraph
  const groupReply=turn&&turn.id===turnKey?turn.groupReply:undefined
  transactStore(store=>{
    const card=store.sessions.find(card=>card.id===employeeId&&!card.deleting)
    if(!card||!employeeReady(card))return STORE_NO_WRITE
    if(card.lastReply?.id===id)return STORE_NO_WRITE
    const alreadyRead=groupReply&&catalogReadOnly().groups.some(group=>group.id===groupReply.groupId&&(Math.max(group.readSequence,group.topicRead?.[groupReply.topicId??'general']??0)>=groupReply.sequence||group.readMessageIds?.includes(groupReply.messageId)))||directReply&&directSummary(employeeId).readSequence>=directReply.sequence
    card.lastReply={id,itemId:answer!.itemId,text,createdAt:Date.now(),...(groupReply?{groupReply}:{}),...(directReply?{directReply}:{}),...(alreadyRead?{readAt:Date.now()}:{})}
    return true
  })
}

/** An old UI frame must not acknowledge a newer reply. Agent readers never mark user read. */
export function acknowledgeReply(employeeId:string,replyId:string){
  if(!isAppAdministrator())throw Error('Only the user or Secretary may acknowledge a reply')
  if(typeof replyId!=='string'||!replyId)throw Error('replyId is required')
  const initial=readStoreReadOnly(),initialCard=initial.sessions.find(card=>card.id===employeeId&&!card.deleting)
  if(!initialCard)throw Error('Unknown employee')
  if(!initialCard.lastReply||initialCard.lastReply.id!==replyId)return {acknowledged:false,replyId:initialCard.lastReply?.id}
  if(initialCard.lastReply.directReply)advanceDirectRead(employeeId,initialCard.lastReply.directReply)
  const reference=initialCard.lastReply.groupReply
  if(reference&&catalogReadOnly().groups.some(group=>group.id===reference.groupId)&&messagesReadOnly(reference.groupId).some(message=>message.id===reference.messageId&&message.sequence===reference.sequence&&message.author.kind==='agent'&&message.author.employeeId===employeeId)){
   advanceGroupRead(reference.groupId,reference.sequence,reference.topicId??'general')
   acknowledgeGroupReplies(reference.groupId,reference.sequence,reference.topicId??'general')
   const current=readStoreReadOnly().sessions.find(card=>card.id===employeeId)!.lastReply!
   return {acknowledged:true,replyId,readAt:current.readAt}
  }
  const {store}=transactStore(store=>{
   const card=store.sessions.find(card=>card.id===employeeId&&!card.deleting)
   if(!card||!card.lastReply||card.lastReply.id!==replyId||card.lastReply.readAt)return STORE_NO_WRITE
   card.lastReply={...card.lastReply,readAt:Date.now()}
   return true
  })
  const finalCard=store.sessions.find(card=>card.id===employeeId&&!card.deleting)
  if(!finalCard)throw Error('Unknown employee')
  if(!finalCard.lastReply||finalCard.lastReply.id!==replyId)return {acknowledged:false,replyId:finalCard.lastReply?.id}
  return {acknowledged:true,replyId,readAt:finalCard.lastReply.readAt}
}
