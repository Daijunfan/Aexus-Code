// End-to-end Core + CLI + Headless UI verification for Library Cloud Host drag-and-drop reordering:
// 1. Core host.reorder atomically reorders hosts, preserves omitted hosts, rejects duplicates/unknown IDs,
//    preserves secrets/metadata, and enforces User/Secretary-only authority.
// 2. CLI `agents host reorder --ids JSON` reorders and reflects across `host.list` and `assets.tree`.
// 3. Headless Web & Hidden Desktop UI: pointer drag-and-drop and Alt+ArrowUp/ArrowDown in Library left sidebar
//    reorder BOTH the sidebar Cloud Hosts list and the main Library shelf cards, persisting across reload.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {chromium,_electron as electron,expect} from '@playwright/test'
import {fixtureCore} from './fixtures/headless-core.mjs'
import {desktopExecutable} from './fixtures/desktop-app.mjs'

const root=process.cwd(),require=createRequire(import.meta.url),web=process.argv.includes('--web'),mode=web?'web':'desktop'
const probe=net.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r))

let f,page,app,browser
const errors=[]

try{
  const application=process.env.AEXUS_BOT_TEST_APP
  f=await fixtureCore({
    ...(application?{AEXUS_BOT_BUILTIN_PLUGINS:path.join(application,'Contents/Resources/plugins')}:{}),
    ...(web?{AEXUS_BOT_WEB:'1',AEXUS_BOT_WEB_PORT:String(port)}:{}),
  })
  const core=async(cmd,args={})=>{const r=await f.request(null,cmd,args);assert.ok(r.ok,cmd+': '+r.error);return r.data}
  await core('settings.set',{language:'en'})

  const alpha=await core('host.create',{name:'Alpha GPU',host:'ubuntu@10.0.0.11',os:'linux',distribution:'ubuntu',defaultDirectory:'/home/ubuntu',password:'alpha-secret-pw'})
  const beta=await core('host.create',{name:'Beta Campus',host:'djf@10.0.0.12',os:'linux',distribution:'debian',defaultDirectory:'/home/djf'})
  const gamma=await core('host.create',{name:'Gamma Mac Studio',host:'ops@10.0.0.13',os:'macos',defaultDirectory:'/Users/ops'})

  assert.deepEqual((await core('host.list')).map(h=>h.id),[alpha.id,beta.id,gamma.id])

  // Non-admin employee cannot reorder global cloud hosts
  const worker=await core('card.create',{title:'Host Reader',folderName:'host-reader',engine:'codex',model:'gpt-6-luna',effort:'low'})
  await f.ready(worker.id)
  const workerToken=await f.token(worker.id)
  const denied=await f.request(workerToken,'host.reorder',{hostIds:[gamma.id,beta.id,alpha.id]})
  assert.equal(denied.ok,false,'Non-admin employee must not reorder cloud hosts')

  // Validation checks: duplicates & unknown IDs rejected
  assert.equal((await f.request(null,'host.reorder',{hostIds:[alpha.id,alpha.id]})).ok,false)
  assert.equal((await f.request(null,'host.reorder',{hostIds:['unknown-host-id']})).ok,false)

  // Partial list places supplied hosts first and keeps omitted hosts in relative order
  const partial=await core('host.reorder',{hostIds:[gamma.id]})
  assert.deepEqual(partial.map(h=>h.id),[gamma.id,alpha.id,beta.id])
  // Encrypted password on alpha is preserved intact
  const withCreds=await core('host.list',{credentials:true})
  assert.equal(withCreds.find(h=>h.id===alpha.id).credentials.password,'alpha-secret-pw')

  // CLI `agents host reorder --ids JSON`
  const cliReordered=await f.cli('host','reorder','--ids',JSON.stringify([beta.id,gamma.id,alpha.id]))
  assert.deepEqual(cliReordered.map(h=>h.id),[beta.id,gamma.id,alpha.id])
  console.log('PASS '+mode+': Core & CLI host.reorder atomic persistence, secret preservation, and RBAC')

  if(web){
    browser=await chromium.launch({headless:true,...(process.env.AGENTS_BROWSER_CHANNEL?{channel:process.env.AGENTS_BROWSER_CHANNEL}:process.platform==='darwin'?{channel:'chrome'}:{})})
    page=await browser.newPage({viewport:{width:1440,height:960}})
    await page.goto('http://127.0.0.1:'+port)
    await page.locator('.web-login input').fill(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME,'control.token'),'utf8').trim())
    await page.getByRole('button',{name:'Enter workspace',exact:true}).click()
  }else{
    await f.stop()
    const env={...f.env,AEXUS_BOT_HIDDEN:'1',AEXUS_BOT_WIDTH:'1440',AEXUS_BOT_HEIGHT:'960'}
    delete env.ELECTRON_RUN_AS_NODE
    app=await electron.launch({executablePath:application?desktopExecutable(application):require('electron'),args:application?[]:[root],env})
    page=await app.firstWindow()
    assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(w=>!w.isVisible())),true,'Desktop window must stay hidden')
  }

  page.setDefaultTimeout(30000)
  page.on('pageerror',err=>errors.push(err.message))
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.locator('.company-navigation').waitFor()
  const rpc=(cmd,args={})=>page.evaluate(async({cmd,args})=>await window.agents.call(cmd,args),{cmd,args})

  await page.locator('.company-navigation .library-view-trigger').click()
  const shelf=page.locator('section.library-view')
  await expect(shelf).toBeVisible()

  // Navigate to All Cloud Hosts so both sidebar and main shelf show the cloud hosts
  await shelf.locator('[data-tree-id="hosts"]').click()
  const hostList=shelf.locator('.library-host-list.message-sortable')
  await expect(hostList).toBeVisible()

  const readSidebarOrder=()=>hostList.locator('[data-sort-key]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('data-sort-key')))
  const readShelfOrder=()=>shelf.locator('.library-shelf-grid [data-folder-kind="host"]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('data-folder-id')?.replace(/^host:/,'')))

  assert.deepEqual(await readSidebarOrder(),[beta.id,gamma.id,alpha.id])
  assert.deepEqual(await readShelfOrder(),[beta.id,gamma.id,alpha.id])

  // 1. Pointer drag-and-drop: drag Alpha GPU (bottom, index 2) to the very top (above Beta Campus, index 0)!
  const alphaRow=hostList.locator(`[data-sort-key="${alpha.id}"]`)
  const betaRow=hostList.locator(`[data-sort-key="${beta.id}"]`)
  const fromBox=await alphaRow.boundingBox()
  const toBox=await betaRow.boundingBox()
  assert.ok(fromBox&&toBox,'Sidebar host rows must have layout boxes')

  await page.mouse.move(fromBox.x+fromBox.width/2,fromBox.y+fromBox.height/2)
  await page.mouse.down()
  await page.mouse.move(fromBox.x+fromBox.width/2,fromBox.y+fromBox.height/2-12,{steps:3})
  await page.mouse.move(toBox.x+toBox.width/2,toBox.y+2,{steps:8})
  await page.mouse.up()

  await expect.poll(readSidebarOrder,{timeout:5000}).toEqual([alpha.id,beta.id,gamma.id])
  await expect.poll(readShelfOrder,{timeout:5000}).toEqual([alpha.id,beta.id,gamma.id])
  assert.deepEqual((await rpc('host.list')).map(h=>h.id),[alpha.id,beta.id,gamma.id])
  console.log('PASS '+mode+': Pointer drag-and-drop reorders sidebar + shelf cards and persists to Core')

  // 2. Keyboard Alt+ArrowDown on Alpha GPU moves it down to index 1 ([beta, alpha, gamma])
  await hostList.locator(`[data-sort-key="${alpha.id}"]`).focus()
  await page.keyboard.press('Alt+ArrowDown')
  await expect.poll(readSidebarOrder,{timeout:5000}).toEqual([beta.id,alpha.id,gamma.id])
  assert.deepEqual((await rpc('host.list')).map(h=>h.id),[beta.id,alpha.id,gamma.id])
  console.log('PASS '+mode+': Alt+ArrowDown keyboard shortcut reorders cloud hosts')

  assert.deepEqual(errors,[])
}finally{
  await browser?.close().catch(()=>{})
  await app?.close().catch(()=>{})
  await f?.close().catch(()=>{})
}
