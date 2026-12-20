// User journey through the real CLI with disposable state and scoped worker tokens.
import assert from 'node:assert/strict'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {fixtureCore} from './fixtures/headless-core.mjs'

const f=await fixtureCore()
let disk
try{
 const employee=await f.create('Directory editor'),token=await f.token(employee.id)
 const add=name=>f.cli('channel','source-add','--data',JSON.stringify({plugin:'x',locator:'@'+name}))
 const a=await add('author_a'),b=await add('author_b'),id=a.channelId
 const getOrder=()=>f.cli('channel','source-order',id)
 const reorder=(sources,revision)=>f.cli('channel','source-order',id,'--sources',JSON.stringify(sources),'--expected-revision',String(revision))
 const grant=(grants,revision)=>f.cli('channel','access',id,'--grants',JSON.stringify(grants),'--expected-revision',String(revision))
 const write={employeeId:employee.id,sourceId:b.id,level:'write'}
 const article={channelId:id,title:'Day one',body:'Original text',externalId:'one',publishedAt:1700000000000}
 const publish=()=>f.raw(token,'channel','publish','--data',JSON.stringify(article))
 const oldAccess=await f.cli('channel','access',id)
 const original=await getOrder()
 disk=new DatabaseSync(path.join(f.env.AEXUS_BOT_HOME,'channels/channels.sqlite'))
 // Inject disk errors only on the disposable persistent DB. Core has already opened its RAM copy.
 disk.exec("CREATE TRIGGER reject_access BEFORE INSERT ON channel_access_rules BEGIN SELECT RAISE(ABORT,'fixture access failure'); END")
 await assert.rejects(grant([write],oldAccess.revision),/fixture access failure/)
 assert.deepEqual(await f.cli('channel','access',id),oldAccess,'rejected permission change must not take effect in RAM')
 assert.equal((await publish()).ok,false)
 disk.exec('DROP TRIGGER reject_access')
 const sync=()=>f.cli('channel','subscription-status')
 const version=(await sync()).revision
 disk.exec("CREATE TRIGGER reject_revision BEFORE INSERT ON metadata WHEN NEW.key='config_revision' BEGIN SELECT RAISE(ABORT,'fixture revision failure'); END")
 await assert.rejects(grant([write],oldAccess.revision),/fixture revision failure/)
 assert.deepEqual(await f.cli('channel','access',id),oldAccess,'rejected configuration must not grant an employee access')
 await assert.rejects(add('not_accepted'),/fixture revision failure/)
 assert.deepEqual(await getOrder(),original)
 await assert.rejects(f.cli('channel','source-update',a.id,'--patch','{"enabled":false}'),/fixture revision failure/)
 assert.equal((await f.cli('channel','source-info',a.id)).enabled,true)
 assert.equal((await sync()).revision,version)
 disk.exec('DROP TRIGGER reject_revision')
 const next=await grant([write],oldAccess.revision)
 assert.equal((await sync()).revision,version+1)
 assert.equal((await publish()).data.status,'created')
 assert.equal((await publish()).data.status,'duplicate')
 const detail=await f.call(token,'channel','fetch-text',id,'--source',b.id)
 assert.deepEqual(detail.messages.map(m=>[m.sourceId,m.authorName]),[[b.id,employee.title]])
 await grant([],next.revision)
 assert.equal((await publish()).ok,false)
 console.log('PASS failed grant rolls back, same-version retry, scoped publish, deduplication and immediate revocation')

 disk.exec("CREATE TRIGGER reject_order BEFORE INSERT ON metadata WHEN NEW.key LIKE 'source_order:%' BEGIN SELECT RAISE(ABORT,'fixture order failure'); END")
 await assert.rejects(reorder([b.id],original.revision),/fixture order failure/)
 assert.deepEqual(await getOrder(),original)
 disk.exec('DROP TRIGGER reject_order')
 const changed=await reorder([b.id],original.revision)
 assert.deepEqual(changed.sourceIds,[b.id,a.id])
 assert.deepEqual(JSON.parse(disk.prepare('SELECT value FROM metadata WHERE key=?').get('source_order:'+id).value),changed)
 await assert.rejects(reorder([a.id,a.id],changed.revision),/unique/)
 const c=await add('author_c')
 assert.deepEqual((await getOrder()).sourceIds,[b.id,a.id,c.id])
 await f.cli('channel','source-update',a.id,'--patch','{"enabled":false}')
 assert.deepEqual((await f.cli('channel','sources','--plugin','x')).map(s=>s.id),[b.id,c.id])
 await f.stop();await f.start()
 assert.deepEqual((await f.cli('channel','sources','--include-disabled')).map(s=>s.id),[b.id,a.id,c.id])
 console.log('PASS reorder rollback, immediate durable retry, disabled sources, partial order, append and restart')

 const request=(auth,cmd,args)=>f.request(auth,'channel.'+cmd,args)
 const rpc=async(cmd,args)=>{const r=await request(null,cmd,args);assert.ok(r.ok,r.error);return r.data}
 const levels=['none','read','write'],overrides=[undefined,...levels]
 let access=await rpc('access',{id}),checks=0
 // Compare channel routing with a finite independent per-source permission model.
 for(const disabled of [false,true]){
  await rpc('source-update',{id:c.id,patch:{enabled:!disabled}})
  for(const root of levels)for(const left of overrides)for(const right of overrides){
   const grants=[]
   if(root!=='none')grants.push({employeeId:employee.id,level:root})
   for(const [src,level]of [[b,left],[c,right]])if(level)grants.push({employeeId:employee.id,level,sourceId:src.id})
   access=await rpc('access',{id,expectedRevision:access.revision,grants})
   const candidates=[b,c].filter((_,i)=>(i===0||!disabled)&&([left,right][i]??root)==='write')
   const externalId='case-'+checks++
   const r=await request(token,'publish',{...article,externalId})
   assert.equal(r.ok,candidates.length===1,JSON.stringify({root,left,right,disabled,error:r.error}))
   if(r.ok)assert.equal((await rpc('post',{id:r.data.id})).sourceId,candidates[0].id)
   else assert.match(r.error,candidates.length?/Choose a writable source/:/Write access is required/)
  }
 }
 console.log('PASS',checks,'routing cases with inherited, explicit, disabled and ambiguous sources')
}finally{disk?.close();await f.close()}
