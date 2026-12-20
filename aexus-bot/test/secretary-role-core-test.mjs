import {desktopExecutable} from './fixtures/desktop-app.mjs'
// Real temporary Core, deterministic native initialization and actual plugin APIs; no real user/model state.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {build} from 'esbuild'
import {fixtureCore} from './fixtures/headless-core.mjs'

const root=path.resolve(import.meta.dirname,'..'),temp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-secretary-role-')),out=path.join(root,'artifacts/secretary-role'),plugin=path.join(temp,'probe-plugin')
const application=process.env.AEXUS_BOT_TEST_APP,mode=application?(path.resolve(application).startsWith('/Applications/')?'installed':'candidate'):'source',lifecycle=path.join(temp,'bundle-lifecycle.jsonl')
fs.symlinkSync(path.join(root,'node_modules'),path.join(temp,'node_modules'),'dir');fs.mkdirSync(plugin)
const pluginId='secretary-probe',commands=[['identity','Read the actual host caller'],['create-chat','Create a chat through the existing host API'],['human-token','Attempt a protected human-only API']]
fs.writeFileSync(path.join(plugin,'aexus-bot.plugin.json'),JSON.stringify({schemaVersion:1,id:pluginId,name:'Secretary boundary probe',version:'1.0.0',scope:'application',runtime:'runtime.cjs',renderer:'index.html',cli:'cli.cjs',documentation:'API.md',schema:'schema.json'}))
fs.writeFileSync(path.join(plugin,'schema.json'),JSON.stringify({schemaVersion:1,pluginId,version:'1.0.0',commands:commands.map(([method,description])=>({method,description,agentAccess:'operator'}))}))
fs.writeFileSync(path.join(plugin,'API.md'),'---\nschema: aexus-bot.cli/v1\nplugin: '+pluginId+'\n---\n'+['Purpose','Workspace','Quick start','Commands','Files','Errors','Compatibility'].map(heading=>'## '+heading+'\n\nIsolated permission fixture.\n').join('\n'))
fs.writeFileSync(path.join(plugin,'index.html'),'<html><body>Isolated permission fixture</body></html>');fs.writeFileSync(path.join(plugin,'cli.cjs'),'process.exit(0)')
fs.writeFileSync(path.join(plugin,'runtime.cjs'),`exports.createPlugin=({requestHost})=>({request:async request=>{try{const cmd=request.method==='identity'?'auth.whoami':request.method==='create-chat'?'chat.create':'auth.agent-token';return {jsonrpc:'2.0',id:request.id,result:await requestHost({cmd,args:request.params||{}})}}catch(error){return {jsonrpc:'2.0',id:request.id,error:{code:-32000,message:error.message}}}}});`)
let f;const checks=[],report={passed:false,mode,checks,providerCalls:0,scope:application?'Actual supplied ASAR Core with isolated native fixtures and real plugin APIs':'Source-built temporary Core with isolated native fixtures and real plugin APIs'}
try{
 const entry=path.join(temp,'daemon.cjs'),overrides={AEXUS_BOT_PLUGIN_DIRS:plugin}
 if(application){
  const bundleRoot=application.endsWith('.app')?application:application.slice(0,application.indexOf('.app/')+4),executable=desktopExecutable(application)
  assert.ok(bundleRoot.endsWith('.app'),'AEXUS_BOT_TEST_APP must name a macOS app bundle or its executable');report.application=application;report.asarSha256=createHash('sha256').update(fs.readFileSync(path.join(bundleRoot,'Contents/Resources/app.asar'))).digest('hex');overrides.AEXUS_BOT_HIDDEN='1';overrides.AEXUS_BOT_BUILTIN_PLUGINS=path.join(bundleRoot,'Contents/Resources/plugins')
  fs.writeFileSync(entry,`const fs=require('node:fs'),{_electron:electron}=require('@playwright/test');
const env={...process.env};for(const key of ['ELECTRON_RUN_AS_NODE','AEXUS_BOT_WEB_URL','AEXUS_BOT_WEB','AEXUS_BOT_HEADLESS'])delete env[key];let closing=false;const record=value=>fs.appendFileSync(${JSON.stringify(lifecycle)},JSON.stringify(value)+'\\n');
const started=electron.launch({executablePath:${JSON.stringify(executable)},args:[],env}).then(async app=>{const hidden=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(window=>!window.isVisible()));record({event:'open',pid:app.process().pid,hidden});if(!hidden){await app.close();throw Error('Fixture bundle unexpectedly showed a window')}app.process().once('exit',()=>{if(!closing)process.exit(1)});return app});
const stop=()=>{if(closing)return;closing=true;void started.then(async app=>{const pid=app.process().pid;await app.close();record({event:'closed',pid});process.exit(0)},error=>{console.error(error.message);process.exit(1)})};process.on('message',message=>{if(message?.type==='aexus-bot:shutdown')stop()});process.once('SIGTERM',stop);process.once('SIGINT',stop);process.once('disconnect',stop);void started.catch(error=>{console.error(error.message);process.exit(1)});`)
 }else await build({entryPoints:[path.join(root,'src/main/daemon.ts')],outfile:entry,bundle:true,platform:'node',format:'cjs',target:'node22',packages:'external',define:{__AGENTS_PROJECT_ROOT__:JSON.stringify(root)},logLevel:'silent'})
 f=await fixtureCore(overrides,entry)
 const rpc=async(cmd,args={},auth=null)=>{const response=await f.request(auth,cmd,args);assert.ok(response.ok,response.error);return response.data},deny=async(auth,cmd,args={})=>{const response=await f.request(auth,cmd,args);assert.equal(response.ok,false,cmd+' must remain forbidden');return response.error}
 const secretary=await f.create('Application helper','secretary'),worker=await f.create('Worker'),manager=await f.create('Manager','manager'),governor=await f.create('Governor','governor'),named=await f.create('Secretary','governor'),other=await f.create('Other worker')
 const token=await f.token(secretary.id),workerToken=await f.token(worker.id),managerToken=await f.token(manager.id),governorToken=await f.token(governor.id),namedToken=await f.token(named.id)
 const roles=await rpc('management.roles'),policy=roles.find(role=>role.value==='secretary'),who=await rpc('auth.whoami',{},token),read=JSON.parse(fs.readFileSync(path.join(f.control,secretary.id+'-read.json'),'utf8'))
 assert.deepEqual(roles.map(role=>role.value),['employee','manager','governor','secretary']);assert.equal(policy.appAdministrator,true);assert.equal(policy.requiresLocal,true);assert.equal(policy.userManaged,true)
 assert.equal(who.principal.kind,'agent');assert.equal(who.principal.employeeId,secretary.id);assert.equal(who.managementRole,'secretary');assert.equal(who.appAdministrator,true);assert.equal(who.roleDescription,policy.description);assert.match(who.roleDescription,/软件|插件/);assert.match(who.roleDescription,/其他员工|委派/)
 assert.deepEqual(read.operations,['identity','index']);assert.deepEqual(read.identity,who);assert.equal((await rpc('session.transcript',{employee:secretary.id})).items.length,0)
 const trace=(card,stage)=>JSON.parse(fs.readFileSync(path.join(f.control,card.id+'-'+stage+'.json'),'utf8'))
 for(const card of [worker,manager,governor]){assert.equal(trace(secretary,'thread-start').developerInstructions,trace(card,'thread-start').developerInstructions,'all four roles retain one byte-identical router');assert.equal(trace(secretary,'initializing').text,trace(card,'initializing').text,'role identity must not expand the common initialization prompt')}
 assert.equal((await rpc('auth.whoami',{},namedToken)).managementRole,'governor');assert.equal((await rpc('auth.whoami',{},namedToken)).appAdministrator,false)
 const identity=async()=> (await rpc('session.list')).sessions.map(card=>({id:card.id,role:card.managementRole,title:card.title,cwd:card.cwd,engine:card.engine,threadId:card.threadId})).sort((a,b)=>a.id.localeCompare(b.id))
 const initial=await identity()
 const originalProfession=(await rpc('card.profile',{id:worker.id})).employee.role
 const updateSchema=(await rpc('api.describe',{command:'card.update'})).inputSchema
 assert.deepEqual(updateSchema.required,['id','patch']);assert.ok(updateSchema.properties.patch.properties.profession)
 await rpc('card.update',{id:worker.id,patch:{profession:'Isolated reviewer: detail and visual layout only.'}},token)
 assert.equal((await rpc('card.profile',{id:worker.id},token)).employee.role,'Isolated reviewer: detail and visual layout only.')
 for(const args of [{id:worker.id,profession:'Must not silently succeed'},{id:worker.id,role:'Must not silently succeed'},{id:worker.id,patch:{}},{id:worker.id,patch:{misspelledProfession:'Must not silently succeed'}}])await deny(token,'card.update',args)
 assert.equal((await rpc('card.profile',{id:worker.id},token)).employee.role,'Isolated reviewer: detail and visual layout only.')
 await f.call(token,'card','update',worker.id,'--profession','CLI profile update')
 assert.equal((await rpc('card.profile',{id:worker.id},token)).employee.role,'CLI profile update')
 await rpc('card.update',{id:worker.id,patch:{role:originalProfession??''}},token);assert.deepEqual(await identity(),initial)
 checks.push('Documented JSON profile patch and CLI profession updates persist and read back; misplaced fields and ineffective patches fail without changing profile or native bindings')
 for(const [auth,actor] of [[workerToken,worker],[managerToken,manager],[governorToken,governor]]){
  await deny(auth,'card.create',{title:'Not a secretary',group:'A',engine:'codex',managementRole:'secretary'})
  await deny(auth,'session.new',{title:'Not a secretary session',group:'A',engine:'codex',managementRole:'secretary'})
  await deny(auth,'card.management-role',{id:actor.id,role:'secretary'})
  await deny(auth,'card.update',{id:actor.id,patch:{managementRole:'secretary'}})
  await deny(auth,'card.clone',{id:actor.id,title:'No cloned promotion',managementRole:'secretary'})
  await deny(auth,'card.remove',{ids:[secretary.id]});await deny(auth,'session.send',{employee:secretary.id,text:'No upward delegation'})
  const ownGroup=await rpc('chat.create',{name:'Self-owned '+actor.id,members:[actor.id]},auth);assert.equal(ownGroup.ownerId,actor.id);await rpc('chat.delete',{id:ownGroup.id},auth);await deny(auth,'channel.create',{name:'Forbidden channel'})
 }
 for(const [cmd,args] of [['card.create',{title:'Peer secretary',engine:'codex',managementRole:'secretary'}],['card.management-role',{id:secretary.id,role:'employee'}],['card.remove',{ids:[secretary.id]}]])await deny(token,cmd,args)
 await deny(governorToken,'card.create',{title:'Peer Governor',engine:'codex',managementRole:'governor'});await deny(governorToken,'card.management-role',{id:named.id,role:'employee'});await deny(governorToken,'card.remove',{ids:[named.id]});await deny(managerToken,'card.remove',{ids:[governor.id]})
 assert.deepEqual(await identity(),initial)
 checks.push('Real Secretary identity/initialization declares software administration; names confer no role; lower roles and Secretary itself cannot grant or remove the protected Secretary role, and prior Governor/Manager boundaries remain')

 const child=await rpc('card.create',{title:'Managed Governor',engine:'codex',model:'gpt-6-luna',managementRole:'governor'},token);await f.ready(child.id);assert.deepEqual(child.createdBy,{kind:'agent',employeeId:secretary.id})
 await rpc('card.management-role',{id:child.id,role:'manager'},token);assert.equal((await rpc('session.list')).sessions.find(card=>card.id===child.id).managementRole,'manager')
 await rpc('card.management-role',{id:child.id,role:'governor'},token);await rpc('card.remove',{ids:[child.id]},token);assert.ok(fs.existsSync(child.cwd))
 assert.equal((await rpc('management.topology',{},token)).nodes.length,initial.length)
 await rpc('session.send',{employee:secretary.id,text:'A bounded application administration request.'});await f.until(async()=>!(await f.status(secretary.id)).busy,'Secretary administration turn')
 const nativeWork=()=>JSON.parse(fs.readFileSync(path.join(f.control,secretary.id+'-work.json'),'utf8')).text,roleHeader=()=>{const value=nativeWork().split('[Aexus context update]\n')[1];if(!value)return;const {employeeId,managementRole}=JSON.parse(value.split('\n')[0]);return {employeeId,managementRole}}
 assert.equal((await f.status(secretary.id)).currentTask.viewId,undefined);assert.ok(!nativeWork().includes('[Aexus target view]'));assert.equal(roleHeader(),undefined);assert.ok(!nativeWork().includes('delivery contract'))
 const scheduled=await rpc('schedule.create',{spec:{name:'Application housekeeping',action:{type:'agent',employeeId:secretary.id,prompt:'Inspect application configuration only.'},afterSeconds:3600,enabled:false}},token);assert.equal(scheduled.action.viewId,undefined);await rpc('schedule.delete',{id:scheduled.id},token)
 checks.push('Secretary genuinely appoints, demotes and removes Governors; company filters do not constrain authority and no Governor task-view field is imposed')

 await rpc('settings.set',{pageZoom:1.1},token);assert.equal((await rpc('settings.get',{},token)).pageZoom,1.1)
 await deny(governorToken,'settings.set',{pageZoom:1});await deny(governorToken,'view.select',{id:'chats'});assert.equal((await rpc('settings.get')).pageZoom,1.1,'Governor cannot alter application settings')
 await rpc('settings.set',{pageZoom:1},token);assert.equal((await rpc('settings.get')).pageZoom,1)
 assert.equal((await rpc('chat.create',{name:'Administer without joining',members:[worker.id]},token)).ownerId,worker.id)
 const group=await rpc('chat.create',{name:'Secretary managed group',members:[worker.id,other.id],ownerId:worker.id})
 await rpc('chat.update',{id:group.id,name:'Global Secretary administration'},token);assert.deepEqual((await rpc('chat.post',{id:group.id,text:'Explicit nonmember publication'},token)).author,{kind:'agent',employeeId:secretary.id})
 await rpc('chat.update',{id:group.id,members:[secretary.id,worker.id,other.id]});const groupPolicy=await rpc('conversation.policy',{conversation:'group:'+group.id});await rpc('conversation.role',{conversation:'group:'+group.id,employee:secretary.id,role:'admin',expectedRevision:groupPolicy.revision})
 await rpc('chat.update',{id:group.id,name:'Managed members'},token);await rpc('chat.mute',{id:group.id,member:other.id,muted:true},token)
 assert.deepEqual((await rpc('chat.get',{id:group.id},token)).memberIds,[secretary.id,worker.id,other.id]);assert.equal((await rpc('chat.get',{id:group.id},token)).mutes[other.id],null)
 const note=await rpc('chat.post',{id:group.id,text:'Operator context only.',kind:'message',clientMessageId:'operator-context'})
 await deny(token,'chat.post',{id:group.id,replyTo:note.id,text:null})
 await rpc('chat.update',{id:group.id,members:[secretary.id,worker.id,other.id]},token)
 const publicReply=await rpc('chat.post',{id:group.id,replyTo:note.id,text:'Explicit member reply.',clientMessageId:'secretary-reply'},token);assert.deepEqual(publicReply.author,{kind:'agent',employeeId:secretary.id})
 const channel=await rpc('channel.create',{name:'Managed news',engine:{kind:'external',location:'local',name:'Fixture publisher'}},token),destination=await rpc('channel.create',{name:'Moved author',engine:{kind:'external',location:'local',name:'Fixture publisher'}},token)
 const x=await rpc('channel.source-add',{plugin:'x',locator:'https://x.com/SecretaryTest',channelId:channel.id},token),youtube=await rpc('channel.source-add',{plugin:'youtube',locator:'@SecretaryFixture',channelId:channel.id},token)
 await rpc('channel.source-remove',{id:x.id},token);assert.equal((await rpc('channel.sources',{includeDisabled:true},token)).find(source=>source.id===x.id).enabled,false)
 await rpc('channel.source-update',{id:x.id,patch:{enabled:true,channelId:destination.id}},token);assert.equal((await rpc('channel.sources',{includeDisabled:true},token)).find(source=>source.id===x.id).channelId,destination.id);assert.equal((await rpc('channel.sources',{},token)).find(source=>source.id===youtube.id).plugin,'youtube')
 let grant=await rpc('channel.access',{id:channel.id},token);await rpc('channel.access',{id:channel.id,employeeIds:[worker.id],expectedRevision:grant.revision},token)
 const news=await rpc('channel.publish',{sourceId:youtube.id,externalId:'secretary-news',publishedAt:Date.now()-1000,title:'Synthetic news',body:'Full native-context news'},token)
 assert.equal((await rpc('channel.fetch-text',{id:channel.id,limit:1},workerToken)).messages[0].id,news.id)
 grant=await rpc('channel.access',{id:channel.id},token);await rpc('channel.access',{id:channel.id,employeeIds:[],expectedRevision:grant.revision},token);await deny(workerToken,'channel.fetch-text',{id:channel.id});assert.equal((await rpc('channel.context',{id:channel.id},token)).channel.id,channel.id)
 for(const auth of [token,null])await deny(auth,'channel.message-send',{id:channel.id,text:'News is a pure feed'})
 await rpc('messenger.conversation',{conversations:['employee:'+worker.id],patch:{archived:true}},token);assert.equal((await rpc('messenger.state',{},token)).conversations['employee:'+worker.id].archived,true)
 checks.push('Secretary manages groups and channels without joining; reading grants are explicit for other employees; pure news feeds reject discussion writes and actual Agent authorship is retained')

 const pluginCall=(id,method,params={},auth=token)=>rpc('plugin.call',{id,method,params},auth),notebookCall=(method,params={},auth=token)=>rpc('notebook.call',{method,params},auth)
 const page=await notebookCall('page.create',{title:'Global Secretary note',color:'white'});await notebookCall('page.write-markdown',{pageId:page.id,markdown:'# Verified administration\n\nWritten through the real notebook API.'});assert.match((await notebookCall('page.read-markdown',{pageId:page.id})).markdown,/Written through the real notebook API/)
 assert.ok(await rpc('reader.call',{method:'system.info'},token));assert.ok(Array.isArray(await rpc('host.list',{},token)));const ov=await rpc('library.overview',{},token);assert.equal(ov.domains.length,7);assert.ok(ov.reader.root)
 const direct=await pluginCall(pluginId,'identity');assert.deepEqual(direct.principal,{kind:'agent',employeeId:secretary.id})
 const through=await pluginCall(pluginId,'create-chat',{name:'Plugin administered chat',members:[secretary.id,worker.id]});assert.ok((await rpc('chat.list',{},token)).some(value=>value.id===through.id));await deny(token,'plugin.call',{id:pluginId,method:'human-token',params:{id:secretary.id}})
 const pluginView=await rpc('plugin.view',{id:pluginId},token),viewRpc=async(method,params={})=>{const response=await fetch(new URL('./rpc',pluginView.url),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:method,method,params})});return response.json()}
 assert.deepEqual((await viewRpc('identity')).result.principal,{kind:'agent',employeeId:secretary.id});assert.ok((await viewRpc('human-token',{id:secretary.id})).error)
 await deny(token,'auth.agent-token',{id:worker.id});await rpc('chat.acknowledge',{id:group.id,messageId:note.id},token)
 checks.push('All real plugins are usable in authorized global scopes; direct and view-HTTP plugin host calls retain Secretary principal and cannot mint another Agent identity; explicit delegated reading workflows are available')

 await rpc('card.management-role',{id:secretary.id,role:'governor'})
 assert.equal((await rpc('auth.whoami',{},token)).appAdministrator,false);await rpc('chat.update',{id:through.id,name:'Owned group after Company downgrade'},token);assert.deepEqual(await rpc('channel.sources',{},token),[]);await deny(token,'channel.sources',{channelId:destination.id});await deny(token,'channel.source-update',{id:x.id,patch:{enabled:false}})
 assert.ok((await viewRpc('identity')).error,'a view without content grants must lose the automatic Secretary exception');assert.ok((await viewRpc('create-chat',{name:'No stale Secretary grant',members:[worker.id]})).error);await deny(token,'notebook.call',{method:'page.get',params:{pageId:page.id}})
 await rpc('session.send',{employee:secretary.id,text:'Check the current explicit role after a user-approved downgrade.'});await f.until(async()=>!(await f.status(secretary.id)).busy,'downgraded native turn');assert.deepEqual(roleHeader(),{employeeId:secretary.id,managementRole:'governor'})
 await rpc('card.management-role',{id:secretary.id,role:'secretary'});assert.equal((await rpc('auth.whoami',{},token)).appAdministrator,true)
 await rpc('session.send',{employee:secretary.id,text:'Check the restored application administrator identity.'});await f.until(async()=>!(await f.status(secretary.id)).busy,'restored Secretary native turn');assert.deepEqual(roleHeader(),{employeeId:secretary.id,managementRole:'secretary'})
 await rpc('auth.revoke',{id:secretary.id});assert.ok((await viewRpc('identity')).error);await rpc('plugin.close',{id:pluginView.id})
 const renewed=await f.token(secretary.id);assert.equal((await rpc('auth.whoami',{},renewed)).managementRole,'secretary')
 await f.until(async()=>(await rpc('session.status')).every(card=>!card.busy),'all temporary native work idle')
 const retained=await identity();await f.stop();await f.start();assert.deepEqual(await identity(),retained);assert.equal((await rpc('auth.whoami',{},namedToken)).managementRole,'governor');assert.equal((await rpc('auth.whoami',{},namedToken)).appAdministrator,false);assert.equal((await rpc('auth.whoami',{},renewed)).appAdministrator,true)
 assert.equal((await rpc('session.list',{live:true})).length,0);assert.deepEqual(await rpc('terminal.list'),[])
 checks.push('Downgrade/revocation immediately affect existing plugin views without removing lawful Governor plugin access; restart preserves explicit roles and never promotes a Governor named Secretary')
 report.passed=true;report.secretaryId=secretary.id;console.log('PASS '+checks.join('; '))
}catch(error){report.error=error.message;throw error}
finally{await f?.close();if(application&&fs.existsSync(lifecycle)){report.bundleLifecycle=fs.readFileSync(lifecycle,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);const opened=report.bundleLifecycle.filter(value=>value.event==='open');report.allTestAppsClosed=opened.length===2&&opened.every(value=>value.hidden&&report.bundleLifecycle.some(closed=>closed.event==='closed'&&closed.pid===value.pid));if(!report.allTestAppsClosed)report.passed=false}fs.mkdirSync(out,{recursive:true});fs.writeFileSync(path.join(out,mode==='source'?'core-verification.json':mode+'-core-verification.json'),JSON.stringify(report,null,2));fs.rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:100});if(application)assert.ok(report.allTestAppsClosed,'Both hidden test application processes must exit')}
