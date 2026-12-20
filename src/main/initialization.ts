import {readStoreReadOnly,updateStore} from './store'
import {operatorContext,withCaller} from './authorization'
import {withInitializer,pendingInitialization,readyInitialization} from './initialization-state'
import {initializationPrompt,ensureEmployeeBootstrap} from './plugins/documents'
import {runPrivateInitialization} from './sessions'
import {EFFORT_LEVELS,type EmployeeInitialization,type EffortLevel} from '../shared/types'

// Small in-process queue for optional explicit warm-up probes (`card.initialize`).
// Newly created employees are immediately ready via local deterministic bootstrap;
// warm-up failures degrade gracefully to non-blocking warnings instead of bricking cards.
const queued=new Set<string>()
const active=new Map<string,{controller:AbortController;done:Promise<void>}>()
const CONCURRENCY=2,TIMEOUT_MS=180000
let started=false,stopping=false
function save(id:string,attemptId:string,patch:Partial<EmployeeInitialization>){
  const card=readStoreReadOnly().sessions.find(card=>card.id===id&&!card.deleting)
  if(!card||card.initialization?.attemptId!==attemptId)return false
  updateStore(store=>{const current=store.sessions.find(card=>card.id===id)!;current.initialization={...current.initialization!,...patch}})
  return true
}
export function queueEmployeeInitialization(id:string){
  const store=readStoreReadOnly(),card=store.sessions.find(card=>card.id===id&&!card.deleting)
  if(card?.initialization?.status==='pending')queued.add(id)
  if(started&&!stopping)setImmediate(drain)
}
export function retryEmployeeInitialization(id:string,options:{model?:string;effort?:EffortLevel;skipProbe?:boolean}={}){
  const card=readStoreReadOnly().sessions.find(card=>card.id===id&&!card.deleting)
  if(!card)throw Error('Unknown employee')
  if(options.model!==undefined&&(typeof options.model!=='string'||!options.model.trim()))throw Error('model must be a model ID')
  if(options.effort!==undefined&&!EFFORT_LEVELS.some(level=>level.value===options.effort))throw Error('Invalid effort')
  if(options.skipProbe){
    queued.delete(id)
    const job=active.get(id)
    if(job)job.controller.abort(Error('已跳过预热检查，直接进入对话。'))
    updateStore(store=>{
      const current=store.sessions.find(item=>item.id===id)
      if(!current)return
      if(options.model!==undefined)current.model=options.model.trim()
      if(options.effort!==undefined)current.effort=options.effort
      current.initialization=readyInitialization({mode:'degraded',docsVerified:false})
    })
    return {id,initialization:readStoreReadOnly().sessions.find(item=>item.id===id)!.initialization}
  }
  if(!card.initialization||card.initialization.status==='ready')return {id,initialization:card.initialization??readyInitialization()}
  if(card.initialization.status==='failed')updateStore(store=>{const current=store.sessions.find(card=>card.id===id)!;if(options.model!==undefined)current.model=options.model.trim();if(options.effort!==undefined)current.effort=options.effort;current.initialization=pendingInitialization()})
  queueEmployeeInitialization(id)
  return {id,initialization:readStoreReadOnly().sessions.find(card=>card.id===id)!.initialization}
}
function drain(){
  if(!started||stopping)return
  for(const id of queued){
    if(active.size>=CONCURRENCY)return
    queued.delete(id)
    if(active.has(id))continue
    const store=readStoreReadOnly(),card=store.sessions.find(card=>card.id===id&&!card.deleting)
    if(card?.initialization?.status!=='pending')continue
    const attempt=card.initialization.attemptId,controller=new AbortController()
    const timer=setTimeout(()=>controller.abort(Error('初始化预热超时，已自动放行，可直接进入对话。')),TIMEOUT_MS)
    timer.unref?.()
    const done=Promise.resolve().then(()=>withCaller(operatorContext(),()=>withInitializer(id,async()=>{
      if(!save(id,attempt,{status:'running',startedAt:Date.now(),error:undefined,warning:undefined}))return
      try{
        const latest=readStoreReadOnly(),employee=latest.sessions.find(card=>card.id===id)!,freshNative=employee.kind==='cloud-native-worker'&&!employee.threadId&&!employee.claudeSessionId&&!employee.clonedFrom&&employee.nativeOwnership!=='external'
        ensureEmployeeBootstrap(employee,latest)
        const outcome=await runPrivateInitialization(id,initializationPrompt(employee,latest),controller.signal)
        controller.signal.throwIfAborted()
        const initialized=readStoreReadOnly().sessions.find(card=>card.id===id)
        save(id,attempt,{
          status:'ready',
          mode:outcome.docsVerified?'probe':'degraded',
          docsVerified:outcome.docsVerified,
          warning:outcome.warning,
          finishedAt:Date.now(),
          error:undefined,
          nativeBindId:freshNative?initialized?.threadId??initialized?.claudeSessionId:undefined,
        })
      }catch(error){
        // Graceful degradation: network hiccups, missing API keys, or non-tool-calling models
        // never permanently lock an employee out of conversation.
        save(id,attempt,{
          status:'ready',
          mode:'degraded',
          docsVerified:false,
          nativeBindId:undefined,
          finishedAt:Date.now(),
          error:undefined,
          warning:String((error as Error)?.message??error).slice(0,600),
        })
      }
    }))).catch(error=>console.error('[employee initialization]',id,String(error))).finally(()=>{clearTimeout(timer);active.delete(id);setImmediate(drain)})
    active.set(id,{controller,done})
  }
}
/** Pending jobs never started may resume; interrupted running jobs degrade cleanly to ready. */
export function startInitializations(){
  started=true;stopping=false
  const store=readStoreReadOnly()
  for(const card of store.sessions){
    if(card.deleting)continue
    if(card.initialization?.status==='running'){
      save(card.id,card.initialization.attemptId,{
        status:'ready',
        mode:'degraded',
        docsVerified:false,
        finishedAt:Date.now(),
        error:undefined,
        warning:'上次预热被应用退出中断，已自动恢复为可对话状态。',
      })
    }else if(card.initialization?.status==='pending'){
      queued.add(card.id)
    }
  }
  setImmediate(drain)
}
export async function cancelEmployeeInitialization(id:string){
  queued.delete(id)
  const job=active.get(id)
  if(job){job.controller.abort(Error('初始化已取消。'));await job.done}
}
export async function stopInitializations(){
  stopping=true;started=false;queued.clear()
  for(const job of active.values())job.controller.abort(Error('应用已退出，初始化未完成，已自动恢复为可对话状态。'))
  await Promise.allSettled([...active.values()].map(job=>job.done))
}
