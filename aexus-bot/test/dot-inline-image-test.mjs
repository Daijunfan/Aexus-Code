import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'
import { findFreePort } from './fixtures/e2e-harness.mjs'
import { E2EChatsHarness, REPO_ROOT } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const h = new E2EChatsHarness()
const desktop = process.argv.includes('--desktop')
const url = 'https://chatgpt.com/dots/fixture-inline-image'
const body = `<main><h1>Dot</h1><article data-dot-message data-message-id="dot-news"><div><p>News bulletin</p><p>Caption and <a href="https://example.com/">source</a></p></div><footer data-message-timestamp="1796096097499">11:34</footer></article><textarea></textarea></main>`
let chrome
try {
  await h.start({withExt:false,web:!desktop,envOverrides:{AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR:h.makeTempDir()}})
  const call = async (cmd,args={}) => { const r=await h.rpc(cmd,args); assert.ok(r.ok,r.error); return r.data }
  const surface=desktop ? await h.launchElectron() : await h.launchWeb()
  const ext=h.makeTempDir()
  await fs.cp(process.env.AEXUS_BOT_TEST_EXTENSION_DIR || path.join(REPO_ROOT,'resources/chrome-extension'),ext,{recursive:true})
  const bg=path.join(ext,'background.js')
  await fs.writeFile(bg,(await fs.readFile(bg,'utf8')).replace('const DEFAULT_WS_PORT = 19528;',`const DEFAULT_WS_PORT = ${await findFreePort()};`))
  chrome=await chromium.launchPersistentContext(h.makeTempDir(),{channel:'chromium',headless:true,args:[`--disable-extensions-except=${ext}`,`--load-extension=${ext}`]})
  await chrome.route('https://**/*',route=>route.fulfill({contentType:'text/html',
    body:'<html><body><script>setTimeout(() => document.body.innerHTML = '+JSON.stringify(body)+', 1500)</script></body></html>'}))
  const worker=chrome.serviceWorkers()[0]??await chrome.waitForEvent('serviceworker')
  await worker.evaluate(port=>chrome.storage.local.set({wsPort:port}),h.extPort)
  await expect.poll(async()=>(await call('chats.status')).extensionConnected,{timeout:15000}).toBe(true)
  const group=await call('bot.browser-link',{provider:'dots',name:'Dot',url:url+'#_r_skip_'})
  assert.equal(group.bot.browserUrl,url)
  await call('bot.refresh',{id:group.id})
  const history=async()=>(await call('direct.history',{employee:group.id})).items
  const [before]=await history()
  assert.ok(before);assert.equal(before.images?.length??0,0)
  const provider=chrome.pages().find(p=>p.url()===url)
  await provider.evaluate(async ()=>{
    const canvas=document.createElement('canvas');canvas.width=400;canvas.height=200
    const ctx=canvas.getContext('2d');ctx.fillStyle='#168400';ctx.fillRect(0,0,400,200)
    const photo=new Image();photo.src=URL.createObjectURL(await new Promise(resolve=>canvas.toBlob(resolve)));photo.alt='Hearing photo'
    const button=document.createElement('button');button.append(photo)
    document.querySelector('article>div').append(button)
    const avatar=new Image(20,20);avatar.src=photo.src;avatar.className='avatar';document.querySelector('article>div').append(avatar)
    await photo.decode()
  })
  await call('bot.refresh',{id:group.id})
  const items=await history();assert.equal(items.length,1)
  const [row]=items;assert.equal(row.id,before.id);assert.equal(row.directSequence,before.directSequence)
  assert.equal(row.images.length,1)
  await provider.evaluate(()=>document.querySelector('article button').remove())
  await call('bot.refresh',{id:group.id})
  assert.deepEqual((await history())[0].images,row.images,'An incomplete DOM refresh must keep a saved photo')
  await chrome.close();chrome=undefined
  const photo=await call('chat.file',{id:group.id,path:row.images[0],operation:'image'})
  assert.equal(photo.mimeType,'image/webp');assert.equal(Buffer.from(photo.data,'base64').toString('ascii',8,12),'WEBP')
  const {page}=surface
  await h.openNavView(page,'chats');await page.locator('[data-chats-subpage="dot-grok"]').click()
  await page.locator(`button[data-chat="${group.id}"]`).click()
  const thumb=page.locator('.message-photo img').first()
  await expect.poll(()=>thumb.evaluate(el=>el.naturalWidth),{timeout:12000}).toBe(400)
  await thumb.click()
  await expect.poll(()=>page.locator('.message-image-viewport>img').first().evaluate(el=>el.naturalHeight)).toBe(200)
  if (desktop) await surface.assertHidden()
  console.log('PASS existing Dot row updated in place, one published photo, offline thumbnail and gallery')
} finally { await chrome?.close();await h.teardown() }
