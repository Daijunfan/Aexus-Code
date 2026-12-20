// Run after npm run build. Each scale gets a disposable Core, native profiles and workspaces.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {fixtureCore} from './fixtures/headless-core.mjs'
import {directEntry,directImage,writeDirectLedger} from './fixtures/direct-ledger.mjs'

for (const people of [6,240,1000]) {
  const f=await fixtureCore()
  try {
    await f.stop()
    const home=f.env.AEXUS_BOT_HOME
    const sessions=Array.from({length:people},(_,i)=>({
      id:'p_'+i,title:'Person '+i,kind:'worker',workspaceMode:'local',engine:'codex',
      cwd:path.join(f.temp,'work',String(i)),managementRole:'employee',createdAt:1700000000000+i,
    }))
    fs.writeFileSync(path.join(home,'sessions.json'),JSON.stringify({revision:1,sessions,access:{version:2,revision:1,globalManagerIds:[],relations:[]}}))
    const perPerson=6000/people
    for(const {id} of sessions){
      const entries=Array.from({length:perPerson},(_,i)=>directEntry({
        id:id+'_m'+i,sequence:i+1,createdAt:1700000000000+i,author:{kind:'agent',employeeId:id},
        text:(i===0?'needle':'routine')+' 消息 '+i,attachments:i===0?[directImage(id+'_m'+i)]:[],
      }))
      writeDirectLedger(home,id,entries)
    }
    await f.start()
    for(const [cmd,args] of [
      ['status',{}],['avatar.list',{query:'saber'}],['session.status',{}],['session.inbox',{}],
      ['messenger.search',{query:'needle',limit:50}],['messenger.gallery',{direction:'first'}],
      ['library.search',{domains:['conversations'],query:'needle',limit:50}],
    ]){
      const ms=[]
      let digest
      for(let i=0;i<=21;i++){
        const start=performance.now(),res=await f.request(null,cmd,args)
        ms.push(performance.now()-start)
        assert.ok(res.ok,cmd+': '+res.error)
        const data=res.data
        if(cmd.startsWith('session.'))assert.equal(data.length,people)
        if(cmd==='messenger.search'){
          assert.equal(data.total,people)
          assert.equal(data.messages.length,Math.min(50,people))
          assert.ok(data.messages.every(row=>row.text==='needle 消息 0'))
        }
        if(cmd==='messenger.gallery'){
          assert.equal(data.total,people)
          assert.equal(data.images.length,Math.min(40,people))
          assert.ok(data.images.every(row=>row.name==='photo.png'&&row.messageId===row.employee+'_m0'))
        }
        if(cmd==='library.search'){
          assert.equal(data.countsByDomain.conversations,people)
          assert.equal(data.items.length,Math.min(50,people))
          assert.ok(data.items.every(row=>row.title==='needle 消息 0'))
        }
        if(cmd==='avatar.list')assert.ok(data.length)
        if(cmd==='status')assert.equal(data.stored,people)
        const normalized=JSON.stringify(data).replaceAll(JSON.stringify(f.temp).slice(1,-1),'<fixture>')
        const actual=createHash('sha256').update(normalized).digest('hex')
        assert.equal(actual,digest??actual)
        digest=actual
      }
      const first=ms.shift()
      ms.sort((a,b)=>a-b)
      console.log(JSON.stringify({people,cmd,first,median:ms[10],p95:ms[19],digest}))
    }
  } finally { await f.close() }
}
