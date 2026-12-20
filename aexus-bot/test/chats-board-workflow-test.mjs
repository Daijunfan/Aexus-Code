import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'
import { findFreePort } from './fixtures/e2e-harness.mjs'
import { E2EChatsHarness, REPO_ROOT } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const desktop = process.argv.includes('--desktop')
const h = new E2EChatsHarness()
const site = `<main><h1>Dot</h1><article data-dot-message data-message-id="old"><p>Earlier bulletin</p></article>
<form><textarea></textarea><input type="file" multiple hidden><button type="button" aria-label="Send message">Send</button></form><script>
const form=document.querySelector('form'),field=form.querySelector('textarea')
let turn=0, pendingImage=null
window.receivedImages=[]
function addImage(file) {
  if(!file)return
  pendingImage=file
  form.querySelector('img')?.remove()
  const img=new Image();img.src=URL.createObjectURL(file);img.alt=file.name;img.width=96;img.height=64;form.append(img)
}
field.addEventListener('paste',e=>{if(e.clipboardData.files.length){e.preventDefault();addImage(e.clipboardData.files[0])}})
form.querySelector('input[type=file]').onchange=e=>addImage(e.target.files[0])
function row(role,id,text){let a=document.createElement('article');a.dataset.messageId=id;if(role==='bot')a.dataset.dotMessage='';a.textContent=text;form.before(a);return a}
form.querySelector('button').onclick=()=>{
  const value=field.value.trim();if(!value&&!pendingImage)return;field.value='';turn++;
  const user=row('user','user-'+turn,value)
  if(pendingImage){const file=pendingImage;pendingImage=null;user.append(form.querySelector('img'));file.arrayBuffer().then(bytes=>crypto.subtle.digest('SHA-256',bytes)).then(h=>window.receivedImages.push({name:file.name,sha256:[...new Uint8Array(h)].map(n=>n.toString(16).padStart(2,'0')).join('')}))}
  const r=row('bot','bot-'+turn,'Reading '+value);
  const stop=document.createElement('button');stop.dataset.testid='stop-button';stop.textContent='Stop';form.append(stop)
  window.finishReply=()=>{stop.remove();r.textContent='Answer to '+value;const canvas=document.createElement('canvas');
    canvas.width=200;canvas.height=100;const ctx=canvas.getContext('2d');ctx.fillStyle='#348456';ctx.fillRect(0,0,200,100)
    const img=new Image();img.alt='Result';img.src=canvas.toDataURL();r.append(img)}
}
</script></main>`
let chrome
try {
  await h.start({withExt:false,web:!desktop,envOverrides:{AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR:h.makeTempDir()}})
  const call=async(cmd,args={})=>{const r=await h.rpc(cmd,args);assert.ok(r.ok,r.error);return r.data}
  await call('settings.set',{language:'en'})
  const surface=desktop?await h.launchElectron():await h.launchWeb()
  const {page}=surface
  const source=h.makeTempDir()
  await fs.cp(process.env.AEXUS_BOT_TEST_EXTENSION_DIR||path.join(REPO_ROOT,'resources/chrome-extension'),source,{recursive:true})
  const bg=path.join(source,'background.js')
  await fs.writeFile(bg,(await fs.readFile(bg,'utf8')).replace('const DEFAULT_WS_PORT = 19528;',`const DEFAULT_WS_PORT = ${await findFreePort()};`))
  chrome=await chromium.launchPersistentContext(h.makeTempDir(),{channel:'chromium',headless:true,args:[`--disable-extensions-except=${source}`,`--load-extension=${source}`]})
  await chrome.route('https://**/*',route=>route.fulfill({contentType:'text/html',body:site}))
  const worker=chrome.serviceWorkers()[0]??await chrome.waitForEvent('serviceworker')
  await worker.evaluate(port=>chrome.storage.local.set({wsPort:port}),h.extPort)
  await expect.poll(async()=>(await call('chats.status')).extensionConnected,{timeout:15000}).toBe(true)
  const web=await call('chats.create',{providerId:'fixture',name:'Web member'})
  const dot=await call('bot.browser-link',{provider:'dots',name:'Dot member',url:'https://chatgpt.com/dots/test-board'})
  await call('bot.refresh',{id:dot.id})
  await h.openNavView(page,'chats')
  await page.locator('[data-chats-subpage="board"]').click()
  await page.locator('[data-board-create]').click()
  await expect(page.locator('.chats-board-modal')).toHaveCount(0)
  await page.locator('[data-board-empty-add="true"]').click()
  const dialog=page.locator('.chats-board-modal')
  await dialog.getByLabel('Board Name').fill('Workflows')
  await dialog.getByRole('button',{name:'Select All',exact:true}).click()
  await dialog.getByRole('button',{name:'Save Changes'}).click()
  const input=page.locator('.chats-board-composer-input')
  const card=id=>page.locator(`[data-board-card="${id}"]`)
  const botCard=card('bot:'+dot.id),webCard=card('web:'+web.id)
  await input.fill('draft only for Workflows')
  await page.locator('[data-board-item]').filter({hasText:'Default Board'}).click()
  await expect(input).toHaveValue('')
  await page.locator('[data-board-item]').filter({hasText:'Workflows'}).click()
  await expect(input).toHaveValue('draft only for Workflows')
  // Hold the web acknowledgement so a separate conversation finishes before the Board knows its runId.
  let release
  const held=new Promise(resolve=>{release=resolve})
  if (!desktop) await page.route('**/api/rpc',async route=>{
    const body=route.request().postDataJSON()
    if(body.cmd!=='chats.send'||body.args.prompt!=='Board first')return route.continue()
    const res=await route.fetch();await held;await route.fulfill({response:res})
  })
  await input.fill('Board first');await input.press('Enter')
  const provider=chrome.pages().find(p=>p.url().includes('/dots/test-board'))
  await expect.poll(async()=>(await call('chats.get',{id:web.id})).rounds.at(-1)?.status).toBe('done')
  await call('chats.send',{characterIds:[web.id],prompt:'Separate private prompt'})
  await expect(webCard).not.toContainText('Separate private prompt')
  release()
  await expect(webCard.locator('.chats-board-turn-reply')).toContainText('Board first')
  await expect(botCard.locator('.chats-board-turn-reply')).toContainText('Reading Board first',{timeout:12000})
  await expect(botCard).not.toContainText('Earlier bulletin')
  await page.reload()
  await expect(botCard.locator('.chats-board-status-pill')).toHaveClass(/is-streaming/)
  await provider.evaluate(()=>window.finishReply())
  await expect(botCard.locator('.chats-board-status-pill')).toHaveClass(/is-done/,{timeout:12000})
  await expect(botCard).toContainText('Answer to Board first')
  await expect.poll(()=>botCard.locator('.message-photo img').evaluate(i=>i.naturalWidth)).toBe(200)
  await botCard.locator('.message-photo').click()
  await expect(page.locator('.message-image-viewport img').first()).toBeVisible()
  await page.keyboard.press('Escape')
  await page.reload()
  await expect(botCard).toContainText('Answer to Board first')
  await expect(webCard).not.toContainText('Separate private prompt')
  await expect(page.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(2)
  await webCard.getByRole('button',{name:'Retry this AI'}).click()
  await expect.poll(async()=>(await call('chats.get',{id:web.id})).rounds.length).toBe(3)
  await expect(page.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(2)
  assert.equal((await call('direct.history',{employee:dot.id})).items.filter(m=>m.role==='user').length,1)
  const hash=await input.evaluate(async el=>{
    const canvas=document.createElement('canvas');canvas.width=96;canvas.height=64
    const ctx=canvas.getContext('2d');ctx.fillStyle='#078a4d';ctx.fillRect(0,0,96,64)
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'))
    const data=new DataTransfer();data.items.add(new File([blob],'board-swatch.png',{type:'image/png'}))
    el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}))
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))].map(b=>b.toString(16).padStart(2,'0')).join('')
  })
  const draft=page.locator('.chats-board-draft-images [data-attachment-name="board-swatch.png"]')
  await expect(draft.locator('img')).toBeVisible()
  await page.locator('[data-board-item]').filter({hasText:'Default Board'}).click()
  await expect(draft).toBeHidden()
  await page.locator('[data-board-item]').filter({hasText:'Workflows'}).click()
  await page.reload()
  await expect(draft).toBeVisible()
  await expect(input).toHaveValue('')
  await expect(page.getByRole('button',{name:'Broadcast',exact:true})).toBeEnabled()
  await input.press('Enter')
  await expect(draft).toBeHidden()
  await expect.poll(()=>provider.evaluate(()=>window.receivedImages),{timeout:20000}).toEqual([{name:'board-swatch.png',sha256:hash}])
  await provider.evaluate(()=>window.finishReply())
  await expect(botCard.locator('.chats-board-status-pill')).toHaveClass(/is-done/)
  const latest=async()=>(await call('chats.get',{id:web.id})).rounds.at(-1)
  await expect.poll(async()=>(await latest()).attachments.map(f=>f.name)).toEqual(['board-swatch.png'])
  const staged=(await latest()).attachments[0]
  const unavailable = await h.rawApiCall(null,'chats.attachment-to-bot',{attachmentId:staged.id,groupId:'cg_unlinked'})
  assert.equal(unavailable.ok,false)
  await expect.poll(()=>botCard.locator('.chats-board-sent-images .message-photo img').last().evaluate(img=>img.naturalWidth)).toBe(96)

  const sent=webCard.locator('[data-chats-sent-image]').last()
  await expect.poll(()=>sent.evaluate(img=>img.naturalWidth)).toBe(96)
  await sent.click()
  await expect(page.locator('[data-board-photo] img')).toHaveAttribute('alt','board-swatch.png')
  await page.keyboard.press('Escape')
  await page.reload()
  await expect(webCard.locator('[data-chats-sent-image]')).toHaveCount(1)
  await webCard.getByRole('button',{name:'Retry this AI'}).click()
  await expect.poll(async()=>(await call('chats.get',{id:web.id})).rounds.filter(r=>r.attachments.some(f=>f.id===staged.id)&&r.status==='done').length).toBe(2)
  assert.equal(await provider.evaluate(()=>window.receivedImages.length),1)
  await botCard.getByRole('button',{name:'Retry this AI'}).click()
  await expect.poll(()=>provider.evaluate(()=>window.receivedImages),{timeout:18000}).toEqual([{name:'board-swatch.png',sha256:hash},{name:'board-swatch.png',sha256:hash}])
  await provider.evaluate(()=>window.finishReply())
  await expect(botCard.locator('.chats-board-status-pill')).toHaveClass(/is-done/)
  console.log('PASS Board image-only paste, scoped draft reload, Web AI and native Bot original uploads, gallery and per-member retries')

  // A native clarification from this Board round stays visible on reopening the Board.
  await page.evaluate(key => new Promise((resolve,reject) => {
    const request = indexedDB.open('aexus.chats-board-history',1)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction('turns','readwrite'), table = tx.objectStore('turns')
      const list = table.getAll()
      list.onsuccess = () => {
        const record = list.result.find(entry => entry.turn.prompt === 'Board first')
        record.turn.results[key].researchState = {stage:'clarifying',questions:['Which sources should I prioritize?']}
        table.put(record)
      }
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); reject(tx.error) }
    }
  }),'web:'+web.id)
  await page.reload()
  await expect(webCard.locator('[data-research-stage="clarifying"]')).toContainText('Which sources should I prioritize?')
  await webCard.getByRole('button',{name:'Continue research in chat'}).click()
  await expect(page.locator('[data-chats-subpage="web"]')).toHaveAttribute('aria-selected','true')
  await expect(page.locator('.chats-focus-scroll')).toContainText('Separate private prompt')
  await page.locator('[data-chats-subpage="board"]').click()

  await page.getByRole('button',{name:'Clear',exact:true}).click()
  await expect(page.locator('.chats-board-turn')).toHaveCount(0)
  await page.reload()
  await expect(input).toBeVisible();await expect(page.locator('.chats-board-turn')).toHaveCount(0)
  if(desktop)await surface.assertHidden()
  assert.deepEqual(h.pageErrors,[])
  console.log('PASS mixed Board, scoped drafts, track exact sends, resume on reload, Cloud Bot streaming and image gallery, targeted retry and durable clear')
} finally {await chrome?.close();await h.teardown()}
