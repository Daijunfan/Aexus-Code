import type {Live} from './sessions'
import {nativeSessionRefs,type StoredSession} from '../shared/types'
import {isNativeAcp} from '../shared/engines'
import {AGENT_CONTEXT_REVISION} from '../shared/message-source'
import {APP_HOME} from '../shared/core-paths'
import {ROUTER_PROMPT} from './plugins/documents'
import {patchSession} from './store'
import {employeeIndex} from './employee-index'
import {readClonedContextPrompt,deleteClonedContext,CLONED_CONTEXT_DIR_NAME} from './clone-context'
import {createHash} from 'node:crypto'
import path from 'node:path'
import {roleDescription} from '../shared/roles'

export type PendingInstructions={revision:string;identity:string;taskId?:string}
export type PendingClonedContext={taskId?:string;clonedAt:number}
type ExtendedClonedContext=Omit<NonNullable<StoredSession['clonedContext']>,'mode'>&{
 mode:'native'|'native-seeded'|'portable'
 hasFallbackPrompt?:boolean
 seededNativeId?:string
}
const fallbackInFlight=new Set<string>()
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const revision=AGENT_CONTEXT_REVISION+'-'+hash(ROUTER_PROMPT).slice(0,12)
const identity=(card:StoredSession)=>hash([card.id,card.title,card.role,card.managementRole??'employee',card.cwd,roleDescription(card.managementRole)])
function nativeId(state:Live,card:StoredSession){
 const acpId=isNativeAcp(state.engine)?[...nativeSessionRefs(card)].reverse().find(ref=>ref.engine===state.engine)?.id:undefined
 const id=state.engine==='codex'?state.threadId??card.threadId:state.sessionId??(state.engine==='claude'?card.claudeSessionId:state.engine==='cline'?card.clineSessionId:state.engine==='pi'?card.piSessionId:acpId)
 return id?state.engine+':'+id:undefined
}

function buildClonedContextFallback(card:StoredSession){
 const ctx=card.clonedContext!
 const archive=ctx.archiveDir??CLONED_CONTEXT_DIR_NAME
 return `[Prior Conversation Memory]\nRefer to \`${archive}/context.md\` and \`${archive}/transcript.json\` in your workspace for earlier conversation history and workspace notes. Continue the work seamlessly from where it left off.\n[End of Prior Conversation Memory]`
}

function activeCard(cardId:string):StoredSession|undefined{
 const card=employeeIndex().get(cardId)
 return card&&!card.deleting?card:undefined
}

/** Check whether a newly-seeded or native-forked cloned session can transparently fall back to its continuity prompt. */
export function canActivateClonedContextFallback(cardId:string):boolean{
 const card=activeCard(cardId)
 const ctx=card?.clonedContext as ExtendedClonedContext|undefined
 if(!ctx)return false
 return (ctx.mode==='native-seeded'||ctx.mode==='native')&&ctx.hasFallbackPrompt===true&&!ctx.consumedAt&&!ctx.pendingInjection
}

/** Flip a failed native-seeded/native resume onto a fresh session with the seamless continuity prompt queued. */
export function activateClonedContextFallback(cardId:string,state?:Live):boolean{
 const card=activeCard(cardId)
 const ctx=card?.clonedContext as ExtendedClonedContext|undefined
 if(!card||!ctx)return false
 if((ctx.mode!=='native-seeded'&&ctx.mode!=='native')||ctx.hasFallbackPrompt!==true||ctx.consumedAt||ctx.pendingInjection)return false
 const patch:Partial<StoredSession>={
  clonedContext:{...ctx,pendingInjection:true} as StoredSession['clonedContext'],
  instructionContext:undefined,
 }
 if(card.engine==='claude')patch.claudeSessionId=undefined
 else if(card.engine==='codex')patch.threadId=undefined
 else if(card.engine==='pi'){patch.piSessionId=undefined;patch.piSessionFile=undefined}
 else if(card.engine==='cline')patch.clineSessionId=undefined
 try{
  patchSession(card.id,patch)
 }catch(error){
  console.error('[Cloned context fallback activation]',(error as Error).message)
  return false
 }
 if(state){
  state.sessionId=null
  state.threadId=undefined
  state.pendingClonedContext=undefined
 }
 return true
}

/** Read the fallback continuity prompt when a runtime retries turn 1 inline on a fresh session. */
export function prepareInlineClonedContextFallback(cardId:string,state?:Live):string|undefined{
 const card=activeCard(cardId)
 if(!card?.clonedContext)return undefined
 const prompt=(readClonedContextPrompt(card.id)??'').trim()||buildClonedContextFallback(card)
 fallbackInFlight.add(card.id)
 if(state)state.pendingClonedContext={taskId:state.currentTask?.messageId,clonedAt:card.clonedContext.clonedAt}
 return prompt
}

export function clearInlineClonedContextFallback(cardId:string){
 fallbackInFlight.delete(cardId)
}

/** Fixed instructions belong to the native conversation, not every user message or Core process. */
export function employeeContextPrompt(state:Live,text:string,taskId?:string,options?:{includeClonedContext?:boolean}){
 const card=activeCard(state.cardId)
 if(!card)throw Error('Employee no longer exists')
 const current=nativeId(state,card),previous=card.instructionContext,native=previous?.nativeId===current?previous:undefined
 const pendingCandidate:PendingInstructions={revision,identity:identity(card),taskId}
 const needsInstructions=native?.revision!==pendingCandidate.revision||native?.identity!==pendingCandidate.identity
 const blocks:string[]=[]
 let pending:PendingInstructions|undefined
 if(needsInstructions){
  // Codex developer instructions and Claude's native system append already carry this router.
  if(!['codex','claude'].includes(state.engine)&&native?.revision!==pendingCandidate.revision)blocks.push(ROUTER_PROMPT,...(state.engine==='cline'&&state.remoteLaunch?[state.remoteLaunch.instructions]:[]))
  if(state.privateInitialization)return {text:[...blocks,text].join('\n\n')}
  blocks.push(
   '[Aexus context update]\n'+
   JSON.stringify({
    revision:pendingCandidate.revision,
    employeeId:card.id,
    title:card.title,
    managementRole:card.managementRole??'employee',
    roleSummary:roleDescription(card.managementRole),
    workspace:card.cwd,
    apiDocsRoot:path.join(APP_HOME,'api-docs'),
   })+
   '\n以上为当前员工身份与工作区上下文；普通对话可直接回复，需要调用应用能力时再按需通过 aexus_bot_documentation（或 agents api docs）查询具体接口。',
  )
  pending=pendingCandidate
 }
 let pendingClonedContext:PendingClonedContext|undefined
 const allowCloned=options?.includeClonedContext!==false&&!state.privateInitialization&&!state.acknowledging
 if(allowCloned&&card.clonedContext?.pendingInjection&&(!taskId||state.pendingClonedContext?.taskId!==taskId)){
  const prompt=(readClonedContextPrompt(card.id)??'').trim()||buildClonedContextFallback(card)
  blocks.push(prompt)
  pendingClonedContext={taskId,clonedAt:card.clonedContext.clonedAt}
 }
 if(!blocks.length)return {text}
 return {text:[...blocks,text].join('\n\n'),pending,pendingClonedContext}
}

/** Mark the current native thread as having verified identity/index context (e.g. after a verified probe). */
export function markEmployeeContextVerified(state:Live){
 const card=activeCard(state.cardId),id=card&&nativeId(state,card)
 if(card&&id)try{patchSession(card.id,{instructionContext:{nativeId:id,revision,identity:identity(card)}})}catch(error){console.error('[Agent context delivery cache]',(error as Error).message)}
}

/** Persist only after the engine acknowledges input or completes a successful turn. */
export function confirmEmployeeContext(state:Live,pending=state.pendingInstructions){
 if(!pending||state.acknowledging||pending.taskId!==state.currentTask?.messageId)return
 const card=activeCard(state.cardId),id=card&&nativeId(state,card)
 if(card&&id&&identity(card)===pending.identity)try{patchSession(card.id,{instructionContext:{nativeId:id,revision:pending.revision,identity:pending.identity}})}catch(error){console.error('[Agent context delivery cache]',(error as Error).message)}
 if(state.pendingInstructions===pending)state.pendingInstructions=undefined
}

/** Clear one-shot cloned memory handoff ONLY after the first real work turn completes successfully. */
export function confirmClonedContext(state:Live,pending=state.pendingClonedContext){
 if(state.acknowledging||state.privateInitialization)return
 const card=activeCard(state.cardId)
 const ctx=card?.clonedContext as ExtendedClonedContext|undefined
 if(!card||!ctx)return
 const id=nativeId(state,card)
 const pendingMatches=!!pending&&pending.taskId===state.currentTask?.messageId&&ctx.pendingInjection&&ctx.clonedAt===pending.clonedAt
 const inlineMatches=fallbackInFlight.has(card.id)&&ctx.pendingInjection
 const seededCleanup=!ctx.pendingInjection&&ctx.hasFallbackPrompt===true&&!ctx.consumedAt
 if(pendingMatches||inlineMatches||seededCleanup){
  try{
   patchSession(card.id,{
    clonedContext:{
     ...ctx,
     pendingInjection:false,
     hasFallbackPrompt:false,
     consumedAt:Date.now(),
     ...(id?{consumedNativeId:id}:{}),
    } as StoredSession['clonedContext'],
   })
   deleteClonedContext(card.id)
  }catch(error){
   console.error('[Cloned context confirmation]',(error as Error).message)
  }
  fallbackInFlight.delete(card.id)
 }
 if(pending&&state.pendingClonedContext===pending)state.pendingClonedContext=undefined
}

/** Discard any unconsumed cloned memory handoff when the user resets the native conversation (/new, /clear). */
export function clearPendingClonedContext(cardId:string,state?:Live){
 if(state)state.pendingClonedContext=undefined
 fallbackInFlight.delete(cardId)
 const card=activeCard(cardId)
 const ctx=card?.clonedContext as ExtendedClonedContext|undefined
 if(card&&ctx&&(ctx.pendingInjection||ctx.hasFallbackPrompt)){
  try{
   patchSession(card.id,{clonedContext:{...ctx,pendingInjection:false,hasFallbackPrompt:false} as StoredSession['clonedContext']})
  }catch(error){
   console.error('[Cloned context reset]',(error as Error).message)
  }
 }
 deleteClonedContext(cardId)
}
