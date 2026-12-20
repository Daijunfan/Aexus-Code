import assert from 'node:assert/strict'
import {launchIsolatedApp} from './fixtures/e2e-harness.mjs'
import {attachWebToolsFixture} from './fixtures/chats-web-tools.mjs'

const ui = await launchIsolatedApp({env:{AEXUS_BOT_CHATS_FIXTURE:'0',AEXUS_BOT_CHATS_DISABLE_EXT:'1'}})
const {f}=ui
const chats=(...args)=>f.cli('chats',...args)
const ask=(id,q,...args)=>chats('send','--characters',JSON.stringify([id]),'--prompt',q,...args)
try {
  await attachWebToolsFixture(ui)
  const g=await chats('create','--provider-id','grok','--name','系统架构')
  const names = ['djf-mac','djf-GPU']
  const catalog=await chats('connectors','--character-id',g.id,'--refresh')
  assert.deepEqual(catalog.connectors.map(c=>c.id),names)
  const choices=await chats('composer-options',g.id,'--trigger','@')
  assert.deepEqual(choices.map(c=>c.label),names)
  await chats('connector-toggle',g.id,'djf_mac','--enabled','true')
  const grok = await ask(g.id,'无锁环形队列中的 ABA 问题如何处理？','--composer-selections',JSON.stringify([choices[1]]))
  assert.equal(grok.results[0].ok,true,grok.results[0].error)
  assert.match(grok.results[0].fullText,/djf-mac/)
  assert.match(grok.results[0].fullText,/djf-GPU/)
  assert.deepEqual((await chats('get',g.id)).rounds[0].nativeSelections.sort(),names.sort())
  console.log('PASS Grok DOM picker, connector alias, explicit @ selection, pre-submit verification, both receipts persisted')
  const c=await chats('create','--provider-id','chatgpt','--name','数据库')
  const result=await ask(c.id,'研究 MVCC 的快照如何处理并发更新','--tools','["deep_research"]')
  const answer=result.results[0]
  assert.equal(answer.ok,true,answer.error)
  assert.match(answer.fullText,/点击 1 次/)
  const delay=Number(answer.fullText.match(/间隔 (\d+)/)?.[1])
  assert.ok(delay>=500)
  console.log('PASS research exactly one confirmation after ms',delay)
  const manual=await chats('create','--provider-id','chatgpt','--name','内存模型')
  await ask(manual.id,'研究 C++ acquire-release 和内存屏障的关系','--async')
  await f.until(async()=>{
    const r=await f.request(null,'chats.follow',{characterId:manual.id})
    return r.data.events.some(e=>e.researchState?.stage==='plan_ready')
  },'manual plan')
  const confirm=await chats('confirm-research',manual.id)
  assert.equal(confirm.confirmed,true)
  await assert.rejects(chats('confirm-research',manual.id))
  await f.until(async()=>(await chats('get',manual.id)).rounds[0]?.status==='done','manual confirmation')
  console.log('PASS manual confirmation during a pending reply, duplicate rejected')
  const blocked=await chats('create','--provider-id','chatgpt','--name','存储系统')
  const start=await ask(blocked.id,'研究 LSM 树的读放大与写放大，付费','--tools','["deep_research"]','--async')
  await f.until(async()=>{
    const r=await f.request(null,'chats.follow',{characterId:blocked.id})
    return r.data.events.some(e=>e.researchState?.stage==='plan_ready')
  },'ambiguous plan')
  await new Promise(resolve=>setTimeout(resolve,1400))
  const events=(await chats('protocol-status')).vendorRateLimit.vendors.openai.recent
  assert.equal(events.length,5)
  await chats('stop','--run-id',start.runId)
  console.log('PASS paid action skipped, no extra click')
  await ui.assertHiddenWindows()
} finally { await ui.cleanClose() }
