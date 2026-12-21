import type {ChildProcess} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {childEnv} from '../exec'
import {engineExecutable} from './executable'
import {engineProcessEnvironment} from './configuration'
import {copyNativeConnection} from './native-config'
import {codeConfig,codeCredential} from './opencode-config'
import type {NativeAcpEngine} from '../../shared/engines'
import type {PermissionMode} from '../../shared/types'
import {deepseekLaunch} from './deepseek-config'
import {acpMessageHandler,createJsonlRpcClient,type AcpPermission,type JsonlRpcExitInfo} from './jsonl-rpc-client'

/** Native ACP over stdio. Native config is shared; employee session data is private. */
export function nativeAcpClient(options:{nativeWorker?:boolean;onProcess?:(child:ChildProcess)=>void;onExit?:(info:JsonlRpcExitInfo)=>void;engine:NativeAcpEngine;cwd:string;directory:string;employeeId?:string;permissionMode?:PermissionMode;onUpdate?:(update:any,sessionId?:string)=>void;onPermission?:(request:AcpPermission)=>Promise<any>}){
  const {engine,directory}=options
  fs.mkdirSync(directory,{recursive:true,mode:0o700})
  const native=engine==='deepseek'
    ?deepseekLaunch(directory,options.cwd,options.permissionMode)
    :engine==='antigravity'
      ?{args:[...(!options.nativeWorker||options.permissionMode!=='bypassPermissions'?['--settings',JSON.stringify({toolPermission:'strict',notifications:false})]:[]),'acp',...(options.nativeWorker&&options.permissionMode==='bypassPermissions'?['--dangerously-skip-permissions']:[]),...(options.employeeId?['--process-per-session']:[]),'--disable-telemetry','--log-file',path.join(directory,'antigravity.log')],env:{},secrets:[] as string[]}
      :undefined
  const config=engine==='opencode'||engine==='kilo'?codeConfig(engine):undefined,data=path.join(directory,'data')
  let env=engineProcessEnvironment(engine,childEnv(options.cwd))
  const secrets=[...(native?.secrets??[])]
  if(config){
    copyNativeConnection(config.authFile,path.join(data,engine,'auth.json'))
    const permission=Object.fromEntries([...new Set(['*','read','edit','glob','grep','list','bash','external_directory','todowrite','question','webfetch','websearch','lsp','doom_loop','skill',...Object.keys(config.data.permission??{})])].map(name=>[name,'ask']))
    if(!options.nativeWorker){permission.task='deny';permission['aexus-bot_*']='ask'}
    const content=JSON.parse(process.env[engine.toUpperCase()+'_CONFIG_CONTENT']||'{}')
    env={...env,XDG_DATA_HOME:data,XDG_STATE_HOME:path.join(directory,'state'),[engine.toUpperCase()+'_CONFIG_CONTENT']:JSON.stringify(options.nativeWorker?{...content,...(options.permissionMode==='bypassPermissions'?{permission:'allow'}:options.permissionMode==='acceptEdits'?{permission:{...content.permission,read:'allow',edit:'allow',glob:'allow',grep:'allow',list:'allow',bash:'ask',external_directory:'ask'}}:{})}:{...content,permission,agent:{...content.agent,plan:{...content.agent?.plan,permission:{...content.agent?.plan?.permission,'aexus-bot_*':'ask'}}}})}
    secrets.push(
      ...Object.values(config.auth).flatMap((a:any)=>[a.key,a.access,a.refresh].filter(v=>typeof v==='string'&&v.length>8)),
      ...Object.values(config.providers).map(p=>codeCredential(p.options?.apiKey)).filter((v):v is string=>!!v&&v.length>8)
    )
  }else env={...env,...native!.env}

  const rpc=createJsonlRpcClient({
    label:engine,
    command:engineExecutable(engine),
    args:native?.args??['acp','--cwd',options.cwd],
    cwd:options.cwd,
    env,
    nativeWorker:options.nativeWorker,
    employeeId:options.employeeId,
    secrets,
    closedMessage:engine+' ACP is closed',
    invalidJsonMessage:engine+' emitted invalid ACP JSON',
    onProcess:options.onProcess,
    onExit:options.onExit,
    onMessage:acpMessageHandler({onUpdate:options.onUpdate,onPermission:options.onPermission})
  })

  return {
    alive:rpc.alive,
    redact:rpc.redact,
    async call(method:string,params:Record<string,unknown>={},timeout=30000,onSubmitted?:()=>void):Promise<any>{
      try{
        return await rpc.call(method,params,timeout,onSubmitted)
      }catch(error){
        // Only an explicitly configured native API key can authenticate unattended. Never open OAuth during discovery.
        if(engine!=='antigravity'||!env.GEMINI_API_KEY||!['session/new','session/load','session/resume'].includes(method)||(error as any).code!==-32000||!/authentication required/i.test((error as Error).message))throw error
        await rpc.call('authenticate',{methodId:'gemini-api-key'})
        return rpc.call(method,params,timeout)
      }
    },
    notify:rpc.notify,
    close:rpc.close
  }
}
