// Isolated Core with real files and a deterministic published history. No inference.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {fixtureCore} from './fixtures/headless-core.mjs'

for(const count of [10,100,400]){
 const f=await fixtureCore()
 try{
  const reader=await f.create('Reviewer'),token=await f.token(reader.id)
  const folder=path.join(f.env.AEXUS_BOT_HOME,'chats')
  const seeds=[]
  for(const kind of ['workspace','legacy']){
   const g=await f.cli('chat','create','--name',kind,'--members',JSON.stringify([reader.id]))
   const conversation='group:'+g.id
   const root=kind==='legacy'?path.join(folder,'media',g.id):(await f.cli('conversation','workspace',conversation)).root
   seeds.push({root,conversation,kind,id:g.id})
  }
  await f.stop()
  for(const {kind,id,root} of seeds){
   fs.mkdirSync(root,{recursive:true})
   const messages=Array.from({length:count*2},(_,i)=>{
    const name='study-'+String(i%count).padStart(4,'0')+'.txt',file=path.join(root,name)
    if(i<count)fs.writeFileSync(file,'12345678')
    const attachment={path:(kind==='legacy'?'':'@workspace/')+name,name,kind:'file',mimeType:'text/plain',bytes:8}
    return {id:'gm_'+i,sequence:i+1,createdAt:1700000000000+i,author:{kind:'operator'},authorName:'You',kind:'message',text:'Shared',mentions:[],deliveries:[],attachments:[attachment]}
   })
   fs.writeFileSync(path.join(folder,id+'.json'),JSON.stringify(messages))
  }
  await f.start()
  for(const {conversation,kind} of seeds){
   const times=[],digest=createHash('sha256')
   for(let n=0;n<8;n++){
    const start=performance.now(),res=await f.request(token,'conversation.files',{conversation,limit:100,sort:'name'})
    times.push(performance.now()-start)
    assert.ok(res.ok,res.error)
    const {files,total,totalBytes,nextOffset}=res.data
    assert.equal(total,count);assert.equal(totalBytes,count*8);assert.equal(nextOffset,count>100?100:null)
    assert.equal(files.length,Math.min(100,count))
    for(const [i,row] of files.entries()){
     assert.equal(row.state,'available');assert.equal(row.referenceCount,2)
     assert.equal(row.messageId,'gm_'+(count+i));assert.equal(row.author,'You')
     assert.ok(row.version&&row.previewId.endsWith('|'+row.name))
     const {id,version,previewId,...stable}=row
     digest.update(JSON.stringify({...stable,preview:previewId.replace(conversation,'<group>')}))
    }
   }
   const first=times.shift()
   times.sort((a,b)=>a-b)
   console.log(JSON.stringify({kind,count,first,median:times[3],max:times[6],times,digest:digest.digest('hex')}))
  }
 }finally{await f.close()}
}
