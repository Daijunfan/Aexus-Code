// Actual authenticated Core and native protocol fixture; only the startup response is delayed.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {fixtureCore} from './fixtures/headless-core.mjs'
import {acquireCodexStartup} from '../src/main/engines/startup.ts'
const out=path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS||'artifacts/codex-startup-shutdown');fs.mkdirSync(out,{recursive:true})
const f=await fixtureCore({AC_NATIVE_WORKER_FIXTURE:'1'}),checks=[],measurements=[],holds=[]
const rpc=async(cmd,args={})=>{const value=await f.request(null,cmd,args);assert.ok(value.ok,cmd+': '+value.error);return value.data},pass=text=>{checks.push(text);console.log('PASS '+text)}
const alive=pid=>{try{process.kill(pid,0);return true}catch(error){if(error.code==='ESRCH')return false;throw error}},read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
try{
 const profile='startup-order-fixture',releaseA=await acquireCodexStartup(undefined,profile),cancelB=new AbortController(),reason=Error('Cancel only the queued startup');let waitB,waitC,releaseOther
 try{
  waitB=acquireCodexStartup(undefined,profile,cancelB.signal);const rejected=assert.rejects(waitB,error=>error===reason);cancelB.abort(reason);let deadline
  try{await Promise.race([rejected,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(Error('Queued startup cancellation must not wait for the held predecessor')),2000)})])}finally{clearTimeout(deadline)}
  let enteredC=false;waitC=acquireCodexStartup(undefined,profile).then(unlock=>{enteredC=true;return unlock});releaseOther=await acquireCodexStartup(undefined,'independent-startup-profile');await new Promise(resolve=>setImmediate(resolve));assert.equal(enteredC,false,'Canceling B cannot let C bypass still-held A');releaseOther();releaseOther=undefined;releaseA();(await waitC)();waitC=undefined;const next=await acquireCodexStartup(undefined,profile);next()
 }finally{releaseA();releaseOther?.();if(waitB)(await waitB.catch(()=>undefined))?.();if(waitC)(await waitC)()}
 pass('Queued B cancellation preserves held A and waiting C, allows another profile and leaves the startup queue reusable')
 const employee=await f.create('Paused startup'),peer=await f.create('Independent peer')
 // Creation is lazy. Establish actual fixture threads before exercising startup cancellation.
 for(const person of [employee,peer]){
  await rpc('session.send',{employee:person.id,text:'Bind startup fixture'})
  await f.until(async()=>!(await f.status(person.id)).busy,'fixture bound')
 }
 const initial=await f.status(employee.id),initialPeerPid=read(path.join(f.control,peer.id+'-process.json')).pid
 let peerPid=initialPeerPid
 const stored=()=>read(path.join(f.env.AEXUS_BOT_HOME,'sessions.json')).sessions.find(card=>card.id===employee.id),initialStored=stored();assert.ok(initialStored.threadId,'The initialized employee must own a real fixture native identity')
 const identity=()=>rpc('session.status',{employee:employee.id}).then(rows=>rows[0]),marker=path.join(f.control,employee.id+'-process.json'),work=path.join(f.control,employee.id+'-work.json')
 const pause=async phase=>{
  const previous=await identity();if(previous.sessionId)await rpc('session.close',{id:previous.sessionId})
  fs.rmSync(marker,{force:true});fs.rmSync(path.join(f.control,employee.id+'-holding.json'),{force:true});fs.rmSync(work,{force:true})
  const hold=path.join(f.control,employee.id+'.hold-'+phase);fs.writeFileSync(hold,'');holds.push(hold)
  await rpc('session.send',{employee:employee.id,text:'Pause '+phase+' before any work turn.'})
  const reached=phase==='initialize'?marker:path.join(f.control,employee.id+'-holding.json');await f.until(()=>fs.existsSync(reached),'held '+phase+' response')
  const record=read(reached),current=await identity();assert.equal(current.busy,true);assert.ok(current.sessionId);assert.equal(fs.existsSync(work),false,'No work turn can run before the held handshake completes')
  return {hold,pid:record.pid,sessionId:current.sessionId}
 }
 for(const phase of ['initialize','config-read']){
  const pending=await pause(phase),started=Date.now();await rpc('session.interrupt',{id:pending.sessionId});await f.until(async()=>!(await identity()).busy,'Stop cancels '+phase);await f.until(()=>!alive(pending.pid),'held native process exits');const elapsedMs=Date.now()-started;assert.ok(elapsedMs<7000,'Stop must cancel startup without waiting for the 30-second protocol timeout');assert.equal(alive(peerPid),true,'Stop must not terminate a peer')
  fs.rmSync(pending.hold);const text='Reconnect successfully after '+phase;await rpc('session.send',{employee:employee.id,text});await f.until(()=>fs.existsSync(work),'reconnected work');await f.until(async()=>!(await identity()).busy,'reconnected native turn');assert.ok(read(work).text.endsWith(text));assert.equal(stored().threadId,initialStored.threadId,'Reconnect retains the initialized native identity');assert.equal(read(work).thread,initialStored.threadId,'The real native protocol resumes that exact identity');assert.equal((await identity()).cwd,initial.cwd);measurements.push({phase,elapsedMs,heldProcessGone:true,nativeIdentityPreserved:true})
  pass('Employee Stop cancels '+phase+', kills only the held native process and reconnects in the same identity')
 }
 const holder=await f.create('Holding startup slot'),holderMarker=path.join(f.control,holder.id+'-process.json'),holderHold=path.join(f.control,holder.id+'.hold-initialize');fs.rmSync(holderMarker,{force:true});fs.writeFileSync(holderHold,'');holds.push(holderHold);await rpc('session.send',{employee:holder.id,text:'Hold this startup slot until explicitly stopped.'});await f.until(()=>fs.existsSync(holderMarker),'first held startup slot');const holderPid=read(holderMarker).pid
 await rpc('session.close',{id:(await identity()).sessionId});fs.rmSync(marker,{force:true});await rpc('session.send',{employee:employee.id,text:'This request is canceled while still queued.'});const queued=await identity(),queueStarted=Date.now();await rpc('session.interrupt',{id:queued.sessionId});await f.until(async()=>!(await identity()).busy,'Stop cancels a queued startup');const queueElapsedMs=Date.now()-queueStarted;assert.ok(queueElapsedMs<7000);assert.equal(fs.existsSync(marker),false,'Canceled queued startup must not create a native process');assert.equal(alive(holderPid),true);assert.equal((await f.status(holder.id)).busy,true)
 const peerWork=path.join(f.control,peer.id+'-work.json'),peerMarker=path.join(f.control,peer.id+'-process.json'),peerThread=read(path.join(f.control,peer.id+'-work.json')).thread;await rpc('session.close',{id:(await f.status(peer.id)).sessionId});fs.rmSync(peerMarker,{force:true});fs.rmSync(peerWork,{force:true});await rpc('session.send',{employee:peer.id,text:'C waits for A despite B cancellation.'});await new Promise(resolve=>setTimeout(resolve,100));assert.equal(fs.existsSync(peerMarker),false,'A later native startup cannot bypass the held profile');assert.equal(alive(holderPid),true);await rpc('session.interrupt',{id:(await f.status(holder.id)).sessionId});fs.rmSync(holderHold);await f.until(()=>fs.existsSync(peerWork),'later startup resumes after A ends');await f.until(async()=>!(await f.status(peer.id)).busy,'later startup completes');assert.equal(read(peerWork).thread,peerThread);await f.until(()=>!alive(holderPid),'held predecessor process exits');peerPid=read(peerMarker).pid;measurements.push({phase:'queued Employee Stop',elapsedMs:queueElapsedMs,predecessorPreserved:true,canceledProcessNeverSpawned:true,laterStartupPreserved:true})
 pass('Employee Stop cancels before spawning while preserving its held predecessor and the later same-profile native startup')
 const cwd=path.join(f.temp,'metadata-worker');fs.mkdirSync(cwd);const worker=await rpc('worker.create',{engine:'codex',cwd,title:'Metadata startup'}),workerHold=path.join(f.control,'metadata-worker.hold-model-list');fs.writeFileSync(workerHold,'');holds.push(workerHold);const starting=f.request(null,'worker.start',{id:worker.id});await f.until(()=>fs.existsSync(path.join(f.control,'metadata-worker-holding.json')),'Worker model-list metadata');const workerPid=read(path.join(f.control,'metadata-worker-holding.json')).pid
 await rpc('worker.stop',{id:worker.id});await starting;await f.until(()=>!alive(workerPid),'metadata Worker process exits');assert.equal((await rpc('worker.snapshot',{id:worker.id})).worker.state,'stopped');fs.rmSync(workerHold);await rpc('worker.start',{id:worker.id});const ready=await rpc('worker.snapshot',{id:worker.id});assert.equal(ready.worker.state,'ready');assert.ok(ready.models.length);assert.equal(ready.items.length,0);assert.equal(ready.receipts.length,0);await rpc('worker.stop',{id:worker.id})
 pass('Native Worker metadata startup cancels and reconnects without starting an inference turn or leaving a stale startup listener')
 const pending=await pause('initialize'),started=Date.now();await f.stop();const elapsedMs=Date.now()-started;assert.ok(elapsedMs<7000,'Graceful Core shutdown must cancel a pending startup, not wait for protocol timeout');assert.equal(alive(pending.pid),false);assert.equal(alive(peerPid),false);fs.rmSync(pending.hold);measurements.push({phase:'Core shutdown during initialize',elapsedMs,heldProcessGone:true})
 await f.start();const restored=await identity();for(const key of ['id','cwd','group','engine','threadId','managementRole','createdBy','workEnvironment','localWorkspaceRoot','nativeOwnership','model','effort','permissionMode','planMode','thinking','remoteAdmin','fastMode'])assert.deepEqual(stored()[key],initialStored[key],key+' survives shutdown');assert.equal(restored.initialization.status,'ready');assert.equal(restored.busy,false);assert.equal(fs.existsSync(work),false,'Restart must not replay the interrupted request');assert.deepEqual(await rpc('terminal.list'),[])
 const text='A normal turn after a clean Core restart';await rpc('session.send',{employee:employee.id,text});await f.until(()=>fs.existsSync(work),'post-restart normal work');await f.until(async()=>!(await identity()).busy,'post-restart native turn');assert.ok(read(work).text.endsWith(text));assert.equal(stored().threadId,initialStored.threadId);assert.equal(read(work).thread,initialStored.threadId)
 pass('Core shutdown exits gracefully while startup is held; restart preserves IDs/workspace/config and never replays interrupted work')
 fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({passed:true,node:process.version,checks,measurements,temporaryData:true,protocolFixturesOnly:true,paidModelCalls:0,productionDataUsed:false},null,2)+'\n')
}finally{for(const file of holds)fs.rmSync(file,{force:true});await f.close()}
