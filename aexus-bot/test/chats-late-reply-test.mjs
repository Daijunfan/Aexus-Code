import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const h = new E2EChatsHarness()
const call = async (cmd,args) => {
  const result = await h.rpc(cmd,args)
  assert.ok(result.ok,result.error)
  return result.data
}
try {
  await h.start({web:true,withExt:true,strictExt:true})
  const url = 'https://gemini.google.com/app/late-reply'
  const otherUrl = 'https://gemini.google.com/app/repeated-prompt'
  const a = await call('chats.create',{name:'Recover original',providerId:'gemini',sessionUrl:url})
  const b = await call('chats.create',{name:'Repeated prompt',providerId:'gemini',sessionUrl:otherUrl})
  const file = await call('chats.attachment-upload',{name:'original.txt',dataBase64:Buffer.from('retained').toString('base64')})
  const now = new Date().toISOString()
  const round = (id,location,status,assistantText) => ({
    id,prompt:'Same question',sessionUrl:location,status,assistantText,
    error:status==='error'?'Google Gemini 已收到消息，但尚未返回完整回复。请查看对应网页会话。':undefined,
    attachments:[],createdAt:now,updatedAt:now,
  })
  const failed = {...round('cr_late',url,'error',''), attachments:[file]}
  const originals = [{c:a,rounds:[failed]},{c:b,rounds:[
    round('cr_prior',otherUrl,'done','First answer'),round('cr_again',otherUrl,'error',''),
  ]}]
  await h.core.stop()
  for (const {c,rounds} of originals) {
    const name=path.join(h.home,'chats-web',c.id+'.json')
    const stored=JSON.parse(await fs.readFile(name,'utf8'))
    await fs.writeFile(name,JSON.stringify({...stored,rounds}))
  }
  h.mockExt.seedChromeConversations('gemini', [
    {id:'late',title:'Late reply',url,history:[{role:'user',text:'Same question'},{role:'assistant',text:'Saved final answer'}]},
    {id:'prior',title:'Prior reply',url:otherUrl,history:[{role:'user',text:'Same question'},{role:'assistant',text:'First answer'}]},
  ])
  await h.core.start()
  await h.mockExt.waitForConnection(10000)
  const {page}=await h.launchWeb()
  await h.openNavView(page,'chats')
  await page.locator('[data-character-id="'+a.id+'"] .chats-character-open').click()
  await expect(page.locator('.chats-focus-scroll [data-round-status="done"]')).toContainText('Saved final answer',{timeout:18000})
  const saved=(await call('chats.get',{id:a.id})).rounds
  assert.equal(saved.length,1)
  assert.equal(saved[0].id,failed.id)
  assert.equal(saved[0].createdAt,failed.createdAt)
  assert.equal(saved[0].attachments[0].id,file.id)
  assert.equal(saved[0].error,undefined)
  await page.locator('[data-character-id="'+b.id+'"] .chats-character-open').click()
  await expect(page.locator('.chats-focus-scroll [data-round-status="error"]')).toBeVisible()
  await expect.poll(()=>h.mockExt.getRecordedRpcs(e=>e.op==='extractHistory').length).toBeGreaterThan(1)
  assert.equal((await call('chats.get',{id:b.id})).rounds.at(-1).status,'error')
  assert.equal(h.mockExt.getRecordedRpcs(e=>e.op==='injectAndSubmit').length,0)
  console.log('PASS exact late reply restored in place, attachment and identity retained, repeated prompt and previous reply stayed separate')
} finally { await h.teardown() }
