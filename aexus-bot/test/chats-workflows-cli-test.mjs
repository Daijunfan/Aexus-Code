// CLI acceptance against an isolated Core. Fixture sends use the real vendor queue.
import assert from 'node:assert/strict'
import { fixtureCore } from './fixtures/headless-core.mjs'

const f = await fixtureCore({ AEXUS_BOT_CHATS_FIXTURE:'1', AEXUS_BOT_CHATS_DISABLE_EXT:'1' })
const chats = (...args) => f.cli('chats',...args)
const library = () => chats('workflow-list')
const spec = { kind:'workflow',name:'缓存行',template:'{{n}} 字节缓存行如何影响伪共享？（{{i}}/{{total}}）',
  start:64, step:64, count:2, delaySeconds:3, providers:['chatgpt'] }
const save = data => chats('workflow-save','--spec',JSON.stringify(data))
const start = item => chats('workflow-run',item.id,'--expected-revision',String(item.revision))
const status = async () => (await library()).run
try {
  const item = await save(spec)
  const prompt = await save({kind:'prompt',name:'编译优化',template:'逃逸分析如何消除堆分配？'})
  const custom = await chats('workflow-preview','--spec',JSON.stringify({...spec,values:['32','128'],providers:['chatgpt','grok']}))
  assert.deepEqual(custom.steps.map(s=>[s.value,s.providerId]),[['32','chatgpt'],['32','grok'],['128','chatgpt'],['128','grok']])
  assert.equal((await chats('list')).characters.length,0)
  await f.stop()
  await f.start()
  assert.equal((await library()).items.length,2)
  await assert.rejects(start(prompt))
  const run = await start(item)
  await assert.rejects(start(item))
  await f.until(async () => (await status()).state === 'completed','serial sends')
  const result = await status()
  assert.equal(result.id,run.id)
  assert.equal(result.completed,2)
  assert.equal(new Set(result.characterIds).size,2)
  const threads = await Promise.all(result.characterIds.map(id=>chats('get',id)))
  assert.notEqual(threads[0].sessionUrl,threads[1].sessionUrl)
  assert.deepEqual(threads.map(c=>c.rounds[0].prompt),['64 字节缓存行如何影响伪共享？（1/2）','128 字节缓存行如何影响伪共享？（2/2）'])
  const recent = (await chats('protocol-status')).vendorRateLimit.vendors.openai.recent
  const gap = recent[1].at-recent[0].at
  assert.ok(gap>=3000)
  console.log('PASS persisted prompts and workflows, preview, numbered fresh conversations, overlap rejection, gap ms',gap)
  const stopped = await start(item)
  await f.until(async() => (await status()).completed===1,'first reply')
  await chats('workflow-stop',stopped.id)
  await f.until(async()=>(await status()).state==='stopped','cancel')
  assert.equal((await status()).characterIds.length,1)
  await chats('workflow-delete',item.id,'--expected-revision','1')
  assert.equal((await chats('list')).characters.length,3)
  console.log('PASS cancel during cooldown and delete without losing chats')
} finally { await f.close() }
