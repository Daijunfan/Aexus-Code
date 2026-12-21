import {DOCUMENTATION_TOOL} from '../documentation-tool'
import {API_TOOL} from '../api-tool'
import {DISCUSSION_TOOL} from '../discussion-tool'
import type {Options} from '@anthropic-ai/claude-agent-sdk'
import type {EffortLevel,PermissionMode} from '../../shared/types'
import type {RemoteTarget} from '../../shared/remote'
import type {RemoteLaunch} from '../tunnel'
import {childEnv} from '../exec'
import {agentEnvironment} from '../agent-access'
import {employeeInstructions} from '../plugins/documents'
import {readStoreReadOnly} from '../store'
import {CLOUD_TOOLS,cloudClaudeSettings,cloudToolAllowed} from '../scope'
import {spawnRemoteAgent} from '../remote-agent-process'
import {spawnEmployeeProcess} from '../agent-process-isolation'
import {deepSeekProvider,claudeWireEffort} from '../claude-provider'
import {engineExecutable} from './executable'
import {engineProcessEnvironment} from './configuration'
export function buildOptions(args: {
  employeeId?:string
  cwd: string
  workRoot?: string
  permissionRoot?: string
  remote?:RemoteTarget|null
  nativeRemote?:RemoteTarget
  remoteLaunch?:RemoteLaunch
  model?: string
  resume?: string
  permissionMode?: PermissionMode
  thinking?: boolean
  planMode?: boolean
  isPlanning?:()=>boolean
  isAcknowledging?:()=>boolean
  isInitializing?:()=>boolean
  remoteAdmin?: boolean
  fastMode?: boolean
  effort?: EffortLevel
  onProcessExit?: (code: number | null, signal: NodeJS.Signals | null) => void
}): Options {
  const needsLocalAgentToken=Boolean(args.employeeId&&!args.nativeRemote&&!args.remoteLaunch)
  const baseEnv=childEnv(args.cwd,args.workRoot)
  const env={...engineProcessEnvironment('claude',baseEnv),...(needsLocalAgentToken?agentEnvironment(args.employeeId!,baseEnv.PATH):{})}
  const store=args.employeeId?readStoreReadOnly():undefined
  const employeeCard=store&&args.employeeId?store.sessions.find(card=>card.id===args.employeeId):undefined
  const instructions=store&&employeeCard?employeeInstructions(employeeCard,store):''
  const opts: Options = {
    cwd: args.cwd,
    // Packaged apps get a minimal PATH, so point the SDK at the real CLI
    // explicitly rather than letting it resolve (and fail) on its own.
    pathToClaudeCodeExecutable: engineExecutable('claude'),
    env,
    permissionMode: args.planMode?'plan':args.permissionMode ?? 'bypassPermissions',
    includePartialMessages: true,
    thinking: args.thinking === undefined ? undefined : args.thinking === false ? { type: 'disabled' } : { type: 'adaptive', display: 'summarized' },
    model: args.model==='default'?undefined:args.model,
    effort: args.effort as Options['effort'],
    resume: args.resume,
    systemPrompt: { type: 'preset', preset: 'claude_code',snapshot:false, ...(instructions?{append:instructions}:{}) },
    settingSources: ['user', 'project', 'local'],
    stderr: (data) => console.error('[claude]', data)
  }
  // The permission mode is switchable mid-session from the toolbar, so the
  // capability must be present from the start — otherwise selecting "Bypass"
  // on an already-running session would be refused by the engine.
  opts.allowDangerouslySkipPermissions = true
  // The CLI is identity-scoped in Core. Preapproving this entrypoint also keeps
  // an already-open Employee usable after promotion, without approving arbitrary Bash.
  if(args.employeeId&&!args.remoteLaunch)opts.allowedTools=['Bash(agents *)',...(employeeCard?.buildApiGranted===true&&!args.nativeRemote?['Bash(aexus-code *)','Bash(node *ade.cjs*)']:[])]
  if(args.remoteLaunch){
    const launch=args.remoteLaunch,cloudSettings=cloudClaudeSettings()
    Object.assign(opts,{cwd:launch.cwd,permissionMode:'acceptEdits',tools:[],mcpServers:{tunnel:launch.server},strictMcpConfig:true,allowedTools:CLOUD_TOOLS,settingSources:[],env:{...cloudSettings.env,...env},settings:{permissions:cloudSettings.permissions},
      disallowedTools:['Bash','PowerShell','Read','Write','Edit','Glob','Grep','NotebookEdit','Agent','Task','Skill','WebFetch','WebSearch','EnterWorktree','ExitWorktree'],
      systemPrompt:{type:'preset',preset:'claude_code',snapshot:false,append:[launch.instructions,instructions].filter(Boolean).join('\n\n')},allowDangerouslySkipPermissions:false,
      hooks:{PreToolUse:[{hooks:[async(input:any)=>{
        if(args.isAcknowledging?.()||args.isInitializing?.()||[DISCUSSION_TOOL.name,DOCUMENTATION_TOOL.name,API_TOOL.name].some(name=>input.tool_name==='mcp__aexus_bot__'+name))return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:!args.isAcknowledging?.()&&(input.tool_name==='mcp__aexus_bot__'+DOCUMENTATION_TOOL.name||!args.isInitializing?.()&&[DISCUSSION_TOOL.name,API_TOOL.name].some(name=>input.tool_name==='mcp__aexus_bot__'+name))?'allow':'deny',permissionDecisionReason:args.isAcknowledging?.()?'No tools are available during private context reading':args.isInitializing?.()?'Only the documentation tool is available during initialization':'Documentation discovery is read-only; publication requires an active shared response stage'}}
        const planning=args.isPlanning?.()??args.planMode
        const allowed=cloudToolAllowed(input.tool_name,planning)
        return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:allowed?'allow':'deny',permissionDecisionReason:planning?'计划模式只允许读取文件；请切换到执行模式后修改。':'云主机模式仅允许 Tunnel 远端工具'}}
      }]}]}})
  }
  if(args.fastMode!==undefined)opts.settings={...(typeof opts.settings==='object'?opts.settings:{}),fastMode:args.fastMode}
  if(employeeCard?.accessMode==='isolated')opts.settings={...(typeof opts.settings==='object'?opts.settings:{}),sandbox:{enabled:false}}
  const watchProcess = <T extends import('node:child_process').ChildProcess>(child: T): T => {
    if (args.onProcessExit) {
      let notified = false
      const notify = (code: number | null, signal: NodeJS.Signals | null) => {
        if (notified) return
        notified = true
        args.onProcessExit!(code, signal)
      }
      child.once('exit', notify)
      child.once('close', notify)
    }
    return child
  }
  if(args.nativeRemote){
    opts.pathToClaudeCodeExecutable='claude'
    opts.env={}
    opts.spawnClaudeCodeProcess=options=>watchProcess(spawnRemoteAgent(args.nativeRemote!,'claude',options.args,options.signal,args.employeeId))
  }
  const provider=args.nativeRemote?undefined:deepSeekProvider(args.remote?undefined:args.cwd)
  if(provider){
    opts.effort=claudeWireEffort(provider,args.model,args.effort) as Options['effort']
  }
  if(args.employeeId){if(!args.nativeRemote)opts.spawnClaudeCodeProcess=options=>watchProcess(spawnEmployeeProcess(args.employeeId,options.command,options.args,{cwd:options.cwd,env:engineProcessEnvironment('claude',options.env),signal:options.signal}));opts.disallowedTools=[...new Set([...(opts.disallowedTools??[]),'Agent','Task'])]}
  return opts
}
