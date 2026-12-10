import {nativeToolResult} from '../native-tool-result'
import {engineState} from './state'
import { z } from 'zod'
import { DOCUMENTATION_TOOL,invokeDocumentationTool } from '../documentation-tool'
import {API_TOOL,invokeApiTool} from '../api-tool'
import { DISCUSSION_TOOL,invokeDiscussionTool } from '../discussion-tool'
import { randomUUID } from 'node:crypto'
import type { SDKMessage,SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { loadClaudeSdk } from './claude-sdk'
import type { EngineStart,EngineDriver } from './contract'
import type { Live } from '../sessions'
import { AsyncQueue,sandboxFor } from './session-support'
import { buildOptions } from './claude-options'
import { readStore,patchSession } from '../store'
import { employeeInstructions } from '../plugins/documents'
import { claudeModelCatalog,claudeWireEffort,cachedLocalClaudeModels,rememberLocalClaudeModels } from '../claude-provider'
import { engineModels } from '../engine-models'
import {nativeClaudeSettings} from './native-config'
import { cloudToolAllowed } from '../scope'
import { approvalHandler,elicitationHandler,cancelApprovals } from '../approvals'
import { nativeSessionRefs, type ImageInput } from '../../shared/types'
import {validateDelegation} from '../authorization'
import {clearPendingClonedContext,canActivateClonedContextFallback,activateClonedContextFallback,prepareInlineClonedContextFallback,clearInlineClonedContextFallback} from '../employee-context'
export async function openClaude(context:EngineStart){
  const {args,card,kind,engine,cardId,sessionId,cwd,workRoot,permissionRoot,remote,nativeRemote,remoteLaunch,provider,permissionMode,host}=context
  const {register,isOpen,metadata,emit,rememberMeta,rememberTerminalCommands,isPrivateTurn,dispatchQueued}=host
  const input = new AsyncQueue<SDKUserMessage>(),inputTasks=new Map<string,string>(),idleWaiters=new Set<()=>void>()
  const state=engineState(context,{nativeOrigin:card?.nativeOrigin,workRoot,permissionRoot,nativeRemote,fastMode:args.fastMode??false,remoteAdmin:args.remoteAdmin??false,effort:args.effort,input,provider,thinkingEnabled:args.thinking??(nativeRemote?undefined:nativeClaudeSettings().alwaysThinkingEnabled)??true})

  const discussionName='mcp__aexus_bot__'+DISCUSSION_TOOL.name,documentationName='mcp__aexus_bot__'+DOCUMENTATION_TOOL.name,apiName='mcp__aexus_bot__'+API_TOOL.name
  const coreToolAllowed=(name:string)=>!state.acknowledging&&(name===documentationName||!state.privateInitialization&&(name===apiName||!!state.currentTask?.chat&&name===discussionName))
  const normalApproval=approvalHandler(sessionId, () => emit('session:changed', { sessionId }))
  const approve:typeof normalApproval=async(...args)=>{
    if([discussionName,documentationName,apiName].includes(args[0]))return coreToolAllowed(args[0])?{behavior:'allow',updatedInput:args[1]}:{behavior:'deny',message:state.acknowledging?'No tools are available during private context reading':state.privateInitialization?'Only the documentation tool is available during initialization':'Publication is available only during its shared response stage'}
    if(isPrivateTurn(sessionId)||state.privateInitialization){emit('session:error',{sessionId,message:'初始化阅读触发了额外权限请求，请检查文档可读性后重试。'});return {behavior:'deny',message:'Initialization only reads assigned documentation; interactive approvals are disabled'}}
    if(state.permissionMode==='bypassPermissions'&&!state.planMode&&args[0]!=='AskUserQuestion')return {behavior:'allow',updatedInput:args[1]}
    return normalApproval(...args)
  }
  const {query,createSdkMcpServer,tool}=await loadClaudeSdk()
  const invoke=(handler:typeof invokeDocumentationTool)=>async(input:unknown,extra:unknown)=>{
    try{const context=extra as {requestId?:string|number;signal?:AbortSignal};if(context.requestId===undefined)throw Error('Missing SDK tool call ID');const result=await handler(state,input,String(context.requestId),context.signal);return nativeToolResult(result)}
    catch(error){return {isError:true,content:[{type:'text' as const,text:(error as Error).message}]}}
  }
  const discussion=createSdkMcpServer({name:'aexus_bot',tools:[
    tool(DISCUSSION_TOOL.name,DISCUSSION_TOOL.description,{conversationType:z.enum(['group']),conversationId:z.string(),messageId:z.string(),text:z.string().min(1).max(2000),mentions:z.array(z.string().min(1)).max(200).optional()},invoke(invokeDiscussionTool)),
    tool(DOCUMENTATION_TOOL.name,DOCUMENTATION_TOOL.description,{operation:z.enum(['identity','index','document','describe']),document:z.string().optional(),command:z.string().optional()},invoke(invokeDocumentationTool)),
    tool(API_TOOL.name,API_TOOL.description,{command:z.string().min(1),args:z.object({}).passthrough().optional()},invoke(invokeApiTool))
  ]})
  const createClaudeQuery=(resumeId:string|undefined,queue:AsyncQueue<SDKUserMessage>)=>{
    const options=buildOptions({ ...args, employeeId:cardId,cwd, workRoot, permissionRoot, remote,nativeRemote,remoteLaunch,permissionMode,isPlanning:()=>state.planMode===true,isAcknowledging:()=>!!state.acknowledging,isInitializing:()=>!!state.privateInitialization, resume: resumeId })
    return query({ prompt: queue, options: {
      ...options,mcpServers:{...options.mcpServers,aexus_bot:discussion},hooks:remoteLaunch?options.hooks:{...options.hooks,PreToolUse:[{hooks:[async(input:any)=>[discussionName,documentationName,apiName].includes(input.tool_name)||state.acknowledging||state.privateInitialization?{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:coreToolAllowed(input.tool_name)?'allow':'deny',permissionDecisionReason:state.acknowledging?'No tools are available during private context reading':state.privateInitialization?'Only the documentation tool is available during initialization':'Documentation discovery is read-only; publication requires an active shared response stage'}}:{}]}]},
      canUseTool: remote&&!nativeRemote?async(tool,input,context)=>([discussionName,documentationName,apiName].includes(tool)||cloudToolAllowed(tool,state.planMode===true))?approve(tool,input,context):{behavior:'deny',message:'云主机员工禁止调用本机工具'}:approve,
      onElicitation:async(...args)=>{if(isPrivateTurn(sessionId)){emit('session:error',{sessionId,message:'初始化不能等待用户回答，请检查引擎配置后重试。'});return {action:'decline'}};return elicitationHandler(sessionId,()=>emit('session:changed',{sessionId}))(...args)}
    } })
  }
  let activeQ = createClaudeQuery(args.claudeSessionId, input)
  let emittedOutput = false, fallbackRetried = false
  let firstUserTurn: { text: string; images: ImageInput[]; taskId?: string } | undefined
  state.q = activeQ
  state.driver=createClaudeDriver(state,sessionId,host,inputTasks,idleWaiters,(turn)=>{if(!emittedOutput&&!firstUserTurn)firstUserTurn=turn})
  state.bootstrapInstructions=employeeInstructions(readStore().sessions.find(card=>card.id===cardId)!,readStore())
  register(sessionId, state)
  const initialModels = nativeRemote ? [] : cachedLocalClaudeModels()
  rememberMeta(sessionId, { engine, cwd, model: args.model, permissionMode,
    thinking: state.thinkingEnabled, thinkingSupported: true, planMode:state.planMode,fastMode:state.fastMode, effort: args.effort,
    ...(initialModels.length ? { models: initialModels } : {}),
    claudeSessionId: args.claudeSessionId, busy: false })

  void (async () => {
    const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
        timer.unref?.()
        promise.then(
          (value) => { clearTimeout(timer); resolve(value) },
          (error) => { clearTimeout(timer); reject(error) },
        )
      })
    try {
      const [commandsResult, modelsResult] = await Promise.allSettled([
        withTimeout(activeQ.supportedCommands(), 15000, 'supportedCommands'),
        withTimeout(activeQ.supportedModels(), 15000, 'supportedModels'),
      ])
      if(!isOpen(sessionId))return
      const commands = commandsResult.status === 'fulfilled' ? commandsResult.value : (metadata(sessionId)?.commands ?? [])
      let models = modelsResult.status === 'fulfilled' ? claudeModelCatalog(modelsResult.value) : []
      if (!models.length && isOpen(sessionId)) {
        try {
          const fallback = await engineModels('claude', kind, card?.hostId)
          if (fallback.models.length) models = fallback.models
        } catch {}
      }
      if(!isOpen(sessionId))return
      if (!nativeRemote && models.length) rememberLocalClaudeModels(models)
      const effectiveModels = models.length ? models : (metadata(sessionId)?.models ?? [])
      if (commandsResult.status === 'rejected' && modelsResult.status === 'rejected' && !effectiveModels.length) {
        if (!canActivateClonedContextFallback(cardId) && !fallbackRetried) {
          emit('session:error', { sessionId, message: String(modelsResult.reason ?? commandsResult.reason) })
        }
        return
      }
      rememberMeta(sessionId, {
        engine,
        cwd,
        model: state.model,
        thinking: state.thinkingEnabled,
        thinkingSupported: true,
        planMode:state.planMode,fastMode:state.fastMode,
        effort: state.effort,
        permissionMode,
        commands,
        models: effectiveModels,
        busy: state.running
      })
      emit('session:meta', {
        sessionId,
        engine,
        commands,
        models: effectiveModels,
        requestedModel: state.model,
        permissionMode,
        thinking: state.thinkingEnabled,
        thinkingSupported: true,
        effort: state.effort
      })
    } catch (err) {
      if(isOpen(sessionId))emit('session:error', { sessionId, message: String(err) })
    }
  })()

  state.finished = (async () => {
    try {
      while (true) {
        let shouldFallback = false
        let normalEnd = false
        try {
          for await (const msg of activeQ) {
            const goalMessage=msg as unknown as {type:string;value?:import('../../shared/types').NativeGoal|null}
            if(goalMessage.type==='active_goal'){if(isOpen(sessionId)){const goal=goalMessage.value??null;rememberMeta(sessionId,{goal});emit('session:meta',{sessionId,engine:'claude',goal});emit('session:message',{sessionId,message:msg})}continue}
            if (!state.sessionId && 'session_id' in msg && msg.session_id) {
              state.sessionId = msg.session_id
              patchSession(cardId, { claudeSessionId: msg.session_id })
              rememberMeta(sessionId, { claudeSessionId: msg.session_id })
              emit('session:resolved', { sessionId, claudeSessionId: msg.session_id })
            }
            if (!isOpen(sessionId)) continue
            if (msg.type === 'stream_event' || (msg.type === 'assistant' && !msg.error) || (msg.type === 'result' && !msg.is_error && msg.subtype === 'success')) {
              emittedOutput = true
            }
            if (msg.type === 'result' && (msg.is_error || msg.subtype !== 'success') && !emittedOutput && !fallbackRetried && canActivateClonedContextFallback(cardId)) {
              shouldFallback = true
              break
            }
            if(!state.running&&state.nativeContinuation&&state.currentTask&&!state.privateInitialization&&!state.acknowledging&&(msg.type==='assistant'||msg.type==='stream_event'&&msg.event.type==='message_start')){
              validateDelegation(state.currentTask.delegation,cardId)
              state.running=true;rememberMeta(sessionId,{busy:true});emit('session:turn-start',{sessionId})
            }
            if(!('parent_tool_use_id' in msg&&msg.parent_tool_use_id)){
              const echoed=msg as {user_message_uuid?:string;user_message_uuids?:string[]},ids=echoed.user_message_uuids??(echoed.user_message_uuid?[echoed.user_message_uuid]:[])
              if(msg.type==='user'&&'isReplay' in msg&&msg.isReplay&&msg.uuid){const taskId=inputTasks.get(msg.uuid);if(taskId)emit('session:receipt',{sessionId,taskId,stage:'delivered'})}
              for(const uuid of ids){const taskId=inputTasks.get(uuid);if(!taskId)continue
                emit('session:receipt',{sessionId,taskId,stage:'delivered'})
                if(msg.type==='stream_event'||msg.type==='assistant'&&!msg.error||msg.type==='result'&&!msg.is_error&&msg.subtype==='success'){emit('session:receipt',{sessionId,taskId,stage:'read'});inputTasks.delete(uuid)}
              }
            }
            emit('session:message', { sessionId, message: msg as SDKMessage })
            if (msg.type === 'system' && msg.subtype === 'init') {
              rememberTerminalCommands(sessionId, (msg as any).terminal_slash_commands ?? [])
              rememberMeta(sessionId, { model: provider?state.model:msg.model,commands:[...new Map([...(msg.slash_commands??[]).map(name=>({name,description:'Claude Code 命令',argumentHint:''})),...(metadata(sessionId)?.commands??[])].map(c=>[c.name,c])).values()] })
            }
            if(msg.type==='conversation_reset'){
              const saved=readStore().sessions.find(c=>c.id===cardId)!
              state.sessionId=msg.new_conversation_id
              patchSession(cardId,{nativeSessions:nativeSessionRefs(saved),claudeSessionId:state.sessionId,nativeOwnership:undefined})
              clearPendingClonedContext(cardId,state)
              rememberMeta(sessionId,{claudeSessionId:state.sessionId})
              emit('session:resolved',{sessionId,claudeSessionId:state.sessionId})
            }
            if(msg.type==='system'&&msg.subtype==='commands_changed')rememberMeta(sessionId,{commands:msg.commands})
            if(msg.type==='system'&&['task_started','task_progress','task_notification'].includes(msg.subtype)){const task=msg as any;state.nativeTasks??={};if(task.subtype==='task_notification')delete state.nativeTasks[task.task_id];else state.nativeTasks[task.task_id]={processId:task.task_id,command:task.description??task.task_id,cwd:state.cwd,status:'running'};emit('session:changed',{sessionId})}
            if(msg.type==='result')rememberMeta(sessionId,{usage:{...msg.usage,total_cost_usd:msg.total_cost_usd}})
            if('fast_mode_state' in msg)rememberMeta(sessionId,{fastModeState:String(msg.fast_mode_state),fastModeDisabledReason:(msg as any).fast_mode_disabled_reason})
            if (msg.type === 'result') {
              inputTasks.clear();state.running = false;for(const finish of idleWaiters)finish();idleWaiters.clear()
              rememberMeta(sessionId, { busy: false })
              cancelApprovals(sessionId);emit('session:result',{sessionId,success:!msg.is_error&&msg.subtype==='success',error:msg.is_error||msg.subtype!=='success'?(('errors' in msg?msg.errors:[]) as string[]).join('; ')||('result' in msg?msg.result:undefined)||msg.subtype:undefined});emit('session:turn-end', { sessionId });dispatchQueued(state,sessionId)
            }
          }
          normalEnd = true
        } catch (err) {
          if (!emittedOutput && !fallbackRetried && isOpen(sessionId) && canActivateClonedContextFallback(cardId)) {
            shouldFallback = true
          } else {
            if (fallbackRetried) clearInlineClonedContextFallback(cardId)
            if (isOpen(sessionId)) emit('session:error', { sessionId, message: String(err) })
            break
          }
        }
        if (shouldFallback && activateClonedContextFallback(cardId, state)) {
          fallbackRetried = true
          try { activeQ.close() } catch {}
          const nextInput = new AsyncQueue<SDKUserMessage>()
          state.input = nextInput
          activeQ = createClaudeQuery(undefined, nextInput)
          state.q = activeQ
          rememberMeta(sessionId, { claudeSessionId: undefined })
          if (firstUserTurn) {
            const fallbackPrompt = prepareInlineClonedContextFallback(cardId, state)
            const retryText = fallbackPrompt
              ? (firstUserTurn.text ? `${fallbackPrompt}\n\n${firstUserTurn.text}` : fallbackPrompt)
              : firstUserTurn.text
            const uuid = firstUserTurn.taskId ? randomUUID() : undefined
            if (uuid && firstUserTurn.taskId) inputTasks.set(uuid, firstUserTurn.taskId)
            nextInput.push({
              type: 'user',
              ...(uuid ? { uuid } : {}),
              message: {
                role: 'user',
                content: firstUserTurn.images.length
                  ? [...(retryText ? [{ type: 'text', text: retryText }] : []), ...firstUserTurn.images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } }))]
                  : retryText
              },
              parent_tool_use_id: null,
              session_id: ''
            } as SDKUserMessage)
          }
          continue
        }
        if (normalEnd && isOpen(sessionId)) emit('session:end', { sessionId })
        break
      }
    } finally {
      inputTasks.clear();state.running = false;for(const finish of idleWaiters)finish();idleWaiters.clear()
      if (isOpen(sessionId)) rememberMeta(sessionId, { busy: false })
    }
  })()

  return { sessionId, cwd:remote?.directory??cwd, engine }
}

function createClaudeDriver(s:Live,id:string,host:EngineStart['host'],inputTasks:Map<string,string>,idleWaiters:Set<()=>void>,onSend?:(turn:{text:string;images:ImageInput[];taskId?:string})=>void):EngineDriver{
  return {
    send(text,images,taskId){
      onSend?.({text,images,taskId})
      s.nativeContinuation=!!s.currentTask&&!s.privateInitialization&&!s.acknowledging
      const uuid=taskId?randomUUID():undefined;if(uuid&&taskId)inputTasks.set(uuid,taskId)
      s.running=true;host.rememberMeta(id,{busy:true});host.emit('session:turn-start',{sessionId:id})
      s.input.push({type:'user',...(uuid?{uuid}:{}),message:{role:'user',content:images.length?[...(text?[{type:'text',text}]:[]),...images.map(image=>({type:'image',source:{type:'base64',media_type:image.mimeType,data:image.data}}))]:text},parent_tool_use_id:null,session_id:s.sessionId??''} as SDKUserMessage)
    },
    async steer(text){if(!s.running)throw Error('当前没有运行中的 Claude 回合');s.input.push({type:'user',message:{role:'user',content:text},parent_tool_use_id:null,session_id:s.sessionId??''} as SDKUserMessage)},
    async interrupt(){await s.q.interrupt()},
    async close(){s.input.close();s.q.close();await s.finished},
    async whenIdle(){if(s.running)await new Promise<void>(resolve=>idleWaiters.add(resolve))},
    async setModel(model){await s.q.setModel(model)},
    async setPlan(enabled){await s.q.setPermissionMode(enabled?'plan':s.permissionMode)},
    async setPermission(mode){await s.q.setPermissionMode(s.remoteLaunch?'acceptEdits':mode)},
    async setThinking(enabled){await s.q.setMaxThinkingTokens(enabled?null:0,enabled?'summarized':null)},
    async setEffort(effort){await s.q.applyFlagSettings({effortLevel:claudeWireEffort(s.provider,s.model,effort)??null} as Parameters<typeof s.q.applyFlagSettings>[0])},
    async setFast(enabled){await s.q.applyFlagSettings({fastMode:enabled})},
    async background(processId,stop=false){
      if(stop)for(const task of processId?[processId]:Object.keys(s.nativeTasks??{})){if(!s.nativeTasks?.[task])throw Error('任务不属于当前员工');await s.q.stopTask(task);delete s.nativeTasks[task]}
      return {data:Object.values(s.nativeTasks??{})}
    }
  }
}
