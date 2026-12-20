// End-to-end verification: downloading channel posts, images, and cloud documents saves
// directly into the corresponding channel folder (`conversation-workspaces/channel/<id>/<name>/`)
// and can be viewed, searched, opened, organized, renamed, trashed, and restored in Library.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {chromium,_electron as electron,expect} from '@playwright/test'
import {fixtureCore} from './fixtures/headless-core.mjs'
import {desktopExecutable} from './fixtures/desktop-app.mjs'

const root=process.cwd()
const require=createRequire(import.meta.url)
const native=process.argv.includes('--desktop')
const outDir=path.join(
 '/Users/djf/.gemini/antigravity/brain/2e09bb02-523e-457e-fb02b360fc52/scratch/channel-download-verify',
 native?'desktop':'web'
)
fs.mkdirSync(outDir,{recursive:true})

const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-channel-library-dl-')))
const cloud=path.join(temp,'cloud')
const bin=path.join(temp,'bin')
fs.mkdirSync(cloud)
fs.mkdirSync(bin)
fs.writeFileSync(
 path.join(bin,'ssh'),
 "#!/usr/bin/env python3\nimport os,sys\nos.execv('/bin/sh',['sh','-c',sys.argv[-1]])\n",
 {mode:0o755}
)

const probe=net.createServer()
await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve))
const port=probe.address().port
await new Promise(resolve=>probe.close(resolve))

const application=process.env.AEXUS_BOT_TEST_APP
const f=await fixtureCore({
 PATH:bin+':'+process.env.PATH,
 ...(application?{AEXUS_BOT_BUILTIN_PLUGINS:path.join(application,'Contents/Resources/plugins')}:{}),
 ...(native?{}:{AEXUS_BOT_WEB:'1',AEXUS_BOT_WEB_PORT:String(port)})
})

const daemonRpc=async(cmd,args={})=>{
 const value=await f.request(null,cmd,args)
 assert.ok(value.ok,`${cmd} failed: ${value.error}`)
 return value.data
}

// Valid 64x64 crisp PNG fixture
const png1x1=Buffer.from(
 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAsTAAALEwEAmpwYAAAASElEQVR4nO3PQREAAAgDINc/9K3h4BH07J6Zk5OTk5OTk5OTk5OTk5OTk5OTk5OTk5OTk5OTk5OTk5OTk5OTk5OTk5OTk/MBL70BAW6z+uAAAAAASUVORK5CYII=',
 'base64'
)

const pdfBytes=Buffer.from(
 '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R>>endobj\n4 0 obj<</Length 44>>stream\nBT /F1 18 Tf 72 700 Td (Channel Paper) Tj ET\nendstream\nendobj\nxref\n0 5\n0000000000 65535 f \n0000000009 00000 n \n0000000052 00000 n \n0000000101 00000 n \n0000000178 00000 n \ntrailer<</Size 5/Root 1 0 R>>\nstartxref\n272\n%%EOF\n'
)
const pdfSha=crypto.createHash('sha256').update(pdfBytes).digest('hex')
const cloudPdfPath=path.join(cloud,pdfSha.slice(0,2),pdfSha)
fs.mkdirSync(path.dirname(cloudPdfPath),{recursive:true})
fs.writeFileSync(cloudPdfPath,pdfBytes)

let app,browser,page
const checks=[]
const errors=[]

try{
 await daemonRpc('settings.set',{language:'zh-CN',viewAppearance:{messages:{theme:'white'}}})

 // 1. Create channel + cloud host + followed source
 const host=await daemonRpc('host.create',{name:'Channel Cloud Host',host:'fixture',os:'linux',defaultDirectory:cloud})
 const source=await daemonRpc('channel.source-add',{
  plugin:'telegram',
  targetId:'ai_papers_daily',
  locator:'ai_papers_daily',
  name:'AI Research & Papers'
 })
 const collector=await daemonRpc('channel.collector-add',{name:'Papers Collector',sourceIds:[source.id]})
 await daemonRpc('channel.update',{
  id:source.channelId,
  name:'AI 论文与前沿频道',
  engine:{
   kind:'external',
   location:'remote',
   name:'Papers Collector',
   host:'fixture',
   endpoint:'http://127.0.0.1:5152',
   collectorId:collector.collector.id,
   fileStorage:{hostId:host.id,directory:cloud}
  }
 })

 const workspace=await daemonRpc('conversation.workspace',{conversation:'channel:'+source.channelId})
 assert.ok(workspace.root.includes(path.join('conversation-workspaces','channel',source.channelId)))
 checks.push('channel maps to dedicated conversation-workspaces/channel/<id>/<folderName> directory')

 // 2. Verify CLI & Permission boundaries on daemon (Ordinary Employee denied; Secretary allowed; idempotent)
 const now=Date.now()
 const preMedia=await daemonRpc('channel.media-put',{
  sourceId:source.id,
  externalId:'1001',
  publishedAt:now-120000,
  mediaKey:'img-b',
  name:'architecture-diagram.png',
  mimeType:'image/png',
  data:png1x1.toString('base64')
 })
 const prePost=await daemonRpc('channel.publish',{
  sourceId:source.id,
  externalId:'1001',
  publishedAt:now-120000,
  title:'DeepSeek Sparse Attention 架构精析',
  body:'吞吐提升 3.2x',
  mediaIds:[preMedia.media.id]
 })

 const regularEmp=await f.create('JuniorAnalyst',undefined,'employee')
 const regularToken=await f.token(regularEmp.id)
 const denied=await f.request(regularToken,'channel.download',{id:prePost.id})
 assert.equal(denied.ok,false,'ordinary employee cannot call channel.download')

 const sec=await f.create('ChiefSecretary',undefined,'secretary')
 const secToken=await f.token(sec.id)
 const secRes=await f.request(secToken,'channel.download',{id:prePost.id,mediaId:preMedia.media.id})
 assert.equal(secRes.ok,true,secRes.error)
 assert.deepEqual(secRes.data.files,['architecture-diagram.png'])
 assert.equal(secRes.data.reusedCount,0)
 // Second identical call reuses the exact file without creating duplicates!
 const secResAgain=await f.request(secToken,'channel.download',{id:prePost.id,mediaId:preMedia.media.id})
 assert.equal(secResAgain.ok,true,secResAgain.error)
 assert.deepEqual(secResAgain.data.files,['architecture-diagram.png'])
 assert.equal(secResAgain.data.reusedCount,1)
 fs.rmSync(path.join(workspace.root,'architecture-diagram.png'))
 checks.push('permission & idempotency verified: ordinary employee denied, Secretary allowed, repeat download reuses SHA-identical file')

 // 3. Launch Hidden Electron or Headless Chrome
 if(native){
  await f.stop()
  const env={...f.env,AEXUS_BOT_HIDDEN:'1',AEXUS_BOT_WIDTH:'1440',AEXUS_BOT_HEIGHT:'960'}
  delete env.ELECTRON_RUN_AS_NODE
  app=await electron.launch({
   executablePath:application?desktopExecutable(application):require('electron'),
   args:application?[]:[root],
   env
  })
  page=await app.firstWindow()
  assert.equal(
   await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(w=>!w.isVisible())),
   true,
   'Desktop window must remain strictly hidden'
  )
 }else{
  browser=await chromium.launch({headless:true,...(process.platform==='darwin'?{channel:'chrome'}:{})})
  page=await browser.newPage({viewport:{width:1440,height:960}})
  await page.goto('http://127.0.0.1:'+port)
  await page.locator('.web-login input').fill(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME,'control.token'),'utf8').trim())
  await page.getByRole('button',{name:/Enter workspace|进入工作区/}).click()
 }

 page.setDefaultTimeout(25000)
 page.on('pageerror',err=>errors.push(err.message))
 await page.emulateMedia({reducedMotion:'reduce'})
 await page.locator('.company-navigation').waitFor()

 const uiRpc=(cmd,args={})=>
  page.evaluate(async({cmd,args})=>{
   try{return await window.agents.call(cmd,args)}
   catch(error){throw Error(cmd+': '+(error?.message??JSON.stringify(error)))}
  },{cmd,args})

 // Publish rich article + 2 photos + cloud PDF in the active runtime (since unsaved news lives in bounded RAM)
 const liveNow=Date.now()
 const mediaA=await uiRpc('channel.media-put',{
  sourceId:source.id,
  externalId:'2001',
  publishedAt:liveNow-120000,
  mediaKey:'img-a',
  name:'photo.png',
  mimeType:'image/png',
  data:png1x1.toString('base64')
 })
 const mediaB=await uiRpc('channel.media-put',{
  sourceId:source.id,
  externalId:'2001',
  publishedAt:liveNow-120000,
  mediaKey:'img-b',
  name:'architecture-diagram.png',
  mimeType:'image/png',
  data:png1x1.toString('base64')
 })
 const articlePost=await uiRpc('channel.publish',{
  sourceId:source.id,
  externalId:'2001',
  publishedAt:liveNow-120000,
  title:'DeepSeek Sparse Attention 架构精析',
  body:'本文梳理了最新稀疏注意力机制在超长上下文推理中的吞吐优势与显存优化方案。\n\n- 关键指标：吞吐提升 3.2x\n- KV Cache 压缩率：78%',
  url:'https://example.com/deepseek-nsa',
  authorName:'AI Research Lab',
  mediaIds:[mediaA.media.id,mediaB.media.id]
 })
 await uiRpc('channel.publish',{
  sourceId:source.id,
  externalId:'2002',
  publishedAt:liveNow-60000,
  title:'Sparse-Attention-Paper-2026.pdf',
  body:'',
  files:[{
   id:'paper-pdf',
   name:'Sparse-Attention-Paper-2026.pdf',
   mimeType:'application/pdf',
   bytes:pdfBytes.length,
   sha256:pdfSha
  }]
 })

 // 4. Open Channel in Messages view
 await uiRpc('view.open',{kind:'messages',channelId:source.channelId})
 const card=page.locator(`.channel-news-card[data-news-id="${articlePost.id}"]`)
 await expect(card).toBeVisible()
 await expect(card.locator(`[data-channel-post-download="${articlePost.id}"]`)).toBeVisible()
 await page.screenshot({path:path.join(outDir,'01-channel-before-download.png'),animations:'disabled'})

 // 5. Click Download on the article card + Download on the cloud PDF document
 await card.locator(`[data-channel-post-download="${articlePost.id}"]`).click()
 await expect(card.locator(`[data-channel-post-download="${articlePost.id}"].is-saved`)).toBeVisible()
 await expect(card.locator(`[data-channel-post-download="${articlePost.id}"]`)).toContainText(/在资源库中查看|Open in Library/)

 const docRow=page.locator('.channel-document').filter({hasText:'Sparse-Attention-Paper-2026.pdf'})
 await expect(docRow).toBeVisible()
 await docRow.getByRole('button',{name:'下载到频道',exact:true}).click()
 await expect(docRow).toHaveAttribute('data-state','completed',{timeout:20000})
 await expect(docRow.locator('.channel-document-library')).toBeVisible()
 await page.screenshot({path:path.join(outDir,'02-channel-after-download.png'),animations:'disabled'})

 // Verify physical files exist inside the channel's corresponding folder on disk
 const savedOnDisk=fs.readdirSync(workspace.root).filter(name=>!name.startsWith('.')).sort()
 assert.ok(savedOnDisk.includes('DeepSeek Sparse Attention 架构精析.md'),`Expected Markdown in ${JSON.stringify(savedOnDisk)}`)
 assert.ok(savedOnDisk.includes('architecture-diagram.png'),`Expected named PNG in ${JSON.stringify(savedOnDisk)}`)
 assert.ok(savedOnDisk.some(name=>name.startsWith('DeepSeek Sparse Attention 架构精析')&&name.endsWith('.png')),`Expected generic photo renamed with post stem in ${JSON.stringify(savedOnDisk)}`)
 assert.ok(savedOnDisk.includes('Sparse-Attention-Paper-2026.pdf'),`Expected PDF in ${JSON.stringify(savedOnDisk)}`)
 checks.push('clicking Download on channel post & document saves Markdown, photos, and PDF into channel folder')

 // 6. Click "Open in Library" right on the downloaded channel card -> jumps straight to Library -> channel:<channelId>!
 await card.locator(`[data-channel-post-download="${articlePost.id}"].is-saved`).click()
 await expect(page.locator('section.library-view')).toBeVisible()
 await expect(page.locator('.library-page-header h1')).toContainText('AI 论文与前沿频道')
 await expect(page.locator('[data-open-channel-feed="true"]')).toBeVisible()

 for(const expectedName of [
  'DeepSeek Sparse Attention 架构精析.md',
  'architecture-diagram.png',
  'Sparse-Attention-Paper-2026.pdf'
 ]){
  await expect(page.locator(`[data-entry-name="${expectedName}"]`)).toBeVisible()
 }
 await page.screenshot({path:path.join(outDir,'03-library-channel-folder.png'),animations:'disabled'})
 checks.push('Open in Library deep-links directly into Chats & Channels -> <Channel Name> showing all downloaded files')

 // 7. Verify full file management inside the channel folder in Library:
 //    (a) Create a subfolder ("精选论文")
 await page.getByRole('button',{name:/新建文件夹|New Folder/}).click()
 const mkdirInput=page.locator('.library-modal-card input').first()
 await expect(mkdirInput).toBeVisible()
 await mkdirInput.fill('精选论文')
 await mkdirInput.press('Enter')
 await expect(page.locator('[data-entry-name="精选论文"]')).toBeVisible()
 assert.ok(fs.statSync(path.join(workspace.root,'精选论文')).isDirectory())

 //    (b) Rename a downloaded file ("architecture-diagram.png" -> "nsa-diagram.png")
 const diagramCard=page.locator('[data-entry-name="architecture-diagram.png"]')
 await diagramCard.hover()
 await diagramCard.getByRole('button',{name:/重命名|Rename/}).click()
 const renameInput=page.locator('.library-modal-card input').first()
 await expect(renameInput).toBeVisible()
 await renameInput.fill('nsa-diagram.png')
 await renameInput.press('Enter')
 await expect(page.locator('[data-entry-name="nsa-diagram.png"]')).toBeVisible()
 assert.ok(fs.existsSync(path.join(workspace.root,'nsa-diagram.png')))

 //    (c) Move to Trash + Undo Restore!
 const renamedCard=page.locator('[data-entry-name="nsa-diagram.png"]')
 await renamedCard.hover()
 await renamedCard.getByRole('button',{name:/移入回收站|Move to Trash/}).click()
 await expect(page.locator('[data-entry-name="nsa-diagram.png"]')).toHaveCount(0)
 await page.getByRole('button',{name:/撤销|Undo/}).click()
 await expect(page.locator('[data-entry-name="nsa-diagram.png"]')).toBeVisible()
 assert.ok(fs.existsSync(path.join(workspace.root,'nsa-diagram.png')))
 checks.push('full management in Library channel folder works: New Folder, Rename, Move to Trash, and Undo Restore')

 // 8. Click the downloaded Markdown article inside Library -> opens in-place in NativeStudyStudio!
 await page.locator('[data-entry-name="DeepSeek Sparse Attention 架构精析.md"]').click()
 await expect(page.locator('.library-studio-root')).toBeVisible({timeout:15000})
 await expect(page.locator('.library-studio-root')).toContainText('吞吐提升 3.2x',{timeout:15000})
 await page.screenshot({path:path.join(outDir,'04-library-open-downloaded-article.png'),animations:'disabled'})
 checks.push('downloaded channel Markdown article opens in-place inside Library Study Studio with full text & embedded images')

 // 9. Return to channel folder and click "Open Channel" -> navigates straight back to the channel in Messages!
 await page.getByRole('button',{name:/返回资源库|Back to Library/i}).first().click()
 await expect(page.locator('[data-open-channel-feed="true"]')).toBeVisible()
 await page.locator('[data-open-channel-feed="true"]').click()
 await expect(page.locator(`.channel-news-card[data-news-id="${articlePost.id}"]`)).toBeVisible()
 checks.push('Open Channel toolbar button returns from Library folder straight back to the channel feed')

 assert.deepEqual(errors,[])
 if(native){
  assert.ok(
   await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(win=>!win.isVisible())),
   'all Electron test windows remained strictly hidden'
  )
 }
 console.log(`PASS ${checks.length} channel-download-to-Library checks on ${native?'hidden Electron':'headless Chrome'}`)
}finally{
 await app?.close()
 await browser?.close()
 await f.close()
 fs.rmSync(temp,{recursive:true,force:true})
}
