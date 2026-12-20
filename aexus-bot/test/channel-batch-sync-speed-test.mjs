import {collectorSourceRoot} from './fixtures/collector-source.mjs'
// End-to-end verification & latency benchmark for cold-open batch synchronization:
// 383 posts + 150 server-owned images published through channel.publish-batch,
// batch posts-get, fair-share multi-job storage-exchange, and batch storage-result.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {DatabaseSync} from 'node:sqlite'
import {fixtureCore} from './fixtures/headless-core.mjs'

const server=fs.mkdtempSync(path.join(os.tmpdir(),'aexus-batch-sync-')),f=await fixtureCore()
const rpc=async(cmd,args={})=>{const r=await f.request(null,cmd,args);assert.ok(r.ok,r.error);return r.data}
const defaultPython=['/Users/djf/develop/CS/Xhs/.venv/bin/python','/Applications/Xcode.app/Contents/Developer/usr/bin/python3'].find(p=>fs.existsSync(p))||'python3'
const python=spawn(process.env.AGENTS_ARCHIVE_TEST_PYTHON||defaultPython,['-B','-u','-c',`import sys,json,hashlib
from pathlib import Path
import io
sys.path.insert(0,${JSON.stringify(collectorSourceRoot)})
from channel_content import ChannelContentStore
store=ChannelContentStore(Path(${JSON.stringify(server)}),Path(${JSON.stringify(path.join(server,'originals'))}))
for line in sys.stdin:
 try:
  job=json.loads(line);op=job['operation'];args=job['args']
  if op=='seed-originals':
   from PIL import Image
   out=[]
   for idx in range(args['count']):
    buf=io.BytesIO()
    Image.new('RGB',(32,32),(idx%255,(idx*7)%255,(idx*13)%255)).save(buf,format='PNG')
    data=buf.getvalue();digest=hashlib.sha256(data).hexdigest()
    target=store.source_media/digest[:2]/digest;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(data)
    out.append({'sha256':digest,'bytes':len(data),'mimeType':'image/png'})
   result={'assets':out}
  else:
   result=store.execute(op,args)
  print(json.dumps({'result':result}),flush=True)
 except Exception as e:
  print(json.dumps({'error':str(e)}),flush=True)
store.close()
`],{stdio:['pipe','pipe','pipe']})

const waiting=[];let diagnostics='';python.stderr.on('data',v=>diagnostics+=v)
createInterface({input:python.stdout}).on('line',line=>waiting.shift()?.(JSON.parse(line)))
const execute=job=>new Promise(resolve=>{waiting.push(resolve);python.stdin.write(JSON.stringify(job)+'\n')})
let stopping=false,workers=[],events=[]
f.events?.(event=>{if(event.channel==='channel:changed')events.push(event.payload)})

try{
 const probe=net.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r))
 await rpc('channel.settings',{patch:{enabled:true,port}})
 const source=await rpc('channel.source-add',{plugin:'telegram',locator:'https://t.me/fast_sync_bench',name:'Fast Sync Bench'})
 const issued=await rpc('channel.collector-add',{name:'Fast Sync Archive',sourceIds:'all'})
 const host=await rpc('host.create',{name:'Campus Server',host:'bupt-bench',os:'linux',defaultDirectory:server})
 await rpc('channel.storage',{patch:{collectorId:issued.collector.id,hostId:host.id,directory:server}})

 const seeded=await execute({operation:'seed-originals',args:{count:150}})
 assert.ok(seeded.result,seeded.error||diagnostics)
 const originals=seeded.result.assets

 const external=async(cmd,args={})=>{
  const r=await fetch(`http://127.0.0.1:${port}/api/channels/collector`,{
   method:'POST',
   headers:{'content-type':'application/json',authorization:'Bearer '+issued.token},
   body:JSON.stringify({cmd,args}),
  })
  const j=await r.json();assert.ok(j.ok,j.error);return j.data
 }

 let exchangeCalls=0,resultCalls=0,jobsHandled=0
 workers=Array.from({length:8},()=> (async()=>{
  while(!stopping){
   try{
    const {jobs}=await external('channel.storage-exchange',{waitMs:200})
    if(!jobs.length)continue
    exchangeCalls++
    const replies=[]
    for(const job of jobs){
     jobsHandled++
     const reply=await execute(job)
     replies.push({id:job.id,...reply})
    }
    resultCalls++
    await external('channel.storage-result',replies.length===1?replies[0]:{results:replies})
   }catch(e){if(!stopping)throw e}
  }
 })())

 // Warm initial content hydration once, then benchmark 383 new posts + 150 server images!
 await rpc('channel.list')
 exchangeCalls=0;resultCalls=0;jobsHandled=0

 const totalPosts=383,now=Date.now()-60000
 const allItems=Array.from({length:totalPosts},(_,i)=>{
  const publishedAt=now+i*100,externalId='bench-'+i
  const hasImg=i<150
  const img=hasImg?originals[i]:null
  return {
   media:img?[{
    sourceId:source.id,
    externalId,
    publishedAt,
    mediaKey:'img-0-'+img.sha256,
    name:`photo-${i}.png`,
    mimeType:img.mimeType,
    sha256:img.sha256,
    bytes:img.bytes,
   }]:[],
   post:{
    sourceId:source.id,
    externalId,
    publishedAt,
    title:'Fast sync headline '+i,
    body:'Campus LAN sub-second news sync verification payload #'+i,
    authorName:'Fast Sync Bench',
    contentHash:crypto.createHash('sha256').update('hash-'+i).digest('hex'),
   },
  }
 })

 const t0=performance.now()
 for(let offset=0;offset<allItems.length;offset+=100){
  const batchRes=await external('channel.publish-batch',{items:allItems.slice(offset,offset+100)})
  assert.equal(batchRes.results.filter(r=>r.ok&&r.data.status==='created').length,Math.min(100,allItems.length-offset))
 }
 const syncMs=Math.round(performance.now()-t0)

 const listStart=performance.now()
 const channels=await rpc('channel.list')
 const page=await rpc('channel.posts',{channelId:source.channelId,limit:24})
 const readMs=Math.round(performance.now()-listStart)

 const tg=channels.find(c=>c.id===source.channelId)
 assert.equal(tg.postCount,totalPosts)
 assert.equal(page.total,totalPosts)
 assert.equal(page.posts.length,24)
 assert.equal(page.posts[0].externalId,'bench-382')

 // Verify durability in server content.sqlite3
 const remoteDb=new DatabaseSync(path.join(server,'content.sqlite3'),{readOnly:true})
 assert.equal(remoteDb.prepare("SELECT COUNT(*) n FROM content WHERE kind='posts'").get().n,totalPosts)
 assert.equal(remoteDb.prepare("SELECT COUNT(*) n FROM assets").get().n,150)
 remoteDb.close()

 // Verify partial-failure resilience inside a batch (1 conflict does not block valid items)
 const mixed=await external('channel.publish-batch',{
  items:[
   {media:[],post:{sourceId:source.id,externalId:'bench-0',publishedAt:now-5000,title:'Conflict',body:'Changed publishedAt'}},
   {media:[],post:{sourceId:source.id,externalId:'bench-extra',publishedAt:now+5000,title:'Valid sibling',body:'Still succeeds'}},
  ],
 })
 assert.equal(mixed.results[0].ok,false)
 assert.equal(mixed.results[0].code,'POST_ID_CONFLICT')
 assert.equal(mixed.results[1].ok,true)
 assert.equal(mixed.results[1].data.status,'created')

 assert.ok(syncMs<2500,`Expected 383 posts + 150 images to sync in <2500ms, got ${syncMs}ms`)
 assert.equal(diagnostics,'')
 console.log(`PASS 383 posts + 150 server images synced & durably indexed in ${syncMs}ms (UI read ${readMs}ms, storage jobs=${jobsHandled}, result RPCs=${resultCalls})`)
}finally{
 stopping=true
 await f.close()
 await Promise.allSettled(workers)
 python.stdin.end()
 await new Promise(r=>python.once('close',r))
 fs.rmSync(server,{recursive:true,force:true})
}
