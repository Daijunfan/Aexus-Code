import {isAppAdministrator} from '../application-authority'
import {SnapshotEncoder,snapshotCommand} from '../../shared/snapshot-wire'
import {apiReadOnly} from '../../shared/api-effects'
import {mediaResponse} from '../media-response'
import {mediaAvailable,closeMedia} from '../media'
import {Readable as NodeReadable,pipeline} from 'node:stream'
import {rendererDirectory} from '../resources'
import http from 'node:http'
import net from 'node:net'
import type {Readable} from 'node:stream'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {WebSocketServer,WebSocket} from 'ws'
import {handleRequest,setUiHandler,setViewGuard} from '../server'
import {onCoreEvent} from '../core-events'
import {withCaller,requestContext} from '../request-context'
import {getView} from '../presentation'
import {managementActivity} from '../management-activity'
import {pluginWindows,setPluginWindowDriver} from '../plugins/windows'
import {runtimeInfo} from '../platform'
import {createWebAuth,type WebSession} from './auth'
import {pluginBridge} from './plugin-bridge'
import {authenticate} from '../agent-access'
import {APP_HOME,SOCKET_PATH,type Request} from '../../shared/protocol'
import type {RequestContext} from '../../shared/management'

type Options={host?:string;port?:number;publicUrl?:string;allowInsecure?:boolean;renderer?:string}
const mime:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript','.mjs':'text/javascript','.wasm':'application/wasm','.bcmap':'application/octet-stream','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf','.ico':'image/x-icon'}
const failure=(message:string,status=400,code='BAD_REQUEST')=>Object.assign(Error(message),{status,code})
async function body(req:http.IncomingMessage,limit=16*1024*1024){
  if(!req.headers['content-type']?.startsWith('application/json'))throw failure('Content-Type must be application/json',415)
  const chunks:Buffer[]=[];let size=0
  for await(const value of req){size+=value.length;if(size>limit)throw failure('Request too large',413);chunks.push(value)}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw failure('Invalid JSON')}
}
function json(res:http.ServerResponse,value:unknown,status=200){res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(value))}

/** Optional transport over the existing Core; no model credentials reach the browser. */
export async function startWebServer(options:Options={}){
  const host=options.host??'127.0.0.1',port=options.port??5151
  if(!Number.isInteger(port)||port<0||port>65535)throw Error('Invalid web port')
  const loopback=['127.0.0.1','::1','localhost'].includes(host)
  const configured=options.publicUrl?new URL(options.publicUrl):undefined
  if(configured&&(configured.pathname!=='/'||!['https:','http:'].includes(configured.protocol)||configured.username||configured.password))throw Error('Public URL must be an HTTP(S) origin, without credentials or a path')
  if(!loopback&&(!configured||configured.protocol!=='https:'&&!options.allowInsecure))throw Error('Remote listening requires --public-url https://… behind TLS; HTTP requires explicit --allow-insecure for a private test network')
  let origin=configured?.origin??''
  const auth=createWebAuth(configured?.protocol==='https:')
  const renderer=options.renderer??rendererDirectory()
  const peers=new Map<string,{socket:WebSocket;session:WebSession;context:RequestContext}>()
  const pending=new Map<string,{clientId:string;resolve:(value:any)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>()
  const grants=new Map<string,{session:WebSession;url:URL;plugin:string;workspace:string;clientId?:string}>()
  const mediaSessions=new Map<string,{session:WebSession;context:RequestContext}>()
  const requests=new Map<string,{signature:string;reply:Promise<unknown>;at:number}>()
  // Interactive terminal keystrokes retain replay protection without consuming the UI mutation budget.
  const nativeInputs=new Map<string,{signature:string;reply:Promise<unknown>;at:number}>()
  const snapshots=new SnapshotEncoder(randomUUID)
  let pendingReads=0
  const sockets=new Set<net.Socket>()
  // Revocation must close already-open HTTP streams as well as future requests.
  const streams=new Set<{valid:()=>boolean;close:()=>void}>()
  function trackStream(response:http.ServerResponse,valid:()=>boolean,close:()=>void){
    const stream={valid,close};streams.add(stream)
    response.once('close',()=>{streams.delete(stream);close()})
    return stream
  }
  function pruneStreams(){for(const stream of streams)if(!stream.valid()){streams.delete(stream);stream.close()}}
  function pipeAuthorized(source:Readable,response:http.ServerResponse,valid:()=>boolean){
    source.on('data',chunk=>{
      if(response.destroyed||response.writableEnded||!valid()){source.destroy();response.end();return}
      if(!response.write(chunk)){source.pause();response.once('drain',()=>source.resume())}
    })
    source.once('end',()=>response.end());source.once('error',()=>response.destroy())
  }
  function checkOrigin(req:http.IncomingMessage,required=false){
    if(String(req.headers.host??'').toLowerCase()!==new URL(origin).host.toLowerCase())throw failure('Untrusted Host header',403)
    const value=req.headers.origin
    if(required&&!value||value&&value!==origin)throw failure('Untrusted request origin',403)
  }
  const projectPluginView=(value:any,session?:WebSession):any=>{
    if(!value||typeof value!=='object')return value
    if(Array.isArray(value))return value.map(item=>projectPluginView(item,session))
    if(typeof value.url==='string'&&typeof value.id==='string'&&value.plugin){
      const url=new URL(value.url)
      if(url.hostname!=='127.0.0.1'||url.pathname.split('/')[1]!==value.id)throw Error('Invalid internal plugin view')
      if(session)grants.set(value.id,{session,url,plugin:String(value.plugin),workspace:String(value.workspace),clientId:value.clientId})
      return {...value,attached:true,url:origin+url.pathname+url.search}
    }
    return value
  }
  const ask=(op:string,args:Record<string,unknown>={},timeout=12000)=>{
    const clientId=requestContext().clientId,peer=clientId?peers.get(clientId):undefined
    if(!clientId||!peer||peer.socket.readyState!==WebSocket.OPEN)throw failure('No connected browser for this client',409,'CLIENT_UNAVAILABLE')
    const id=randomUUID()
    return new Promise<any>((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(failure('The browser did not acknowledge '+op,409,'CLIENT_TIMEOUT'))},timeout)
      pending.set(id,{clientId,resolve,reject,timer});peer.socket.send(JSON.stringify({type:'ui:request',id,op,args}))
    })
  }
  setUiHandler((op,args)=>ask(op,args))
  setPluginWindowDriver({
    async present(){},place(){},mode(){},
    async close(state){
      const peer=state.clientId?peers.get(state.clientId):undefined
      if(peer&&peer.socket.readyState===WebSocket.OPEN)await withCaller(peer.context,()=>ask('flush'))
    }
  })

  setViewGuard(async (nextKind)=>{if(requestContext().clientId&&peers.has(requestContext().clientId!))await ask('flush',{nextKind})})
  const server=http.createServer(async(req,res)=>{
    res.setHeader('referrer-policy','no-referrer')
    try{
      const url=new URL(req.url??'/',origin),pluginId=url.pathname.split('/')[1]
      // An opaque-origin iframe owns a view-scoped capability, never a Core cookie.
      const grant=grants.get(pluginId)
      if(grant){
        if(String(req.headers.host??'').toLowerCase()!==new URL(origin).host.toLowerCase())throw failure('Untrusted Host header',403)
        if(!auth.valid(grant.session))throw failure('Plugin view expired; reopen it',401)
        if(req.headers.origin&&req.headers.origin!==origin&&req.headers.origin!=='null')throw failure('Invalid plugin origin',403)
        if(!['GET','HEAD','POST','OPTIONS'].includes(req.method??''))throw failure('Unsupported method',405)
        if(req.method==='POST')throw failure('Plugin RPC requires the authenticated parent Core channel',403)
        res.setHeader('access-control-allow-origin',req.headers.origin??origin)
        res.setHeader('vary','Origin');res.setHeader('access-control-allow-methods','GET, HEAD, OPTIONS')
        res.setHeader('access-control-allow-headers','content-type')
        if(req.method==='OPTIONS'){res.writeHead(204);res.end();return}
        if(url.pathname===`/${pluginId}/_agents-bridge.js`){res.writeHead(200,{'content-type':'application/javascript; charset=utf-8','cache-control':'no-store'});res.end(pluginBridge(pluginId));return}
        const outerPage=url.pathname===grant.url.pathname,childPage=url.pathname==='/'+pluginId+'/'+grant.url.searchParams.get('frame'),bridgePage=req.method==='GET'&&(outerPage||childPage)
        const proxy=http.request({hostname:'127.0.0.1',port:grant.url.port,path:url.pathname+url.search,method:req.method,headers:{'content-type':req.headers['content-type']??'application/json',...(req.headers.range?{range:req.headers.range}:{}),...(req.headers['content-length']?{'content-length':req.headers['content-length']}: {})}},upstream=>{
          res.statusCode=upstream.statusCode??502
          for(const key of ['content-type','content-length','content-range','accept-ranges','cache-control','content-disposition'])if(upstream.headers[key]&&!(bridgePage&&key==='content-length'))res.setHeader(key,upstream.headers[key]!)
          res.setHeader('x-content-type-options','nosniff')
          res.setHeader('content-security-policy',"sandbox allow-scripts allow-forms allow-downloads"+(outerPage?" allow-same-origin":"")+"; frame-ancestors 'self'")
          if(bridgePage){
            const chunks:Buffer[]=[];let bytes=0
            upstream.on('data',chunk=>{bytes+=chunk.length;if(bytes>16*1024*1024||!auth.valid(grant.session)){upstream.destroy();res.destroy();return}chunks.push(Buffer.from(chunk))})
            upstream.once('end',()=>{
              if(!auth.valid(grant.session)){res.destroy();return}
              const html=Buffer.concat(chunks).toString('utf8'),bridge='<script src="./_agents-bridge.js"></script>'
              res.end(/<head(?:\s[^>]*)?>/i.test(html)?html.replace(/<head(?:\s[^>]*)?>/i,head=>head+bridge):html.replace(/^(<!doctype[^>]*>)?/i,prefix=>prefix+bridge))
            })
            upstream.once('error',()=>res.destroy())
          }else pipeAuthorized(upstream,res,()=>auth.valid(grant.session))
        })
        proxy.on('error',()=>{if(!res.headersSent)json(res,{ok:false,error:'Plugin service unavailable'},502);else res.destroy()})
        trackStream(res,()=>auth.valid(grant.session),()=>{proxy.destroy();res.end()});req.pipe(proxy);return
      }
      checkOrigin(req,req.method==='POST'&&!req.headers.authorization)
      if(url.pathname==='/api/login'&&req.method==='POST'){const data=await body(req,4096);json(res,{ok:true,data:auth.login(req,res,data.token)});return}
      if(url.pathname==='/api/bootstrap'&&req.method==='GET'){const session=auth.session(req);json(res,{ok:true,data:{csrf:session.csrf,expires:session.expires,server:runtimeInfo()}});return}
      if(url.pathname==='/api/health'){json(res,{ok:true,data:{service:'aexus-bot',apiVersion:1}});return}
      if(url.pathname.startsWith('/api/')){
        const requestId=String(req.headers['x-request-id']??randomUUID())
        if(!/^[\w-]{1,100}$/.test(requestId))throw failure('Invalid request ID')
        if((url.pathname==='/api/download'||url.pathname.startsWith('/api/media/'))&&['GET','HEAD'].includes(req.method??'')&&!req.headers['x-agents-client'])req.headers['x-agents-client']=url.searchParams.get('client')??''
        const current=auth.context(req,requestId)
        if(url.pathname.startsWith('/api/media/')){
          const id=url.pathname.slice('/api/media/'.length),grant=mediaSessions.get(id)
          if(current.session&&grant?.session!==current.session)throw failure('Media preview does not belong to this browser session',403)
          const valid=()=>mediaAvailable(id)&&(!current.session||auth.valid(current.session)&&mediaSessions.get(id)?.session===current.session)
          const response=await mediaResponse({method:req.method??'GET',headers:new Headers(req.headers.range?{range:req.headers.range}:{})},id,(cmd,args)=>handleRequest({cmd,args},current.context),valid)
          res.setHeader('cross-origin-resource-policy','same-origin');res.writeHead(response.status,Object.fromEntries(response.headers))
          if(!response.body){res.end();return}
          const source=NodeReadable.fromWeb(response.body as any);trackStream(res,valid,()=>{source.destroy();res.end()});pipeAuthorized(source,res,valid);return
        }
        if(url.pathname==='/api/download'&&req.method==='GET'){
          if(!isAppAdministrator(current.context.principal))throw failure('Only the user may download a file',403)
          let from:any;try{from=JSON.parse(url.searchParams.get('from')??'null')}catch{throw failure('Invalid download source')}
          const info=await handleRequest({cmd:'transfer.download-info',args:{from}},current.context)
          const name=info.name??(String(from?.path??'download').split(/[\\/]/).pop()||'download')
          res.writeHead(200,{'content-type':'application/octet-stream','content-length':String(info.bytes),'cache-control':'no-store','content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(name),'x-content-type-options':'nosniff'})
          let stopped=false;res.on('close',()=>{stopped=true})
          for(let offset=0;offset<info.bytes&&!stopped&&!res.destroyed;){
            if(current.session&&!auth.valid(current.session))throw failure('Login expired during download',401)
            const chunk=await handleRequest({cmd:'transfer.download-chunk',args:{from,offset,modifiedAt:info.modifiedAt}},current.context)
            if(stopped||res.destroyed)return
            const bytes=Buffer.from(chunk.data,'base64')
            if(!bytes.length)throw Error('File ended before the advertised size')
            offset+=bytes.length
            if(!res.write(bytes)&&!stopped&&!res.destroyed)await new Promise<void>(resolve=>{const done=()=>{res.off('drain',done);res.off('close',done);resolve()};res.once('drain',done);res.once('close',done)})
          }
          if(!res.destroyed)res.end();return
        }

        if(url.pathname==='/api/logout'&&req.method==='POST'){
          const id=auth.logout(req,res);for(const [key,grant] of mediaSessions)if(grant.session.id===id){withCaller(grant.context,()=>{try{closeMedia(key)}catch{}});mediaSessions.delete(key)};for(const peer of peers.values())if(peer.session.id===id)peer.socket.close(4001,'Signed out');pruneStreams();json(res,{ok:true});return
        }
        if(url.pathname!=='/api/rpc'&&url.pathname!=='/api/follow'||req.method!=='POST')throw failure('Unknown endpoint',404)
        const value=await body(req,64*1024*1024),request:Request={cmd:value.cmd,args:value.args}
        if(typeof request.cmd!=='string'||!request.cmd||request.args!==undefined&&(!request.args||Array.isArray(request.args)||typeof request.args!=='object'))throw failure('Invalid Core request')
        const pluginView=request.cmd==='plugin.call'&&request.args?.viewId?grants.get(String(request.args.viewId)):undefined
        if(request.cmd==='plugin.call'&&request.args?.viewId&&(!pluginView||pluginView.session!==current.session||pluginView.clientId!==current.context.clientId||pluginView.plugin!==request.args.id||pluginView.workspace!==request.args.workspace||!pluginWindows().some(view=>view.id===request.args!.viewId)))throw failure('Plugin view does not belong to this authenticated client',403)
        if(url.pathname==='/api/follow'){
          if(!['session.follow','bot.follow'].includes(request.cmd))throw failure('Only session.follow or bot.follow is allowed here')
          const token=req.headers.authorization?.replace(/^Bearer /,'')??fs.readFileSync(path.join(APP_HOME,'control.token'),'utf8').trim()
          const upstream=net.connect(SOCKET_PATH)
          const valid=()=>{try{if(current.session)return auth.valid(current.session);authenticate(token);return true}catch{return false}}
          trackStream(res,valid,()=>{upstream.destroy();res.end()})
          upstream.once('connect',()=>{
            if(!valid()){upstream.destroy();json(res,{ok:false,error:'Authentication expired'},401);return}
            res.writeHead(200,{'content-type':'application/x-ndjson','cache-control':'no-store'})
            upstream.write(JSON.stringify({...request,auth:token})+'\n')
            pipeAuthorized(upstream,res,valid)
          })
          upstream.on('error',()=>{if(!res.headersSent)json(res,{ok:false,error:'Core unavailable'},503);else res.end()});return
        }
        const key=(current.session?.id??createHash('sha256').update(req.headers.authorization??'').digest('hex'))+':'+requestId
        // Core's durable receipt rechecks live queues and current authority on every retry.
        const coreReceipt=request.cmd==='messenger.forward'||['session.send','session.enqueue','direct.send','worker.send','worker.command'].includes(request.cmd)&&request.args?.clientMessageId!==undefined
        const readOnly=apiReadOnly(request.cmd,request.args),keepReply=!coreReceipt&&!readOnly
        const nativeInput=['worker.input','terminal.input','terminal.resize'].includes(request.cmd)||request.cmd==='worker.terminal'&&(request.args?.operation==='input'||request.args?.operation==='resize'),replay=nativeInput?nativeInputs:requests,capacity=nativeInput?4096:512
        for(const cache of [requests,nativeInputs])for(const [id,item] of cache)if(item.at&&Date.now()-item.at>60000)cache.delete(id)
        const signature=createHash('sha256').update(JSON.stringify(request)).digest('hex'),previous=requests.get(key)??nativeInputs.get(key)
        if(previous&&previous.signature!==signature)throw failure('Request ID was reused for a different operation',409)
        if(keepReply&&!previous&&replay.size>=capacity||readOnly&&pendingReads>=512)throw failure('Too many pending requests',429)
        if(readOnly)pendingReads++
        const reply=(!coreReceipt?previous?.reply:undefined)??handleRequest(request,current.context)
        if(keepReply&&!previous){const item={signature,reply,at:0};replay.set(key,item);void reply.then(()=>{item.at=Date.now()},()=>{item.at=Date.now()})}
        try{let result=await reply;if(value.snapshot?.version===1&&snapshotCommand(request.cmd))result=snapshots.encode(JSON.stringify([current.session?.id,current.context.principal,current.context.credentialHash,current.context.clientId]),request.cmd,request.args,result,typeof value.snapshot.base==='string'?value.snapshot.base:undefined);if(request.cmd==='messenger.media-open'&&current.session)mediaSessions.set(result.id,{session:current.session,context:current.context});if(request.cmd==='messenger.media-close')mediaSessions.delete(String(request.args?.id));const activeSession=current.session??peers.get(current.context.clientId??'')?.session;json(res,{ok:true,data:['plugin.open','plugin.windows','plugin.place','plugin.mode','plugin.view'].includes(request.cmd)?projectPluginView(result,activeSession):result})}finally{
          // Read concurrency stays bounded without retaining completed query responses.
          if(readOnly)pendingReads--
          if(['plugin.dismiss','plugin.close'].includes(request.cmd)){const id=String(request.args?.id??request.args?.viewId??'');if(id)grants.delete(id);}
        }
        return
      }
      if(req.method!=='GET'&&req.method!=='HEAD')throw failure('Method not allowed',405)
      const relative=decodeURIComponent(url.pathname),file=path.resolve(renderer,'.'+(relative==='/'?'/index.html':relative))
      if(file!==path.join(renderer,'index.html')&&!file.startsWith(renderer+path.sep))throw failure('Invalid resource path',403)
      if(!fs.existsSync(file)||!fs.statSync(file).isFile())throw failure('Resource not found',404)
      const actual=fs.realpathSync(file),base=fs.realpathSync(renderer)
      if(!actual.startsWith(base+path.sep))throw failure('Resource outside renderer',403)
      const csp="default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
      res.writeHead(200,{'content-type':mime[path.extname(file)]??'application/octet-stream','cache-control':file.endsWith('index.html')?'no-cache':'public, max-age=3600','x-content-type-options':'nosniff','content-security-policy':csp})
      if(req.method==='HEAD')res.end();else pipeline(fs.createReadStream(file),res,err=>{if(err&&!res.destroyed)res.destroy()})
    }catch(error){if(!res.headersSent)json(res,{ok:false,error:(error as Error).message,code:(error as any).code??'REQUEST_FAILED'},(error as any).status??400);else res.destroy()}
  })
  server.requestTimeout=30000;server.headersTimeout=10000
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket))})
  const wss=new WebSocketServer({noServer:true,maxPayload:2*1024*1024})
  const WS_COALESCE_MS=16
  const WS_RING_CAPACITY=512
  const WS_SOFT_BACKPRESSURE_BYTES=2*1024*1024
  const WS_HARD_BACKPRESSURE_BYTES=16*1024*1024
  let eventSeq=0
  const recentEvents:Array<{seq:number;clientId?:string;channel:string;payload:any}>=[]
  const stopEventRing=onCoreEvent(event=>{
    eventSeq++
    recentEvents.push({seq:eventSeq,clientId:event.clientId,channel:event.channel,payload:event.payload})
    if(recentEvents.length>WS_RING_CAPACITY)recentEvents.splice(0,recentEvents.length-WS_RING_CAPACITY)
  })
  const projectWsEvent=(event:{channel:string;payload:any},id:string,session:WebSession)=>{
    const payload=event.channel==='store:changed'?{revision:event.payload?.revision,changes:event.payload?.changes}:event.channel==='plugin:windows'?projectPluginView(event.payload?.filter((v:any)=>(v.clientId??'desktop')===id)??[],session):['session:message','session:codex','session:agent'].includes(event.channel)?{sessionId:event.payload?.sessionId,cardId:event.payload?.cardId}:event.payload
    return {channel:event.channel,payload}
  }
  const coalesceKey=(channel:string,payload:any):string|null=>{
    if(channel==='store:changed'||channel==='view:changed'||channel==='management:activity'||channel==='plugin:windows')return channel
    if(channel==='session:patch'&&payload?.sessionId)return 'session:patch:'+payload.sessionId
    if((channel==='session:message'||channel==='session:codex'||channel==='session:agent')&&payload?.sessionId)return channel+':'+payload.sessionId
    if(channel==='terminal:data'&&payload?.id)return 'terminal:data:'+payload.id
    if(channel==='bot:stream'&&(payload?.kind==='delta'||payload?.kind==='chunk')&&payload?.botId){
      return `bot:stream:${payload.kind}:${payload.botId}:${payload.messageId ?? ''}`
    }
    return null
  }
  const isStreamBarrier=(channel:string,payload:any):boolean=>{
    if(channel==='bot:stream'&&payload?.kind&&payload.kind!=='delta'&&payload.kind!=='chunk')return true
    return false
  }
  const isSheddableChannel=(channel:string)=>channel==='session:message'||channel==='session:codex'||channel==='session:agent'||channel==='session:context-event'||channel==='terminal:data'
  server.on('upgrade',(req,socket,head)=>{
    try{
      checkOrigin(req,true);const url=new URL(req.url??'/',origin)
      if(url.pathname!=='/api/events')throw failure('Unknown stream',404)
      const session=auth.session(req),client=String(url.searchParams.get('client')??'')
      if(!/^[a-zA-Z0-9_-]{8,80}$/.test(client))throw failure('Invalid client')
      const batchMode=url.searchParams.get('batch')==='1'
      const rawSince=Number(url.searchParams.get('since')??0)
      const sinceSeq=Number.isSafeInteger(rawSince)&&rawSince>0?rawSince:0
      const context:RequestContext={principal:{kind:'operator'},requestId:randomUUID(),clientId:'web-'+client}
      wss.handleUpgrade(req,socket,head,ws=>{
        const id=context.clientId!,previous=peers.get(id)
        // Duplicated tabs inherit sessionStorage. Let the newcomer choose a fresh identity;
        // replacing the original socket would discard its navigation and save guards.
        if(previous?.socket.readyState===WebSocket.OPEN){ws.close(4000,'Client already connected');return}
        const peer={socket:ws,session,context};peers.set(id,peer)
        const send=(data:unknown)=>{
          if(ws.readyState!==WebSocket.OPEN)return
          if(ws.bufferedAmount>WS_HARD_BACKPRESSURE_BYTES){ws.close(1013,'Resync required');return}
          ws.send(JSON.stringify(data))
        }
        const queue:Array<{channel:string;payload:any;seq:number}>=[]
        const keyIndex=new Map<string,number>()
        let flushTimer:ReturnType<typeof setTimeout>|undefined
        const flush=()=>{
          if(flushTimer){clearTimeout(flushTimer);flushTimer=undefined}
          if(!queue.length||ws.readyState!==WebSocket.OPEN)return
          if(!auth.valid(session)){ws.close(4001,'Session expired');queue.length=0;keyIndex.clear();return}
          let items=queue.splice(0,queue.length)
          keyIndex.clear()
          // Under soft backpressure (>2 MB queued), shed high-frequency streaming deltas into lightweight resync signals instead of dropping the connection.
          if(ws.bufferedAmount>WS_SOFT_BACKPRESSURE_BYTES){
            const shedTerminals=new Set<string>()
            let shedSessions=false
            const compacted:typeof items=[]
            for(const item of items){
              if(item.channel==='terminal:data'&&item.payload?.id){shedTerminals.add(item.payload.id);continue}
              if(isSheddableChannel(item.channel)){shedSessions=true;continue}
              compacted.push(item)
            }
            const tailSeq=items[items.length-1].seq
            for(const tid of shedTerminals)compacted.push({channel:'terminal:data',payload:{id:tid,resync:true},seq:tailSeq})
            if(shedSessions)compacted.push({channel:'store:changed',payload:{resync:true},seq:tailSeq})
            items=compacted
          }
          if(!items.length)return
          if(batchMode&&items.length>1){
            send({type:'events',events:items,seq:items[items.length-1].seq})
          }else{
            for(const item of items)send({type:'event',channel:item.channel,payload:item.payload,seq:item.seq})
          }
        }
        const enqueue=(channel:string,payload:any,seq:number)=>{
          const barrier=isStreamBarrier(channel,payload)
          if(barrier&&queue.length>0)flush()
          const key=coalesceKey(channel,payload)
          if(key&&keyIndex.has(key)){
            const idx=keyIndex.get(key)!
            const prev=queue[idx]
            if(channel==='terminal:data'&&!prev.payload?.resync&&!payload?.resync&&typeof prev.payload?.chunk==='string'&&typeof payload?.chunk==='string'&&prev.payload.cursor+payload.chunk.length===payload.cursor&&(prev.payload.chunk.length+payload.chunk.length)<=65536){
              queue[idx]={channel,payload:{...payload,chunk:prev.payload.chunk+payload.chunk},seq}
            }else if(channel==='terminal:data'){
              queue[idx]={channel,payload:{id:payload.id,resync:true,running:payload.running,cursor:payload.cursor},seq}
            }else if(channel==='store:changed'&&prev.payload?.resync){
              queue[idx]={channel,payload:{...payload,resync:true},seq}
            }else if(channel==='session:patch'&&prev.payload?.closed){
              queue[idx]={channel,payload:prev.payload,seq}
            }else if(channel==='bot:stream'&&(payload?.kind==='delta'||payload?.kind==='chunk')){
              queue[idx]={
                channel,
                payload:{
                  ...prev.payload,
                  ...payload,
                  ...(typeof prev.payload?.delta==='string'&&typeof payload?.delta==='string'?{delta:prev.payload.delta+payload.delta}:{}),
                },
                seq,
              }
            }else{
              queue[idx]={channel,payload,seq}
            }
          }else{
            if(key)keyIndex.set(key,queue.length)
            queue.push({channel,payload,seq})
          }
          // Leading-edge flush for immediate 0ms streaming feedback when idle, plus barrier flushes for terminal events.
          if(barrier||(!flushTimer&&ws.bufferedAmount<WS_SOFT_BACKPRESSURE_BYTES)){
            flush()
            if(!barrier&&!flushTimer){
              flushTimer=setTimeout(flush,WS_COALESCE_MS)
              flushTimer.unref()
            }
          }else if(!flushTimer){
            flushTimer=setTimeout(flush,WS_COALESCE_MS)
            flushTimer.unref()
          }
        }
        const baselineSeq=eventSeq
        send({type:'ready',seq:baselineSeq})
        const off=onCoreEvent(event=>{
          if(event.clientId&&event.clientId!==id)return
          if(!auth.valid(session)){ws.close(4001,'Session expired');return}
          const projected=projectWsEvent(event,id,session)
          enqueue(projected.channel,projected.payload,eventSeq)
        })
        if(sinceSeq>0&&recentEvents.length&&sinceSeq>=recentEvents[0].seq-1&&sinceSeq<=baselineSeq){
          // Replay missed events in order from the ring buffer without forcing a full reload.
          const missed=recentEvents
            .filter(entry=>entry.seq>sinceSeq&&entry.seq<=baselineSeq&&(!entry.clientId||entry.clientId===id))
            .map(entry=>({...projectWsEvent(entry,id,session),seq:entry.seq}))
          if(missed.length){
            if(batchMode&&missed.length>1)send({type:'events',events:missed,seq:baselineSeq})
            else for(const item of missed)send({type:'event',channel:item.channel,payload:item.payload,seq:item.seq})
          }
        }else{
          withCaller(context,()=>{send({type:'event',channel:'view:changed',payload:getView(),seq:baselineSeq});send({type:'event',channel:'management:activity',payload:managementActivity(),seq:baselineSeq})})
          send({type:'event',channel:'plugin:windows',payload:projectPluginView(pluginWindows().filter(value=>value.clientId===id),session),seq:baselineSeq})
          send({type:'event',channel:'store:changed',payload:{resync:true},seq:baselineSeq})
        }
        ws.on('message',raw=>{try{const answer=JSON.parse(raw.toString()),item=pending.get(answer.id);if(answer.type!=='ui:response'||!item||item.clientId!==id)return;clearTimeout(item.timer);pending.delete(answer.id);answer.error?item.reject(Error(String(answer.error))):item.resolve(answer.data)}catch{ws.close(1008,'Invalid response')}})
        ws.on('close',()=>{if(flushTimer)clearTimeout(flushTimer);off();if(peers.get(id)===peer){peers.delete(id);for(const [key,item] of pending)if(item.clientId===id){clearTimeout(item.timer);pending.delete(key);item.reject(Error('Browser disconnected before acknowledgement'))}}})
        ws.on('error',()=>{})
      })
    }catch{socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')}
  })
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve)})
  const bound=(server.address() as net.AddressInfo).port
  origin=configured?.origin??`http://${host==='::1'?'[::1]':host}:${bound}`
  const heartbeat=setInterval(()=>{snapshots.prune();pruneStreams();for(const [id,grant] of mediaSessions)if(!auth.valid(grant.session)||!mediaAvailable(id)){withCaller(grant.context,()=>{try{closeMedia(id)}catch{}});mediaSessions.delete(id)};for(const [id,grant] of grants)if(!auth.valid(grant.session))grants.delete(id);for(const peer of peers.values()){if(!auth.valid(peer.session))peer.socket.close(4001,'Session expired');else peer.socket.ping()}},30000);heartbeat.unref()
  return {url:origin,port:bound,async close(){stopEventRing();clearInterval(heartbeat);snapshots.clear();auth.clear();for(const peer of peers.values())peer.socket.terminate();wss.close();for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()))}}
}
