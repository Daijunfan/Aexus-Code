import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fixtureCore } from './fixtures/headless-core.mjs'

const f = await fixtureCore({ AEXUS_BOT_CHATS_FIXTURE: '1', AEXUS_BOT_CHATS_DISABLE_EXT: '1' })
const chats = (...args) => f.cli('chats', ...args)
const create = (name, provider='chatgpt') => chats('create','--name',name,'--provider-id',provider)
const ask = (ids, prompt) => chats('send','--characters',JSON.stringify(ids),'--prompt',prompt)
const question = 'PostgreSQL 的可串行化隔离为什么仍需要应用层重试？'
try {
  const {providers, relayMode} = await chats('status')
  assert.equal(relayMode,'fixture')
  assert.ok(providers.some(p=>p.id==='chatgpt'))
  const {id:a} = await create('数据库')
  const {id:b} = await create('文件系统')
  const {id:c} = await create('分布式系统','deepseek')
  const [first,second] = await Promise.all([ask([a,b,c],question),ask([a],'谓词锁怎样发现写偏斜？')])
  assert.ok([...first.results,...second.results].every(item=>item.ok))
  const metrics = (await chats('protocol-status')).vendorRateLimit
  const slots = metrics.vendors.openai.recent
  const gaps = slots.slice(1).map((s,i)=>s.at-slots[i].at)
  assert.equal(slots.length,3)
  assert.ok(gaps.every(t=>t>=500))
  assert.ok(Math.abs(slots[0].at-metrics.vendors.deepseek.recent[0].at)<500)
  console.log('PASS CLI 3 conversations, concurrent sends, same-vendor gaps in ms',gaps)
  const group = await chats('group-save','--name','存储引擎','--members',JSON.stringify([a,b]))
  const replies = await chats('group-send',group.id,'--prompt','LSM 树的分层压缩如何影响读放大？')
  assert.equal(replies.results.filter(r=>r.ok).length,2)
  const all = (await chats('protocol-status')).vendorRateLimit.vendors.openai.recent
  assert.equal(all.length,5)
  assert.ok(all.slice(1).every((s,i)=>s.at-all[i].at>=500))
  console.log('PASS group replies, continuous gap in ms',all.slice(3).map((s,i)=>s.at-all[i+2].at))
  const dataBase64 = Buffer.from('EXPLAIN (ANALYZE, BUFFERS) SELECT 1;').toString('base64')
  const file = await chats('attachment-upload','--name','plan.sql','--data-base64',dataBase64)
  const doc = await chats('send','--characters',JSON.stringify([b]),'--prompt','执行计划中的 shared hit 和 read 有什么区别？','--attachments',JSON.stringify([file.id]))
  assert.ok(doc.results[0].ok)
  const before = await chats('get',a)
  assert.equal(before.rounds.length,2)
  assert.ok(before.sessionUrl)
  await f.stop()
  fs.renameSync(path.join(f.env.AEXUS_BOT_HOME,'chats-web/index.json'),path.join(f.temp,'missing-index.json'))
  await f.start()
  const list = await chats('list')
  assert.ok(list.characters.some(c=>c.id===a))
  const read = await chats('attachment-read',b,'--round-id',doc.roundIds[b],'--attachment-id',file.id)
  assert.equal(read.dataBase64,dataBase64)
  console.log('PASS missing index rebuilt and attachment bytes preserved')
  const after = await chats('get',a)
  assert.deepEqual(after.rounds,before.rounds)
  assert.equal(before.sessionUrl, after.sessionUrl)
  const next = await ask([a],'如果只重试提交阶段会怎样？')
  assert.equal(next.results[0].sessionUrl,before.sessionUrl)
  assert.equal((await chats('get',a)).rounds.length,3)
  await chats('new-chat',a)
  const archived = (await chats('list')).characters.find(c=>c.sessionUrl===before.sessionUrl)
  assert.equal((await chats('get',archived.id)).rounds.length,3)
  console.log('PASS restart, reopen thread, continuation and local archive')
} finally { await f.close() }
