// Identical excerpts from different chats must remain distinguishable and open the original message.
import assert from 'node:assert/strict'
import {expect} from '@playwright/test'
import {launchIsolatedApp} from './fixtures/e2e-harness.mjs'
import {directEntry,writeDirectLedger} from './fixtures/direct-ledger.mjs'

const names=['Rhea Lin','Nolan Cao']
const ui=await launchIsolatedApp({
  web:process.argv.includes('--web'),
  prepareSeed:async({f,home})=>{
    await f.cli('settings','set','--language','en')
    const cards=[]
    for(const name of names)cards.push(await f.create(name))
    await f.stop()
    for(const {id} of cards){
      writeDirectLedger(home,id,Array.from({length:30},(_,i)=>directEntry({
        id:id+'_m'+i,sequence:i+1,createdAt:1700000000000+i,author:{kind:'agent',employeeId:id},
        text:i===15?'Borealis telescope data · 观测报告':'Observation '+i,
      })))
    }
    await f.start()
    return cards
  },
})
try{
  const {page,seedResult:cards}=ui
  await page.locator('.company-navigation').getByRole('button',{name:'Bots',exact:true}).click()
  const search=page.getByRole('textbox',{name:'Search conversations',exact:true})
  await search.fill('Rhea')
  await page.locator('.message-contact').filter({hasText:names[0]}).click()
  await page.locator('.message-thread-actions [aria-label="Search conversation"]').click()
  const find=page.getByLabel('Find in conversation',{exact:true})
  await find.fill('观测')
  await expect(page.locator('[data-search-match="true"]')).toContainText('Borealis')
  await find.press('Escape')
  await search.fill('Borealis')
  if(ui.web)await search.press('Enter')
  else await page.locator('.message-search-history').click()
  const results=page.locator('.library-search-hit[data-search-domain="conversations"]')
  await expect(results).toHaveCount(2)
  for(const name of names)await expect(results.filter({hasText:name})).toHaveCount(1)
  await results.filter({hasText:names[1]}).click()
  await expect(search).toHaveValue('')
  await expect(page.locator('.message-thread-header')).toContainText(names[1])
  await expect(page.locator('[data-chat-item="'+cards[1].id+'_m15"]')).toBeInViewport()
  assert.equal((await ui.call('messenger.search',{query:'Borealis'})).total,2)
  await ui.assertHiddenWindows()
  assert.deepEqual(ui.errors,[])
  console.log('PASS filtered inbox, Unicode thread search, distinct conversation results and original message navigation')
}finally{await ui.cleanClose()}
