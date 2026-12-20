import type {ChatDelivery,SharedTaskContext} from '../shared/chat-groups'
import type {Delegation} from '../shared/management'
export type DeliveryPatch=Partial<ChatDelivery>&{fromSessionEnd?:boolean}
export const deliveryTerminal=(status:ChatDelivery['status'])=>['completed','failed','interrupted'].includes(status)
/** Late queue events cannot undo execution; native receipt times keep their first evidence. */
export function nextDelivery(current:ChatDelivery,patch:DeliveryPatch,onlyPending=false,terminalMetadata=false):ChatDelivery|null{
  const {fromSessionEnd,...cleanPatch}=patch
  let next:ChatDelivery
  const crashInterrupt=fromSessionEnd===true&&cleanPatch.status==='interrupted'&&current.status!=='completed'
  if(deliveryTerminal(current.status)&&!crashInterrupt){
    const addingSteer=cleanPatch.steeredAt!==undefined&&current.steeredAt===undefined
    if(!addingSteer&&(current.deliveredAt!==undefined||cleanPatch.deliveredAt===undefined))return null
    next={
      ...current,
      ...(terminalMetadata?cleanPatch:{}),
      ...(addingSteer?{
        sessionId:current.sessionId??cleanPatch.sessionId,
        taskId:current.taskId??cleanPatch.taskId,
        readAt:current.readAt??cleanPatch.readAt,
        steeredAt:cleanPatch.steeredAt,
        ...(cleanPatch.steeredBy?{steeredBy:cleanPatch.steeredBy}:{}),
      }:{
        ...(cleanPatch.sessionId!==undefined?{sessionId:current.sessionId??cleanPatch.sessionId}:{}),
        ...(cleanPatch.taskId!==undefined?{taskId:current.taskId??cleanPatch.taskId}:{}),
        ...(cleanPatch.readAt!==undefined?{readAt:current.readAt??cleanPatch.readAt}:{}),
      }),
      status:current.status,
      deliveredAt:current.deliveredAt??cleanPatch.deliveredAt,
    }
  }else{
    if(!crashInterrupt&&onlyPending&&!['pending','routing'].includes(current.status))return null
    next={...current,...cleanPatch}
  }
  next.employeeId=current.employeeId
  next.deliveredAt=current.deliveredAt??next.deliveredAt
  next.readAt=current.readAt??next.readAt
  next.ackMessageId=current.ackMessageId??next.ackMessageId
  const steeredAt=current.steeredAt??next.steeredAt
  if(steeredAt!==undefined)next.steeredAt=steeredAt
  else delete next.steeredAt
  const steeredBy=current.steeredBy??next.steeredBy
  if(steeredBy!==undefined)next.steeredBy=steeredBy
  else delete next.steeredBy
  return Object.keys(next).some(key=>next[key as keyof ChatDelivery]!==current[key as keyof ChatDelivery])?next:null
}
type Input={text:string;images?:string[];files?:string[]}
type Route={
  context:SharedTaskContext;recipients:ChatDelivery[];concurrency:number
  scope:(target:ChatDelivery)=>{delegation:Delegation}
  validate:(id:string,delegation:Delegation)=>void
  input:()=>Input
  prepare?:(id:string)=>Promise<Input>
  steer?:(id:string,delegation:Delegation,input:Input)=>Promise<{sessionId:string;taskId?:string;settled?:{status:'completed'|'failed'|'interrupted';error?:string}}|null>
  update:(id:string,patch:DeliveryPatch,onlyPending?:boolean)=>void
}
/** One dispatch lifecycle for groups and channels; source policies stay explicit. */
export async function routeRecipients(route:Route){
  const {startSession,enqueueMessage}=await import('./sessions')
  let cursor=0
  await Promise.all(Array.from({length:Math.min(route.concurrency,route.recipients.length)},async()=>{
    while(cursor<route.recipients.length){
      const target=route.recipients[cursor++],id=target.employeeId
      try{
        const {delegation}=route.scope(target),input=route.input()
        route.update(id,{status:'routing'});route.validate(id,delegation)
        if(route.steer&&target.mode!=='awareness'){
          const steered=await route.steer(id,delegation,input)
          if(steered){
            const now=Date.now()
            route.update(id,{status:steered.settled?.status??'running',...(steered.settled?.error?{error:steered.settled.error}:{}),sessionId:steered.sessionId,taskId:steered.taskId,deliveredAt:now,readAt:now,steeredAt:now,steeredBy:delegation.requestedBy})
            continue
          }
        }
        const opened=await startSession({cardId:id,delegation})
        route.validate(id,delegation)
        const prepared=route.prepare?await route.prepare(id):input
        if(route.prepare)route.validate(id,delegation)
        const queued=enqueueMessage(opened.sessionId,prepared.text,prepared.images??[],delegation,route.context,undefined,undefined,undefined,prepared.files??[])
        route.update(id,{status:'queued',sessionId:opened.sessionId,queueId:queued.id},true)
      }catch(error){route.update(id,{status:'failed',error:(error as Error).message})}
    }
  }))
}
