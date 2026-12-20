import assert from 'node:assert/strict'
import {launchIsolatedApp} from './fixtures/e2e-harness.mjs'
import {attachWebToolsFixture} from './fixtures/chats-web-tools.mjs'
import {setTimeout as sleep} from 'node:timers/promises'

const ui=await launchIsolatedApp({env:{AEXUS_BOT_CHATS_FIXTURE:'0',AEXUS_BOT_CHATS_DISABLE_EXT:'1'}})
const {f}=ui
try {
  await attachWebToolsFixture(ui)
  const samples=[]
  const {id}=await f.cli('chats','create','--name','并发控制','--provider-id','grok')
  for (const n of [2,4,8,12,16,32]) {
    const t0=performance.now()
    const accepted=await f.cli('chats','send','--async','--characters',JSON.stringify([id]),'--prompt',`${n} 个线程同时更新一个原子计数器，缓存行如何迁移？`)
    let first
    for (;;) {
      const {data}=await f.request(null,'chats.follow',{runId:accepted.runId})
      if(!first && data.events.some(e=>e.fullText))first=performance.now()-t0
      if(!data.active){
        assert.ok(data.events.some(e=>e.event==='done'&&e.fullText.includes('MVCC')),JSON.stringify(data.events).slice(-320))
        break
      }
      assert.ok(performance.now()-t0<12000)
      await sleep(20)
    }
    samples.push({first:Math.round(first),complete:Math.round(performance.now()-t0)})
  }
  const slots=(await f.cli('chats','protocol-status')).vendorRateLimit.vendors.xai.recent
  const minGapMs = Math.min(...slots.slice(1).map((s,i)=>s.at-slots[i].at))
  assert.equal(slots.length,6)
  assert.ok(minGapMs>=500)
  const median = key => samples.slice(1).map(s=>s[key]).sort((a,b)=>a-b)[2]
  console.log(JSON.stringify({transport:'isolated Electron Grok DOM, local static replies',samples,warmMedianMs:{first:median('first'),complete:median('complete')},minGapMs}))
  await ui.assertHiddenWindows()
} finally {await ui.cleanClose()}
