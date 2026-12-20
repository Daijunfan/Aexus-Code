import assert from 'node:assert/strict'
import {launchIsolatedApp} from './fixtures/e2e-harness.mjs'
import {attachBoardPage} from './fixtures/board-engine-page.mjs'

const ui=await launchIsolatedApp({
  width:984,height:708,env:{AEXUS_BOT_CHATS_FIXTURE:'0',AEXUS_BOT_CHATS_DISABLE_EXT:'1'},
  prepareSeed:async({f})=>{
    const secretary=await f.create('Secretary','secretary')
    const create=name=>f.cli('chats','create','--name',name,'--provider-id','chatgpt','--effort','Extra High')
    const a=await create('内存模型'),b=await create('处理器')
    const board=await f.cli('chats','board-save','--name','架构','--targets',JSON.stringify(['web:'+a.id,'web:'+b.id]))
    return {board,secretary}
  },
})
try{
  await attachBoardPage(ui)
  const {f,page,seedResult:{board,secretary}}=ui
  const token=await f.token(secretary.id)
  const engine=(action,...args)=>f.call(token,'chats','board-engine-'+action,board.id,...args)
  const click=selector=>page.locator(selector).first().click({timeout:4000})
  const fill=(selector,text)=>page.locator(selector).first().fill(text,{timeout:2000})
  await click('[data-view-id=chats]')
  await click('#chats-tab-board')
  await click('[data-board-engine-trigger]')
  await fill('[data-engine-template]','分析缓存一致性。')
  await click('[data-engine-add-rule]')
  await fill('[data-engine-name]','cores')
  await fill('[data-engine-template]','比较 {{n}} 核下工作窃取与全局队列的调度开销。')
  for(const [key,n] of [['start',4],['step',4],['count',2]])await fill('[data-engine-number='+key+']',String(n))
  await fill('[data-engine-delay]','0')
  await click('[data-engine-tab=json]')
  await click('[data-engine-preview-btn]')
  await page.locator('[data-engine-preview]').waitFor({timeout:3000})
  assert.match(await page.locator('[data-engine-preview]').innerText(),/cores.*4 核.*8 核/s)
  await click('[data-engine-save]')
  await page.locator('[data-engine-enable]:enabled').waitFor({timeout:3000})
  const stored=await engine('get')
  assert.equal(stored.spec.enabled,false)
  assert.equal(stored.spec.rules[1].id,'cores')
  assert.equal(stored.spec.rules[1].steps[0].start,4)
  assert.equal(await ui.app.evaluate(()=>globalThis.testSubmissions.length),0)
  await click('[data-engine-enable]')
  await click('[data-engine-run]')
  await page.locator('[data-engine-state=completed],[data-engine-state=failed]').first().waitFor({timeout:30000})
  const [run]=(await engine('history')).runs
  assert.equal(run.state,'completed',run.error)
  assert.equal(run.ruleId,'cores')
  const clicks=await ui.app.evaluate(()=>globalThis.testSubmissions)
  assert.deepEqual(clicks.map(a=>a.text.match(/\d+/)?.[0]),['4','4','8','8'])
  assert.ok(clicks.every(a=>a.effort==='Extra High'))
  const gaps=clicks.slice(1).map((c,i)=>c.at-clicks[i].at)
  const {vendorRateLimit:limits}=await f.cli('chats','protocol-status')
  assert.ok(limits.minGapMs>=500&&gaps.every(ms=>ms>=limits.minGapMs))
  await click('[data-engine-close]')
  await page.getByText(/本地测试回执 .*Extra High.*8 核/).first().waitFor({timeout:4000})
  await ui.assertHiddenWindows()
  assert.deepEqual(ui.errors,[])
  console.log('PASS hidden UI → second rule → JSON → preview → save → Secretary read → run → receipts. Two ChatGPT pages, four Extra High clicks. Gaps ms',gaps)
}finally{await ui.cleanClose()}
