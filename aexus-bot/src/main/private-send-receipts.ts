import {SingleFlight} from './single-flight'
import {messageSourceView,type MessageSourceView} from '../shared/message-source'
import {createHash,randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {APP_HOME} from '../shared/protocol'
import type {PrincipalRef} from '../shared/management'
import {attachmentPaths} from '../shared/message-attachments'
import {quoteShape} from '../shared/message-quotes'
import {atomicJson,readJson} from './atomic-file'
import {authorize,requestContext} from './authorization'
import {assertEmployeeReady} from './initialization-state'
import {readStoreReadOnly} from './store'

export type PrivateSendReceipt={sent:true;status:'accepted'|'queued';employeeId:string;clientMessageId:string;messageId?:string;queueId?:string;id?:string}
type Receipt={principal:PrincipalRef;clientMessageId:string;fingerprint:string;sourceView?:MessageSourceView|null;phase:'preparing'|'rejected'|'queued'|'dispatching'|'accepted'|'interrupted';boot:string;createdAt:number;messageId?:string;queueId?:string;error?:string}
export type PrivateSendReceiptPhase=Receipt['phase']
export type PrivateSendAttempt={readonly directMessageId?:string;readonly queueId?:string;readonly phase?:PrivateSendReceiptPhase;queued:(id:string)=>void;dispatching:(id:string)=>void;accepted:(id:string)=>void;failed:(error:unknown)=>void;interrupted:(reason:string)=>void}
export const isPrivateSendInterruptedError=(error:unknown):boolean=>(error as {code?:string})?.code==='PRIVATE_SEND_INTERRUPTED'
export function markPreDispatchSendError<T>(error:T,committed=false):T{
 if(error&&(typeof error==='object'||typeof error==='function')){
  Object.defineProperty(error,'nativeDispatchCommitted',{value:committed,enumerable:false,configurable:true})
 }
 return error
}
type QueueCheck=(employeeId:string,queueId:string)=>boolean
const boot=randomUUID(),active=new SingleFlight<PrivateSendReceipt>()
const failure=(message:string,code:'PRIVATE_SEND_UNCERTAIN'|'PRIVATE_SEND_INTERRUPTED')=>Object.assign(Error(message),{code})
const path=(employeeId:string)=>join(APP_HOME,'message-receipts',employeeId+'.json')
const read=(employeeId:string)=>readJson<Record<string,Receipt>>(path(employeeId),()=>({}),value=>!!value&&typeof value==='object'&&!Array.isArray(value))
const identify=(employeeId:string,clientMessageId:unknown,principal=requestContext().principal)=>{
 if(typeof clientMessageId!=='string'||!clientMessageId||clientMessageId!==clientMessageId.trim()||clientMessageId.length>160)throw Error('Provide a nonempty clientMessageId of at most 160 characters')
 const key=createHash('sha256').update(JSON.stringify([principal.kind,principal.kind==='agent'?principal.employeeId:null,clientMessageId])).digest('hex')
 return {employeeId,clientMessageId,principal,key,activeKey:employeeId+'/'+key}
}
/** Only a confirmed failure of this exact task can release a previously accepted request for retry. */
export function rejectUndeliveredSend(employeeId:string,clientMessageId:string,author:PrincipalRef,taskId:string,error:string){
 const {key}=identify(employeeId,clientMessageId,author),records=read(employeeId),record=records[key]
 if(record?.messageId!==taskId||record.phase!=='accepted')return
 records[key]={...record,phase:'rejected',error:error.slice(0,1000)}
 atomicJson(path(employeeId),records,true)
}
function readable(employeeId:string){
 if(!readStoreReadOnly().sessions.some(card=>card.id===employeeId&&!card.deleting))throw Error('Unknown employee conversation')
 authorize('session.send',{id:employeeId},employeeId);assertEmployeeReady(employeeId)
}
function confirmation(employeeId:string,record:Receipt,queued:QueueCheck):PrivateSendReceipt{
 if(record.phase==='rejected')throw Error(record.error??'Private message dispatch failed')
 if(record.phase==='interrupted'||record.phase==='queued'&&(record.boot!==boot||!record.queueId||!queued(employeeId,record.queueId)))throw failure(record.error??'The earlier private message queue was interrupted. It was not replayed; check the conversation before starting a new request.','PRIVATE_SEND_INTERRUPTED')
 if(record.phase!=='accepted'&&record.phase!=='queued')throw failure('The earlier private message dispatch is uncertain. Check the conversation before starting a new request; it was not replayed.','PRIVATE_SEND_UNCERTAIN')
 return {sent:true,status:record.phase,employeeId,clientMessageId:record.clientMessageId,...(record.messageId?{messageId:record.messageId}:{}),...(record.queueId?{queueId:record.queueId,id:record.queueId}:{})}
}
/** Read a confirmation with current authority; no engine startup or source/attachment reads. */
export function lookupPrivateSendReceipt(employeeId:string,clientMessageId:string,queued:QueueCheck):PrivateSendReceipt|undefined{
 readable(employeeId);const identity=identify(employeeId,clientMessageId),record=read(employeeId)[identity.key]
 if(!record||record.phase==='preparing'||record.phase==='rejected')return undefined
 return confirmation(employeeId,record,queued)
}
function fingerprint(employeeId:string,args:Record<string,any>,literal=false){
 const text=args.text??'',images=args.images===undefined?[]:args.images,files=attachmentPaths(args.files)
 if(typeof text!=='string'||!Array.isArray(images)||images.some(value=>typeof value!=='string'))throw Error('Invalid private message text or attachments')
 if(!literal&&text.trimStart().startsWith('/'))throw Error('clientMessageId applies to regular private messages, not slash commands')
 const source=args.replyConversation===`employee:${employeeId}`?undefined:args.replyConversation,quote=args.replyQuote===undefined?undefined:quoteShape(args.replyQuote)
 return createHash('sha256').update(JSON.stringify([text,images,files,args.viewId??null,args.replyTo??null,quote?[quote.text,quote.offset]:null,source??null,source?!!args.replyTextOnly:false])).digest('hex')
}
/** Persist before any dispatch; an unfinished dispatch is never automatically repeated. */
export async function withPrivateSendReceipt(employeeId:string,args:Record<string,any>,work:(attempt:PrivateSendAttempt)=>Promise<unknown>,queued:QueueCheck,literal=false):Promise<PrivateSendReceipt>{
 readable(employeeId);const identity=identify(employeeId,args.clientMessageId),hash=fingerprint(employeeId,args,literal),sourceView=messageSourceView(args.sourceView)??null,previous=read(employeeId)[identity.key]
 // Legacy records have no source field; confirming them never fabricates historical origin.
 if(previous&&(previous.fingerprint!==hash||Object.hasOwn(previous,'sourceView')&&previous.sourceView!==sourceView))throw Error('Client message ID already used with different private message content or scope')
 const pending=active.get(identity.activeKey)
 if(pending){await pending;readable(employeeId);return confirmation(employeeId,read(employeeId)[identity.key],queued)}
 if(previous&&!['preparing','rejected'].includes(previous.phase))return confirmation(employeeId,previous,queued)
 let record:Receipt={principal:identity.principal,clientMessageId:identity.clientMessageId,fingerprint:hash,sourceView,phase:'preparing',boot,createdAt:previous?.createdAt??Date.now()}
 const save=(patch:Partial<Receipt>)=>{record={...record,...patch};const records=read(employeeId);records[identity.key]=record;atomicJson(path(employeeId),records,true)}
 save({})
 const attempt:PrivateSendAttempt={
  get queueId(){return record.queueId},
  get phase(){return record.phase},
  queued:queueId=>save({phase:'queued',queueId}),
  dispatching:messageId=>save({phase:'dispatching',messageId}),
  accepted:messageId=>save({phase:'accepted',messageId}),
  failed:error=>{
   if(record.phase==='accepted'||record.phase==='interrupted'||record.phase==='rejected')return
   const preCommit=(error as {nativeDispatchCommitted?:boolean})?.nativeDispatchCommitted===false
   const nextPhase:Receipt['phase']=
    record.phase==='preparing'||(literal&&preCommit)
     ? 'rejected'
     : record.phase==='queued'
      ? 'interrupted'
      : record.phase==='dispatching'&&preCommit
       ? (record.queueId?'interrupted':'rejected')
       : 'dispatching'
   save({phase:nextPhase,error:String((error as Error)?.message??error).slice(0,1000)})
  },
  interrupted:reason=>{if(record.phase==='preparing'||record.phase==='queued')save({phase:'interrupted',error:reason})}
 }
 const promise=active.run(identity.activeKey,async()=>{try{await work(attempt);return confirmation(employeeId,record,queued)}catch(error){attempt.failed(error);throw error}})
 await promise;readable(employeeId);return confirmation(employeeId,read(employeeId)[identity.key],queued)
}
