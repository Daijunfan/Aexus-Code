import type {ChildProcess} from 'node:child_process'
import {nativePiConnection,copyNativeConnection} from './native-config'
import {nativeToolResult} from '../native-tool-result'
import fs from 'node:fs'
import path from 'node:path'
import {childEnv} from '../exec'
import {engineExecutable} from './executable'
import {engineProcessEnvironment,processProvider} from './configuration'
import {atomicJson} from '../atomic-file'
import type {RemoteLaunch} from '../tunnel'
import {preparePiTunnel,type TunnelTool,type TunnelToolCall} from './pi-tunnel'
import {createJsonlRpcClient,type JsonlRpcCodec,type JsonlRpcExitInfo} from './jsonl-rpc-client'

type CoreTool={tool:{name:string;description:string;inputSchema:Record<string,unknown>};call:(input:unknown,callId:string)=>Promise<unknown>}

const piRpcCodec:JsonlRpcCodec<string>={
  nextId:sequence=>String(sequence),
  encodeCall:(id,type,params)=>({id,type,...params}),
  decodeResponse(message,hasPending,redact){
    if(message?.type==='response'&&typeof message.id==='string'&&hasPending(message.id)){
      return message.success
        ?{matched:true,id:message.id,ok:true,result:message.data}
        :{matched:true,id:message.id,ok:false,error:Error(redact(message.error??'Pi request failed'))}
    }
    return {matched:false}
  }
}

export function piClient(options:{nativeWorker?:boolean;onProcess?:(child:ChildProcess)=>void;onError?:(error:Error)=>void;onExit?:(info:JsonlRpcExitInfo)=>void;sigtermDelayMs?:number;discussion?:CoreTool;documentation?:CoreTool;api?:CoreTool;cwd:string;directory:string;workRoot?:string;employeeId?:string;sessionFile?:string;model?:string;remoteLaunch?:RemoteLaunch;tunnelTools?:TunnelTool[];onTunnelCall?:(request:TunnelToolCall)=>Promise<unknown>;env?:NodeJS.ProcessEnv;onEvent?:(event:any)=>void;onNativeUI?:(request:any)=>Promise<Record<string,unknown>>;onPermission?:(request:{toolName:string;toolCallId:string;input:Record<string,unknown>})=>Promise<boolean>}){
  fs.mkdirSync(options.directory,{recursive:true,mode:0o700})
  const provider=processProvider('pi'),modelsFile=path.join(options.directory,'models.json')
  const native=provider.native?nativePiConnection():undefined
  if(native){for(const file of ['settings.json','models.json','auth.json'])copyNativeConnection(path.join(native.root,file),path.join(options.directory,file))}
  const models=fs.existsSync(modelsFile)?JSON.parse(fs.readFileSync(modelsFile,'utf8')):{}
  if(provider.baseUrl&&!native){
    models.providers={...models.providers,[provider.provider]:{baseUrl:provider.baseUrl,api:'openai-completions',apiKey:'$DEEPSEEK_API_KEY',models:[{id:provider.model}]}}
    atomicJson(modelsFile,models,true)
  }else if(!native&&models.providers?.['aexus-bot']){
    delete models.providers['aexus-bot'];atomicJson(modelsFile,models,true)
  }

  const policy=path.join(options.directory,'company-permissions.mjs')
  fs.writeFileSync(policy,`export default function(pi){pi.on('tool_call',async(event,ctx)=>{const allowed=await ctx.ui.confirm('Aexus tool permission',JSON.stringify({toolName:event.toolName,toolCallId:event.toolCallId,input:event.input}));if(!allowed)return {block:true,reason:'Declined by Aexus permission policy'};});}\n`,{mode:0o600})
  const coreTools=[{descriptor:options.discussion,title:'Aexus discussion'},{descriptor:options.documentation,title:'Aexus documentation'},{descriptor:options.api,title:'Aexus API'}].filter((item):item is {descriptor:CoreTool;title:string}=>!!item.descriptor)
  const discussion=path.join(options.directory,'company-discussion.mjs')
  if(coreTools.length)fs.writeFileSync(discussion,`export default function(pi){for(const {tool,title} of ${JSON.stringify(coreTools.map(item=>({tool:item.descriptor.tool,title:item.title})))} ){pi.registerTool({name:tool.name,label:tool.name,description:tool.description,parameters:tool.inputSchema,async execute(toolCallId,input,signal,_update,ctx){if(signal?.aborted)throw Error('Interrupted');const reply=await ctx.ui.input(title,JSON.stringify({toolCallId,input}));if(reply===undefined||signal?.aborted)throw Error('Core tool cancelled');const value=JSON.parse(reply);if(value.isError)throw Error(value.error);return {content:value.content??[{type:'text',text:JSON.stringify(value.result)}],details:undefined}}});}}\n`,{mode:0o600})
  const env={...engineProcessEnvironment('pi',childEnv(options.cwd,options.workRoot)),...options.env,PI_CODING_AGENT_DIR:options.directory}
  const args=['--mode','rpc','--provider',provider.provider,'--model',options.model||provider.model,...(provider.thinkingLevel?['--thinking',provider.thinkingLevel]:[]),'--session-dir',path.join(options.directory,'sessions'),'--no-approve','--extension',policy,...(coreTools.length?['--extension',discussion]:[]),...(options.remoteLaunch?['--no-builtin-tools','--no-context-files','--system-prompt',options.remoteLaunch.instructions,'--extension',preparePiTunnel(options.directory,options.tunnelTools??[],coreTools.map(item=>item.descriptor.tool.name))]:[]),...(options.sessionFile?['--session',options.sessionFile]:[])]

  let closing=false
  let rpc!:ReturnType<typeof createJsonlRpcClient>
  rpc=createJsonlRpcClient({
    label:'Pi',
    command:engineExecutable('pi'),
    args,
    cwd:options.cwd,
    env,
    nativeWorker:options.nativeWorker,
    employeeId:options.employeeId,
    secrets:native?.apiKey?[native.apiKey]:[],
    closedMessage:'Pi connection is closed',
    invalidJsonMessage:'Pi emitted invalid RPC JSON',
    // Allow stdin EOF to trigger clean Pi shutdown before escalating to SIGTERM -> SIGKILL.
    sigtermDelayMs:options.sigtermDelayMs??1200,
    sigkillDelayMs:Math.max(2000,(options.sigtermDelayMs??1200)+1000),
    codec:piRpcCodec,
    onProcess:options.onProcess,
    onError:error=>{
      if(closing)return
      const raw=error.message||String(error)
      const message=rpc?rpc.redact(raw):raw
      options.onError?.(error)
      options.onEvent?.({type:'process_error',error:message})
    },
    onExit:info=>{
      if(info.unexpected&&!closing)options.onEvent?.({type:'process_error',error:info.error})
      options.onExit?.(info)
    },
    onMessage:(message,helpers)=>{
      const safeSend=(payload:unknown)=>{
        if(helpers.trySendRaw){helpers.trySendRaw(payload);return}
        if(!helpers.isClosed()){try{helpers.sendRaw(payload)}catch{}}
      }
      const formatError=(error:unknown)=>{try{return String(error)}catch{return 'Unknown error'}}
      if(message.type==='extension_ui_request'){
        const coreTool=message.method==='input'?coreTools.find(item=>item.title===message.title)?.descriptor:undefined
        if(coreTool){
          void Promise.resolve()
            .then(()=>{const request=JSON.parse(message.placeholder);if(typeof request.toolCallId!=='string')throw Error('Core tool call ID required');return coreTool.call(request.input,request.toolCallId)})
            .then(result=>{
              if(helpers.isClosed())return undefined
              const content=nativeToolResult(result).content
              return {type:'extension_ui_response',id:message.id,value:JSON.stringify(content.some(item=>item.type==='image')?{content}:{result})}
            })
            .then(
              payload=>{if(payload)safeSend(payload)},
              error=>{safeSend({type:'extension_ui_response',id:message.id,value:JSON.stringify({isError:true,error:helpers.redact(formatError(error))})})}
            )
        }else if(message.method==='input'&&message.title==='Aexus Tunnel'){
          void Promise.resolve()
            .then(()=>{if(!options.onTunnelCall)throw Error('Tunnel is unavailable');return options.onTunnelCall(JSON.parse(message.placeholder))})
            .then(result=>helpers.isClosed()?undefined:{type:'extension_ui_response',id:message.id,value:JSON.stringify(result)})
            .then(
              payload=>{if(payload)safeSend(payload)},
              error=>{safeSend({type:'extension_ui_response',id:message.id,value:JSON.stringify({isError:true,content:[{type:'text',text:helpers.redact(formatError(error))}]})})}
            )
        }else if(message.method==='confirm'&&message.title==='Aexus tool permission'){
          let request:any;try{request=JSON.parse(message.message)}catch{safeSend({type:'extension_ui_response',id:message.id,cancelled:true});return}
          void Promise.resolve()
            .then(()=>options.onPermission?options.onPermission(request):false)
            .then(
              confirmed=>{safeSend({type:'extension_ui_response',id:message.id,confirmed})},
              ()=>{safeSend({type:'extension_ui_response',id:message.id,cancelled:true})}
            )
        }else if(['select','confirm','input','editor'].includes(message.method)){
          void Promise.resolve()
            .then(()=>options.onNativeUI?options.onNativeUI(message):{cancelled:true})
            .then(
              value=>{safeSend({type:'extension_ui_response',id:message.id,...value})},
              ()=>{safeSend({type:'extension_ui_response',id:message.id,cancelled:true})}
            )
        }else options.onEvent?.(message)
      }else options.onEvent?.(message)
    }
  })

  return {
    alive:rpc.alive,
    ...provider,
    call:rpc.call,
    close:()=>{closing=true;return rpc.close()},
    redact:rpc.redact
  }
}
