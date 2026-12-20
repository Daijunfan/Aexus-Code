// Disposable ledgers. Pause a real filesystem rename and interleave deletion, replacement or a new revision.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
import {randomUUID} from 'node:crypto'
import {build} from 'esbuild'
import {directEntry,writeDirectLedger} from './fixtures/direct-ledger.mjs'

const root=path.resolve(import.meta.dirname,'..'),home=fs.mkdtempSync(path.join(os.tmpdir(),'aexus-write-'))
process.env.AEXUS_BOT_HOME=home
fs.symlinkSync(path.join(root,'node_modules'),path.join(home,'node_modules'),'dir')
const bundle=path.join(home,'writers.cjs')
await build({stdin:{resolveDir:root,contents:`
 export * as groups from './src/main/chat-group-store'
 export * as direct from './src/main/direct-messages'
 export * as transcripts from './src/main/transcripts'
`},outfile:bundle,platform:'node',format:'cjs',packages:'external',bundle:true,logLevel:'silent'})
const {groups,direct,transcripts}=createRequire(import.meta.url)(bundle)
const message=i=>({id:'m'+i,sequence:i,text:'message '+i,author:{kind:'operator'},authorName:'You',mentions:[],deliveries:[],createdAt:i})
const {rename,writeFile}=fs.promises
const hold=setTimeout(()=>{throw Error('History write stalled')},20000)
try{
 for(const type of ['group','direct','transcript']){
  const id='cg_'+randomUUID()
  const file=type==='group'?groups.historyFile(id):type==='direct'?path.join(home,'direct',id+'.json'):transcripts.transcriptFilePath(id)
  const seed=()=>{
    if(type==='group')groups.saveChatMessages(id,[message(1)],'sync')
    if(type==='direct')writeDirectLedger(home,id,[directEntry({...message(1),delivery:{state:'preparing',boot:'fixture'}})])
    if(type==='transcript')transcripts.seedTranscript(id,[{id:'m1',role:'user',text:'message 1'}])
  }
  const stage=()=>{
    if(type==='group')groups.saveChatMessages(id,[message(1),message(2)])
    if(type==='direct')direct.directDelivery(id,'m1','accepted')
    if(type==='transcript')transcripts.scheduleTranscriptSave(id)
  }
  const flush=type==='group'?groups.flushAllPendingChatGroups:type==='direct'?direct.flushAllPendingDirectMessages:transcripts.flushAllPendingTranscripts
  const remove=type==='group'?groups.deleteGroupFileSafe:type==='direct'?direct.deleteDirectFileSafe:transcripts.deleteTranscriptFileSafe
  seed()
  const initial=fs.readFileSync(file,'utf8')
  stage()
  await flush()
  assert.equal(fs.readFileSync(file+'.previous','utf8'),initial)
  assert.ok(JSON.parse(fs.readFileSync(file,'utf8')))
  if(type==='direct')direct.directDelivery(id,'m1','failed')
  else stage()
  const gate=Promise.withResolvers(),entered=Promise.withResolvers()
  fs.promises.rename=async(src,dest)=>{
    if(dest===file){entered.resolve();await gate.promise}
    return rename(src,dest)
  }
  const pending=flush()
  await entered.promise
  remove(id)
  gate.resolve()
  await pending
  fs.promises.rename=rename
  assert.ok(!fs.existsSync(file)&&!fs.existsSync(file+'.previous'))
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(p=>p.endsWith('.tmp')),[])
  console.log('PASS '+type+' preserves previous data, deletes safely during rename and closes with no temporary files')
 }
 const id='cg_'+randomUUID(),file=groups.historyFile(id)
 groups.saveChatMessages(id,[message(1)],'sync')
 fs.promises.writeFile=async(target,...rest)=>{
   if(target.startsWith(file+'.'))throw Error('fixture write failure')
   return writeFile(target,...rest)
 }
 await assert.rejects(groups.saveChatMessagesAsync(id,[message(1),message(2)]),/fixture write failure/)
 assert.deepEqual(groups.messagesReadOnly(id),[message(1)])
 fs.promises.writeFile=writeFile
 await groups.saveChatMessagesAsync(id,[message(1),message(2)])
 assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),[message(1),message(2)])
 console.log('PASS failed publication rejects, leaves no phantom message and retries cleanly')
}finally{
 clearTimeout(hold)
 Object.assign(fs.promises,{rename,writeFile})
 fs.rmSync(home,{recursive:true,force:true})
}
