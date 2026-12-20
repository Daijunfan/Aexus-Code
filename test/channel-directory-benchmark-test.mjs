// Isolated CLI setup, authenticated Core socket timings. Bulk seed only while Core is stopped.
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {fixtureCore} from './fixtures/headless-core.mjs'

for(const size of [30,301,3000]){
 const f=await fixtureCore()
 try{
  const person=await f.create('Author'),token=await f.token(person.id)
  const {channelId}=await f.cli('channel','source-add','--data',JSON.stringify({plugin:'x',locator:'@initial'}))
  await f.stop()
  const home=f.env.AEXUS_BOT_HOME,store=path.join(home,'sessions.json')
  const roster=JSON.parse(fs.readFileSync(store))
  for(let i=1;i<56;i++)roster.sessions.push({id:'s_fake_'+i,title:'Fixture '+i,engine:'codex',workspaceMode:'local',kind:'worker',cwd:path.join(f.temp,'work',String(i)),managementRole:'employee',createdAt:1700000000000+i})
  fs.writeFileSync(store,JSON.stringify(roster))
  const db=new DatabaseSync(path.join(home,'channels/channels.sqlite'))
  db.exec('BEGIN; DELETE FROM sources')
  const ids=Array.from({length:size},(_,i)=>'ns_00000000-0000-4000-8000-'+String(i).padStart(12,'0'))
  const stmt=db.prepare("INSERT INTO sources VALUES(?,'x',?,?,?,1,1800,?,?,?)")
  for(const [i,id]of ids.entries())stmt.run(id,'x:writer'+i,'@writer'+i,'Author '+i,channelId,1700000000000+i,1700000000000+i)
  db.exec('COMMIT');db.close()
  await f.start()
  const request=async(cmd,args,auth=token)=>{
   const result=await f.request(auth,cmd,args)
   assert.ok(result.ok,cmd+' '+result.error);return result.data
  }
  const access=await request('channel.access',{id:channelId},null)
  const grants=[{employeeId:person.id,level:'read'},{employeeId:person.id,sourceId:ids[0],level:'none'},{employeeId:person.id,sourceId:ids.at(-1),level:'write'}]
  await request('channel.access',{id:channelId,grants,expectedRevision:access.revision},null)
  const order=[...ids].reverse()
  await request('channel.source-order',{id:channelId,sourceIds:order,expectedRevision:0},null)
  const expected=order.slice(0,-1)
  const checkList=(rows,filtered=false)=>{
   assert.deepEqual(rows.map(r=>r.id),filtered?[ids.at(-1)]:expected)
   assert.ok(rows.every(r=>r.authorUrl==='https://x.com/'+r.locator.slice(1)))
   return rows.map(({channelId,...r})=>r)
  }
  const data={channelId,publishedAt:1700000000000,title:'Test',body:'Synthetic post'}
  async function measure(label,cmd,args,verify,auth=token,posts){
   const ms=[],hash=createHash('sha256')
   for(let i=0;i<=11;i++){
    const input=typeof args==='function'?args(i):args
    const start=performance.now(),r=await request(cmd,input,auth)
    ms.push(performance.now()-start)
    hash.update(JSON.stringify(verify(r)))
   }
   const first=ms.shift()
   ms.sort((a,b)=>a-b)
   console.log(JSON.stringify({size,label,posts,first,median:ms[5],max:ms.at(-1),samples:ms,digest:hash.digest('hex')}))
  }
  for(const [label,cmd,args,verify] of [
   ['order','channel.source-order',{id:channelId},r=>{assert.deepEqual(r.sourceIds,expected);return r.sourceIds}],
   ['all','channel.sources',{channelId},r=>checkList(r)],
   ['find','channel.sources',{channelId,query:'author '+(size-1)},r=>checkList(r,true)],
   ['publish','channel.publish',i=>({...data,externalId:'original-'+i}),r=>{assert.equal(r.status,'created');return r.status}],
   ['duplicate','channel.publish',{...data,externalId:'original-0'},r=>{assert.equal(r.status,'duplicate');return r.status}]
  ])await measure(label,cmd,args,verify)
  const page=await request('channel.fetch-text',{id:channelId,sourceId:ids.at(-1),limit:30})
  assert.equal(page.total,12)
  assert.ok(page.messages.every(row=>row.sourceId===ids.at(-1)&&row.authorName==='Author'))
  // Process the same directory with no history and then with ten local posts per source.
  for(const posts of [0,size*10]){
   await f.stop()
   if(posts){
    const archive=new DatabaseSync(path.join(home,'channels/channels.sqlite'))
    archive.exec('BEGIN')
    const add=archive.prepare("INSERT INTO posts(id,source_id,external_id,state,title,body,published_at,received_at,updated_at,expires_at,content_hash,payload_hash) VALUES(?,?,?,'active','Headline','Example',?,?,?,9007199254740991,'hash','hash')")
    for(let i=0;i<posts;i++)add.run('np_local_'+i,ids[i%size],String(i),1700000000000+i,1700000000000+i,1700000000000+i)
    archive.exec('COMMIT')
    archive.close()
   }
   await f.start()
   const authors=await request('messenger.social',{},null)
   assert.equal(authors.reduce((sum,x)=>sum+x.postCount,0),posts)
   await measure('directory','messenger.directory',{type:'channels'},directory=>{
    assert.deepEqual(directory.entries.map(e=>e.id),[channelId])
    assert.equal(directory.counts.local,56)
    return JSON.stringify(directory).replaceAll(channelId,'<channel>')
   },null,posts)
  }
 }finally{await f.close()}
}
