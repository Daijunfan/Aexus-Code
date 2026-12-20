// Exhaust small state spaces and compare larger generated ledgers to a plain array model.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
import {spawnSync} from 'node:child_process'
import {build} from 'esbuild'
import {directEntry,writeDirectLedger} from './fixtures/direct-ledger.mjs'

const root=path.resolve(import.meta.dirname,'..')
const home=fs.mkdtempSync(path.join(os.tmpdir(),'aexus-properties-'))
process.env.AEXUS_BOT_HOME=home
fs.symlinkSync(path.join(root,'node_modules'),path.join(home,'node_modules'),'dir')
const bundle=path.join(home,'model.cjs')
await build({stdin:{contents:`
 export * from './src/main/message-index'
 export {visibleEmployees,canReadEmployee} from './src/main/employee-authority'
 export {directSummary} from './src/main/direct-messages'
 export {retryableChatDelivery,groupHasUnread} from './src/shared/chat-groups'
 export {scheduleEventPrompt,SCHEDULE_EVENT_REFERENCE_LABEL} from './src/shared/scheduler'
 export {AVATARS,currentAvatar} from './src/shared/office'
 export {avatarDescription} from './src/shared/avatars'
`,resolveDir:root},outfile:bundle,bundle:true,platform:'node',packages:'external',logLevel:'silent'})
const api=createRequire(import.meta.url)(bundle)
try {
  // 033590f. Interrupted work is retryable even with an old receipt. Failed work must be unstarted.
  for(const status of ['pending','routing','queued','running','completed','failed','interrupted']){
    for(let mask=0;mask<8;mask++){
      const d={status,taskId:mask&1?'old':undefined,readAt:mask&2?1:undefined,deliveredAt:mask&4?1:undefined}
      assert.equal(api.retryableChatDelivery(d),status==='interrupted'||status==='failed'&&mask===0)
    }
  }
  // c7ae87a. A read watermark cannot create unread messages. Compact prompts preserve arrival order.
  for(let i=0;i<256;i++){
    const group={readSequence:i&3,topicRead:{x:(i>>2)&3},topicIncoming:{x:(i>>4)&3,y:i>>6}}
    const {x,y}=group.topicIncoming
    assert.equal(api.groupHasUnread(group),y>group.readSequence||x>group.readSequence&&x>group.topicRead.x)
    const events=Array.from({length:8},(_,j)=>({type:'message.received',conversation:'employee:'+((i>>j)&1),id:String(j),sequence:j,messageId:j%2?'other':String(j)}))
    const prompt=api.scheduleEventPrompt(events)
    const packed=JSON.parse(prompt.slice(api.SCHEDULE_EVENT_REFERENCE_LABEL.length,prompt.lastIndexOf('].')+1))
    assert.deepEqual(packed.flatMap(({events,...scope})=>events.map(e=>({...scope,...e,messageId:e.messageId??e.id}))),events)
  }
  for(const id of api.AVATARS)assert.equal(api.avatarDescription(id).id,api.currentAvatar(id))

  // All roles, every deletion mask and repeated equal-revision file replacements.
  const roles=['employee','manager','governor','secretary']
  const store=path.join(home,'sessions.json')
  for(let mask=0;mask<16;mask++){
    const sessions=roles.map((managementRole,i)=>({managementRole,id:'p'+i,title:'P'+i,deleting:Boolean(mask&(1<<i)),engine:'codex',cwd:home,createdAt:1}))
    fs.writeFileSync(store+'.tmp',JSON.stringify({revision:1,sessions}))
    fs.renameSync(store+'.tmp',store)
    for(const principal of [{kind:'operator'},...sessions.map(c=>({kind:'agent',employeeId:c.id}))]){
      const allowed={employee:[],manager:['employee'],governor:roles.slice(0,3),secretary:roles}
      const caller=sessions.find(c=>c.id===principal.employeeId)
      const expected=sessions.filter(c=>!c.deleting&&(!caller||c===caller||!caller.deleting&&allowed[caller.managementRole].includes(c.managementRole)))
      for(const c of sessions)if(!c.deleting)assert.equal(api.canReadEmployee(principal,c.id),expected.includes(c))
      assert.deepEqual(api.visibleEmployees(principal).map(c=>c.id),expected.map(c=>c.id))
    }
  }
  for(let i=1;i<=100;i++){
    const entry=directEntry({id:'msg',sequence:1,createdAt:i,author:{kind:'agent',employeeId:'p0'},text:'rev'+i})
    const file=writeDirectLedger(home,'p0',{version:1,revision:1,readSequence:i%2,entries:[entry]})
    assert.equal(api.directSummary('p0').text,entry.text)
    assert.equal(api.directSummary('p0').unread,i%2===0)
    if(i%3===0){fs.unlinkSync(file);assert.equal(api.directSummary('p0').hasMessages,false)}
  }
  // Verify CLI serialization only. No OS launch or real files are requested.
  for(const verb of ['file-thumbnail','open-local']){
    for(const from of [{employee:'e',path:'资料 a.pdf'},{group:'g',path:'deck.pptx'}]){
      const file=path.join(home,'from.json'),json=JSON.stringify(from)
      for(const value of [json,'@'+file]){
        const res=spawnSync(process.execPath,[path.join(root,'bin/agents'),'transfer',verb,'--from',value,'--json'],{encoding:'utf8',input:JSON.stringify({[file]:json}),env:{...process.env,AEXUS_BOT_PARSE_ONLY:'1'}})
        assert.deepEqual(JSON.parse(res.stdout),{cmd:'transfer.'+verb,args:{from}})
      }
    }
  }
  console.log('PASS delivery state, read markers, event ordering, legacy avatars, role visibility, external edits and CLI payloads')

  // Reuse IDs across tables, tie timestamps, vary hidden rows, author, query, page and scope.
  const sources=['employee:e','group:g','channel:c'].map((conversation,k)=>{
    const rows=Array.from({length:13},(_,i)=>({conversation,id:'m'+i,createdAt:Math.floor(i/3),
      role:i%2?'user':'assistant',author:'Fixture',authorIdentity:i%2?{kind:'operator'}:{kind:'agent',employeeId:'e'},
      text:(k===2?'volatile-channel-text ':'')+(i%2?'甲乙':'Check'),images:['a','b'].slice(0,i%3)}))
    return {id:conversation,version:'1',read:()=>rows}
  })
  const order=(a,b)=>b.createdAt-a.createdAt||a.conversation.localeCompare(b.conversation)||a.id.localeCompare(b.id)
  for(let mask=1;mask<8;mask++){
    const scope=sources.filter((_,i)=>mask&(1<<i)),all=scope.flatMap(s=>s.read())
    for(const query of ['','甲','check'])for(const author of ['all','you','employee']){
      const preferences=Object.fromEntries(all.filter((_,i)=>i%5===0).map(m=>[m.conversation+'/'+m.id,{hidden:true}]))
      api.syncMessageIndex(scope,preferences)
      const expected=all.filter(m=>!preferences[m.conversation+'/'+m.id]&&m.text.toLowerCase().includes(query)
        &&(author==='all'||(author==='you')===(m.authorIdentity.kind==='operator'))).sort(order)
      const page=api.searchMessageIndex({author,query,filter:'all',limit:5,offset:2})
      assert.equal(page.total,expected.length)
      assert.deepEqual(page.rows,expected.slice(2,7))
      const images=expected.flatMap(message=>message.images.map(path=>({message,path})))
      const opts={order:'newest',direction:'first',query,author,limit:4}
      let result=api.galleryMessageIndex(opts)
      assert.equal(result.total,images.length,'gallery scope '+mask+' '+query+' '+author)
      const seen=[]
      while(result.images.length){
        assert.equal(result.offset,seen.length)
        seen.push(...result.images)
        assert.ok(seen.length<=images.length)
        const {message,path}=result.images.at(-1)
        result=api.galleryMessageIndex({...opts,direction:'after',through:result.through,anchor:{conversation:message.conversation,messageId:message.id,path}})
      }
      assert.deepEqual(seen,images)
    }
  }
  const prior=api.indexVersions(sources.map(s=>s.id))
  assert.throws(()=>api.syncMessageIndex([
    {...sources[0],version:'2',read:()=>[]},
    {...sources[1],version:'2',read:()=>{throw Error('later source failed')}},
  ],{}),/later source failed/)
  assert.deepEqual(api.indexVersions(sources.map(s=>s.id)),prior,'the whole batch must roll back')
  api.closeMessageIndex()
  assert.ok(!fs.readFileSync(api.messageIndexPath()).includes('volatile-channel-text'))
  console.log('PASS 63 generated mixed-scope search and gallery cases, pagination, no persistent channel text')
} finally {
  api.closeMessageIndex()
  fs.rmSync(home,{recursive:true,force:true})
}
