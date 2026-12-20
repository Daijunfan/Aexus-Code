import assert from 'node:assert/strict'
import {launchIsolatedApp} from './fixtures/e2e-harness.mjs'
import {attachWebToolsFixture} from './fixtures/chats-web-tools.mjs'

// Every new conversation opens a local provider page. No remote connections or real tools.
const ui=await launchIsolatedApp({env:{AEXUS_BOT_CHATS_FIXTURE:'0',AEXUS_BOT_CHATS_DISABLE_EXT:'1'}})
const {f}=ui
const chats=(...args)=>f.cli('chats',...args)
const spec={
  kind:'workflow',name:'一致性对比',template:'对比 {{n}} 个节点的 Raft 日志复制成本',
  providers:['grok','chatgpt'],start:5,count:1,delaySeconds:3,
  perProvider:{grok:{connectors:['djf_mac','djf-GPU']},chatgpt:{mode:'deep_research'}},
}
const start=flow=>chats('workflow-run',flow.id,'--expected-revision',String(flow.revision))
try {
  await attachWebToolsFixture(ui)
  const preview=await chats('workflow-preview','--spec',JSON.stringify(spec))
  assert.deepEqual(preview.steps.map(s=>s.providerId),spec.providers)
  assert.deepEqual(preview.steps[0].connectors,['djf-mac','djf-GPU'])
  assert.equal(preview.steps[1].mode,'deep_research')
  assert.ok(!preview.steps[1].connectors?.length)
  assert.equal((await chats('list')).characters.length,0)
  const saved=await chats('workflow-save','--spec',JSON.stringify(spec))
  assert.deepEqual(saved.perProvider.grok.connectors,preview.steps[0].connectors)
  await assert.rejects(start(saved),/同步|sync/i)
  assert.equal((await chats('list')).characters.length,0)
  for (const bad of [{grok:{mode:'canvas'}},{chatgpt:{connectors:['djf_mac','djf-mac']}},{claude:{mode:'chat'}}]) {
    await assert.rejects(chats('workflow-save','--spec',JSON.stringify({...spec,perProvider:bad})))
  }
  console.log('PASS offline preview and save, bad mode, duplicate aliases, extra provider and absent catalog rejected before dispatch')
  const apps=await chats('connectors','--provider-id','grok','--refresh')
  assert.equal(apps.connectors.length,2)
  const run=await start(saved)
  const outcome=await f.until(async()=>{
    const {run:r}=await chats('workflow-list')
    return r?.id===run.id && r.state!=='running' && r
  },'routed workflow completion')
  assert.equal(outcome.state,'completed',outcome.error)
  const [grok,gpt]=await Promise.all(outcome.characterIds.map(id=>chats('get',id)))
  assert.equal(grok.providerId,'grok')
  assert.equal(gpt.providerId,'chatgpt')
  const [a,b]=[grok.rounds[0],gpt.rounds[0]]
  assert.deepEqual(a.nativeSelections,['djf-mac','djf-GPU'])
  assert.equal(a.prompt,'对比 5 个节点的 Raft 日志复制成本')
  assert.equal(a.prompt,b.prompt)
  assert.ok(!b.nativeSelections?.length && !b.connectors?.length)
  assert.ok(!a.tools?.includes('deep_research'))
  assert.ok(b.tools.includes('deep_research'))
  assert.match(b.assistantText,/点击 1 次/)
  const metrics=(await chats('protocol-status')).vendorRateLimit.vendors
  const gap=metrics.openai.recent[1].at-metrics.openai.recent[0].at
  assert.ok(gap>=500)
  assert.ok(metrics.openai.recent[0].at-metrics.xai.lastDispatchAt>=3000)
  console.log('PASS both apps verified only on Grok, research only on ChatGPT, single confirmation, gap ms',gap)
  const clicks=()=>ui.app.evaluate(()=>globalThis.fixtureSubmits)
  assert.deepEqual(await clicks(),{grok:1,chatgpt:1})
  await ui.app.evaluate(()=>{globalThis.fixtureRemovedApp=true})
  const next=await start(saved)
  const failed=await f.until(async()=>{
    const {run:r}=await chats('workflow-list')
    return r?.id===next.id && r.state!=='running' && r
  },'missing application')
  assert.equal(failed.state,'failed')
  assert.match(failed.error,/djf-GPU/i)
  assert.equal(failed.completed,0)
  assert.equal(failed.characterIds.length,1)
  assert.deepEqual(await clicks(),{grok:1,chatgpt:1})
  console.log('PASS app disappeared after sync, zero additional submissions to either page')
  await ui.assertHiddenWindows()
  assert.deepEqual(ui.errors,[])
}finally{await ui.cleanClose()}
