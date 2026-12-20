// Real Core authorization, receipt and persistence code. No engine, networking or user state.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import {build} from 'esbuild'

const root=path.resolve(import.meta.dirname,'..')
const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'aexus-route-')))
process.env.AEXUS_BOT_HOME=home
process.env.AEXUS_BOT_PACKAGE_ROOT=root
fs.symlinkSync(path.join(root,'node_modules'),path.join(home,'node_modules'),'dir')
const file=path.join(home,'routing.cjs')
await build({stdin:{contents:`
 export {validateDelegation} from './src/main/authorization'
 export {updateChatDelivery,chatTaskPrompt} from './src/main/chat-groups'
 export {chatMessageIndex,historyFile,indexFile,flushAllPendingChatGroups,setChatEmitter} from './src/main/chat-group-store'
`,resolveDir:root},outfile:file,platform:'node',format:'cjs',packages:'external',bundle:true,logLevel:'silent'})
const core=createRequire(import.meta.url)(file)
const members=Array.from({length:12},(_,i)=>'member_'+i)
const author={kind:'operator'}
const sessions=members.map(id=>({id,title:id,cwd:home,engine:'codex',managementRole:'employee',createdAt:1}))
fs.writeFileSync(path.join(home,'sessions.json'),JSON.stringify({revision:1,sessions}))
fs.mkdirSync(path.dirname(core.indexFile),{recursive:true})
const stats=times=>{
 const sorted=times.toSorted((a,b)=>a-b)
 return {count:times.length,median:sorted[Math.floor(times.length/2)],p95:sorted[Math.ceil(times.length*.95)-1]}
}
try{
 for(const size of [100,2000,20000]){
  const id='cg_00000000-0000-0000-0000-'+String(size).padStart(12,'0')
  const group={id,name:'Research',memberIds:members,revision:1,readSequence:0,lastIncomingSequence:0,createdAt:1,updatedAt:1}
  const saveGroup=g=>fs.writeFileSync(core.indexFile,JSON.stringify({version:1,groups:[g]}))
  saveGroup(group)
  const rows=Array.from({length:size},(_,i)=>({id:'m'+i,sequence:i+1,author,authorName:'You',
   kind:'message',topicId:i%3?'general':'notes',text:'Discussion '+i,createdAt:i+1,mentions:[],
   ...(i%3?{replyTo:'m'+(i-1)}:{}),deliveries:i===size-1?members.map(employeeId=>({employeeId,mode:'awareness',status:'pending'})):[]}))
  fs.writeFileSync(core.historyFile(id),JSON.stringify(rows))
  const context={groupId:id,messageId:rows.at(-1).id}
  const before=core.chatMessageIndex(id),original=before.byId.get(context.messageId)
  const notifications=[],checks=[],receipts=[],routes=[]
  core.setChatEmitter((groupId,_,messageId,kind)=>{
   assert.equal(groupId,id)
   assert.equal(kind,'receipt')
   notifications.push(messageId)
  })
  const delegation=employeeId=>({requestedBy:author,requestId:'sample',groupNotice:{...context,employeeId}})
  const started=performance.now()
  for(const status of ['routing','queued','running','completed']){
   for(const employeeId of members){
    const d=delegation(employeeId),start=performance.now()
    core.validateDelegation(d,employeeId)
    const validated=performance.now()
    core.updateChatDelivery(employeeId,context,{status,...(status==='running'?{deliveredAt:123,readAt:125}:{})})
    const updated=performance.now()
    assert.ok(core.chatTaskPrompt(context,employeeId,d,original.text,true).includes(context.messageId))
    checks.push(validated-start)
    receipts.push(updated-validated)
    routes.push(performance.now()-start)
   }
  }
  const dispatchMs=performance.now()-started
  await core.flushAllPendingChatGroups()
  const persistedMs=performance.now()-started
  const after=core.chatMessageIndex(id),message=after.byId.get(context.messageId)
  assert.ok(original.deliveries.every(d=>d.status==='pending'))
  assert.ok(message.deliveries.every(d=>d.status==='completed'&&d.readAt===125&&d.deliveredAt===123))
  assert.equal(after.byTopic.get(message.topicId).at(-1),message)
  assert.deepEqual(before.replyCounts,after.replyCounts)
  assert.equal(notifications.length,48)
  const disk=JSON.parse(fs.readFileSync(core.historyFile(id),'utf8'))
  assert.deepEqual(disk.at(-1),JSON.parse(JSON.stringify(message)))
  assert.deepEqual(disk.slice(0,-1),rows.slice(0,-1))
  saveGroup({...group,memberIds:members.slice(1)})
  assert.throws(()=>core.validateDelegation(delegation(members[0]),members[0]),/no longer authorized/)
  const digest=createHash('sha256').update(JSON.stringify(disk)).digest('hex')
  console.log(JSON.stringify({size,authorize:stats(checks),receipt:stats(receipts),route:stats(routes),dispatchMs,persistedMs,digest}))
 }
}finally{
 await core.flushAllPendingChatGroups()
 fs.rmSync(home,{recursive:true,force:true})
}
