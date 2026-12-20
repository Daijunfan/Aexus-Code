// Exercise the real application through its public CLI. No existing profiles, accounts or live model calls.
import assert from 'node:assert/strict'
import { launchIsolatedApp } from './fixtures/e2e-harness.mjs'
const ui = await launchIsolatedApp({env:{AEXUS_BOT_CHATS_FIXTURE:'1',AEXUS_BOT_CHATS_DISABLE_EXT:'1'},prepareSeed:async({f})=>{
  await f.cli('settings','set','--language','en')
  const create = name => f.cli('chats','create','--name',name,'--provider-id','chatgpt')
  return [await create('Concurrency'),await create('Storage')]
}})
const {page,f,seedResult:[a,b]} = ui
const click = selector => f.cli('ui','click',selector)
const open = c => click('[data-character-id="'+c.id+'"]')
const wait = selector => page.locator(selector).first().waitFor({state:'visible',timeout:6500})
const shot = name => process.env.E && page.screenshot({path:process.env.E+'/'+name+'.png'})
const input = '#prompt-input'
const send = '.chats-send-controls .chats-new-btn'
const q1 = 'PostgreSQL 的快照隔离为什么不能阻止写偏斜？'
const q2 = 'WAL 和 doublewrite buffer 解决的故障有什么区别？'
try {
  assert.equal((await f.cli('status')).home,ui.home)
  assert.equal(await page.locator('[data-view-id="library"]').count(),0)
  await click('[data-view-id="chats"]')
  await wait('[data-character-id="'+a.id+'"]')
  await open(a)
  await wait(input)
  await f.cli('ui','type',input,q1)
  await open(b)
  await f.cli('ui','type',input,q2)
  await open(a)
  await wait(send+':enabled')
  await click(send)
  await open(b)
  await wait(send+':enabled')
  await click(send)
  for (const [char,prompt] of [[a,q1],[b,q2]]) {
    const reply = await f.until(async()=>{
      const r = (await f.cli('chats','get',char.id)).rounds.at(-1)
      if (r?.status==='error') throw Error(r.error)
      return r?.status==='done' && r
    }, 'conversation reply')
    assert.equal(reply.prompt,prompt)
    assert.ok(reply.assistantText.includes(prompt))
  }
  const events = (await f.cli('chats','protocol-status')).vendorRateLimit.vendors.openai.recent
  assert.equal(events.length,2)
  const gap = events[1].at-events[0].at
  assert.ok(gap>=500)
  console.log('PASS hidden desktop, draft isolation and both replies, dispatch gap ms',gap)
  await wait('[data-round-status="done"]')
  await shot('chats')
  await f.cli('view','open','settings')
  await wait('[data-settings-tab="library"]')
  await click('[data-settings-tab="library"]')
  await wait('.library-view')
  await page.waitForTimeout(350)
  const assertLibrary = async () => {
    const bounds = await page.locator('#settings-library-panel .library-content').boundingBox()
    const parent = await page.locator('#settings-library-panel').boundingBox()
    assert.ok(bounds && parent && bounds.width > 260 && bounds.x + bounds.width <= parent.x + parent.width + 1,JSON.stringify({bounds,parent}))
  }
  await assertLibrary()
  await shot('library')
  await ui.setViewport(900,680)
  await page.waitForTimeout(320)
  await assertLibrary()
  await shot('library-narrow')
  await ui.setViewport(1440,900)
  await f.cli('view','close')
  await wait('.chats-web-subpage')
  const direct = await f.cli('view','open','settings','--setting','library')
  assert.equal(direct.kind,'settings')
  assert.equal(direct.settings,'library')
  await wait('#settings-library-panel .library-content')
  await f.cli('view','close')
  await wait('.chats-web-subpage')
  await f.cli('view','select','chats','--subpage','board')
  await wait('.chats-board-subpage, [data-chats-subpage="board"], .chats-board')
  await shot('board')
  await ui.assertHiddenWindows()
  assert.deepEqual(ui.errors,[])
  console.log('PASS Settings → Library, return to Chats, Board, all windows hidden')
} catch(error) {
  console.log(ui.errors, (await page.locator('body').innerText()).slice(-620))
  await shot('error')
  throw error
} finally { await ui.cleanClose() }
