import assert from 'node:assert/strict'
import { launchIsolatedApp } from './fixtures/e2e-harness.mjs'

// Work entirely in a temporary profile. No prompts or model calls.
const web = process.argv.includes('--web')
const ui = await launchIsolatedApp({
  web, width: 1330, height: 840,
  env: { AEXUS_BOT_CHATS_FIXTURE: '1', AEXUS_BOT_CHATS_DISABLE_EXT: '1' },
  prepareSeed: async ({ f }) => {
    await f.cli('settings','set','--language','en')
    const names = ['Storage','Compiler','Database','Runtime','Network','Graphics','Kernel','Cache','Scheduler']
    const members = await Promise.all(names.map(name =>
      f.cli('chats','create','--name',name,'--provider-id','chatgpt','--effort','Extra High')))
    const targets = members.map(m => 'web:' + m.id)
    const preset = await f.cli('chats','board-save','--name','Architecture','--default-slots',
      JSON.stringify([{ providerId:'chatgpt', mode:'chat', effort:'Extra High', count:3 }]))
    const board = await f.cli('chats','board-save','--name','Systems','--targets',JSON.stringify(targets))
    return { board, preset, targets }
  },
})
const {page, f, seedResult:{board,preset,targets}} = ui
const click = async selector => {
  await page.locator(selector).waitFor({state:'visible',timeout:6500})
  if (web) await page.locator(selector).click({timeout:4500})
  else await f.cli('ui','click',selector)
}
const wait = selector => page.locator(selector).first().waitFor({state:'visible',timeout:6500})
const shot = async label => {
  if (process.env.E) await page.screenshot({path:process.env.E+'/'+(process.env.PHASE||'source')+'-'+label+'.png'})
}
const select = async id => {
  await click('[data-board-item="'+id+'"]')
  await wait('.chats-board-layout[data-board-id="'+id+'"]')
  await page.waitForTimeout(220)
}
const checkSidebar = async label => {
  const sidebar = page.locator('[data-chats-unified-sidebar]')
  const list = sidebar.locator('.chats-unified-list')
  const drawer = await page.locator('[data-board-sidebar-slots]').count()
  const bounds = await list.boundingBox()
  console.log(label, 'list height', bounds?.height, 'drawers', drawer)
  assert.equal(drawer,0)
  assert.equal(await list.count(),1)
  assert.equal(await sidebar.locator('[data-board-item="'+board.id+'"]').count(),1)
  assert.equal(await sidebar.locator('[data-board-item="'+preset.id+'"]').count(),1)
  assert.equal(await sidebar.locator('button[data-category-id="type:board"]').count(),1)
  const footer = await sidebar.locator('.chats-sidebar-footer').boundingBox()
  assert.ok(Math.abs(footer.y-bounds.y-bounds.height)<12,'List must extend to the account footer')
}
try {
  await click('[data-view-id="chats"]')
  const categories = (await f.cli('chats','category-list')).unified
  assert.deepEqual(categories.map(c=>c.id), ['type:web','type:board'])
  assert.equal(await page.locator('#chats-tab-dot-grok,#chats-panel-dot-grok,[data-chats-row-kind="dot-grok"]').count(),0)
  await click('[data-chats-unified-new]')
  await wait('[data-chats-new-web]')
  assert.doesNotMatch((await page.locator('[role=menuitem]').allInnerTexts()).join(' '),/Cloud Bots|Grok group|Chrome bot session/i)
  await page.keyboard.press('Escape')
  await click('#chats-tab-board')
  await wait('#chats-tab-board[aria-pressed="true"]')
  await select(board.id)
  await wait('[data-board-card]')
  assert.equal(await page.locator('[data-board-card]').count(),9)
  await shot('members')
  await checkSidebar('Board with nine sessions')
  await click('.chats-board-count-badge')
  await wait('[data-board-config-modal]')
  await click('.chats-board-modal-close')
  await select(preset.id)
  await checkSidebar('Board with launch slots')
  await click('.chats-category-all')
  await wait('.chats-category-all[aria-pressed="true"]')
  await select(board.id)
  await checkSidebar('Board in All')
  await wait('.chats-category-all[aria-pressed="true"]')
  await click('#chats-tab-board')
  await wait('#chats-tab-board[aria-pressed="true"]')
  await ui.setViewport(940,690)
  await select(board.id)
  await shot('narrow')
  await checkSidebar('Narrow board')
  const menu = '[data-board-card-menu="'+targets[0]+'"]'
  assert.ok(await page.locator(menu).evaluate(el => {
    const r = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2))
  }), 'Member controls must be visible and unobstructed in a narrow window')
  await click(menu)
  await click('[data-board-card-open="'+targets[0]+'"]')
  await wait('#chats-panel-web:not([hidden]) #prompt-input')
  if(!web){
    assert.equal((await f.cli('view','select','chats','--subpage','dot-grok')).kind,'messages')
    await wait('[data-view-id="messages"]')
    assert.equal((await f.cli('view','open','chats','--subpage','dot-grok')).kind,'messages')
    const back=await f.cli('view','select','chats')
    assert.equal(back.kind,'chats')
    assert.notEqual(back.chatsSubpage,'dot-grok')
  }
  await ui.assertHiddenWindows()
  assert.deepEqual(ui.errors,[])
  console.log('PASS one directory, nine cards, preset, All, narrow layout, editing and opening a member')
} catch (error) {
  await shot('error')
  console.error(ui.errors)
  throw error
} finally { await ui.cleanClose() }
