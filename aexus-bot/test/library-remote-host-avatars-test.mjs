// Remote Cloud Host avatars in the native Library: employee portraits, per-distribution
// Linux OS marks (Kali/Ubuntu/Windows), and in-place previews of remote Markdown, Python,
// nested-folder reports and PDFs. All hosts are local filesystem tunnel fixtures; no SSH
// network probes, no paid model calls and no real user state.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {chromium,_electron as electron,expect} from '@playwright/test'
import {fixtureCore} from './fixtures/headless-core.mjs'
import {desktopExecutable} from './fixtures/desktop-app.mjs'
import {localTunnel} from './fixtures/local-tunnel.mjs'

const root=process.cwd(),require=createRequire(import.meta.url),web=process.argv.includes('--web'),mode=web?'web':'desktop'
const out=path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS||'artifacts/library-remote-avatars/'+mode)
fs.mkdirSync(out,{recursive:true})
const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-library-remote-avatars-')))
const probe=net.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r))

const BACK_TO_FOLDER=/^(Back to Folder|返回目录)$/
const BACK_TO_LIBRARY=/^(Back to Library|返回资源库)$/
// 1x1 transparent PNG.
const PNG_1X1=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64')

let f,page,app,browser
const checks=[],errors=[]
const pass=text=>{checks.push(text);console.log('PASS '+mode+': '+text)}

try{
  const application=process.env.AEXUS_BOT_TEST_APP
  f=await fixtureCore({
    ...(application?{AEXUS_BOT_BUILTIN_PLUGINS:path.join(application,'Contents/Resources/plugins')}:{}),
    ...(web?{AEXUS_BOT_WEB:'1',AEXUS_BOT_WEB_PORT:String(port)}:{}),
  })
  const core=async(cmd,args={})=>{const r=await f.request(null,cmd,args);assert.ok(r.ok,cmd+': '+r.error);return r.data}
  await core('settings.set',{language:'en'})

  // Deterministic local tunnel transport: every "remote" host resolves to a temp directory.
  await f.stop()
  f.env.AEXUS_BOT_TUNNEL_DIR=localTunnel(path.join(f.temp,'tunnel'),root,'offline')
  await f.start()

  // ---- Employee workspace with deliverable/ and papers/ subfolders ----
  const worker=await core('card.create',{title:'科研工作者',folderName:'researcher',engine:'codex',model:'gpt-6-luna',effort:'low'})
  assert.ok(worker?.id&&worker?.cwd,'Employee workspace must be created with a cwd')
  await f.ready(worker.id)
  fs.mkdirSync(path.join(worker.cwd,'deliverable'),{recursive:true})
  fs.mkdirSync(path.join(worker.cwd,'papers'),{recursive:true})

  // ---- Three remote Cloud Hosts backed by local fixture directories ----
  const pdfLib=require('pdf-lib')
  const doc=await pdfLib.PDFDocument.create()
  doc.addPage([420,560]).drawText('KALI_REMOTE_PDF_TOKEN',{x:36,y:480,size:18})
  const briefingPdf=Buffer.from(await doc.save())

  const kaliDir=path.join(temp,'remote-kali')
  fs.mkdirSync(path.join(kaliDir,'recon'),{recursive:true})
  fs.writeFileSync(path.join(kaliDir,'recon','nmap-report.txt'),'KALI_SUBFOLDER_REPORT_TOKEN\n')
  fs.writeFileSync(path.join(kaliDir,'kali-notes.md'),'# Kali Notes\n\nKALI_REMOTE_MARKDOWN_TOKEN\n')
  fs.writeFileSync(path.join(kaliDir,'exploit.py'),'print("KALI_REMOTE_PYTHON_TOKEN")\n')
  fs.writeFileSync(path.join(kaliDir,'capture.png'),PNG_1X1)
  fs.writeFileSync(path.join(kaliDir,'briefing.pdf'),briefingPdf)

  const ubuntuDir=path.join(temp,'remote-ubuntu')
  fs.mkdirSync(ubuntuDir,{recursive:true})
  fs.writeFileSync(path.join(ubuntuDir,'ubuntu-note.txt'),'UBUNTU_REMOTE_TOKEN\n')

  // Windows hosts must use a Windows-style absolute path; it is never browsed.
  const winDir='C:\\\\research\\\\Windows-target'

  const kaliHost=await core('host.create',{name:'kali-Linux2',host:'fixture',os:'linux',distribution:'kali',defaultDirectory:kaliDir})
  const ubuntuHost=await core('host.create',{name:'ubuntu-target1',host:'fixture',os:'linux',distribution:'ubuntu',defaultDirectory:ubuntuDir})
  const windowsHost=await core('host.create',{name:'Windows-target1',host:'fixture',os:'windows',defaultDirectory:winDir})
  assert.equal(kaliHost.distribution,'kali')
  assert.equal(ubuntuHost.distribution,'ubuntu')
  const hostList=await core('host.list')
  assert.equal(hostList.length,3)
  assert.equal(hostList.find(host=>host.id===windowsHost.id)?.os,'windows')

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
  page.on('pageerror',error=>errors.push(error.message))
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.locator('.company-navigation').waitFor()
  const shot=name=>page.screenshot({path:path.join(out,name),animations:'disabled'})

  // Tokens are "visibly displayed" whether rendered in a document pane or a textarea editor.
  const expectTokenVisible=async token=>{
    await expect.poll(async()=>{
      const text=await page.locator('body').innerText().catch(()=> '')
      if(text.includes(token))return true
      return page.locator('textarea,input').evaluateAll((elements,value)=>elements.some(element=>String(element.value).includes(value)),token).catch(()=>false)
    },{timeout:30000,message:`Expected ${token} to be visibly displayed`}).toBe(true)
  }

  // 1. Open Library and verify employee portraits on the sidebar, folder header and folder cards.
  await page.locator('.company-navigation .library-view-trigger').click()
  const shelf=page.locator('section.library-view')
  await expect(shelf).toBeVisible()
  await expect(shelf.locator('.library-shelf-topbar')).toBeVisible()

  const navRow=name=>shelf.locator('.library-nav-row').filter({hasText:name}).first()
  const rootEmployeeCard=shelf.locator('.library-folder-card[data-folder-kind="employee"]').filter({hasText:'科研工作者'})
  await expect(rootEmployeeCard).toBeVisible()
  await expect(rootEmployeeCard.locator('.employee-portrait')).toBeVisible()

  const employeeRow=navRow('科研工作者')
  await expect(employeeRow).toBeVisible()
  const sidebarPortrait=employeeRow.locator('.employee-portrait')
  await expect(sidebarPortrait).toBeVisible()
  await expect(sidebarPortrait).toHaveAttribute('data-avatar-state',/^(idle|working|responding|attention)$/)

  await employeeRow.click()
  await expect(shelf.locator('.library-breadcrumbs')).toContainText('科研工作者')
  await expect(shelf.locator('.library-page-header .employee-portrait')).toBeVisible()
  for(const folder of ['deliverable','papers']){
    const card=shelf.locator(`.library-folder-card[data-entry-name="${folder}"]`)
    await expect(card).toBeVisible()
    await expect(card.locator('.employee-portrait')).toBeVisible()
  }
  await shot('01-employee-folder-avatars.png')
  pass('Employee sidebar row, folder header and deliverable/papers folder cards render the animated employee portrait')

  // 2. Sidebar Cloud Hosts rows and the All Cloud Hosts shelf cards use per-distribution OS icons.
  for(const [name,osKind] of [['kali-Linux2','kali'],['ubuntu-target1','ubuntu'],['Windows-target1','windows']]){
    await expect(navRow(name).locator('.team-os')).toHaveAttribute('data-os',osKind)
  }
  await shelf.locator('[data-tree-id="hosts"]').click()
  await expect(shelf.locator('.library-breadcrumbs')).toContainText(/Cloud Hosts|云主机/)
  const hostCards=shelf.locator('.library-folder-card[data-folder-kind="host"]')
  await expect(hostCards).toHaveCount(3)
  for(const [name,osKind] of [['kali-Linux2','kali'],['ubuntu-target1','ubuntu'],['Windows-target1','windows']]){
    await expect(hostCards.filter({hasText:name}).locator('.team-os')).toHaveAttribute('data-os',osKind)
  }
  await shot('02-cloud-hosts-os-icons.png')
  pass('Cloud Hosts sidebar rows and All Cloud Hosts shelf cards render Kali, Ubuntu and Windows OS icons')

  // Back out of an opened file/preview to the host folder listing.
  const backToFolder=async()=>{
    const back=shelf.getByRole('button',{name:BACK_TO_FOLDER})
    if(await back.count())return back.first().click()
    const backLibrary=shelf.getByRole('button',{name:BACK_TO_LIBRARY})
    if(await backLibrary.count())return backLibrary.first().click()
    return navRow('kali-Linux2').click()
  }

  // 3. Kali host root: header icon plus remote Markdown preview.
  await navRow('kali-Linux2').click()
  await expect(shelf.locator('.library-page-header [data-os="kali"]')).toBeVisible()
  for(const entry of ['kali-notes.md','exploit.py','capture.png','briefing.pdf','recon']){
    await expect(shelf.locator(`[data-entry-name="${entry}"]`)).toBeVisible()
  }
  await shot('02b-kali-host-subfolders.png')
  await shelf.locator('[data-entry-name="kali-notes.md"]').dblclick()
  await expectTokenVisible('KALI_REMOTE_MARKDOWN_TOKEN')
  await shot('03-kali-remote-md-preview.png')
  await backToFolder()
  await expect(shelf.locator('[data-entry-name="kali-notes.md"]')).toBeVisible()
  pass('Kali host header shows the Kali OS icon and double-clicking kali-notes.md displays its remote Markdown content')

  // 4. Remote Python source & PNG image open in the editor/viewer.
  await shelf.locator('[data-entry-name="exploit.py"]').dblclick()
  await expectTokenVisible('KALI_REMOTE_PYTHON_TOKEN')
  await backToFolder()
  await expect(shelf.locator('[data-entry-name="capture.png"]')).toBeVisible()
  await shelf.locator('[data-entry-name="capture.png"]').dblclick()
  await expect(shelf.locator('.file-preview-image')).toBeVisible()
  await backToFolder()
  await expect(shelf.locator('[data-entry-name="exploit.py"]')).toBeVisible()
  pass('Double-clicking remote exploit.py and capture.png displays Python source and remote image')

  // 5. Nested remote subfolder: recon/ -> nmap-report.txt -> token.
  await shelf.locator('[data-entry-name="recon"]').dblclick()
  await expect(shelf.locator('[data-entry-name="nmap-report.txt"]')).toBeVisible()
  await shelf.locator('[data-entry-name="nmap-report.txt"]').dblclick()
  await expectTokenVisible('KALI_SUBFOLDER_REPORT_TOKEN')
  await backToFolder()
  await navRow('kali-Linux2').click()
  await expect(shelf.locator('[data-entry-name="briefing.pdf"]')).toBeVisible()
  pass('Nested remote subfolder recon/ lists nmap-report.txt and displays the report token')

  // 6. Remote PDF preview opens cleanly.
  await shelf.locator('[data-entry-name="briefing.pdf"]').dblclick()
  const studio=page.locator('.library-studio-root')
  await expect(studio).toBeVisible({timeout:30000})
  await expect(studio.locator('#document-title')).toContainText(/briefing/i,{timeout:20000})
  await expect(studio.locator('.pdf-page').first()).toBeVisible({timeout:30000})
  await expect(studio.locator('.library-studio-banner.is-error')).toHaveCount(0)
  await shot('04-kali-remote-pdf-preview.png')
  pass('Double-clicking the remote briefing.pdf opens the in-place PDF preview without an error banner')

  // 7. No uncaught page errors, no hidden-window leaks and no passive SSH health probes.
  assert.deepEqual(errors,[],'Expected zero uncaught page errors: '+errors.join('; '))
  assert.ok((await core('host.list')).every(host=>host.status===undefined),'Browsing hosts must never trigger an SSH health probe')
  if(!web){
    assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(w=>!w.isVisible())),true,'Desktop window stayed hidden throughout test')
  }
  fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({passed:true,mode,checks,errors,paidModelCalls:0,realSshProbes:0,productionDataUsed:false,hiddenWindows:!web},null,2)+'\n')
}catch(error){
  console.error(error)
  await page?.screenshot({path:path.join(out,'failure.png'),animations:'disabled'}).catch(()=>{})
  throw error
}finally{
  if(app){await app.evaluate(({BrowserWindow})=>{for(const window of BrowserWindow.getAllWindows())window.webContents.forcefullyCrashRenderer()}).catch(()=>{});await app.close()}
  await browser?.close()
  await f?.close()
}
