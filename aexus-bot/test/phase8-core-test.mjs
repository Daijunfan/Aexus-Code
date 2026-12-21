// Disposable native adapters and a local ADE socket only. Never contacts a real Build window.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import {build} from 'esbuild'
import {execFileSync} from 'node:child_process'
import {fixtureCore} from './fixtures/headless-core.mjs'
import {writeNativeProfiles} from './fixtures/native-profiles.mjs'

const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'p8-')))
const run=path.join(home,'.aexus-code','run'),windowId=String(process.ppid),socket=path.join(run,windowId+'.sock')
const cli=path.join(home,'Build app','extensions','aexus-agents','bin','ade.cjs'),codex=path.join(home,'codex.cjs')
const server=net.createServer(client=>client.end('connected'))
const late=net.createServer(client=>client.end('connected'))
let f
try{
 fs.mkdirSync(run,{recursive:true})
 fs.mkdirSync(path.dirname(cli),{recursive:true})
 fs.writeFileSync(path.join(home,'.aexus-code','secret'),'private')
 fs.writeFileSync(cli,`const run=${JSON.stringify(run)}
 console.log(process.argv.slice(2),process.env.ELECTRON_RUN_AS_NODE)
 for(const file of require('fs').readdirSync(run))require('net').connect(run+'/'+file).on('data',data=>process.stdout.write(data))`)
 const source=fs.readFileSync(path.join(import.meta.dirname,'fixtures/initialization-codex.cjs'),'utf8')
 const crashable=source.replace("case 'initialize':",`case 'initialize':
  if(fs.existsSync(path.join(control,employee+'.fail-start'))){console.error('Fixture Codex startup failure');process.exit(1)}
 `)
 fs.writeFileSync(codex,crashable.replace('const input={thread',`
 const env=process.env,grant=env.AEXUS_WORK_BUILD_API_GRANTED
 const invoke=verb=>require('child_process').spawnSync('aexus-code',[verb,'status'],{encoding:'utf8',timeout:3000})
 const test=grant?invoke('ade'):null
 const readable=(name,read)=>{try{read(path.join(env.HOME,'.aexus-code',name));return true}catch{return false}}
 const input={pid:process.pid,grant,window:env.AEXUS_CODE_WINDOW,cli:env.AEXUS_CODE_ADE_CLI,flags:process.argv,
  secret:readable('secret',fs.readFileSync),run:readable('run',fs.readdirSync),
  shim:test?.stdout,error:test?.stderr||test?.error?.message,other:grant?invoke('open').status:null,thread`),{mode:0o755})
 f=await fixtureCore({HOME:home,CODEX_BIN:codex,PI_BIN:path.join(import.meta.dirname,'fixtures/process-adapter.cjs'),
   AEXUS_CODE_APP_ROOT:path.join(home,'Build app'),AEXUS_CODE_WINDOW:String(process.pid),AEXUS_CODE_ADE_CLI:cli,AEXUS_CODE_NODE_BIN:process.execPath})
 writeNativeProfiles(f.env,{engines:['pi']})
 const probe=path.join(home,'env.cjs')
 await build({stdin:{resolveDir:path.join(import.meta.dirname,'..'),contents:`
  import {buildAccess,buildRunDirectory} from './src/main/build-api'
  import {childEnv} from './src/main/exec'
  import {nativeWorkerEnv} from './src/main/native-worker-env'
  import assert from 'node:assert/strict'
  const access=buildAccess()
  assert.equal(access.window,undefined,'no window is listening yet')
  assert.deepEqual(access.sockets,[buildRunDirectory()+'/'+process.env.AEXUS_CODE_WINDOW+'.sock'])
  for(const allowBuildApi of [false,true]){
   const options={allowBuildApi}
   for(const env of [childEnv(undefined,undefined,undefined,options),nativeWorkerEnv(process.env,false,options)]){
    for(const key of ['AEXUS_CODE_WINDOW','AEXUS_CODE_ADE_CLI','AEXUS_CODE_APP_ROOT','ELECTRON_RUN_AS_NODE','AEXUS_WORK_BUILD_API_GRANTED']){
     assert.equal(env[key],allowBuildApi?process.env[key]:undefined,key)
    }
    assert.equal(env.PATH.includes('/agent-access/test/bin'),allowBuildApi)
    for(const key of ['AEXUS_ADE_TOKEN','ADE_SECRET','AEXUS_CODE_OTHER'])assert.equal(env[key],undefined,key)
   }
  }`},outfile:probe,bundle:true,platform:'node',format:'cjs',logLevel:'silent'})
 execFileSync(process.execPath,[probe],{env:{...f.env,ELECTRON_RUN_AS_NODE:'1',AEXUS_WORK_BUILD_API_GRANTED:'1',AEXUS_ADE_TOKEN:'no',ADE_SECRET:'no',AEXUS_CODE_OTHER:'no',PATH:home+'/agent-access/test/bin'+path.delimiter+process.env.PATH}})
 await new Promise((resolve,reject)=>server.once('error',reject).listen(socket,resolve))
 console.log('PASS zero-window discovery, default environment deny and explicit Build-only allowlist')
 const rpc=async(cmd,args={},token=null)=>{const r=await f.request(token,cmd,args);assert.ok(r.ok,cmd+': '+r.error);return r.data}
 const denied=async(cmd,args,token=null)=>assert.equal((await f.request(token,cmd,args)).ok,false,cmd)
 const idle=id=>f.until(async()=>!(await f.status(id)).busy,'turn ended')
 const work=id=>JSON.parse(fs.readFileSync(path.join(f.control,id+'-work.json'),'utf8'))
 const getCard=async id=>(await rpc('session.list')).sessions.find(c=>c.id===id)
 const history=async employee=>(await rpc('direct.history',{employee})).items
 const upload=async(employee,name,bytes)=>{
  const {id}=await rpc('messenger.upload-begin',{conversation:'employee:'+employee,name,bytes:bytes.length})
  await rpc('transfer.upload-chunk',{id,offset:0,data:bytes.toString('base64')})
  return (await rpc('transfer.upload-commit',{id})).destination
 }
 const png=await sharp({create:{width:3,height:2,channels:3,background:'#ff6600'}}).png().toBuffer()
 const pi=await rpc('card.create',{title:'Text only',engine:'pi',model:'deepseek-flash'})
 const [photo,doc]=await Promise.all([upload(pi.id,'chart.png',png),upload(pi.id,'report.txt',Buffer.from('original'))])
 assert.equal(photo,'uploads/chart.png');assert.equal(doc,'uploads/report.txt')
 assert.notEqual(await upload(pi.id,'report.txt',Buffer.from('other')),doc)
 await rpc('direct.send',{employee:pi.id,text:'Read both',images:[photo],files:[doc]})
 await idle(pi.id)
 const [item]=await history(pi.id)
 assert.equal(item.text,'Read both');assert.match(item.images[0],/^@direct\/dm_/)
 assert.equal(item.files[0].workspacePath,doc);assert.equal(item.files[0].hostWorkspacePath,path.join(pi.cwd,doc))
 assert.ok(item.outbound.deliveredAt&&item.outbound.readAt>=item.outbound.deliveredAt)
 const prompt=work(pi.id).text
 assert.ok(prompt.includes('[User uploaded workspace attachments]')&&prompt.includes('workspace-path-only')&&prompt.includes(path.join(pi.cwd,photo))&&prompt.includes(path.join(pi.cwd,doc)))
 fs.writeFileSync(path.join(pi.cwd,photo),'changed')
 assert.deepEqual(Buffer.from((await rpc('workspace.image',{employee:pi.id,path:item.images[0]})).data,'base64'),png)
 console.log('PASS workspace-first uploads, immutable history, text-only Pi, hidden metadata and receipts')

 const retryCard=await f.create('Retry after launch failure')
 const retryId=retryCard.id,launchFailure=path.join(f.control,retryId+'.fail-start')
 const retryArgs={employee:retryId,text:'Retry the same private request',clientMessageId:'retry-failed-start',files:[await upload(retryId,'retry.txt',Buffer.from('original'))]}
 const live=await rpc('session.open',{cardId:retryId})
 fs.writeFileSync(launchFailure,'')
 const first=await rpc('direct.send',retryArgs)
 const failed=await f.until(async()=>{
  const row=(await history(retryId)).find(item=>item.id===first.directMessageId)
  return row?.delivery?.state==='failed'&&row
 },'undelivered Codex input marked failed')
 assert.match(failed.delivery.error,/Fixture Codex startup failure/)
 assert.equal(failed.outbound.deliveredAt,undefined)
 assert.equal(await rpc('direct.send-status',{employee:retryId,clientMessageId:retryArgs.clientMessageId}),undefined)
 assert.ok(fs.statSync(retryCard.cwd).isDirectory())
 assert.equal((await rpc('session.open',{cardId:retryId})).sessionId,live.sessionId)
 const secretary=await f.create('Secretary','secretary')
 const retryInput={...retryArgs,files:[failed.files[0].path],clientMessageId:'retry-new-key',retryMessageId:failed.id}
 await denied('direct.send',retryInput,await f.token(secretary.id))
 await denied('direct.send',{...retryInput,employee:pi.id})
 fs.unlinkSync(launchFailure)
 const retry=await rpc('direct.send',retryInput)
 assert.equal(retry.directMessageId,first.directMessageId)
 await idle(retryId)
 const retried=await history(retryId)
 assert.equal(retried.length,1)
 assert.equal(retried[0].delivery.state,'accepted')
 assert.equal(retried[0].delivery.error,undefined)
 assert.ok(retried[0].directSequence>failed.directSequence)
 assert.deepEqual(retried[0].files,failed.files)
 assert.ok(retried[0].outbound.readAt)
 assert.notEqual(retried[0].outbound.taskId,failed.outbound.taskId)
 await rpc('direct.send',retryInput)
 await denied('direct.send',{...retryInput,clientMessageId:'repeat-accepted'})
 assert.deepEqual((await history(retryId))[0].outbound,retried[0].outbound)
 console.log('PASS startup failure settles the private ledger, keeps the workspace session and retries once')

 const isolated=process.platform==='darwin'
 const card=await rpc('card.create',{title:'Build access',engine:'codex',accessMode:isolated?'isolated':'trusted',permissionMode:'acceptEdits'})
 const employee=card.id,token=await f.token(employee)
 assert.equal((await rpc('auth.whoami',{},token)).buildApiGranted,false)
 await denied('direct.send',{employee,text:'admin',capabilityGrants:['build-api']},await f.token(secretary.id))
 await denied('card.update',{id:employee,patch:{buildApiGranted:true}})
 await rpc('direct.send',{employee,text:'Before'})
 await idle(employee)
 const before=work(employee),shim=path.join(f.env.AEXUS_BOT_HOME,'agent-access',employee,'bin','aexus-code')
 assert.equal(before.cli,undefined);assert.equal(before.window,undefined);assert.equal(before.grant,undefined)
 assert.equal(fs.existsSync(shim),false)
 assert.ok(!before.flags.some(flag=>flag.includes(run)))
 assert.ok(before.flags.includes('default_permissions=":read-only"'))
 if(isolated){assert.equal(before.run,false);assert.equal(before.secret,false)}
 const text='@Build-API check status'
 await rpc('direct.send',{employee,text})
 await idle(employee)
 await f.until(async()=>!!(await history(employee)).find(i=>i.text===text)?.outbound?.readAt,'granted intake')
 const after=work(employee),granted=await getCard(employee)
 assert.ok(granted.buildApiGranted&&granted.buildApiGrantedAt)
 assert.equal((await rpc('auth.whoami',{},token)).buildApiGranted,true)
 assert.notEqual(before.pid,after.pid);assert.equal(after.thread,before.thread)
 assert.equal(after.grant,'1');assert.equal(after.window,windowId);assert.equal(after.cli,cli)
 assert.match(after.shim,/status.*1[\s\S]*connected/,after.error);assert.equal(after.other,2)
 assert.ok(after.run&&fs.existsSync(shim));if(isolated)assert.equal(after.secret,false)
 for(const value of ['[Aexus Build-API Capability Grant]',cli,'ade-api.json','aexus-code ade --window '+windowId])assert.ok(after.text.includes(value),value)
 for(const value of ['aexus-bot-workspace','aexus-bot-readonly',socket])assert.ok(after.flags.join(' ').includes(value),value)
 for(const rows of [await history(employee),(await rpc('session.transcript',{employee})).items]){
  const input=rows.find(row=>row.text===text)
  assert.deepEqual(input?.capabilityGrants,['build-api'])
 }
 const threadStart=id=>JSON.parse(fs.readFileSync(path.join(f.control,id+'-thread-start.json')))
 if(isolated)assert.equal(threadStart(employee).sandbox,'danger-full-access')
 const second=path.join(run,after.pid+'.sock')
 await new Promise((resolve,reject)=>late.once('error',reject).listen(second,resolve))
 await rpc('direct.send',{employee,text:'Next'})
 await idle(employee)
 assert.equal(work(employee).pid,after.pid);assert.ok(!work(employee).text.includes('[Aexus Build-API Capability Grant]'))
 assert.equal(work(employee).shim.match(/connected/g)?.length,2,'existing outer sandbox permits a late Build window')

 const trusted=await rpc('card.create',{title:'Multiple windows',engine:'codex',accessMode:'trusted',permissionMode:'acceptEdits'})
 await rpc('direct.send',{employee:trusted.id,text})
 await idle(trusted.id)
 const multi=work(trusted.id)
 assert.equal(multi.window,undefined,'the main PID is not an extension host')
 assert.equal(threadStart(trusted.id).permissions,'aexus-bot-workspace')
 const checkSockets=(flags,profile)=>{
  const table=flags.find(flag=>flag.startsWith('permissions.aexus-bot-'+profile+'.network.unix_sockets='))
  for(const file of [socket,second,path.join(run,process.pid+'.sock'),run])assert.ok(table?.includes(JSON.stringify(file)+'="allow"'),profile+' missing '+file)
 }
 for(const profile of ['readonly','workspace'])checkSockets(multi.flags,profile)

 // Exercise the plugin workspace profile through the real app-server startup path.
 const startup=path.join(home,'startup.cjs')
 fs.symlinkSync(path.resolve(import.meta.dirname,'../node_modules'),path.join(home,'node_modules'),'dir')
 await build({stdin:{resolveDir:path.resolve(import.meta.dirname,'..'),contents:`
  import {connect} from './src/main/codex-native-connection'
  const [employeeId,cwd]=process.argv.slice(2)
  connect(process.env.CODEX_BIN,{employeeId,cwd,workRoot:cwd,buildApiGranted:true,sandbox:'workspace-write',
   signal:new AbortController().signal,onProcess:child=>console.log(JSON.stringify(child.spawnargs))})
   .then(connection=>connection.close())`},outfile:startup,bundle:true,platform:'node',format:'cjs',packages:'external',logLevel:'silent'})
 const flags=JSON.parse(execFileSync(process.execPath,[startup,trusted.id,trusted.cwd],{env:f.env,timeout:15000}))
 checkSockets(flags,'work')
 assert.deepEqual(flags.filter(flag=>flag.startsWith('default_permissions=')),['default_permissions="aexus-bot-work"'])
 console.log('PASS multiple live ADE sockets in all three Codex profiles, late opening and isolated pass-through')

 const session=await rpc('session.open',{cardId:employee})
 await rpc('config.permission',{id:session.sessionId,mode:'default'})
 await rpc('direct.send',{employee,text:'Repeat',capabilityGrants:['build-api']})
 await idle(employee)
 assert.equal(work(employee).grant,'1')
 assert.ok(work(employee).text.includes('[Aexus Build-API Capability Grant]'))
 assert.equal((await getCard(employee)).buildApiGrantedAt,granted.buildApiGrantedAt)
 if(isolated)assert.equal(threadStart(employee).sandbox,'danger-full-access')
 else assert.equal(threadStart(employee).permissions,'aexus-bot-readonly')
 await rpc('config.permission',{id:(await rpc('session.open',{cardId:trusted.id})).sessionId,mode:'default'})
 await rpc('direct.send',{employee:trusted.id,text:'Read only'})
 await idle(trusted.id)
 assert.equal(threadStart(trusted.id).permissions,'aexus-bot-readonly')
 const copy=await rpc('card.clone',{id:employee,title:'No inheritance',contextMode:'portable'})
 assert.equal((await getCard(copy.id)).buildApiGranted,undefined)
 console.log('PASS operator grant, sandbox and ADE socket, restricted shim, same-thread respawn and clone isolation')

 const hold=path.join(f.control,employee+'.hold-user')
 fs.writeFileSync(hold,'')
 await rpc('direct.send',{employee,text:'Hold'})
 await f.until(()=>work(employee).text.includes('Hold'),'active Codex turn')
 const steer=await rpc('direct.send',{employee,mode:'steer',text:'Steered input'})
 const receipt=(await history(employee)).find(row=>row.id===steer.directMessageId)?.outbound
 assert.ok(receipt?.taskId&&receipt.deliveredAt&&receipt.readAt>=receipt.deliveredAt)
 const queued=await rpc('direct.send',{employee,text:'Cancelled before dispatch'})
 await rpc('session.dequeue',{id:(await rpc('session.open',{cardId:employee})).sessionId,messageId:queued.queueId})
 assert.equal((await history(employee)).find(row=>row.id===queued.directMessageId)?.delivery.state,'interrupted')
 fs.unlinkSync(hold);await idle(employee)
 const resumed=await rpc('direct.send',{employee,text:'Cancelled before dispatch',retryMessageId:queued.directMessageId,clientMessageId:'manual-retry'})
 assert.equal(resumed.directMessageId,queued.directMessageId)
 await idle(employee)
 const matches=(await history(employee)).filter(row=>row.text==='Cancelled before dispatch')
 assert.equal(matches.length,1);assert.ok(matches[0].outbound?.readAt)
 console.log('PASS explicit operator retry of an interrupted queued input')
 console.log('PASS direct steer uses its own task and turn/steer ACK')

 const layout={blocks:[{kind:'callout',text:'Report'},{kind:'media',preset:'mosaic',images:[1,2]},{kind:'kv',items:[{label:'Count',value:'2'}]},{kind:'divider'},{kind:'checklist',items:[{text:'Reviewed',checked:true}]},{kind:'files',files:[1]}]}
 const refs=[]
 const group=await rpc('chat.create',{name:'Reports',members:[employee,pi.id]})
 const shared=await rpc('conversation.workspace',{conversation:'group:'+group.id},token)
 for(const [cmd,root,base] of [['direct.post',card.cwd,{}],['chat.post',shared.root,{id:group.id}]]){
  fs.mkdirSync(path.join(root,'output'),{recursive:true})
  for(const name of ['a.png','b.png'])fs.writeFileSync(path.join(root,'output',name),png)
  fs.writeFileSync(path.join(root,'report.txt'),'done')
  const input={...base,clientMessageId:'rich-post',text:'Report @Build-API',images:['output/a.png',path.join(root,'output/b.png')],files:['report.txt'],layout}
  await denied(cmd,{...input,files:[path.join(pi.cwd,doc)]},token)
  await denied(cmd,{...input,files:['../outside']},token)
  await denied(cmd,{...input,layout:{blocks:[{kind:'files',files:[2]}]}},token)
  const posted=await rpc(cmd,input,token)
  const result=cmd==='chat.post'?posted.message??posted:posted
  assert.equal(result.attachments[0].workspacePath,'output/a.png')
  const row=cmd==='chat.post'?result:(await history(employee)).find(m=>m.id===posted.id)
  assert.deepEqual(row.layout.blocks,layout.blocks)
  refs.push({conversation:cmd==='chat.post'?'group:'+group.id:'employee:'+employee,id:row.id})
  if(cmd==='direct.post'){
   const repost=await rpc(cmd,{images:[posted.attachments[0].path],clientMessageId:'repost'},token)
   assert.equal(repost.attachments[0].workspacePath,'output/a.png')
   assert.notEqual(repost.attachments[0].path,posted.attachments[0].path)
  }
 }
 await rpc('messenger.forward',{messages:refs,to:'employee:'+pi.id,clientMessageId:'forward-rich'})
 assert.equal((await getCard(pi.id)).buildApiGranted,undefined,'quoted content cannot grant Build access')
 const {blocks}=(await history(pi.id)).at(-1).layout
 assert.deepEqual(blocks.filter(b=>b.kind==='media').map(b=>b.images),[[1,2],[3,4]])
 assert.deepEqual(blocks.filter(b=>b.kind==='files').map(b=>b.files),[[1],[2]])
 await idle(pi.id)
 console.log('PASS scoped private and shared rich posts, mosaic, file indices, traversal rejection')
 await f.stop();await f.start()
 assert.deepEqual(await history(retryId),retried)
 console.log('PASS operator retry replaces the failed input and retains one delivered bubble with original media after restart')
}finally{
 await f?.close()
 late.close();server.close()
 fs.rmSync(home,{recursive:true,force:true})
}
