import type {ChildProcess} from 'node:child_process'
import fs from 'node:fs'
import {childEnv} from '../exec'
import {engineExecutable} from './executable'
import {engineProcessEnvironment} from './configuration'
import type {RemoteLaunch} from '../tunnel'
import {prepareClineCompatibility,type ClineMcpBridge} from './cline-compat'
import {acpMessageHandler,createJsonlRpcClient,type AcpPermission,type JsonlRpcExitInfo} from './jsonl-rpc-client'

export type {AcpPermission}

export async function clineClient(options:{nativeWorker?:boolean;onProcess?:(child:ChildProcess)=>void;onExit?:(info:JsonlRpcExitInfo)=>void;cwd:string;directory:string;workRoot?:string;employeeId?:string;model?:string;remoteLaunch?:RemoteLaunch;mcpBridge?:ClineMcpBridge;env?:NodeJS.ProcessEnv;onUpdate?:(update:any,sessionId?:string)=>void;onPermission?:(request:AcpPermission)=>Promise<any>}){
  fs.mkdirSync(options.directory,{recursive:true,mode:0o700})
  const providerEnv={...engineProcessEnvironment('cline',childEnv(options.cwd,options.workRoot)),...options.env}
  const compatibility=await prepareClineCompatibility(options.directory,options.remoteLaunch,options.mcpBridge,options.model,providerEnv.CLINE_API_KEY)
  const env={...providerEnv,...(options.remoteLaunch?{HOME:options.directory,USERPROFILE:options.directory}:{}),CLINE_DIR:options.directory,CLINE_DATA_DIR:options.directory+'/data',CLINE_SESSION_BACKEND_MODE:'local',CLINE_PROVIDER:compatibility.provider,CLINE_MODEL:compatibility.model,CLINE_LOG_ENABLED:'0'}
  const args=['--acp','--auto-approve','false','--config',options.directory,'--data-dir',options.directory+'/data']
  let rpc:ReturnType<typeof createJsonlRpcClient>
  try{
    rpc=createJsonlRpcClient({
      label:'Cline',
      command:engineExecutable('cline'),
      args,
      cwd:options.cwd,
      env,
      nativeWorker:options.nativeWorker,
      employeeId:options.employeeId,
      closedMessage:'Cline connection is closed',
      invalidJsonMessage:'Cline emitted invalid ACP JSON',
      onProcess:options.onProcess,
      onExit:info=>{
        void compatibility.close().catch(()=>{})
        options.onExit?.(info)
      },
      onAfterClose:()=>compatibility.close(),
      onMessage:acpMessageHandler({onUpdate:options.onUpdate,onPermission:options.onPermission})
    })
  }catch(error){
    await compatibility.close()
    throw error
  }

  return {
    alive:rpc.alive,
    native:compatibility.native,
    models:compatibility.models,
    provider:compatibility.provider,
    model:compatibility.model,
    managedReasoning:compatibility.managedReasoning,
    baseUrl:compatibility.baseUrl,
    call:rpc.call,
    notify:rpc.notify,
    close:rpc.close,
    redact:rpc.redact,
    stageImages:compatibility.stage,
    mcpServer:compatibility.mcpServer
  }
}
