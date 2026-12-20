import {createHash} from 'node:crypto'
import {agentCredential,authenticate} from './agent-access'
import {withCaller,validateDelegation} from './authorization'
import {discussionPolicy,discussionTarget,postDiscussionMessage} from './discussion-context'
import {emptyAgentPost,type SharedTaskContext} from '../shared/chat-groups'
import type {Live} from './sessions'

export const DISCUSSION_TOOL={
 name:'aexus_bot_discussion_post',
 description:'Explicitly publish a nonempty GROUP reply using the current group/message IDs. Native ordinary output appears only in Team. For a private answer to the user call direct.post through the Core API, not this group tool. Unmentioned awareness turns are silent.',
 inputSchema:{type:'object',additionalProperties:false,required:['conversationType','conversationId','messageId','text'],properties:{conversationType:{type:'string',enum:['group']},conversationId:{type:'string',minLength:1},messageId:{type:'string',minLength:1},text:{type:'string',minLength:1,maxLength:2000,description:'Public reply text.'},mentions:{type:'array',items:{type:'string',minLength:1},maxItems:200,description:'Optional group member employee IDs to address.'}}}
} as const

type Scope={context:SharedTaskContext;taskId:string;credential:string;clientMessageId:string;decisions:Map<string,{text:string;mentionsKey:string;result:unknown}>}
const scopes=new WeakMap<Live,Scope>()
export function openDiscussionTool(state:Live,context:SharedTaskContext){
 if(!state.currentTask)throw Error('Shared work task is unavailable')
 const taskId=state.currentTask.messageId
 const scope:Scope={context,taskId,credential:agentCredential(state.cardId).token,clientMessageId:'discussion-post-'+createHash('sha256').update(JSON.stringify([context,state.cardId])).digest('hex'),decisions:new Map()}
 scopes.set(state,scope)
 return()=>{if(scopes.get(state)===scope)scopes.delete(state)}
}

/** Publication requires an explicit, scoped tool call; reading and model text never publish. */
export async function invokeDiscussionTool(state:Live,input:unknown,callId:string,signal?:AbortSignal):Promise<unknown>{
 signal?.throwIfAborted()
 const scope=scopes.get(state),task=state.currentTask
 if(state.acknowledging||state.privateInitialization||!state.running||!scope||!task||task.messageId!==scope.taskId||!task.chat||JSON.stringify(task.chat)!==JSON.stringify(scope.context))throw Error('Publication is unavailable outside the active shared response stage')
 if(!callId||!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['conversationType','conversationId','messageId','text','mentions'].includes(key)))throw Error('Provide conversationType, conversationId, messageId and nonempty public text')
 const value=input as {conversationType?:unknown;conversationId?:unknown;messageId?:unknown;text?:unknown;mentions?:unknown}
 const candidates=[scope.context,...(state.steeredChats??[]),...(state.pendingSteeredChats??[])]
 const matched=candidates.find(candidate=>{
  const target=discussionTarget(candidate)
  return value.conversationType===target.conversationType&&value.conversationId===target.conversationId&&value.messageId===target.messageId
 })
 if(!matched){
  const primary=discussionTarget(scope.context)
  if(primary.conversationType!=='group')throw Error('Channels are read-only feeds')
  throw Error('Publication target does not match the current shared request')
 }
 if(discussionTarget(matched).conversationType!=='group')throw Error('Channels are read-only feeds')
 if(emptyAgentPost(value.text))throw Error('Public text must be nonempty')
 if(value.mentions!==undefined&&(!Array.isArray(value.mentions)||value.mentions.length>200||value.mentions.some((id:unknown)=>typeof id!=='string'||!id.trim()||id!==id.trim())))throw Error('Mentions must be an array of employee IDs')
 const mentions=value.mentions===undefined?undefined:[...new Set<string>(value.mentions)]
 const mentionsKey=JSON.stringify(mentions??[])
 validateDelegation(task.delegation,state.cardId)
 const postKey=matched===scope.context?scope.clientMessageId:'discussion-post-'+createHash('sha256').update(JSON.stringify([matched,state.cardId])).digest('hex')
 return withCaller(authenticate(scope.credential),async()=>{
  const policy=discussionPolicy(matched,state.cardId),text=value.text as string
  if(policy.mode==='awareness'||policy.muted)throw Error('Context-only or muted recipients cannot publish from this turn')
  const prior=scope.decisions.get(postKey)
  if(prior){if(prior.text!==text||prior.mentionsKey!==mentionsKey)throw Error('A public reply was already posted by this tool');return prior.result}
  const result={...await postDiscussionMessage(matched,text,postKey,mentions),nextAction:'end_turn' as const,instruction:'Public reply posted.'}
  scope.decisions.set(postKey,{text,mentionsKey,result});return result
 })
}
