import {isAppAdministrator} from './application-authority'
import {attachmentPaths,attachmentInfo} from '../shared/message-attachments'
import {DIRECT_ATTACHMENT_PREFIX,DIRECT_UPLOAD_PREFIX} from '../shared/direct-messages'
import {buildAttachedWorkspaceNotice} from '../shared/conversation-workspaces'
import {buildGrantPrompt} from './build-api'
import {directFileEndpoint,directUploadEndpoint,dispatchDirectInput,readDirectStateReadOnly} from './direct-messages'
import {employeeSettings,nativeSessionRefs,type MessageReply,type EffortLevel,type ModelInfo,type SlashCommand,type ImageInput,type EmployeeKind,type NativeOrigin,type Session,type StoredSession} from '../shared/types'
import type {MessageQuote} from '../shared/message-quotes'
import {ENGINE_DEFINITIONS,isEngine,isNativeAcp,assertEngineWorkspace} from '../shared/engines'
import {assertEngineExecutable} from './engines/registry'
import {openEngine} from './engines/runtime'
import type {EngineDriver} from './engines/contract'
import {AsyncQueue} from './engines/session-support'
import {messageSourceView,SOURCE_VIEW_LABELS,type MessageSourceView,type NativeInputContext} from '../shared/message-source'
import {employeeContextPrompt,confirmEmployeeContext,confirmClonedContext,type PendingInstructions,type PendingClonedContext} from './employee-context'
import {messageSourcePrompt} from './message-source'
import {discussionPolicy as chatAcknowledgmentPolicy,discussionPrompt as chatTaskPrompt,recordDiscussionDelivery as updateChatDelivery} from './discussion-context'
import {openDiscussionTool} from './discussion-tool'
import {prepareDocumentationTool} from './documentation-tool'
import {prepareApiTool} from './api-tool'
import {markPreDispatchSendError,type PrivateSendAttempt} from './private-send-receipts'
import type {SharedTaskContext as ChatTaskContext} from '../shared/chat-groups'
import {assertEmployeeReady,readyInitialization} from './initialization-state'
import {hasGlobalRole,assertManagementKind,type Delegation,type CurrentTask} from '../shared/management'
import {prepareRemoteAgentAccess,prepareRemoteEmployeeDocuments,closeRemoteAgentAccess} from './remote-agent-access'
import {employeeProcessOptions} from './agent-process-isolation'
import {delegationFor,validateDelegation,authorizeSlash,requestContext} from './authorization'
import {activityPreview,employeeActivity} from '../shared/activity'
import {dirname} from 'node:path'
import {workspaceFiles} from './files'
import {type RemoteTarget} from '../shared/remote'
import {checkRemote,prepareRemote,resolveEmployeeWorkspace,remoteFiles,type RemoteLaunch} from './tunnel'
import type {PermissionMode,Query,SDKUserMessage} from '@anthropic-ai/claude-agent-sdk'
import {activeModel,mergeCommands,engineCommands} from '../shared/engine-commands'
import {type SandboxMode} from './codex'
import {deepSeekProvider,deepSeekModel,deepSeekEffort,type DeepSeekProvider} from './claude-provider'
import {prepareWorkspacePlugins} from './plugins/runtime'
import {patchSession,readStoreReadOnly,transactStore} from './store'
import {catalogReadOnly as chatCatalog} from './chat-group-store'
import {conversation,forget,restoreTranscript,saveTranscript,resolveMessageReply} from './transcripts'
import {approvalsFor,cancelApprovals} from './approvals'
import {centralizedWorkspacesRoot,employeeRoot,employeeWorkspace,executionEmployee,cloudRelative} from './workspaces'
import {provisionEmployee,ensureEmployeeBootstrap,employeeInstructions} from './plugins/documents'
import {checkCloudNative,cloudNativeTarget} from './cloud-native'
import {flushSessionDelta,getSessionDeltaRevision,recordSessionDeltaFromEvent,setSessionDeltaDispatcher} from './session-delta-coalescer'
import {acknowledgeGroupRequestWithHost,runPrivateInitializationWithHost,runSessionCommand,setEffortWithHost,setFastModeWithHost,setModelWithHost,setPermissionModeWithHost,setPlanModeWithHost,setRemoteAdminWithHost,setThinkingWithHost,type SessionCommandHost} from './session-commands'
export {AsyncQueue,sandboxFor,codexEffort} from './engines/session-support'
export {flushSessionDelta,getSessionDeltaRevision}
export {buildOptions} from './engines/claude-options'
const SESSION_CLOSE_TIMEOUT_MS = 5_000, CRASH_OUTCOME_WINDOW_MS = 10_000

const removingEmployees=new Set<string>()
export function beginEmployeeRemoval(id:string){if(removingEmployees.has(id))throw new Error('员工正在移除中');removingEmployees.add(id)}
export function endEmployeeRemoval(id:string){removingEmployees.delete(id)}
export function assertNotRemoving(id?:string){if(id&&(removingEmployees.has(id)||readStoreReadOnly().sessions.find(c=>c.id===id)?.deleting))throw new Error('员工正在移除中，无法打开会话')}

/** Scrub internal delegation secrets (credentialHash, globalGrantId) before exposing CurrentTask across APIs/IPC/WS. */
export function sanitizePublicCurrentTask(task: CurrentTask | undefined): CurrentTask | undefined {
  if (!task) return undefined
  if (!task.delegation) return { ...task }
  const { credentialHash: _cred, globalGrantId: _grant, ...safeDelegation } = task.delegation
  return { ...task, delegation: safeDelegation as Delegation }
}
export const sanitizeTaskForProjection = sanitizePublicCurrentTask

export type Engine = import('../shared/engines').EngineId

export type Live = {
  buildApiGrantedAtSpawn?:boolean
  buildApiContextInjected?:boolean
  driver:EngineDriver; driverSendInProgress?:boolean; privateSend?:PrivateSendAttempt
  privateInitialization?:boolean; acknowledging?:boolean; bootstrapInstructions?:string
  pendingInstructions?:PendingInstructions; pendingClonedContext?:PendingClonedContext
  clonedTurnHadOutput?:boolean; clonedTurnNativeBefore?:string; cardId:string
  currentTask?:CurrentTask; steeredChats?:ChatTaskContext[]; lastFailedSteeredChats?:ChatTaskContext[]
  pendingSteeredChats?:ChatTaskContext[]
  lastTurnOutcome?:{taskId:string;status:'completed'|'failed'|'interrupted';error?:string;at?:number}
  preparingInput?:boolean; steeringInFlight?:number; kind:EmployeeKind; nativeOrigin?:NativeOrigin
  engine:Engine; q:Query; input:AsyncQueue<SDKUserMessage>; sessionId:string|null; threadId?:string
  cwd:string; workRoot?:string; permissionRoot?:string; remote?:RemoteTarget|null
  nativeRemote?:RemoteTarget; remoteLaunch?:RemoteLaunch; provider?:DeepSeekProvider; model?:string
  thinkingEnabled:boolean; planMode?:boolean; remoteAdmin?:boolean; fastMode?:boolean
  effort?:EffortLevel; sandbox:SandboxMode; permissionMode:PermissionMode; running:boolean
  ended?:boolean; queueDispatching?:boolean
  nativeTasks?:Record<string,{processId:string;command:string;cwd:string;status:string}>
  nativeContinuation?:boolean
  pendingMessages?:{id:string;text:string;images?:string[];files?:string[];delegation?:Delegation;sourceView?:MessageSourceView;chat?:ChatTaskContext;replyTo?:string;replyQuote?:MessageQuote;crossReply?:MessageReply}[]
  queue:{text:string;images?:ImageInput[];taskId?:string}[]; abort?:AbortController; finished?:Promise<void>
}

export type Emitter = (channel: string, payload: unknown) => void

const privateTurns=new Map<string,Emitter>()
const nativeInputs=new Map<string,{text:string;images?:string[];files?:import('../shared/message-attachments').MessageAttachment[];author?:import('../shared/management').PrincipalRef;reply?:MessageReply;taskId?:string;sourceView?:MessageSourceView}>()
const pendingSendCommits=new Map<string,()=>void>()
const inFlightSteerEntries=new WeakSet<object>()
function nativeInputContext(state:Live,prompt:string,directOverride?:string,sourceOverride?:MessageSourceView|null,chatOverride?:ChatTaskContext):NativeInputContext{
 const task=state.currentTask,directId=sourceOverride!==undefined?directOverride:task?.directMessageId,source=sourceOverride!==undefined?sourceOverride:task?.sourceView
 const effectiveChat=chatOverride??(sourceOverride===undefined?task?.chat:undefined)
 const sender=chatOverride?requestContext().principal:sourceOverride!==undefined?requestContext().principal:task?.delegation.requestedBy,name=sender?.kind==='agent'?readStoreReadOnly().sessions.find(c=>c.id===sender.employeeId)?.title??'Former teammate':'User'
 let origin:NativeInputContext['origin']
 if(directId)origin={kind:'direct',name,id:state.cardId,messageId:directId}
 else if(effectiveChat&&'groupId' in effectiveChat)origin={kind:'group',id:effectiveChat.groupId,messageId:effectiveChat.messageId,name:chatCatalog().groups.find(g=>g.id===effectiveChat.groupId)?.name??'Former group'}
 else if(effectiveChat&&'channelId' in effectiveChat)origin={kind:'channel',id:effectiveChat.channelId,messageId:effectiveChat.entryId,name:'Channel'}
 else origin={kind:source==='news'?'news':source==='company'?'company':'unknown',name:SOURCE_VIEW_LABELS[source??'company']}
 return {origin,phase:state.acknowledging?'read':'work',prompt}
}
let broadcast: Emitter = () => {}
const observers = new Set<Emitter>()

setSessionDeltaDispatcher((event) => {
  broadcast('session:delta', event)
  for (const listener of observers) listener('session:delta', event)
})

function activeNativeSessionId(state:Live,card?:StoredSession):string|undefined{
  const acpId=card&&isNativeAcp(state.engine)?[...nativeSessionRefs(card)].reverse().find(ref=>ref.engine===state.engine)?.id:undefined
  const id=state.engine==='codex'?state.threadId??card?.threadId:state.sessionId??(state.engine==='claude'?card?.claudeSessionId:state.engine==='cline'?card?.clineSessionId:state.engine==='pi'?card?.piSessionId:acpId)
  return id?state.engine+':'+id:undefined
}

const emit: Emitter = (channel, payload) => {
  const data=payload as any
  if(channel==='session:turn-start'&&typeof data?.sessionId==='string'){
    const commit=pendingSendCommits.get(data.sessionId)
    if(commit){pendingSendCommits.delete(data.sessionId);commit()}
  }
  const state=live.get(data?.sessionId)
  const taskIdBeforeBroadcast=state?.currentTask?.messageId
  if(state?.pendingClonedContext&&!state.acknowledging&&!state.privateInitialization){
    if(
      (channel==='session:message'&&data.message?.type==='assistant')||
      (channel==='session:codex'&&['item/started','item/completed','item/agentMessage/delta'].includes(data.event?.method))||
      (channel==='session:agent'&&['text-delta','delta','text','tool-start','tool_call'].includes(data.event?.kind??data.event?.type))
    )state.clonedTurnHadOutput=true
  }
  const turnSucceeded=(channel==='session:result'&&data.success===true)||(channel==='session:message'&&data.message?.type==='result'&&!data.message.is_error&&data.message.subtype==='success')
  if(state&&!state.acknowledging&&((channel==='session:receipt'&&data.taskId===state.pendingInstructions?.taskId)||turnSucceeded))confirmEmployeeContext(state)
  if(state&&!state.acknowledging&&!state.privateInitialization&&turnSucceeded){confirmClonedContext(state);state.clonedTurnHadOutput=false;state.clonedTurnNativeBefore=undefined}
  if(state&&((channel==='session:result'&&data.success===false)||channel==='session:error'||channel==='session:interrupted'||channel==='session:closed')){
    if(state.pendingClonedContext&&!state.acknowledging&&!state.privateInitialization){
      const card=readStoreReadOnly().sessions.find(c=>c.id===state.cardId&&!c.deleting)
      const nativeNow=activeNativeSessionId(state,card)
      const boundDuringTurn=Boolean(nativeNow&&nativeNow!==state.clonedTurnNativeBefore)
      if((state.clonedTurnHadOutput||boundDuringTurn)&&card?.clonedContext?.pendingInjection)confirmClonedContext(state)
    }
    state.pendingClonedContext=undefined;state.clonedTurnHadOutput=false;state.clonedTurnNativeBefore=undefined
  }
  const hidden=privateTurns.get((payload as {sessionId?:string})?.sessionId??'')
  if(hidden)hidden(channel,payload)
  if(hidden&&live.get((payload as {sessionId?:string})?.sessionId??'')?.acknowledging&&['session:message','session:agent','session:codex','session:turn-start','session:turn-end','session:error'].includes(channel))broadcast('session:context-event',{sessionId:(payload as any).sessionId,event:channel,payload})
  if((hidden||live.get((payload as {sessionId?:string})?.sessionId??'')?.privateInitialization)&&channel!=='session:changed'&&!(live.get((payload as {sessionId?:string})?.sessionId??'')?.acknowledging&&channel==='session:receipt'))return
  broadcast(channel, payload)
  if (
    state &&
    ['session:turn-end', 'session:interrupted', 'session:error', 'session:closed', 'session:end'].includes(channel) &&
    !state.privateInitialization &&
    !state.acknowledging &&
    state.currentTask &&
    (!taskIdBeforeBroadcast || state.currentTask.messageId === taskIdBeforeBroadcast)
  ) {
    state.currentTask = undefined
    if (channel !== 'session:closed' && typeof data?.sessionId === 'string' && live.has(data.sessionId)) {
      rememberMeta(data.sessionId, { currentTask: undefined })
    }
  }
  for (const listener of observers) listener(channel, payload)
  recordSessionDeltaFromEvent(channel, data)
}
export function onSessionEvent(listener: Emitter) { observers.add(listener); return () => { observers.delete(listener) } }
const taskOwners = new Map<string, string>()
export function assertEmployeeControl(cardId: string, owner?: string, repairFailed=false) {
  if(!repairFailed||readStoreReadOnly().sessions.find(card=>card.id===cardId)?.initialization?.status!=='failed')assertEmployeeReady(cardId)
  if (taskOwners.has(cardId) && taskOwners.get(cardId) !== owner) throw new Error('Employee is reserved by a scheduled task; cancel that run first')
}
export function reserveEmployee(cardId: string, owner: string) {
  assertNotRemoving(cardId);assertEmployeeControl(cardId)
  const card = readStoreReadOnly().sessions.find(c => c.id === cardId)
  if (!card) throw new Error('Unknown employee')
  if ([...live].some(([id,s]) => s.cardId === cardId && (s.running||s.acknowledging||s.queueDispatching||s.pendingMessages?.length||approvalsFor(id).length))) throw new Error('Employee is busy')
  taskOwners.set(cardId, owner)
  return () => { if (taskOwners.get(cardId) === owner){taskOwners.delete(cardId);for(const [id,state] of live)if(state.cardId===cardId)dispatchQueued(state,id)} }
}
export function setEmitter(fn: Emitter): void { broadcast = fn }

const live = new Map<string, Live>()
const closingSessions = new Map<string, Promise<void>>()
export function getClosingSessionPromise(cardId: string): Promise<void> | undefined { return closingSessions.get(cardId) }

function trackCardSessionTeardown(cardId: string, driver: EngineDriver): Promise<void> {
  const prior = closingSessions.get(cardId)
  const closePromise = (async () => {
    if (prior) await prior.catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.resolve().then(() => driver.close()),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, SESSION_CLOSE_TIMEOUT_MS); timer.unref?.() }),
      ])
    } catch { /* driver may have already exited */ }
    finally { if (timer) clearTimeout(timer) }
    try { closeRemoteAgentAccess(cardId) } catch { /* ignore remote agent access cleanup errors */ }
  })().finally(() => {
    if (closingSessions.get(cardId) === closePromise) closingSessions.delete(cardId)
  })
  closingSessions.set(cardId, closePromise)
  return closePromise
}

export function newSessionId(): string { return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}` }
export function getLive(id: string): Live | undefined { return live.get(id) }
export function findLiveByCardId(cardId: string): { id: string; session: Live } | undefined {
  for (const [id, session] of live.entries()) if (session.cardId === cardId) return { id, session }
  return undefined
}
export function listLive(): { id: string; engine: Engine; cwd: string }[] {
  return [...live.entries()].map(([id, s]) => ({ id, engine: s.engine, cwd: s.cwd }))
}

export type StartArgs = {
  delegation?:Delegation; cardId?:string; kind?:EmployeeKind; remote?:RemoteTarget|null
  hostId?:string; remoteDir?:string; title?:string; directoryMode?:string; engine?:Engine
  cwd?:string; model?:string; permissionMode?:PermissionMode; thinking?:boolean
  planMode?:boolean; remoteAdmin?:boolean; fastMode?:boolean; effort?:EffortLevel
  clineSessionId?:string; piSessionId?:string; claudeSessionId?:string; threadId?:string
}

const openingSessions=new Map<string,Promise<{sessionId:string;cwd:string;engine:Engine}>>()
export async function startSession(args:StartArgs={},owner?:string){
  assertEmployeeReady(args.cardId)
  if(!args.cardId)return startSessionInner(args,owner)
  const existing=openingSessions.get(args.cardId);if(existing)return existing
  const pending=startSessionInner(args,owner);openingSessions.set(args.cardId,pending)
  try{return await pending}finally{openingSessions.delete(args.cardId)}
}
async function startSessionInner(args: StartArgs = {}, owner?: string): Promise<{ sessionId: string; cwd: string; engine: Engine }> {
  const openingDelegation=args.delegation
  if(args.cardId){const closing=closingSessions.get(args.cardId);if(closing)await closing}
  assertNotRemoving(args.cardId)
  const initialStore=readStoreReadOnly() as import('../shared/types').Store
  let card = args.cardId ? initialStore.sessions.find((c) => c.id === args.cardId) : undefined
  if (args.cardId && !card) throw new Error(`no such card ${args.cardId}`)
  if (card && card.kind!=='cloud-native-worker' && card.engine === 'codex' && employeeSettings(initialStore,card).mode === 'cloud' && card.codexExecution !== 'native-v1') {
    const next=patchSession(card.id,{nativeSessions:nativeSessionRefs(card),threadId:undefined,codexExecution:'native-v1'})
    card=next.sessions.find(c=>c.id===card!.id)!
  }
  if (card) {
    const checkStore=readStoreReadOnly() as import('../shared/types').Store
    assertManagementKind(card,hasGlobalRole(checkStore.access,card),employeeSettings(checkStore,card).mode==='cloud')
    ensureEmployeeBootstrap(card,checkStore)
    if(card.accessMode==='isolated')employeeProcessOptions(card.id)
    if(card.kind==='cloud-native-worker')cloudNativeTarget(card)
    employeeWorkspace(checkStore,card.cwd,card.id)
    const existing = [...live.entries()].find(([, s]) => s.cardId === card!.id)
    if(existing){
      const alive=!existing[1].ended&&existing[1].driver.isAlive?.()!==false
      if(alive&&(isSessionQueueing(card.id)||!!existing[1].buildApiGrantedAtSpawn===!!card.buildApiGranted)&&existing[1].engine===card.engine&&existing[1].kind===(card.kind??'worker')&&JSON.stringify(existing[1].remote??null)===JSON.stringify(executionEmployee(checkStore,card).remote))return {sessionId:existing[0],cwd:existing[1].remote?.directory??existing[1].cwd,engine:existing[1].engine}
      await closeSession(existing[0])
    }
    assertEmployeeControl(card.id, owner)
    args = { ...card, cardId: card.id }
  }
  const sessionId = newSessionId()
  const storeValue=readStoreReadOnly() as import('../shared/types').Store
  const config=card?employeeSettings(storeValue,card):employeeSettings(storeValue,{workspaceMode:args.hostId?'cloud':'local',hostId:args.hostId,remoteRoot:args.remoteDir,directoryMode:args.directoryMode as any})
  const root=card?employeeRoot(storeValue,card):config.mode==='cloud'?config.directory:centralizedWorkspacesRoot(storeValue)
  if(!card&&args.remote!==undefined&&args.remote!==null)throw new Error('云主机连接请通过 hostId 指定已登记的云主机')
  const resolved=!card?await resolveEmployeeWorkspace(storeValue,{title:args.title||`New ${args.engine==='codex'?'Codex':'Claude'} session`,cwd:args.cwd,directoryMode:args.directoryMode,hostId:args.hostId,remoteDir:args.remoteDir}):undefined
  const cwd = card?employeeWorkspace(storeValue,card.cwd,card.id):resolved!.cwd
  assertEngineWorkspace(card?.engine??args.engine??'claude',config.mode,card?.kind??args.kind??'worker')
  const remote=config.mode==='cloud'?{...(resolved?.remote??config.remote!),directory:cwd}:null
  const kind=card?.kind??'worker',nativeRemote=kind==='cloud-native-worker'?cloudNativeTarget(card!).target:undefined
  if(nativeRemote&&card)await checkCloudNative(card.hostId!,card.engine,cloudRelative(config,cwd))
  if(!remote)provisionEmployee(cwd,root!,config)
  const workRoot=config.mode==='work'?root:undefined,permissionRoot=workRoot?dirname(workRoot):undefined
  if(workRoot)await prepareWorkspacePlugins(cwd,config.pluginId!,card?.id??sessionId)
  if(card){const closingMidSetup=closingSessions.get(card.id);if(closingMidSetup)await closingMidSetup}
  const controlBin=remote&&card?await prepareRemoteAgentAccess(card.id,remote):undefined
  if(remote&&card&&!controlBin)await prepareRemoteEmployeeDocuments(card.id,remote)
  const remoteLaunch=remote&&!nativeRemote?(await checkRemote(remote),['claude','cline','pi'].includes(args.engine??'claude')?await prepareRemote(card?.id??sessionId,'claude',{...remote,cliBin:controlBin}):undefined):undefined
  const latest=readStoreReadOnly() as import('../shared/types').Store,latestConfig=card?employeeSettings(latest,card):config
  if(card&&(employeeRoot(latest,card)!==root||latestConfig.mode!==config.mode||latestConfig.pluginId!==config.pluginId||JSON.stringify(latestConfig.remote)!==JSON.stringify(config.remote)))throw new Error('工作区配置已变更，请重新打开会话')
  if(card&&!latest.sessions.some(c=>c.id===card!.id&&c.cwd===card!.cwd&&c.engine===card!.engine&&JSON.stringify(executionEmployee(latest,c).remote)===JSON.stringify(remote)))throw new Error('员工已被移除或调整目录，请重新打开会话')
  if(card){
    const existing=[...live.entries()].find(([,s])=>s.cardId===card!.id)
    if(existing){
      if(!existing[1].ended&&existing[1].driver.isAlive?.()!==false)return {sessionId:existing[0],cwd:existing[1].remote?.directory??existing[1].cwd,engine:existing[1].engine}
      await closeSession(existing[0])
    }
    const closingBeforeOpen=closingSessions.get(card.id)
    if(closingBeforeOpen)await closingBeforeOpen
  }
  assertNotRemoving(card?.id)
  if(!remote)employeeWorkspace(latest,cwd,card?.id,false)
  const engine: Engine = args.engine ?? 'claude'
  if(!nativeRemote)await assertEngineExecutable(engine)
  if (!isEngine(engine)) throw new Error(`Unknown engine: ${engine}`)
  if (engine === 'codex') args = { ...args, effort: card?args.effort:(args.effort??'low') }
  const provider=engine==='claude'&&!nativeRemote?deepSeekProvider(remote?undefined:cwd):undefined
  if(provider)args={...args,model:deepSeekModel(provider,args.model||'deepseek-flash'),thinking:args.thinking??false,effort:provider.customPicker?args.effort:deepSeekEffort(args.effort),fastMode:false}
  const permissionMode = args.permissionMode ?? latest.preferences?.defaultPermissionMode ?? 'bypassPermissions'
  const cardId = card?.id ?? sessionId
  validateDelegation(openingDelegation,cardId)
  patchSession(cardId, {
    ...card,...(!card?{initialization:readyInitialization({mode:'local',docsVerified:false}),createdBy:requestContext().principal,managementRole:'employee' as const,accessMode:'trusted' as const}:{}), engine, cwd, workspaceMode: card?.workspaceMode ?? (config.mode === 'build' ? 'local' : config.mode), ...(card?.hostId ?? config.hostId ? { hostId: card?.hostId ?? config.hostId } : {}), ...(card?.remoteRoot ?? resolved?.remoteRoot ?? config.directory ? { remoteRoot: card?.remoteRoot ?? resolved?.remoteRoot ?? config.directory } : {}), ...(card?.pluginId ?? config.pluginId ? { pluginId: card?.pluginId ?? config.pluginId } : {}), remote:undefined,
    threadId:args.threadId,claudeSessionId:args.claudeSessionId,
    title: args.title || `New ${engine === 'codex' ? 'Codex' : 'Claude'} session`,
    createdAt: card?.createdAt ?? Date.now(), model: args.model, effort: args.effort,
    permissionMode, planMode:args.planMode??false,fastMode:args.fastMode??false,remoteAdmin:args.remoteAdmin??false, thinking: engine === 'claude' && args.thinking !== false
  })
  const access=employeeProcessOptions(cardId)
  if(access.profile&&(engine==='codex'||engine==='claude'))patchSession(cardId,{nativeConfigRoot:engine==='codex'?access.env.CODEX_HOME:access.env.CLAUDE_CONFIG_DIR})
  restoreTranscript(sessionId, cardId, engine)

  const opened=await openEngine({args,card,kind,engine,cardId,sessionId,cwd,workRoot,permissionRoot,remote,nativeRemote,remoteLaunch,provider,permissionMode,host:{register:(id,state)=>live.set(id,state),isOpen:id=>live.has(id),metadata:id=>info.get(id),isPrivateTurn:id=>privateTurns.has(id),emit,rememberMeta,rememberTerminalCommands,sessionInfo,dispatchQueued,onEnded:evictEndedSession}})
  prepareDocumentationTool(require_(sessionId))
  prepareApiTool(require_(sessionId),sessionId,()=>emit('session:changed',{sessionId}))
  return opened
}

function invokeDriverSend(s:Live,sessionId:string,prompt:string,images:ImageInput[],taskId:string|undefined,beforeContext?:()=>void){
  let committed=false
  const commit=()=>{
    if(committed)return
    committed=true
    beforeContext?.()
    if(!s.privateInitialization)broadcast('session:input-context',{sessionId,context:nativeInputContext(s,prompt),body:nativeInputs.get(sessionId),taskId})
  }
  pendingSendCommits.set(sessionId,commit)
  s.driverSendInProgress=true
  try{
    s.driver.send(prompt,images,taskId)
    commit()
  }catch(error){
    const wrapped=error instanceof Error?error:new Error(String(error))
    throw markPreDispatchSendError(wrapped,committed||s.running)
  }finally{
    s.driverSendInProgress=false
    if(pendingSendCommits.get(sessionId)===commit)pendingSendCommits.delete(sessionId)
  }
}

const queuedPrivateSends=new Map<string,PrivateSendAttempt>()
const reopeningPrivateQueueIds=new Map<string,Set<string>>()
export function privateSendQueued(employeeId:string,queueId:string){return Boolean(reopeningPrivateQueueIds.get(employeeId)?.has(queueId))||[...live.values()].some(state=>state.cardId===employeeId&&(state.pendingMessages?.some(message=>message.id===queueId)||state.privateSend?.queueId===queueId))}
export function grantBuildApi(employeeId:string){
  if(requestContext().principal.kind!=='operator')throw Error('Only the operator can grant Build API access')
  const current=readStoreReadOnly().sessions.find(card=>card.id===employeeId)
  if(current?.buildApiGranted)return
  transactStore(store=>{
    const card=store.sessions.find(card=>card.id===employeeId&&!card.deleting)
    if(!card)throw Error('Employee no longer exists')
    card.buildApiGranted=true
    card.buildApiGrantedAt??=Date.now()
  })
  emit('session:changed',{sessionId:findLiveByCardId(employeeId)?.id??employeeId,cardId:employeeId})
}
export function isSessionQueueing(employeeId:string){return taskOwners.has(employeeId)||[...live.values()].some(state=>state.cardId===employeeId&&(state.running||state.acknowledging||state.queueDispatching||!!state.pendingMessages?.length))}
function interruptQueuedPrivateSend(id:string,reason:string){const attempt=queuedPrivateSends.get(id);try{attempt?.interrupted(reason)}catch(error){return error}finally{queuedPrivateSends.delete(id)}}

export function evictEndedSession(id:string,reason?:string){
  const s=live.get(id)
  if(!s)return
  const errorMsg=reason?.trim()||'Employee session connection ended'
  const activeTaskId=s.currentTask?.messageId
  const wasActiveOrRecentCrash=Boolean(
    s.running||s.acknowledging||
    (activeTaskId&&(!s.lastTurnOutcome||(s.lastTurnOutcome.taskId===activeTaskId&&s.lastTurnOutcome.status!=='completed'&&Date.now()-(s.lastTurnOutcome.at??0)<CRASH_OUTCOME_WINDOW_MS)))
  )
  s.ended=true;s.running=false
  try{s.privateSend?.interrupted('The employee session connection ended before private message dispatch. It was not replayed.')}catch{}
  if(s.acknowledging)privateTurns.get(id)?.('session:end',{sessionId:id})
  cancelApprovals(id)
  if(activeTaskId&&wasActiveOrRecentCrash)s.lastTurnOutcome={taskId:activeTaskId,status:'interrupted',error:errorMsg,at:Date.now()}
  const crashPatch={status:'interrupted' as const,error:errorMsg,...(wasActiveOrRecentCrash?{fromSessionEnd:true}:{})}
  updateChatDelivery(s.cardId,s.currentTask?.chat,crashPatch)
  for(const steeredChat of s.steeredChats??[])updateChatDelivery(s.cardId,steeredChat,{status:'interrupted',error:errorMsg,fromSessionEnd:true})
  if(wasActiveOrRecentCrash){
    for(const failedSteered of s.lastFailedSteeredChats??[])updateChatDelivery(s.cardId,failedSteered,{status:'interrupted',error:errorMsg,fromSessionEnd:true})
  }
  for(const pendingSteered of s.pendingSteeredChats??[])updateChatDelivery(s.cardId,pendingSteered,{status:'interrupted',error:errorMsg,fromSessionEnd:true})
  s.steeredChats=undefined;s.lastFailedSteeredChats=undefined;s.pendingSteeredChats=undefined
  const pending:Array<{entry:NonNullable<Live['pendingMessages']>[number];privateSend?:PrivateSendAttempt}>=[]
  for(const entry of s.pendingMessages??[]){
    const privateSend=queuedPrivateSends.get(entry.id)
    queuedPrivateSends.delete(entry.id)
    if(inFlightSteerEntries.has(entry)){
      try{privateSend?.interrupted(errorMsg)}catch{}
      updateChatDelivery(s.cardId,entry.chat,{status:'interrupted',error:errorMsg,fromSessionEnd:true})
      continue
    }
    pending.push({entry,privateSend})
  }
  s.pendingMessages=[]
  const trackedReopenIds:string[]=[]
  for(const {entry,privateSend} of pending){
    if(privateSend){
      let set=reopeningPrivateQueueIds.get(s.cardId)
      if(!set){set=new Set();reopeningPrivateQueueIds.set(s.cardId,set)}
      set.add(entry.id)
      trackedReopenIds.push(entry.id)
    }
  }
  const clearReopenId=(queueId:string)=>{
    const set=reopeningPrivateQueueIds.get(s.cardId)
    if(!set)return
    set.delete(queueId)
    if(set.size===0)reopeningPrivateQueueIds.delete(s.cardId)
  }
  emit('session:closed',{sessionId:id,cardId:s.cardId,message:errorMsg,...(activeTaskId?{taskId:activeTaskId}:{})})
  forget(id);live.delete(id);nativeInputs.delete(id);info.delete(id)
  const closePromise=trackCardSessionTeardown(s.cardId,s.driver)
  if(!pending.length)return
  void closePromise.then(()=>startSession({cardId:s.cardId})).then(reopened=>{
    for(const {entry,privateSend} of pending){
      try{
        const nextEntry=enqueueMessage(reopened.sessionId,entry.text,entry.images??[],entry.delegation,entry.chat,entry.replyTo,entry.replyQuote,entry.crossReply,entry.files??[],privateSend,entry.sourceView)
        if(entry.chat&&live.get(reopened.sessionId)?.pendingMessages?.some(m=>m.id===nextEntry.id)){
          updateChatDelivery(s.cardId,entry.chat,{status:'queued',sessionId:reopened.sessionId,queueId:nextEntry.id})
        }
      }catch(error){
        try{privateSend?.failed(error)}catch{}
        updateChatDelivery(s.cardId,entry.chat,{status:'failed',error:String(error)})
      }finally{
        clearReopenId(entry.id)
      }
    }
  }).catch(error=>{
    for(const {entry,privateSend} of pending){
      clearReopenId(entry.id)
      try{privateSend?.failed(error)}catch{}
      updateChatDelivery(s.cardId,entry.chat,{status:'failed',error:String(error)})
    }
  }).finally(()=>{
    for(const queueId of trackedReopenIds)clearReopenId(queueId)
  })
}
function dispatchQueued(s:Live,id:string){
  if(!live.has(id)||taskOwners.has(s.cardId)||s.running||s.acknowledging||s.queueDispatching||(s.steeringInFlight??0)>0||!s.pendingMessages?.length)return
  if(s.ended||s.driver.isAlive?.()===false){evictEndedSession(id);return}
  if(!!s.buildApiGrantedAtSpawn!==!!readStoreReadOnly().sessions.find(card=>card.id===s.cardId)?.buildApiGranted){
    // Reopen with the new process identity, retaining queued sends and their receipt bindings.
    evictEndedSession(id)
    return
  }
  s.queueDispatching=true
  const next=s.pendingMessages.shift()!,privateSend=queuedPrivateSends.get(next.id);queuedPrivateSends.delete(next.id);rememberMeta(id,{pendingMessages:[...s.pendingMessages]})
  void sendMessage(id,next.text,undefined,next.images,next.delegation,next.chat,next.replyTo,next.replyQuote,next.crossReply,next.files,privateSend,next.sourceView).then(sent=>{if(!sent){privateSend?.interrupted('Private message preparation was interrupted. It was not replayed.');updateChatDelivery(s.cardId,next.chat,{status:'interrupted',error:'Message preparation was interrupted'})}}).catch(error=>{try{privateSend?.failed(error)}catch(saveError){emit('session:error',{sessionId:id,message:String(saveError)})};updateChatDelivery(s.cardId,next.chat,{status:'failed',error:String(error)});if(!next.delegation?.groupNotice&&!next.delegation?.channelNotice)emit('session:error',{sessionId:id,message:String(error)})}).finally(()=>{s.queueDispatching=false;if(!s.running)queueMicrotask(()=>dispatchQueued(s,id))})
}
function isGroupNotice(delegation:Delegation,chat:ChatTaskContext|undefined,employeeId:string){
  const notice=delegation.groupNotice??delegation.channelNotice
  if(notice&&(!chat||notice.employeeId!==employeeId||('groupId' in notice? !('groupId' in chat)||notice.groupId!==chat.groupId||notice.messageId!==chat.messageId:!('channelId' in chat)||notice.channelId!==chat.channelId||notice.entryId!==chat.entryId)))throw Error('Shared awareness scope does not match this message')
  if(chat&&(chatAcknowledgmentPolicy(chat,employeeId).mode==='awareness')!==!!notice)throw Error('Shared delivery mode does not match its delegation')
  return !!notice
}
export function enqueueMessage(id:string,text:string,images:string[]=[],delegation?:Delegation,chat?:ChatTaskContext,replyTo?:string,replyQuote?:MessageQuote,crossReply?:MessageReply,filePaths:string[]=[],privateSend?:PrivateSendAttempt,sourceView?:MessageSourceView){
  const s=require_(id);assertNotRemoving(s.cardId);assertEmployeeReady(s.cardId)
  if(!Array.isArray(images)||images.some(p=>typeof p!=='string'))throw new Error('images 必须是工作目录内的图片路径数组')
  filePaths=attachmentPaths(filePaths)
  if(!chat&&!text.trim()&&!images.length&&!filePaths.length)throw new Error('Message cannot be empty')
  delegation??=delegationFor(s.cardId);validateDelegation(delegation,s.cardId)
  const notice=isGroupNotice(delegation,chat,s.cardId)
  if(!notice&&!privateSend?.directMessageId)authorizeSlash(text,s.cardId,delegation)
  sourceView=messageSourceView(sourceView)
  if(crossReply){if(!isAppAdministrator(delegation.requestedBy))throw Error('Only the user or Secretary may quote another conversation')}else resolveMessageReply(id,replyTo,replyQuote)
  if(replyTo!==undefined&&text.startsWith('/'))throw Error('Replies require a regular message, not a slash command')
  const entry={id:newSessionId(),text,images,...(filePaths.length?{files:filePaths}:{}),delegation,...(sourceView?{sourceView}:{}),chat,...(replyTo!==undefined?{replyTo,replyQuote,...(crossReply?{crossReply}:{})}:{})}
  if(privateSend){privateSend.queued(entry.id);queuedPrivateSends.set(entry.id,privateSend)}
  ;(s.pendingMessages??=[]).push(entry)
  rememberMeta(id,{pendingMessages:[...s.pendingMessages]});queueMicrotask(()=>dispatchQueued(s,id));return entry
}
const sameSharedChat=(a?:ChatTaskContext,b?:ChatTaskContext)=>!!a&&!!b&&('groupId' in a&&'groupId' in b?a.groupId===b.groupId&&a.messageId===b.messageId:'channelId' in a&&'channelId' in b&&a.channelId===b.channelId&&a.entryId===b.entryId)
export function cancelPendingAwarenessForUpgrade(employeeId:string,chat:ChatTaskContext):void{
  const found=findLiveByCardId(employeeId)
  if(!found)return
  const {id,session:s}=found
  if(s.pendingMessages?.length){
    const filtered=s.pendingMessages.filter(m=>!(sameSharedChat(m.chat,chat)&&(m.delegation?.groupNotice||m.delegation?.channelNotice)))
    if(filtered.length!==s.pendingMessages.length){
      s.pendingMessages=filtered
      rememberMeta(id,{pendingMessages:[...s.pendingMessages]})
    }
  }
  if(s.acknowledging&&sameSharedChat(s.currentTask?.chat,chat)&&(s.currentTask?.delegation?.groupNotice||s.currentTask?.delegation?.channelNotice)){
    s.currentTask=undefined
    rememberMeta(id,{currentTask:undefined})
    privateTurns.get(id)?.('session:interrupted',{sessionId:id})
  }
}
export function canSteerGroupMember(employeeId:string,groupId:string,topicId?:string):{ok:true;sessionId:string}|{ok:false;reason:string}{
  if(taskOwners.has(employeeId))return {ok:false,reason:'Employee is reserved by a scheduled task'}
  const found=findLiveByCardId(employeeId)
  if(!found||!found.session.running||found.session.ended||found.session.driver.isAlive?.()===false)return {ok:false,reason:'Recipient is not currently running a turn'}
  const {id,session:s}=found
  if(s.privateInitialization)return {ok:false,reason:'Recipient is initializing'}
  if(s.preparingInput)return {ok:false,reason:'Recipient is preparing attachments'}
  if(s.acknowledging)return {ok:false,reason:'Wait for group acknowledgment, or keep this message queued instead'}
  if(!ENGINE_DEFINITIONS[s.engine]?.capabilities.steer)return {ok:false,reason:'This engine does not support steering; keep the message queued instead'}
  const activeChat=s.currentTask?.chat
  if(!activeChat||!('groupId' in activeChat)||activeChat.groupId!==groupId||s.currentTask?.delegation?.groupNotice||s.currentTask?.delegation?.channelNotice)return {ok:false,reason:'Recipient is running a turn in another conversation'}
  if((activeChat.topicId??'general')!==(topicId??'general'))return {ok:false,reason:'Recipient is running a turn in another topic'}
  return {ok:true,sessionId:id}
}
export type SteerChatResult={sessionId:string;taskId?:string;settled?:{status:'completed'|'failed'|'interrupted';error?:string}}
export async function steerChatMessage(employeeId:string,chat:import('../shared/chat-groups').ChatTaskContext,promptText:string,displayText:string,delegation:Delegation,options?:{queueId?:string;requireQueued?:boolean}):Promise<SteerChatResult>{
  if(!displayText.trim())throw Error('Provide non-empty text to steer')
  const check=canSteerGroupMember(employeeId,chat.groupId,chat.topicId)
  if(!check.ok)throw Error(check.reason)
  const id=check.sessionId,s=require_(id)
  assertEmployeeControl(s.cardId);validateDelegation(delegation,s.cardId)
  if(sameSharedChat(s.currentTask?.chat,chat)||s.steeredChats?.some(item=>sameSharedChat(item,chat))||s.pendingSteeredChats?.some(item=>sameSharedChat(item,chat)))throw Error('Message is already running in the active turn')
  const expectedTaskId=s.currentTask?.messageId
  if(!expectedTaskId)throw Error('Recipient is not currently running a turn')
  const pending=s.pendingMessages??[]
  const queuedIndex=pending.findIndex(item=>(options?.queueId&&item.id===options.queueId)||sameSharedChat(item.chat,chat))
  if(options?.requireQueued&&queuedIndex<0)throw Error('Queued message is no longer pending')
  const queuedEntry=queuedIndex>=0?pending[queuedIndex]:undefined
  if(queuedEntry&&inFlightSteerEntries.has(queuedEntry))throw Error('Message is already running in the active turn')
  const prepared=employeeContextPrompt(s,promptText,expectedTaskId,{includeClonedContext:false})
  if(queuedEntry)inFlightSteerEntries.add(queuedEntry)
  s.steeringInFlight=(s.steeringInFlight??0)+1
  const pendingSteered=(s.pendingSteeredChats??=[])
  pendingSteered.push(chat)
  let abortPendingSteer:(()=>void)|undefined
  try{
    await Promise.race([
      s.driver.steer(prepared.text),
      new Promise<never>((_,reject)=>{
        const listener:Emitter=(ch,payload:any)=>{
          if(payload?.sessionId!==id)return
          if(ch==='session:closed'||ch==='session:end'){
            abortPendingSteer?.()
            reject(Error('Employee session connection ended'))
          }
        }
        observers.add(listener)
        abortPendingSteer=()=>observers.delete(listener)
      }),
    ])
  }finally{
    abortPendingSteer?.()
    if(queuedEntry)inFlightSteerEntries.delete(queuedEntry)
    const pIdx=s.pendingSteeredChats?.indexOf(chat)??-1
    if(pIdx>=0)s.pendingSteeredChats!.splice(pIdx,1)
    if(s.pendingSteeredChats&&s.pendingSteeredChats.length===0)s.pendingSteeredChats=undefined
    s.steeringInFlight=Math.max(0,(s.steeringInFlight??1)-1)
    if(!s.running&&!s.steeringInFlight)queueMicrotask(()=>dispatchQueued(s,id))
  }
  const stillSameTurn=live.get(id)===s&&!s.ended&&s.running&&s.currentTask?.messageId===expectedTaskId&&s.lastTurnOutcome?.taskId!==expectedTaskId
  const matchedOutcome=!stillSameTurn&&s.lastTurnOutcome?.taskId===expectedTaskId?s.lastTurnOutcome:undefined
  if(!stillSameTurn&&!matchedOutcome)throw Error('Active turn ended before steered message could be injected')
  if(queuedEntry&&s.pendingMessages){
    const idx=s.pendingMessages.indexOf(queuedEntry)
    if(idx>=0){s.pendingMessages.splice(idx,1);rememberMeta(id,{pendingMessages:[...s.pendingMessages]})}
  }
  if(prepared.pending)confirmEmployeeContext(s,prepared.pending)
  if(stillSameTurn&&!s.steeredChats?.some(item=>sameSharedChat(item,chat)))(s.steeredChats??=[]).push(chat)
  else if(matchedOutcome){
    if(matchedOutcome.status==='failed'&&!s.lastFailedSteeredChats?.some(item=>sameSharedChat(item,chat)))(s.lastFailedSteeredChats??=[]).push(chat)
    updateChatDelivery(s.cardId,chat,{status:matchedOutcome.status,...(matchedOutcome.error?{error:matchedOutcome.error}:{}),sessionId:id,taskId:expectedTaskId})
  }
  emit('session:user',{sessionId:id,text:displayText,author:delegation.requestedBy})
  broadcast('session:input-context',{sessionId:id,context:nativeInputContext(s,promptText,undefined,undefined,chat)})
  const settled=matchedOutcome?{status:matchedOutcome.status,...(matchedOutcome.error?{error:matchedOutcome.error}:{})}:undefined
  return {sessionId:id,taskId:expectedTaskId,...(settled?{settled}:{})}
}
export async function steerMessage(id:string,text:string,sourceView?:MessageSourceView,directMessageId?:string){
  sourceView=messageSourceView(sourceView)
  const s=require_(id)
  if(s.ended||s.driver.isAlive?.()===false){
    evictEndedSession(id)
    throw new Error('Employee session connection closed; please retry')
  }
  assertEmployeeControl(s.cardId)
  if(s.privateInitialization)throw new Error('Recipient is initializing; wait for initialization to finish')
  if(s.preparingInput)throw new Error('Recipient is preparing attachments')
  if(s.acknowledging)throw Error('Wait for group acknowledgment, or queue this message instead.')
  if(!s.running||!text.trim())throw new Error('请在任务运行时追加非空指令')
  const grants=directMessageId?readDirectStateReadOnly(s.cardId).entries.find(entry=>entry.id===directMessageId)?.capabilityGrants:undefined
  const inject=s.buildApiGrantedAtSpawn&&(!s.buildApiContextInjected||grants?.includes('build-api'))
  const engineText=messageSourcePrompt(sourceView,inject?buildGrantPrompt()+'\n\n'+text:text)
  const prepared=employeeContextPrompt(s,engineText,s.currentTask?.messageId,{includeClonedContext:false})
  const taskId=directMessageId?newSessionId():undefined
  if(directMessageId&&taskId)dispatchDirectInput(s.cardId,directMessageId,taskId)
  await s.driver.steer(prepared.text,taskId)
  if(inject)s.buildApiContextInjected=true
  if(prepared.pending)confirmEmployeeContext(s,prepared.pending)
  emit('session:user',{sessionId:id,taskId,text,...(grants?{capabilityGrants:grants}:{}),author:requestContext().principal,...(sourceView?{sourceView}:{})})
  if(taskId)emit('session:receipt',{sessionId:id,taskId,stage:'read'})
  broadcast('session:input-context',{sessionId:id,context:nativeInputContext(s,engineText,directMessageId,sourceView??null)});return true
}
export async function backgroundProcesses(id:string,processId?:string,stop=false){
  const s=require_(id);if(stop)assertEmployeeControl(s.cardId)
  return s.driver.background(processId,stop)
}
export function queuedMessages(id:string){return [...(require_(id).pendingMessages??[])]}
export function removeQueuedMessage(id:string,messageId:string){
  const s=require_(id);assertNotRemoving(s.cardId);assertEmployeeReady(s.cardId);let receiptError:unknown;const removed=s.pendingMessages?.find(message=>message.id===messageId);if(removed){receiptError=interruptQueuedPrivateSend(removed.id,'The queued private message was cancelled. It was not replayed.');updateChatDelivery(s.cardId,removed.chat,{status:'interrupted',error:'Queued message cancelled'})};s.pendingMessages=(s.pendingMessages??[]).filter(m=>m.id!==messageId)
  rememberMeta(id,{pendingMessages:[...s.pendingMessages]});if(receiptError)throw receiptError;return queuedMessages(id)
}

function require_(id: string): Live {
  const s = live.get(id)
  if (!s) throw new Error(`unknown session ${id}`)
  return s
}

const commandHost: SessionCommandHost = {
  requireSession: require_,
  getLive: (id) => live.get(id),
  hasLive: (id) => live.has(id),
  privateTurns,
  assertEmployeeControl,
  sessionInfo: (id) => sessionInfo(id),
  rememberMeta,
  emit: (channel, payload) => emit(channel, payload),
  dispatchQueued,
  invokeDriverSend: (s, sessionId, prompt, images, taskId) => invokeDriverSend(s, sessionId, prompt, images, taskId),
  startSession: (args) => startSession(args),
  closeSession: (id) => closeSession(id),
  backgroundProcesses,
  sendMessage: (id, text, owner, images, delegation, chat, replyTo, replyQuote, crossReply, files, privateSend, sourceView) =>
    sendMessage(id, text, owner, images, delegation, chat, replyTo, replyQuote, crossReply, files, privateSend, sourceView),
}

export const setPlanMode = (id: string, enabled: boolean, owner?: string) => setPlanModeWithHost(commandHost, id, enabled, owner)
export const setFastMode = (id: string, enabled: boolean, owner?: string) => setFastModeWithHost(commandHost, id, enabled, owner)
export const setModel = (sessionId: string, model?: string, owner?: string) => setModelWithHost(commandHost, sessionId, model, owner)
export const setRemoteAdmin = (id: string, enabled: boolean) => setRemoteAdminWithHost(commandHost, id, enabled)
export const setPermissionMode = (sessionId: string, mode: PermissionMode) => setPermissionModeWithHost(commandHost, sessionId, mode)
export const setThinking = (sessionId: string, enabled: boolean, owner?: string) => setThinkingWithHost(commandHost, sessionId, enabled, owner)
export const setEffort = (sessionId: string, effort?: EffortLevel | null, owner?: string) => setEffortWithHost(commandHost, sessionId, effort, owner)

export async function sendMessage(sessionId: string, text: string, owner?: string,imagePaths:string[]=[],delegation?:Delegation,chat?:ChatTaskContext,replyTo?:string,replyQuote?:MessageQuote,crossReply?:MessageReply,filePaths:string[]=[],privateSend?:PrivateSendAttempt,sourceView?:MessageSourceView): Promise<boolean> {
  try{
  const s = require_(sessionId)
  if(s.ended||s.driver.isAlive?.()===false){
    evictEndedSession(sessionId)
    throw new Error('Employee session connection closed; please retry')
  }
  assertEmployeeControl(s.cardId, owner)
  delegation??=delegationFor(s.cardId);validateDelegation(delegation,s.cardId)
  const notice=isGroupNotice(delegation,chat,s.cardId)
  if(!notice&&!privateSend?.directMessageId)authorizeSlash(text,s.cardId,delegation)
  const nativeControl=!chat&&!privateSend?.directMessageId&&(s.engine==='claude'&&text.startsWith('/')||s.engine==='codex'&&/^\/(compact|review)(?:\s|$)/.test(text)||s.engine==='antigravity'&&!!sessionInfo(sessionId)?.commands?.some(command=>command.name===text.match(/^\/([^\s]+)/)?.[1]))
  sourceView=messageSourceView(sourceView)
  const store=readStoreReadOnly() as import('../shared/types').Store, card=executionEmployee(store,store.sessions.find(c=>c.id===s.cardId)!)
  if(!!s.buildApiGrantedAtSpawn!==!!card.buildApiGranted&&!isSessionQueueing(s.cardId)){
    const reopened=await startSession({cardId:s.cardId,delegation},owner)
    return sendMessage(reopened.sessionId,text,owner,imagePaths,delegation,chat,replyTo,replyQuote,crossReply,filePaths,privateSend,sourceView)
  }
  if(s.kind==='cloud-native-worker'&&JSON.stringify(cloudNativeTarget(card).origin)!==JSON.stringify(s.nativeOrigin))throw new Error('云主机身份已变化；不会在本机或其他云主机执行')
  if(card.engine!==s.engine)throw new Error('引擎配置已变更，请重新打开会话')
  if(JSON.stringify(card.remote??null)!==JSON.stringify(s.remote??null))throw new Error('云主机配置已变更，请重新打开会话')
  const cwd=card.remote?card.cwd:employeeWorkspace(store,card.cwd,card.id)
  if(cwd!==s.cwd) throw new Error('工作空间已变更，请重新打开员工会话')
  if(!Array.isArray(imagePaths)||imagePaths.some(p=>typeof p!=='string'))throw new Error('images 必须是工作目录内的图片路径数组')
  filePaths=attachmentPaths(filePaths)
  if (!chat&&!text.trim()&&!imagePaths.length&&!filePaths.length) throw new Error('Message cannot be empty')
  if (s.running||s.acknowledging) throw new Error('Session is busy; wait for completion or interrupt it first')
  if(!s.privateInitialization&&card.initialization?.nativeBindId)patchSession(card.id,{initialization:{...card.initialization,nativeBindId:undefined}})
  if(!privateSend?.directMessageId&&replyTo!==undefined&&text.startsWith('/'))throw Error('Replies require a regular message, not a slash command')
  if(crossReply&&!isAppAdministrator(delegation.requestedBy))throw Error('Only the user or Secretary may quote another conversation')
  const reply=crossReply??resolveMessageReply(sessionId,replyTo,replyQuote)
  if(!privateSend?.directMessageId&&!notice&&(imagePaths.length||filePaths.length)&&text.startsWith('/'))throw new Error('请使用普通消息发送图片附件')
  if(!privateSend?.directMessageId&&!chat&&text.startsWith('/')&&await runSessionCommand(commandHost,sessionId,text,owner,delegation,sourceView))return true
  if(privateSend)s.privateSend=privateSend
  try{
  const direct=privateSend?.directMessageId?readDirectStateReadOnly(card.id).entries.find(entry=>entry.id===privateSend.directMessageId):undefined
  const modalities=activeModel(sessionInfo(sessionId)?.models??[],s.model)?.inputModalities
  const supportsNativeImages=s.engine!=='opencode'&&ENGINE_DEFINITIONS[s.engine].capabilities.images&&(!modalities||modalities.includes('image'))
  const images:ImageInput[]=[]
  const attachments=direct?.attachments.slice()??[]
  if(imagePaths.length||filePaths.length){
    const readInputAttachment=async(filePath:string,op:'read-image'|'copy-info')=>{
      if(filePath.startsWith(DIRECT_UPLOAD_PREFIX)||filePath.startsWith(DIRECT_ATTACHMENT_PREFIX)){
        const end=filePath.startsWith(DIRECT_UPLOAD_PREFIX)?directUploadEndpoint(card.id,filePath):directFileEndpoint(card.id,filePath)
        await end.validate?.(op,{path:end.path})
        return end.remote?await remoteFiles(card.id,end.remote,op,{path:end.path}):workspaceFiles(end.root,op,{path:end.path})
      }
      return card.remote?await remoteFiles(card.id,card.remote,op,{path:filePath}):workspaceFiles(cwd,op,{path:filePath})
    }
    const cancel=new AbortController();s.abort=cancel;s.preparingInput=true;s.running=true;rememberMeta(sessionId,{busy:true})
    try{
      if(!direct){
        for(const path of imagePaths)attachments.push(attachmentInfo(path,await readInputAttachment(path,'copy-info'),'image'))
        for(const path of filePaths)attachments.push(attachmentInfo(path,await readInputAttachment(path,'copy-info')))
      }
      imagePaths=attachments.filter(file=>file.kind==='image').map(file=>file.path)
      if(supportsNativeImages)for(const image of imagePaths)images.push(await readInputAttachment(image,'read-image') as ImageInput)
    }
    finally{s.preparingInput=false;s.running=false;s.abort=undefined;rememberMeta(sessionId,{busy:false})}
    if(cancel.signal.aborted||!live.has(sessionId)){
      if(privateSend?.queueId){
        try{privateSend.interrupted('Private message preparation was interrupted. It was not replayed.')}catch(saveError){emit('session:error',{sessionId,message:String(saveError)})}
      }
      return false
    }
  }
  const bootstrap=employeeInstructions(card,store)
  if(bootstrap!==s.bootstrapInstructions)ensureEmployeeBootstrap(card,store)
  if(s.remote)await prepareRemoteAgentAccess(card.id,s.remote)
  validateDelegation(delegation,s.cardId)
  const replyText=reply?'[Reply to a previous message in this conversation]\n'+JSON.stringify(reply)+'\n\n[Current user request]\n'+text:text
  const files=attachments.filter(file=>file.kind==='file')
  const privateAttachments=attachments.filter(file=>!file.workspacePath&&(file.path.startsWith(DIRECT_UPLOAD_PREFIX)||file.path.startsWith(DIRECT_ATTACHMENT_PREFIX)))
  const workspaceNotice=buildAttachedWorkspaceNotice({workspaceRoot:cwd,attachments:attachments.filter(file=>!privateAttachments.includes(file)),mode:supportsNativeImages?'native':'workspace-path-only'})
  let attachmentText=[replyText,workspaceNotice].filter(Boolean).join('\n\n')
  if(privateAttachments.length)attachmentText+='\n\n[Attached files in Mac-local private chat storage]\n'+JSON.stringify(privateAttachments)+'\nInspect with workspace.read / workspace.image, direct.files, or copy to your workspace with conversation.download.'
  const acceptedDelegation=delegation
  const acknowledgmentText=chatTaskPrompt(chat,s.cardId,acceptedDelegation,attachmentText,true)
  if(!privateTurns.has(sessionId)){s.steeredChats=undefined;s.lastFailedSteeredChats=undefined;s.pendingSteeredChats=undefined;s.lastTurnOutcome=undefined;s.currentTask={messageId:newSessionId(),delegation,startedAt:Date.now(),runId:owner,...(sourceView?{sourceView}:{}),...(privateSend?.directMessageId?{directMessageId:privateSend.directMessageId}:{}),chat};rememberMeta(sessionId,{currentTask:s.currentTask})}
  const taskId=privateTurns.has(sessionId)?undefined:s.currentTask?.messageId
  nativeInputs.set(sessionId,{text,images:imagePaths,files,author:delegation.requestedBy,reply,taskId,sourceView})
  const finishNotice=(status:'completed'|'failed'|'interrupted',error?:string)=>{
    updateChatDelivery(s.cardId,chat,{status,sessionId,taskId,...(error?{error}:{})})
    s.currentTask=undefined;rememberMeta(sessionId,{currentTask:undefined,busy:s.running});dispatchQueued(s,sessionId)
  }
  const continueDelivery=()=>{
    try{
      validateDelegation(acceptedDelegation,s.cardId)
      if(chat){
        const policy=chatAcknowledgmentPolicy(chat,s.cardId)
        if(notice&&!policy.acknowledged)throw Error('Group acknowledgment is required before work can begin')
      }
      if(notice){finishNotice('completed');return}
      const grant=card.buildApiGranted===true&&!nativeControl&&!s.privateInitialization&&(!s.buildApiContextInjected||direct?.capabilityGrants?.includes('build-api'))
      if(grant)attachmentText=buildGrantPrompt()+'\n\n'+attachmentText
      const engineText=nativeControl?text:!chat&&!s.privateInitialization&&!privateTurns.has(sessionId)?messageSourcePrompt(sourceView,attachmentText):chatTaskPrompt(chat,s.cardId,acceptedDelegation,attachmentText)
      s.bootstrapInstructions=bootstrap
      const closePublication=chat?openDiscussionTool(s,chat):undefined
      const prepared=nativeControl?{text:engineText,pending:undefined,pendingClonedContext:undefined}:employeeContextPrompt(s,engineText,taskId)
      s.pendingInstructions=prepared.pending
      s.pendingClonedContext=prepared.pendingClonedContext
      s.clonedTurnHadOutput=false
      s.clonedTurnNativeBefore=prepared.pendingClonedContext?activeNativeSessionId(s,readStoreReadOnly().sessions.find(c=>c.id===s.cardId&&!c.deleting)):undefined
      privateSend?.dispatching(taskId!)
      try{
        invokeDriverSend(s,sessionId,prepared.text,images,taskId,()=>{
          if(!notice)emit('session:user',{sessionId,taskId,text,images:imagePaths,...(direct?.capabilityGrants?{capabilityGrants:direct.capabilityGrants}:{}),...(files.length?{files}:{}),author:acceptedDelegation.requestedBy,...(sourceView?{sourceView}:{}),...(reply?{reply}:{})})
        })
      }catch(error){
        s.pendingInstructions=undefined;s.pendingClonedContext=undefined;s.clonedTurnHadOutput=false;s.clonedTurnNativeBefore=undefined;closePublication?.();throw error
      }
      if(grant)s.buildApiContextInjected=true
      if(chat)updateChatDelivery(s.cardId,chat,{status:'running',sessionId,taskId})
      if(closePublication)void s.driver.whenIdle().then(closePublication,closePublication)
      privateSend?.accepted(taskId!)
    }catch(error){
      if(!privateTurns.has(sessionId)&&s.currentTask?.messageId===taskId&&!s.running){
        s.currentTask=undefined;nativeInputs.delete(sessionId)
        if(live.has(sessionId))rememberMeta(sessionId,{currentTask:undefined,busy:false})
      }
      throw error
    }
  }
  if(chat&&!chatAcknowledgmentPolicy(chat,s.cardId).acknowledged){
    if(notice){
      updateChatDelivery(s.cardId,chat,{status:'running',sessionId})
      void acknowledgeGroupRequestWithHost(commandHost,s,sessionId,chat,acknowledgmentText,images,taskId).then(()=>{
        if(live.get(sessionId)!==s||s.currentTask?.messageId!==taskId)throw Error('Employee task changed before work dispatch')
        continueDelivery()
      }).catch(error=>{
        const status=(error as Error).name==='AbortError'?'interrupted':'failed',errMsg=(error as Error).message
        if(live.get(sessionId)===s&&s.currentTask?.messageId===taskId)finishNotice(status,errMsg)
        else{
          let stillAwareness=true
          try{stillAwareness=!chat||chatAcknowledgmentPolicy(chat,s.cardId).mode==='awareness'}catch{}
          if(stillAwareness)updateChatDelivery(s.cardId,chat,{status,sessionId,error:errMsg})
          if(live.get(sessionId)===s&&!s.running&&!s.acknowledging)queueMicrotask(()=>dispatchQueued(s,sessionId))
        }
      })
    }else{
      updateChatDelivery(s.cardId,chat,{status:'running',sessionId})
      continueDelivery()
    }
  }else continueDelivery()
  return true
  }finally{if(privateSend&&s.privateSend===privateSend)delete s.privateSend}
  }catch(error){
    if(privateSend?.queueId){
      if(privateSend.directMessageId&&privateSend.phase==='queued')markPreDispatchSendError(error)
      try{privateSend.failed(error)}catch(saveError){emit('session:error',{sessionId,message:String(saveError)})}
    }
    throw error
  }
}

export async function interrupt(sessionId: string,preserveQueue=false): Promise<boolean> {
  const s = live.get(sessionId)
  if (!s) return true
  s.nativeContinuation=false
  let receiptError:unknown;try{s.privateSend?.interrupted('Private message preparation was stopped. It was not replayed.')}catch(error){receiptError=error}
  const notice=!!(s.currentTask?.delegation.groupNotice||s.currentTask?.delegation.channelNotice)
  if(s.acknowledging)privateTurns.get(sessionId)?.('session:interrupted',{sessionId})
  cancelApprovals(sessionId);s.abort?.abort()
  if(!preserveQueue){for(const message of s.pendingMessages??[]){const error=interruptQueuedPrivateSend(message.id,'The private message queue was stopped. It was not replayed.');receiptError??=error;updateChatDelivery(s.cardId,message.chat,{status:'interrupted',error:'Queue cancelled by Stop'})};s.pendingMessages=[]}rememberMeta(sessionId,{pendingMessages:[...(s.pendingMessages??[])]})
  if(s.ended||s.driver.isAlive?.()===false){
    s.running=false;rememberMeta(sessionId,{busy:false})
    if(!notice)emit('session:interrupted', { sessionId })
    evictEndedSession(sessionId)
    if(receiptError)throw receiptError
    return true
  }
  await s.driver.interrupt()
  if(!notice)emit('session:interrupted', { sessionId })
  if(receiptError)throw receiptError
  return true
}

export async function closeSession(sessionId: string): Promise<boolean> {
  const s = live.get(sessionId)
  if (!s) return true
  let receiptError:unknown;try{s.privateSend?.interrupted('The employee session closed before private message dispatch. It was not replayed.')}catch(error){receiptError=error}
  if(s.acknowledging)privateTurns.get(sessionId)?.('session:closed',{sessionId})
  cancelApprovals(sessionId)
  const activeTaskId=s.currentTask?.messageId
  if(activeTaskId)s.lastTurnOutcome={taskId:activeTaskId,status:'interrupted',error:'Employee session closed',at:Date.now()}
  updateChatDelivery(s.cardId,s.currentTask?.chat,{status:'interrupted',error:'Employee session closed'})
  for(const steeredChat of s.steeredChats??[])updateChatDelivery(s.cardId,steeredChat,{status:'interrupted',error:'Employee session closed'})
  for(const pendingSteered of s.pendingSteeredChats??[])updateChatDelivery(s.cardId,pendingSteered,{status:'interrupted',error:'Employee session closed'})
  s.steeredChats=undefined;s.lastFailedSteeredChats=undefined;s.pendingSteeredChats=undefined
  for(const message of s.pendingMessages??[]){const error=interruptQueuedPrivateSend(message.id,'The employee session closed with a queued private message. It was not replayed.');receiptError??=error;updateChatDelivery(s.cardId,message.chat,{status:'interrupted',error:'Employee session closed'})}
  forget(sessionId);live.delete(sessionId);nativeInputs.delete(sessionId)
  await trackCardSessionTeardown(s.cardId,s.driver)
  info.delete(sessionId)
  emit('session:closed', { sessionId,cardId:s.cardId,...(activeTaskId?{taskId:activeTaskId}:{}) })
  if(receiptError)throw receiptError
  return true
}

export async function closeAll():Promise<void> {
  for(const id of live.keys())saveTranscript(id)
  await Promise.all([...live.keys()].map(closeSession))
}

export type SessionInfo = {
  goal?:import('../shared/types').NativeGoal|null; acknowledging?:boolean; lastReply?:Session['lastReply']
  initialization?:import('../shared/types').EmployeeInitialization; cardId?:string; currentTask?:CurrentTask
  activityPreview?:Session['activityPreview']; id:string; engine:Engine; cwd:string; model?:string
  thinking:boolean; thinkingSupported:boolean; thinkingManaged?:boolean; planMode?:boolean
  remoteAdmin?:boolean; fastMode?:boolean; fastModeState?:string; fastModeDisabledReason?:string
  effort?:EffortLevel; permissionMode:PermissionMode; usage?:Record<string,unknown>
  pendingMessages?:{id:string;text:string;images?:string[];files?:string[];delegation?:Delegation;sourceView?:MessageSourceView;chat?:ChatTaskContext;replyTo?:string;replyQuote?:MessageQuote;crossReply?:MessageReply}[]
  commands:SlashCommand[]; terminalCommands?:string[]; models:ModelInfo[]; busy:boolean
  clineSessionId?:string; piSessionId?:string; claudeSessionId?:string; threadId?:string
}

const info = new Map<string, SessionInfo>()
const mergedMetaCommandsCache = new WeakMap<SessionInfo, { commands: SlashCommand[]; terminalCommands: string[] | undefined }>()
const activityPreviewCache = new WeakMap<readonly import('../shared/types').Item[], { busy: boolean; cardRef: StoredSession | undefined; preview: Session['activityPreview'] }>()

export function rememberTerminalCommands(sessionId: string, names: string[]): void {
  const prev = info.get(sessionId) ?? { commands: [], models: [] }
  info.set(sessionId, { ...prev, terminalCommands: names, id: sessionId } as SessionInfo)
}

export function rememberMeta(sessionId: string, meta: Partial<SessionInfo>): void {
  if (!live.has(sessionId)) return
  const sanitizedMeta = 'currentTask' in meta ? { ...meta, currentTask: sanitizePublicCurrentTask(meta.currentTask) } : meta
  const prev = info.get(sessionId) ?? { commands: [], models: [] }
  info.set(sessionId, { ...prev, ...sanitizedMeta, ...(live.get(sessionId)?.acknowledging?{busy:true}:{}), id: sessionId } as SessionInfo)
  emit('session:changed', { sessionId })
}

export function sessionSnapshot(sessionId:string,summary=false,store:Pick<import('../shared/types').Store,'sessions'>=readStoreReadOnly(),limit?:number):Session{
  const s=require_(sessionId),card=store.sessions.find(c=>c.id===s.cardId)!,content=conversation(sessionId)
  let items=content.items
  if(summary)items=[]
  else if(limit!==undefined&&Number(limit)>0){const n=Math.max(1,Math.min(1000,Math.floor(Number(limit))));if(items.length>n)items=items.slice(-n)}
  return {...content,...sessionInfo(sessionId,card),items,cardId:s.cardId,cwd:s.remote?.directory??s.cwd,title:card?.title??'',createdAt:card?.createdAt??0,approvals:approvalsFor(sessionId),deltaRevision:getSessionDeltaRevision(sessionId)} as Session&{deltaRevision?:number}
}

export function sessionInfo(sessionId:string,storedCard?:StoredSession):SessionInfo|undefined{
  const meta=info.get(sessionId);if(!meta)return undefined
  const liveState=live.get(sessionId),card=storedCard??readStoreReadOnly().sessions.find(c=>c.id===liveState?.cardId)
  let cmdCached=mergedMetaCommandsCache.get(meta)
  if(!cmdCached){
    cmdCached={terminalCommands:meta.terminalCommands?.filter(name=>!engineCommands.some(c=>c.name===name||c.aliases?.includes(name))),commands:mergeCommands(meta.commands,meta.engine,activeModel(meta.models,meta.model))}
    mergedMetaCommandsCache.set(meta,cmdCached)
  }
  const convState=conversation(sessionId)
  let previewHit=activityPreviewCache.get(convState.items)
  if(!previewHit||previewHit.busy!==meta.busy||previewHit.cardRef!==card){
    const preview=card?employeeActivity(card,{...convState,busy:meta.busy}):activityPreview(convState)
    previewHit={busy:meta.busy,cardRef:card,preview};activityPreviewCache.set(convState.items,previewHit)
  }
  const rawTask=privateTurns.has(sessionId)&&!liveState?.acknowledging?undefined:liveState?.currentTask
  return {...meta,acknowledging:!!liveState?.acknowledging,lastReply:card?.lastReply,cardId:liveState?.cardId,currentTask:sanitizePublicCurrentTask(rawTask),initialization:card?.initialization,activityPreview:previewHit.preview,terminalCommands:cmdCached.terminalCommands,commands:cmdCached.commands}
}

export function allSessionInfo(): SessionInfo[] { return [...info.keys()].map(id=>sessionInfo(id)!) }
export function sessionCommands(sessionId: string): { name: string; description: string; argumentHint: string; aliases?: string[] }[] {
  return sessionInfo(sessionId)?.commands ?? []
}

export function revokeInvalidDelegations(){
  for(const [id,state] of live){
    if(state.privateInitialization)continue
    const valid=(delegation:Delegation|undefined)=>{try{validateDelegation(delegation,state.cardId);return true}catch{return false}}
    const previous=state.pendingMessages??[];state.pendingMessages=previous.filter(message=>valid(message.delegation))
    if(previous.length!==state.pendingMessages.length){for(const message of previous)if(!state.pendingMessages.includes(message)){const error=interruptQueuedPrivateSend(message.id,'Private message sender authorization was revoked. It was not replayed.');if(error)emit('session:error',{sessionId:id,message:String(error)});updateChatDelivery(state.cardId,message.chat,{status:'interrupted',error:'Original sender authorization revoked'})};rememberMeta(id,{pendingMessages:state.pendingMessages})}
    if(state.running&&state.currentTask&&!valid(state.currentTask.delegation))void interrupt(id,true).catch(error=>emit('session:error',{sessionId:id,message:String(error)}))
  }
}

export type PrivateInitializationOutcome = { docsVerified: boolean; missingDocs: string[]; warning?: string }
export async function runPrivateInitialization(employeeId:string,prompt:string,signal:AbortSignal):Promise<PrivateInitializationOutcome>{
  return runPrivateInitializationWithHost(commandHost,employeeId,prompt,signal)
}
