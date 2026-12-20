// Run the real CLI for a private thread, then vary the visible subset of all six nodes.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {fixtureCore} from './fixtures/headless-core.mjs'

const f=await fixtureCore()
try{
 const reader=await f.create('Researcher'),token=await f.token(reader.id)
 const {id}=await f.cli('chat','create','--name','Branching replies','--members',JSON.stringify([reader.id]))
 const conversation='group:'+id
 await f.stop()
 const parents=[null,0,1,0,3,2],messages=[],visible=new Map()
 for(let mask=0;mask<64;mask++){
  const key=i=>'gm_'+mask+'_'+i
  for(const [i,parent]of parents.entries()){
   const show=!!(mask&(1<<i))
   const m={id:key(i),sequence:messages.length+1,kind:'message',author:{kind:'operator'},authorName:'You',text:'Branch record '+key(i),createdAt:1700000000000+messages.length,
    ...(parent===null?{}:{replyTo:key(parent)}),...(show?i%2?{audience:[reader.id]}:{}:{audience:[]}),deliveries:[],mentions:[]}
   messages.push(m)
   if(show)visible.set(m.id,m)
  }
 }
 fs.writeFileSync(path.join(f.env.AEXUS_BOT_HOME,'chats',id+'.json'),JSON.stringify(messages))
 await f.start()
 const all=[]
 for(const method of ['history','search']){
  const seen=[]
  let before
  do{
   const page=await f.call(token,'chat',method,id,'--limit','37',...(method==='search'?['--query','Branch record']:[]),...(before?['--before',String(before)]:[]))
   before=page.nextBefore
   seen.unshift(...page.messages)
  }while(before)
  assert.deepEqual(seen.map(m=>m.id),[...visible.keys()])
  if(method==='history')all.push(...seen)
  else assert.deepEqual(seen.map(m=>m.replyCount),all.map(m=>m.replyCount))
 }
 const root=m=>visible.has(m.replyTo)?root(visible.get(m.replyTo)):m.id
 for(const m of all){
  const original=visible.get(m.id)
  assert.equal(m.replyTo,visible.has(original.replyTo)?original.replyTo:undefined)
  const key=root(original),isRoot=key===m.id
  const replies=[...visible.values()].filter(x=>x.id!==key&&root(x)===key)
  assert.equal(m.replyCount??0,isRoot?replies.length:0)
  const t=await f.request(token,'chat.thread',{id,messageId:m.id})
  assert.ok(t.ok,t.error)
  assert.equal(t.data.root.id,key)
  assert.equal(t.data.total,replies.length)
  assert.deepEqual(t.data.replies.map(r=>r.id),replies.map(r=>r.id))
 }
 const selected='gm_7_2'
 assert.equal((await f.call(token,'conversation','entry',conversation,'--id',selected)).entry.id,selected)
 assert.equal((await f.raw(token,'conversation','entry',conversation,'--id','gm_7_4')).ok,false)
 const peer=await f.create('Replacement')
 await f.cli('chat','update',id,'--members',JSON.stringify([reader.id,peer.id]))
 const current=await f.cli('conversation','policy',conversation)
 await f.cli('conversation','role',conversation,'--employee',peer.id,'--role','owner','--expected-revision',String(current.revision))
 await f.cli('chat','update',id,'--members',JSON.stringify([peer.id]))
 assert.equal((await f.raw(token,'conversation','entry',conversation,'--id',selected)).ok,false)
 console.log('PASS 64 audience subsets, 192 visible entries, ordered pagination, hidden parents, nested counts and immediate revocation')
}finally{await f.close()}
