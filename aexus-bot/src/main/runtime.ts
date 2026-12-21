import {closeConversationDownloads} from './conversation-attachments'
import {closeWorkspacePdfs} from './workspace-pdf'
import {startGroupRetention,stopGroupRetention} from './group-history'
import {startQuestions,stopQuestions} from './chat-questions'
import {closeWorkers,setWorkerEmitter} from './native-workers'
import {startScriptMonitors,stopScriptMonitors} from './script-monitors'
import {startScheduler,stopScheduler,reconcileSchedules,wakeScheduler,notifyScheduleEvent,notifySessionSchedule} from './scheduler/service'
import {catalogReadOnly as chatStoredGroupsReadOnly,chatMessageIndex,flushAllPendingChatGroups} from './chat-group-store'
import {startBotWorkers,stopBotWorkers} from './bot-workers'
import {startBotRuntime,stopBotRuntime} from './bot-bridge/bot-runtime'
import {ensureChannelContent} from './channel-content'
import {channelStorageSettings,closeChannelStorageTransport} from './channel-storage-transport'
import {closeChannelStoragePool} from './channel-storage'
import {recoverInterruptedChannelMigrations} from './channel-migration'
import {recoverInterruptedMigrations} from './storage-migration'
import {setConversationPolicyEmitter} from './conversation-policy'
import {setConversationFilesEmitter} from './conversation-workspaces'
import {startConversationNotices,stopConversationNotices,reconcileConversationNotices} from './conversation-notices'
import {closeAssetPreviews} from './asset-previews'
import {assetIndex} from './asset-index'
import {closeMessageIndex} from './message-index-client'
import {closeAllMedia} from './media'
import {startChannels,closeChannels,setChannelsEmitter} from './channels'
import {syncChannelIngress,closeChannelIngress,channelIngressStatus} from './channel-ingress'
import {startChannelExports} from './channel-export'
import {setMessengerEmitter,clearDirectMessengerState} from './messenger'
import {setChatEmitter,recoverChatDeliveries} from './chat-groups'
import {recordDiscussionDelivery as updateChatDelivery} from './discussion-context'
import {recoverChannelDeliveries} from './channel-discussion'
import {closeUploads} from './uploads'
import {closeInstallations} from './engines/installer'
import {closeEngineLogins} from './engines/login'
import {exposeClaudeSdk} from './engines/claude-sdk'
import {ensureHomeMigrated} from './home-migration'
import {acquireRuntimeLock,acquireRuntimeLockAsync} from './runtime-lock'
import {publishReply,beginReplyTurn,endReplyTurn,recordDirectReply,acknowledgeDirectReply} from './reply-receipts'
import {flushAllPendingDirectMessages,setDirectEmitter,setDirectReplyHandlers,setDirectClearHandler,recordDirectReceipt,failUndeliveredDirectInput} from './direct-messages'
import {flushAllPendingTranscripts,recordNativeInput,scheduleTranscriptSave,transcriptItemsReadOnly} from './transcripts'
import {setManagementActivityEmitter,setManagementTask,clearManagementInteraction,pruneManagementActivity,resetManagementActivity} from './management-activity'
import {startInitializations,stopInitializations} from './initialization'
import {readStoreReadOnly,migrateEmployeePermissionDefaults,type Store} from './store'
import {migrateAvatarCollection} from './avatar-catalog'
import {employeeSettings,type Item} from '../shared/types'
import type {StoreChanges} from '../shared/store-changes'
import {ensureApiDocuments} from './api-documents'
import {ensureCompanyLauncher,ensureEmployeeBootstrap} from './plugins/documents'
import {initializeManagement} from './management'
import {closeTransfers} from './transfers'
import {onPluginWindows,closePluginWindows} from './plugins/windows'
import { getLive,rememberMeta,sessionSnapshot,setEmitter, closeAll,revokeInvalidDelegations } from './sessions'
import { flushBackgroundSyncsSync } from './atomic-file'
import { onStoreChange } from './store'
import { onViewChange } from './presentation'
import { publishCoreOnlyEvent, publishEvent, publishFollowerEvent, setDesktopEvent, startServer, stopServer } from './server'
import {closeLibrarySearchIndex} from './library/search-index'
import { closePlugins } from './plugins/runtime'
import {setTerminalEmitter,closeTerminals} from './terminals'
import {closeRemoteFiles} from './tunnel'
import { conversation,markTurnEnd, markTurnStart, recordClaude, recordCodex, recordAgent, recordUser, recordOutboundReceipt, recordError } from './transcripts'

const FRAME_COALESCE_MS = 16
const CRASH_OUTCOME_WINDOW_MS = 10_000

const STREAM_COALESCE_CHANNELS = new Set([
  'session:message',
  'session:codex',
  'session:agent',
  'session:context-event',
])

const SESSION_BARRIER_CHANNELS = new Set([
  'session:turn-start',
  'session:turn-end',
  'session:interrupted',
  'session:error',
  'session:closed',
  'session:end',
  'session:user',
])

const patchFieldFingerprintCache = new WeakMap<object, string>()

function cachedFingerprint(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') return String(value)
  let fp = patchFieldFingerprintCache.get(value)
  if (fp === undefined) {
    fp = JSON.stringify(value)
    patchFieldFingerprintCache.set(value, fp)
  }
  return fp
}

export function sessionPatchSignature(summary: ReturnType<typeof sessionSnapshot>): string {
  return JSON.stringify({
    busy: summary.busy,
    acknowledging: summary.acknowledging,
    error: summary.error,
    activityPreview: summary.activityPreview,
    currentTask: summary.currentTask,
    approvals: summary.approvals?.map((item) => item.id).join(',') ?? '',
    model: summary.model,
    effort: summary.effort,
    thinking: summary.thinking,
    thinkingSupported: summary.thinkingSupported,
    thinkingManaged: summary.thinkingManaged,
    planMode: summary.planMode,
    fastMode: summary.fastMode,
    fastModeState: summary.fastModeState,
    fastModeDisabledReason: summary.fastModeDisabledReason,
    remoteAdmin: summary.remoteAdmin,
    permissionMode: summary.permissionMode,
    pendingMessages: summary.pendingMessages?.length ?? 0,
    lastReply: summary.lastReply,
    models: cachedFingerprint(summary.models),
    commands: cachedFingerprint(summary.commands),
    terminalCommands: summary.terminalCommands,
    goal: summary.goal,
    usage: summary.usage,
    initialization: summary.initialization,
    claudeSessionId: summary.claudeSessionId,
    threadId: summary.threadId,
    clineSessionId: summary.clineSessionId,
    piSessionId: summary.piSessionId,
  })
}

export function mergeStoreChangesLossless(earlier: StoreChanges, later: StoreChanges): StoreChanges {
  return {
    baseRevision: earlier.baseRevision,
    revision: later.revision,
    fields: [...new Set([...earlier.fields, ...later.fields])],
    employeeIds: [...new Set([...earlier.employeeIds, ...later.employeeIds])],
    authority: earlier.authority || later.authority,
    members: earlier.members || later.members,
    inbox: earlier.inbox || later.inbox,
  }
}

function storeEventRevision(storeRevision: number, changes: StoreChanges): number {
  if (changes.revision === changes.baseRevision && changes.fields.length > 0) return 0
  return storeRevision
}

/** Wake background schedulers and remote channel sync immediately after host resume/unlock. */
export function wakeRuntime() {
  wakeScheduler()
  if (channelStorageSettings()) {
    void ensureChannelContent().catch(error => console.error('[Channel storage]', error.message))
  }
}

export type StartRuntimeOptions = { releaseLock?: () => void }
export type StopRuntime = (saved?: () => void) => Promise<void>

/** One event stream for the CLI, persistence, and the optional desktop shell. */
export function startRuntime(
  notify: (channel: string, payload: any) => void = () => {},
  options?: StartRuntimeOptions,
): StopRuntime {
  ensureHomeMigrated()
  const releaseLock = options?.releaseLock ?? acquireRuntimeLock()
  try {
  startChannels()
  const stopExports=startChannelExports()
  const refreshIngress=()=>void syncChannelIngress().catch(error=>{console.error('[Channel ingress]',error.message);publishEvent('channel:status',channelIngressStatus())})
  setChannelsEmitter(event=>{publishEvent('channel:changed',event);if(event.kind==='settings')refreshIngress()})
  refreshIngress()
  exposeClaudeSdk()
  setDesktopEvent(notify)
  setWorkerEmitter(id=>publishEvent('workers:changed',{id}))
  setChatEmitter((id,editedMessageId,messageId,kind)=>{
    publishEvent('chat:changed',{id,...(editedMessageId?{editedMessageId}:{}),...(messageId?{messageId}:{}),...(kind?{kind}:{})})
    if(kind&&kind!=='published')return
    const lookupId=messageId??editedMessageId
    const idx=lookupId?chatMessageIndex(id):undefined
    const entry=lookupId&&idx?idx.byId.get(lookupId):undefined
    if(entry&&!entry.deletedAt&&!entry.bot?.delivery){
      notifyScheduleEvent({type:'message.received',conversation:'group:'+id,id:entry.id+':'+(entry.editRevision??0),messageId:entry.id,sequence:entry.sequence},entry.author.kind==='agent'?entry.author.employeeId:undefined)
    }
    if(kind==='published'&&entry&&entry.author.kind==='agent'&&!entry.notice&&!entry.deletedAt){
      const group=chatStoredGroupsReadOnly().groups.find(group=>group.id===id)
      if(group){
        const parent=entry.replyTo&&idx?idx.byId.get(entry.replyTo):undefined
        publishEvent('conversation:notification',{conversation:'group:'+id,name:group.name,messageId:entry.id,text:entry.text.slice(0,140),directedToUser:entry.kind==='question'||parent?.author.kind==='operator'})
      }
    }
  })
  setConversationFilesEmitter(conversation=>publishEvent('conversation:files-changed',{conversation}))
  setConversationPolicyEmitter(conversation=>{reconcileSchedules();revokeInvalidDelegations();reconcileConversationNotices();publishEvent('conversation:controls',{conversation});if(conversation.startsWith('group:'))publishEvent('chat:changed',{id:conversation.slice(6)})})
  setMessengerEmitter(payload=>publishEvent('messenger:changed',payload))
  recoverChatDeliveries()
  recoverChannelDeliveries()
  recoverInterruptedMigrations()
  recoverInterruptedChannelMigrations()
  setManagementActivityEmitter(state=>publishEvent('management:activity',state))
  migrateEmployeePermissionDefaults()
  migrateAvatarCollection()
  initializeManagement()
  const initial=readStoreReadOnly()
  const localCards=initial.sessions.filter(card=>!card.deleting&&employeeSettings(initial,card).mode!=='cloud')
  if(localCards.length){
    let shared:{documentation:string;launcher:string}|undefined
    try{shared={documentation:ensureApiDocuments(),launcher:ensureCompanyLauncher()}}catch{}
    for(const card of localCards)try{ensureEmployeeBootstrap(card,initial as Store,shared)}catch(error){console.error('[employee initialization]',card.id,String(error))}
  }

  // 16ms Leading + Trailing coalescers for session:patch, streaming output events, and store:changed
  const sessionPatchState = new Map<string, { timer: ReturnType<typeof setTimeout>; dirty: boolean }>()
  const sessionPatchSignatures = new Map<string, string>()

  const clearSessionPatchTimer = (sessionId: string) => {
    const cur = sessionPatchState.get(sessionId)
    if (cur) {
      clearTimeout(cur.timer)
      sessionPatchState.delete(sessionId)
    }
  }

  const emitSessionPatchCore = (sessionId: string) => {
    const state = getLive(sessionId)
    if (!state) return
    try {
      const summary = sessionSnapshot(sessionId, true, readStoreReadOnly())
      const sig = sessionPatchSignature(summary)
      if (sessionPatchSignatures.get(sessionId) === sig) return
      sessionPatchSignatures.set(sessionId, sig)
      publishEvent('session:patch', { sessionId, cardId: state.cardId, summary })
    } catch {
      /* session may have closed concurrently */
    }
  }

  const armSessionPatchCooldown = (sessionId: string) => {
    const entry = {
      dirty: false,
      timer: setTimeout(() => {
        const cur = sessionPatchState.get(sessionId)
        sessionPatchState.delete(sessionId)
        if (cur?.dirty) {
          emitSessionPatchCore(sessionId)
          armSessionPatchCooldown(sessionId)
        }
      }, FRAME_COALESCE_MS),
    }
    entry.timer.unref?.()
    sessionPatchState.set(sessionId, entry)
  }

  const scheduleSessionPatch = (sessionId: string, immediate = false) => {
    if (immediate) {
      clearSessionPatchTimer(sessionId)
      emitSessionPatchCore(sessionId)
      return
    }
    const existing = sessionPatchState.get(sessionId)
    if (existing) {
      existing.dirty = true
      return
    }
    // Leading edge: emit at 0ms immediately, then coalesce subsequent updates within 16ms
    emitSessionPatchCore(sessionId)
    armSessionPatchCooldown(sessionId)
  }

  // Per-(sessionId, channel) 16ms Leading+Trailing stream coalescer for UI/Web CoreEvents
  const streamFrames = new Map<string, { timer: ReturnType<typeof setTimeout>; sessionId: string; channel: string; trailingPayload: any; hasTrailing: boolean }>()

  const armStreamCooldown = (key: string, sessionId: string, channel: string) => {
    const entry = {
      sessionId,
      channel,
      trailingPayload: undefined as any,
      hasTrailing: false,
      timer: setTimeout(() => {
        const cur = streamFrames.get(key)
        streamFrames.delete(key)
        if (cur?.hasTrailing) {
          publishCoreOnlyEvent(cur.channel, cur.trailingPayload)
          armStreamCooldown(key, cur.sessionId, cur.channel)
        }
      }, FRAME_COALESCE_MS),
    }
    entry.timer.unref?.()
    streamFrames.set(key, entry)
  }

  const flushSessionStreamFrames = (sessionId: string, emitTrailing: boolean) => {
    for (const [key, entry] of [...streamFrames.entries()]) {
      if (entry.sessionId !== sessionId) continue
      clearTimeout(entry.timer)
      streamFrames.delete(key)
      if (emitTrailing && entry.hasTrailing) {
        publishCoreOnlyEvent(entry.channel, entry.trailingPayload)
      }
    }
  }

  const emitStreamCoalesced = (sessionId: string, channel: string, payload: any) => {
    const key = `${sessionId}\0${channel}`
    const existing = streamFrames.get(key)
    if (!existing) {
      // Leading edge: 0ms immediate dispatch to both Core UI and CLI followers
      publishEvent(channel, payload)
      armStreamCooldown(key, sessionId, channel)
      return
    }
    existing.trailingPayload = payload
    existing.hasTrailing = true
    // Raw CLI socket followers still receive every token chunk without delay
    publishFollowerEvent(channel, payload)
  }

  const isPendingSteerQueuedOrRouting = (
    st: NonNullable<ReturnType<typeof getLive>>,
    card: string,
    ctx: import('../shared/chat-groups').SharedTaskContext,
  ): boolean => {
    if (
      st.pendingMessages?.some(
        (m) =>
          m.chat &&
          ('groupId' in m.chat && 'groupId' in ctx
            ? m.chat.groupId === ctx.groupId && m.chat.messageId === ctx.messageId
            : 'channelId' in m.chat &&
              'channelId' in ctx &&
              m.chat.channelId === ctx.channelId &&
              m.chat.entryId === ctx.entryId),
      )
    ) {
      return true
    }
    if ('groupId' in ctx) {
      const msg = chatMessageIndex(ctx.groupId).byId.get(ctx.messageId)
      const del = msg?.deliveries.find((d) => d.employeeId === card)
      if (del && (del.status === 'pending' || del.status === 'routing' || del.status === 'queued')) return true
    }
    return false
  }

  const settlePendingSteeredChats = (
    st: NonNullable<ReturnType<typeof getLive>>,
    card: string,
    patch: { status: 'completed' | 'failed' | 'interrupted'; error?: string; fromSessionEnd?: boolean },
    sessionDead: boolean,
  ) => {
    if (!st.pendingSteeredChats?.length) return
    const remaining: typeof st.pendingSteeredChats = []
    for (const pendingChat of st.pendingSteeredChats) {
      if (!sessionDead && isPendingSteerQueuedOrRouting(st, card, pendingChat)) {
        remaining.push(pendingChat)
        continue
      }
      if (patch.status === 'failed') {
        ;(st.lastFailedSteeredChats ??= []).push(pendingChat)
      }
      updateChatDelivery(card, pendingChat, patch)
    }
    st.pendingSteeredChats = remaining.length ? remaining : undefined
  }

  const broadcast = (channel: string, payload: any) => {
    const id = payload?.sessionId
    if (id) {
      const state=getLive(id),cardId=payload.cardId??state?.cardId
      const finishingTaskId=payload?.taskId??state?.currentTask?.messageId
      if (payload && cardId && payload.cardId === undefined) payload.cardId = cardId
      if(cardId&&channel==='session:turn-start'&&state?.currentTask&&!state.privateInitialization&&!state.acknowledging)beginReplyTurn(cardId,state.currentTask.messageId)
      if(cardId&&channel==='session:turn-start'&&!state?.privateInitialization){
        setManagementTask(cardId,state?.currentTask)
        updateChatDelivery(cardId,state?.currentTask?.chat,{status:'running',sessionId:id,...(!state?.driverSendInProgress&&state?.currentTask?.messageId?{taskId:state.currentTask.messageId}:{})})
      }
      // Core queue acceptance precedes native intake. Settle the exact task before clearing currentTask.
      if(cardId&&finishingTaskId&&(channel==='session:error'||channel==='session:closed'||channel==='session:end'||channel==='session:result'&&payload.success===false)){
        failUndeliveredDirectInput(cardId,finishingTaskId,String(payload.error??payload.message??'Employee session connection ended before delivery'))
      }
      if(cardId&&channel==='session:result'&&payload?.success===false){
        const errText=String(payload.error??'Engine task failed')
        const sessionDead=Boolean(state?.ended||state?.driver.isAlive?.()===false)
        const status:'interrupted'|'failed'=sessionDead||/aborted|interrupted/i.test(errText)?'interrupted':'failed'
        const deliveryPatch={status,error:errText,...(sessionDead?{fromSessionEnd:true}:{}) }
        const taskId=state?.currentTask?.messageId
        if(state&&taskId&&(state.lastTurnOutcome?.taskId!==taskId||state.lastTurnOutcome?.status==='completed')){
          state.lastTurnOutcome={taskId,status,error:errText,at:Date.now()}
        }
        if(state?.currentTask?.chat)updateChatDelivery(cardId,state.currentTask.chat,deliveryPatch)
        if(state){
          if(status!=='failed')state.lastFailedSteeredChats=undefined
          if(state.steeredChats?.length){
            if(status==='failed')state.lastFailedSteeredChats=[...(state.lastFailedSteeredChats??[]),...state.steeredChats]
            for(const steeredChat of state.steeredChats)updateChatDelivery(cardId,steeredChat,deliveryPatch)
            state.steeredChats=undefined
          }
          settlePendingSteeredChats(state,cardId,deliveryPatch,sessionDead)
        }
      }
      if(cardId&&['session:turn-end','session:error','session:interrupted','session:closed','session:end'].includes(channel)){
        const taskId=payload?.taskId??state?.currentTask?.messageId
        const alreadyFailedThisTurn=channel==='session:turn-end'&&Boolean(state&&state.lastTurnOutcome&&state.lastTurnOutcome.status!=='completed'&&(taskId?state.lastTurnOutcome.taskId===taskId:!state.currentTask))
        if(!alreadyFailedThisTurn){
          const sessionDead=channel==='session:closed'||channel==='session:end'||(channel==='session:error'&&Boolean(state?.ended||state?.driver.isAlive?.()===false))
          const status:'completed'|'failed'|'interrupted'=channel==='session:turn-end'?'completed':channel==='session:error'&&!sessionDead?'failed':'interrupted'
          const activeOrRecentCrash=Boolean(
            state&&(
              state.running||
              state.acknowledging||
              (taskId&&(!state.lastTurnOutcome||(state.lastTurnOutcome.taskId===taskId&&state.lastTurnOutcome.status!=='completed'&&Date.now()-(state.lastTurnOutcome.at??0)<CRASH_OUTCOME_WINDOW_MS)))
            )
          )
          const deliveryPatch={
            status,
            ...(channel==='session:error'?{error:String(payload.message)}:channel==='session:end'||channel==='session:closed'?{error:String(payload?.message??'Employee session connection ended')}:{}),
            ...(sessionDead&&status==='interrupted'?{fromSessionEnd:true}:{}),
          }
          if(state&&taskId&&(state.lastTurnOutcome?.taskId!==taskId||state.lastTurnOutcome?.status==='completed'||(status==='interrupted'&&state.lastTurnOutcome?.status==='failed'))){
            state.lastTurnOutcome={taskId,status:deliveryPatch.status,...(deliveryPatch.error?{error:deliveryPatch.error}:{}),at:Date.now()}
          }
          if(status==='completed'&&state)state.lastFailedSteeredChats=undefined
          if(state?.currentTask?.chat)updateChatDelivery(cardId,state.currentTask.chat,deliveryPatch)
          if(state?.steeredChats?.length){
            if(status==='failed')state.lastFailedSteeredChats=[...(state.lastFailedSteeredChats??[]),...state.steeredChats]
            else state.lastFailedSteeredChats=undefined
            for(const steeredChat of state.steeredChats)updateChatDelivery(cardId,steeredChat,deliveryPatch)
            state.steeredChats=undefined
          }else if(sessionDead&&status==='interrupted'&&state?.lastFailedSteeredChats?.length){
            if(activeOrRecentCrash){
              for(const steeredChat of state.lastFailedSteeredChats)updateChatDelivery(cardId,steeredChat,deliveryPatch)
            }
            state.lastFailedSteeredChats=undefined
          }
          if(state)settlePendingSteeredChats(state,cardId,deliveryPatch,sessionDead)
        }else if(state&&state.lastTurnOutcome){
          const fallbackPatch={status:state.lastTurnOutcome.status,...(state.lastTurnOutcome.error?{error:state.lastTurnOutcome.error}:{})}
          if(state.steeredChats?.length){
            if(fallbackPatch.status==='failed')state.lastFailedSteeredChats=[...(state.lastFailedSteeredChats??[]),...state.steeredChats]
            for(const steeredChat of state.steeredChats)updateChatDelivery(cardId,steeredChat,fallbackPatch)
            state.steeredChats=undefined
          }
          settlePendingSteeredChats(state,cardId,fallbackPatch,Boolean(state.ended||state.driver.isAlive?.()===false))
        }
      }
      if(cardId&&channel==='session:turn-end'&&!state?.privateInitialization&&!state?.acknowledging&&state?.currentTask)notifySessionSchedule(cardId,state.currentTask.messageId,id)
      if(cardId&&['session:turn-end','session:interrupted','session:error','session:closed','session:end'].includes(channel))setManagementTask(cardId)
      if(['session:interrupted','session:error','session:closed','session:end'].includes(channel)){const cid=payload.cardId??getLive(id)?.cardId;if(cid)clearManagementInteraction(cid)}
      if (channel === 'session:message') recordClaude(id, payload.message)
      if(channel==='session:input-context')recordNativeInput(id,payload.context,payload.body,'coalesced')
      if(channel==='session:context-event'){
        const value=payload.payload
        if(payload.event==='session:message')recordClaude(id,value.message)
        if(payload.event==='session:agent')recordAgent(id,value.event)
        if(payload.event==='session:codex')recordCodex(id,value.event)
        if(payload.event==='session:error')recordError(id,value.message)
        if(['session:turn-end','session:error'].includes(payload.event))scheduleTranscriptSave(id)
      }
      if (channel === 'session:agent') recordAgent(id,payload.event)
      if (channel === 'session:codex') recordCodex(id, payload.event)
      if (channel === 'session:user') {const item=recordUser(id,payload.text,payload.images,payload.reply,payload.author,payload.files,payload.taskId,payload.sourceView,payload.capabilityGrants);payload.itemId=item.id;payload.createdAt=item.createdAt}
      if (channel === 'session:receipt') {
        recordOutboundReceipt(id,payload.taskId,payload.stage,'coalesced')
        if(cardId)recordDirectReceipt(cardId,payload.taskId,payload.stage)
        const task=state?.currentTask
        if(cardId&&task&&task.messageId===payload.taskId&&task.chat)updateChatDelivery(cardId,task.chat,{deliveredAt:Date.now(),...(payload.stage==='read'&&!state?.acknowledging?{readAt:Date.now()}:{})})
      }
      if (channel === 'session:turn-start') markTurnStart(id)
      if (channel === 'session:turn-end' || channel === 'session:interrupted' || channel === 'session:end' || channel === 'session:closed') markTurnEnd(id)
      if (channel === 'session:error') recordError(id, payload.message)
      if (['session:user', 'session:turn-end', 'session:interrupted', 'session:error'].includes(channel)) scheduleTranscriptSave(id)
      if(channel==='session:turn-end'&&!conversation(id).error){const state=getLive(id);if(state&&!state.privateInitialization&&!state.acknowledging){const items=transcriptItemsReadOnly(id) as Item[];publishReply(state.cardId,items,state.currentTask?.messageId)}}
      if(cardId&&['session:turn-end','session:interrupted','session:error','session:closed','session:end'].includes(channel)){
        endReplyTurn(cardId,finishingTaskId)
        const liveState=getLive(id)??state
        if(liveState&&!liveState.privateInitialization&&!liveState.acknowledging&&liveState.currentTask&&(!finishingTaskId||liveState.currentTask.messageId===finishingTaskId)){
          liveState.currentTask=undefined
          if(channel!=='session:closed')rememberMeta(id,{currentTask:undefined})
        }
        queueMicrotask(()=>wakeScheduler())
      }
      if (channel === 'session:closed') {
        clearSessionPatchTimer(id)
        flushSessionStreamFrames(id, false)
        sessionPatchSignatures.delete(id)
        publishEvent('session:patch', { sessionId: id, cardId, closed: true })
      } else if (
        ['session:turn-start', 'session:turn-end', 'session:interrupted', 'session:error', 'session:end', 'session:changed', 'session:meta', 'session:resolved', 'session:user', 'session:receipt'].includes(channel)
      ) {
        if (SESSION_BARRIER_CHANNELS.has(channel)) {
          flushSessionStreamFrames(id, true)
        }
        scheduleSessionPatch(id, true)
      } else if (STREAM_COALESCE_CHANNELS.has(channel)) {
        scheduleSessionPatch(id, false)
        emitStreamCoalesced(id, channel, payload)
        return
      }
    }
    publishEvent(channel, payload)
  }
  setEmitter(broadcast)
  setDirectEmitter(employee=>broadcast('direct:changed',{employee,cardId:employee}))
  setDirectReplyHandlers((employee,reference)=>{recordDirectReply(employee,reference);notifyScheduleEvent({type:'message.received',id:reference.messageId,conversation:'employee:'+employee,messageId:reference.messageId,sequence:reference.sequence},employee)},acknowledgeDirectReply)
  setDirectClearHandler(clearDirectMessengerState)
  setTerminalEmitter(broadcast)

  // 16ms Leading + Trailing coalescer for store:changed with lossless StoreChanges union
  let storeFrameTimer: ReturnType<typeof setTimeout> | undefined
  let pendingStoreEvent: { revision: number; changes: StoreChanges } | undefined
  const armStoreCooldown = () => {
    storeFrameTimer = setTimeout(() => {
      storeFrameTimer = undefined
      if (pendingStoreEvent) {
        const next = pendingStoreEvent
        pendingStoreEvent = undefined
        broadcast('store:changed', { revision: next.revision, changes: next.changes })
        armStoreCooldown()
      }
    }, FRAME_COALESCE_MS)
    storeFrameTimer.unref?.()
  }

  const unsubscribe = onStoreChange((store,changes) => {
    if(changes.authority){
      reconcileConversationNotices()
      reconcileSchedules()
      revokeInvalidDelegations()
      pruneManagementActivity()
    }
    const storeRevision = store.revision ?? 0
    if (!storeFrameTimer) {
      broadcast('store:changed', { revision: storeEventRevision(storeRevision, changes), changes })
      armStoreCooldown()
      return
    }
    const mergedChanges = pendingStoreEvent
      ? mergeStoreChangesLossless(pendingStoreEvent.changes, changes)
      : changes
    pendingStoreEvent = {
      revision: storeEventRevision(storeRevision, mergedChanges),
      changes: mergedChanges,
    }
  })
  const unwindows=onPluginWindows(windows=>broadcast('plugin:windows',windows))
  const unview = onViewChange((state,clientId) => publishEvent('view:changed',state,clientId))
  let stoppingRuntime = false
  let serverListening = false
  let resolveServerListening: (() => void) | undefined
  const serverListeningPromise = new Promise<void>((resolve) => {
    resolveServerListening = resolve
  })
  startServer(() => {
    serverListening = true
    resolveServerListening?.()
    if (stoppingRuntime) return
    if(channelStorageSettings())void ensureChannelContent().catch(error=>console.error('[Channel storage]',error.message));startInitializations();startScheduler(broadcast);startQuestions(broadcast);startBotWorkers();void startBotRuntime().catch(error=>console.error('[Bot runtime]',error));startScriptMonitors(notifyScheduleEvent,()=>{reconcileSchedules(false);publishEvent('monitor:changed',{})});startConversationNotices(broadcast);startGroupRetention()
  })
  return async (saved?:()=>void) => {
    stoppingRuntime = true
    // Save guards run before teardown. After they pass, cancel every producer
    // before awaiting drains: those drains may themselves be waiting on an engine.
    await closePluginWindows()
    saved?.()
    if (!serverListening) {
      await Promise.race([
        serverListeningPromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 500)
          t.unref?.()
        }),
      ])
    }
    setDesktopEvent(()=>{})
    stopQuestions();stopConversationNotices();stopGroupRetention();stopExports()
    setConversationPolicyEmitter(()=>{});setConversationFilesEmitter(()=>{})
    unwindows();unsubscribe();unview();stopServer()
    if (storeFrameTimer) {
      clearTimeout(storeFrameTimer)
      storeFrameTimer = undefined
    }
    pendingStoreEvent = undefined
    const producers=[stopBotWorkers(),stopBotRuntime(),stopScriptMonitors(),stopInitializations(),stopScheduler()]
    await Promise.all([...producers,closeWorkers(),closeAll(),closeTerminals()])
    // A producer already inside a dispatch may have opened a session while the
    // first close was in flight. No producers remain after the drain above.
    await Promise.all([closeWorkers(),closeAll(),closeTerminals()])
    setWorkerEmitter();closeAllMedia();closeEngineLogins();closeConversationDownloads();resetManagementActivity()
    closeRemoteFiles();closeChannelStorageTransport();closeChannelStoragePool()
    await Promise.all([
      closeChannelIngress(),
      closeInstallations(),
      closeWorkspacePdfs(),
      closeUploads(),
      closeTransfers(),
      closePlugins(),
      Promise.resolve().then(()=>closeChannels()),
      closeMessageIndex(),
      closeLibrarySearchIndex(),
      closeAssetPreviews(),
      assetIndex.close()
    ])
    for (const cur of sessionPatchState.values()) clearTimeout(cur.timer)
    sessionPatchState.clear()
    sessionPatchSignatures.clear()
    for (const cur of streamFrames.values()) clearTimeout(cur.timer)
    streamFrames.clear()
    await Promise.all([flushAllPendingTranscripts(), flushAllPendingChatGroups(), flushAllPendingDirectMessages()])
    flushBackgroundSyncsSync()
    setChatEmitter(()=>{});setMessengerEmitter(()=>{});setChannelsEmitter(()=>{});releaseLock()
  }
  } catch (error) {
    releaseLock()
    throw error
  }
}

export async function startRuntimeAsync(
  notify: (channel: string, payload: any) => void = () => {},
): Promise<StopRuntime> {
  ensureHomeMigrated()
  const releaseLock = await acquireRuntimeLockAsync()
  try {
    return startRuntime(notify, { releaseLock })
  } catch (error) {
    releaseLock()
    throw error
  }
}
