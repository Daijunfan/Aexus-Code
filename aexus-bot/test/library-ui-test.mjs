// Ground-up zero-iframe native Library UI tests (hidden Electron desktop or headless Web):
// Unified Folder Shelf sidebar/tree/history, storage breakdown, Cloud Hosts with explicit-only SSH checks,
// instant Super Search jump to the native Mission notebook, and the in-place NativeStudyStudio
// (PDF document pane + mind-map/flashcard pane) with ZERO <iframe> elements anywhere.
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
const out=path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS||'artifacts/library/'+mode)
fs.mkdirSync(out,{recursive:true})
const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-library-ui-')))
const probe=net.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r))

const GRID_VIEW=/^(Grid view|网格视图)$/
const LIST_VIEW=/^(List view|列表视图)$/
const BACK_TO_LIBRARY=/^(Back to Library|返回资源库)$/
const CANCEL=/^(Cancel|取消)$/
const CLOSE=/^(Close|关闭)$/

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

  // ---- Deterministic fixtures (temp AEXUS_BOT_HOME only; never real user state) ----
  const pdfLib=require('pdf-lib')
  const doc=await pdfLib.PDFDocument.create()
  doc.addPage([420,560]).drawText('IN_PLACE_NATIVE_PDF_PAGE_1',{x:36,y:480,size:18})
  doc.addPage([420,560]).drawText('IN_PLACE_NATIVE_PDF_PAGE_2',{x:36,y:480,size:18})
  const pdfBytes=Buffer.from(await doc.save())

  fs.mkdirSync(f.env.AEXUS_BOT_SHARED_DIR,{recursive:true})
  fs.writeFileSync(path.join(f.env.AEXUS_BOT_SHARED_DIR,'InPlacePaper.pdf'),pdfBytes)
  fs.writeFileSync(path.join(f.env.AEXUS_BOT_SHARED_DIR,'UnifiedSharedSpec.md'),'# Unified Shared Spec\n\nUNIFIED_SHARED_CONTENT_TOKEN\n')

  const worker=await core('card.create',{title:'Library Research Agent',folderName:'library-research',engine:'codex',model:'gpt-6-luna',effort:'low'})
  await f.ready(worker.id)
  fs.mkdirSync(path.join(worker.cwd,'Archive'),{recursive:true})
  fs.writeFileSync(path.join(worker.cwd,'ResearchNotes.md'),'# Research Notes\n\nUNIFIED_EMPLOYEE_NOTE_TOKEN\n')
  fs.writeFileSync(path.join(worker.cwd,'Archive','archive-note.md'),'# Archived Note\n\nARCHIVE_ENTRY_TOKEN\n')

  const group=await core('chat.create',{name:'Unified Library Group',members:[worker.id]})
  await core('conversation.workspace',{conversation:'group:'+group.id})

  // Seed the Study Reader workspace in place (PDF indexed from the library root, no duplicated copies).
  const readerStatus=await core('reader.status')
  const readerRoot=readerStatus.root
  fs.mkdirSync(readerRoot,{recursive:true})
  fs.writeFileSync(path.join(readerRoot,'InPlacePaper.pdf'),pdfBytes)
  await core('reader.call',{method:'library.index',params:{}})
  const seededStudy=await core('reader.call',{method:'study.create',params:{title:'Unified Reader Study',description:'UNIFIED_READER_TOKEN'}})
  assert.ok(seededStudy.id,'Seeded Study Set must exist')

  // Mission notebook page used by Super Search -> Mission deep-link.
  const nbTarget=await core('notebook.call',{method:'page.create',params:{title:'Unified Search Target',color:'white'}})
  await core('notebook.call',{method:'page.write-markdown',params:{pageId:nbTarget.id,markdown:'# Unified Target\n\nUNIFIED_JUMP_BODY'}})

  // The search fixture must genuinely span files, Study Reader and Mission Notebook before touching the UI.
  const probeSearch=await core('library.search',{query:'Unified'})
  const probeDomains=new Set(probeSearch.items.map(item=>item.domain))
  assert.ok(probeDomains.has('notebook'),'Fixture search needs a notebook hit')
  assert.ok(probeDomains.has('reader'),'Fixture search needs a reader hit')
  assert.ok(probeDomains.has('files')||probeDomains.has('content'),'Fixture search needs a files/content hit')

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
  const rpc=(cmd,args={})=>page.evaluate(async({cmd,args})=>{try{return await window.agents.call(cmd,args)}catch(error){throw Error(cmd+': '+(error?.message??JSON.stringify(error)))}},{cmd,args})
  const zeroIframes=async label=>assert.equal(await page.locator('iframe').count(),0,label)

  // 1. Open Library -> Unified Folder Shelf with sidebar tree, no iframe shell.
  await page.locator('.company-navigation .library-view-trigger').click()
  const shelf=page.locator('section.library-view')
  await expect(shelf).toBeVisible()
  await expect(shelf.locator('.library-shelf-topbar')).toBeVisible()
  await zeroIframes('Library shelf must contain zero iframes')

  await expect(shelf.locator('[data-tree-id="root"]')).toBeVisible()
  await expect(shelf.locator('[data-tree-id="study-sets"]')).toBeVisible()
  await expect(shelf.locator('[data-tree-id="reader:library"]')).toBeVisible()
  await expect(shelf.locator('[data-tree-id="hosts"]')).toBeVisible()
  const storageTrigger=shelf.locator('[data-open-storage="true"]')
  await expect(storageTrigger).toBeVisible()

  const grid=shelf.locator('.library-shelf-grid')
  await expect(grid.locator('[data-folder-kind="reader"]')).toHaveCount(1)
  await expect(grid.locator('[data-folder-kind="employee"]')).toHaveCount(1)
  await expect(grid.locator('[data-folder-kind="shared"]')).toHaveCount(1)
  await expect(grid.locator('[data-folder-kind="notebook"]')).toHaveCount(1)
  await expect(grid.locator('[data-folder-kind="group"]')).toHaveCount(1)
  await expect(grid.locator('[data-folder-kind="study-set"]')).toHaveCount(1)
  await page.screenshot({path:path.join(out,'native-shelf-root.png'),animations:'disabled'})

  // MarginNote Study sidebar keeps ONLY Study Library and Study Sets categories; Study Sets filters strictly to study-set cards.
  await expect(shelf.locator('[data-study-set-nav]')).toHaveCount(0)
  await shelf.locator('[data-tree-id="study-sets"]').click()
  await expect(grid.locator('[data-folder-kind="study-set"]')).toHaveCount(1)
  await expect(grid.locator('[data-folder-kind="reader"]')).toHaveCount(0)
  await expect(grid.locator('[data-folder-kind="employee"]')).toHaveCount(0)
  await shelf.locator('[data-tree-id="root"]').click()
  await expect(grid.locator('[data-folder-kind="employee"]')).toHaveCount(1)
  pass('Library opens as a zero-iframe Unified Folder Shelf with root/sidebar tree, grid roots and storage meter')

  // 2. Drill into an employee folder: subfolder entries, Grid/List toggle, Back/Forward and breadcrumbs.
  await grid.locator('[data-folder-kind="employee"]').click()
  await expect(shelf.locator('.library-breadcrumbs')).toContainText(worker.title)
  await expect(shelf.locator('[data-entry-name="Archive"]')).toBeVisible()
  await expect(shelf.locator('[data-entry-name="ResearchNotes.md"]')).toBeVisible()
  await zeroIframes('Employee folder must contain zero iframes')

  await shelf.getByRole('button',{name:LIST_VIEW}).click()
  await expect(shelf.locator('.library-list-table')).toBeVisible()
  await expect(shelf.locator('.library-list-table [data-entry-name="ResearchNotes.md"]')).toBeVisible()
  await shelf.getByRole('button',{name:GRID_VIEW}).click()
  await expect(shelf.locator('.library-shelf-grid')).toBeVisible()

  await shelf.locator('[data-entry-name="Archive"]').click()
  await expect(shelf.locator('[data-entry-name="archive-note.md"]')).toBeVisible()

  const backBtn=shelf.locator('[data-shelf-back="true"]')
  const forwardBtn=shelf.locator('[data-shelf-forward="true"]')
  await expect(backBtn).toBeEnabled()
  await backBtn.click()
  await expect(shelf.locator('[data-entry-name="Archive"]')).toBeVisible()
  await backBtn.click()
  await expect(grid.locator('[data-folder-kind="employee"]')).toBeVisible()
  await expect(forwardBtn).toBeEnabled()
  await forwardBtn.click()
  await expect(shelf.locator('[data-entry-name="Archive"]')).toBeVisible()

  // Interactive breadcrumb back to the shelf root.
  await shelf.locator('.library-crumb').first().click()
  await expect(grid.locator('[data-folder-kind="employee"]')).toBeVisible()
  pass('Employee folder drill-down renders subfolders, Grid/List toggle, Back/Forward history and interactive breadcrumbs')

  // 3. Storage Breakdown modal (7 domains) from the compact sidebar meter.
  await storageTrigger.click()
  const storageDialog=page.locator('.library-storage-dialog')
  await expect(storageDialog).toBeVisible()
  await expect(storageDialog.locator('[data-domain-id]')).toHaveCount(7)
  await storageDialog.getByRole('button',{name:CLOSE}).click()
  await expect(storageDialog).toHaveCount(0)
  pass('Storage Breakdown modal opens from data-open-storage and lists all 7 storage domains')

  // 4. Create a Study Set via the topbar -> in-place NativeStudyStudio mind map (zero iframes).
  await shelf.locator('[data-topbar-new-study="true"]').click()
  const createDialog=page.locator('.library-modal-card[role="dialog"]')
  await expect(createDialog).toBeVisible()
  await createDialog.locator('input[name="title"]').fill('UI Native Study Set')
  await createDialog.getByRole('button',{name:/^(Create Study Set|创建学习集)$/}).click()

  const studio=page.locator('.library-studio-root')
  await expect(studio).toBeVisible()
  await zeroIframes('NativeStudyStudio must contain zero iframes')

  const studyTitle=studio.locator('#study-title')
  await expect(studyTitle).toContainText('UI Native Study Set',{timeout:20000})
  await studio.locator('#study-edit-set').click()
  const renameDialog=studio.locator('#dialog')
  await expect(renameDialog).toBeVisible()
  await renameDialog.locator('[name="title"]').fill('UI Native Study Set Renamed')
  await renameDialog.locator('#dialog-submit').click()
  await expect(renameDialog).toHaveCount(0)
  await expect(studyTitle.locator('option:checked')).toContainText('UI Native Study Set Renamed',{timeout:15000})

  // Create root + child + sibling mind-map cards, Fit to View, and test FSRS Flashcard review keyboard reveal.
  await studio.locator('.mn-toolbar').getByRole('button',{name:/^(Root Note|新建根节点)$/}).click()
  await expect(studio.locator('.mn-node')).toHaveCount(1,{timeout:15000})
  await studio.locator('.mn-node').first().click()
  await studio.locator('.mn-toolbar').getByRole('button',{name:/^(Child|添加子节点)$/}).click()
  await expect(studio.locator('.mn-node')).toHaveCount(2,{timeout:15000})
  await studio.locator('.mn-toolbar').getByRole('button',{name:/^(Sibling|同级)$/}).click()
  await expect(studio.locator('.mn-node')).toHaveCount(3,{timeout:15000})
  await studio.locator('.mn-toolbar').getByRole('button',{name:/^(Fit|适配视图)$/}).click()
  await studio.getByRole('tab',{name:/Review|闪卡复习/}).click()
  await expect(studio.locator('.mn-review')).toBeVisible()
  const practiceAll=studio.getByRole('button',{name:/^(Practice All Cards|练习全部卡片)$/}).first()
  if(await practiceAll.count()){
    await practiceAll.click()
    await expect(studio.locator('.mn-flashcard')).toBeVisible({timeout:15000})
    await page.keyboard.press(' ')
  }
  await page.screenshot({path:path.join(out,'native-study-mindmap.png'),animations:'disabled'})
  await studio.getByRole('button',{name:BACK_TO_LIBRARY}).click()
  await expect(studio).toHaveCount(0)
  // One seeded Study Set plus the newly created/renamed one.
  await expect(grid.locator('[data-folder-kind="study-set"]')).toHaveCount(2)
  await expect(grid.locator('[data-folder-kind="study-set"]',{hasText:'UI Native Study Set Renamed'})).toBeVisible()
  pass('Study Set opens in-place as a native MindMap/Flashcard studio and returns to the Unified Shelf without iframes')

  // 5. Open an indexed PDF from Study Library in the in-place NativeStudyStudio document pane.
  await shelf.locator('[data-tree-id="reader:library"]').click()
  await expect(shelf.locator('.library-breadcrumbs')).toContainText(/Study Library|精读书库/)
  const pdfCard=shelf.locator('[data-entry-name="InPlacePaper.pdf"]')
  await expect(pdfCard).toBeVisible()
  await pdfCard.click()

  await expect(studio).toBeVisible()
  await zeroIframes('NativeStudyStudio PDF mode must contain zero iframes')
  const documentTitle=studio.locator('#document-title')
  await expect(documentTitle).toContainText('InPlacePaper',{timeout:20000})

  const renderedCanvas=studio.locator('.pdf-page[data-render-state="ready"] canvas')
  await expect(renderedCanvas.first()).toBeVisible({timeout:30000})
  const canvasBox=await renderedCanvas.first().boundingBox()
  assert.ok(canvasBox&&canvasBox.width>0&&canvasBox.height>0,`PDF canvas must render with positive dimensions, got ${JSON.stringify(canvasBox)}`)

  // In-place open must not duplicate the file into APP_HOME/library-reader.
  const readerPdfs=fs.readdirSync(readerRoot).filter(name=>name.toLowerCase().endsWith('.pdf'))
  assert.ok(readerPdfs.includes('InPlacePaper.pdf'),'Seeded PDF must stay in the Study Reader root')
  assert.equal(fs.existsSync(path.join(readerRoot,'Imports','InPlacePaper.pdf')),false,'In-place PDF open must not create a duplicate reader copy')

  // Layout switcher: reader (document only), map (mind map only), split (both panes).
  // Panes stay mounted with hidden/display:none for instant switching without re-rendering PDF/MindMap.
  await studio.locator('[data-studio-layout="reader"]').click()
  await expect(studio.locator('[data-studio-layout="reader"]')).toHaveAttribute('aria-pressed','true')
  await expect(studio.locator('.library-studio-doc')).toBeVisible()
  await expect(studio.locator('.library-studio-map')).toBeHidden()

  await studio.locator('[data-studio-layout="map"]').click()
  await expect(studio.locator('[data-studio-layout="map"]')).toHaveAttribute('aria-pressed','true')
  await expect(studio.locator('.library-studio-map')).toBeVisible()
  await expect(studio.locator('.library-studio-doc')).toBeHidden()

  await studio.locator('[data-studio-layout="split"]').click()
  await expect(studio.locator('[data-studio-layout="split"]')).toHaveAttribute('aria-pressed','true')
  await expect(studio.locator('.library-studio-doc')).toBeVisible()
  await expect(studio.locator('.library-studio-map')).toBeVisible()
  await expect(studio.locator('.pdf-page[data-render-state="ready"] canvas').first()).toBeVisible({timeout:30000})

  // Authorized People modal from inside the Studio.
  await studio.locator('[data-reader-access="true"]').click()
  const studioAccess=page.locator('.library-access-dialog')
  await expect(studioAccess).toBeVisible()
  await studioAccess.getByRole('button',{name:CANCEL}).click()
  await expect(studioAccess).toHaveCount(0)
  await page.screenshot({path:path.join(out,'native-study-pdf.png'),animations:'disabled'})

  await studio.getByRole('button',{name:BACK_TO_LIBRARY}).click()
  await expect(studio).toHaveCount(0)
  pass('PDF opens in place in the native document pane with a ready canvas, layout switching, access modal and no duplicate copies')

  // 6. Cloud Hosts: add passively (0 SSH probes), edit, permissions, and no auto host.check from browsing.
  await shelf.locator('[data-tree-id="hosts"]').click()
  await expect(shelf.locator('.library-breadcrumbs')).toContainText(/Cloud Hosts|云主机/)
  await expect(grid.locator('[data-folder-kind="host"]')).toHaveCount(0)

  await shelf.locator('[data-topbar-new-study="true"]').click()
  const hostDialog=page.locator('.library-modal-card[role="dialog"]')
  await expect(hostDialog).toBeVisible()
  await hostDialog.getByLabel(/^(Name|名称)$/).fill('Staging VM')
  await hostDialog.getByLabel(/^SSH (?:target \(user@ip or hostname\)|地址（user@ip 或主机名）)$/).fill('ubuntu@10.0.0.88')
  await hostDialog.getByLabel(/^(Default directory|默认目录)$/).fill('/home/ubuntu')
  await hostDialog.locator('input[type="password"]').first().fill('fixture-ssh-secret')
  await hostDialog.locator('button[type="submit"]').click()
  await expect(hostDialog).toHaveCount(0)

  await expect(grid.locator('[data-folder-kind="host"]')).toHaveCount(1)
  await expect(grid.locator('.library-folder-card[data-folder-kind="host"] .library-host-dot')).toHaveAttribute('data-state','unknown')
  const hostsAfterAdd=await rpc('host.list')
  assert.equal(hostsAfterAdd.length,1)
  assert.equal(hostsAfterAdd[0].hasPassword,true,'Host password should be stored encrypted')
  assert.equal(hostsAfterAdd[0].status,undefined,'Adding or browsing hosts must not auto-probe SSH (no status/health)')

  // Navigating around the Library and Hosts folder still must not silently run host.check.
  await shelf.locator('[data-tree-id="root"]').click()
  await expect(grid.locator('[data-folder-kind="host"]')).toHaveCount(1)
  await shelf.locator('[data-tree-id="hosts"]').click()
  await expect(grid.locator('[data-folder-kind="host"]')).toHaveCount(1)
  await page.waitForTimeout(600)
  const hostsAfterBrowse=await rpc('host.list')
  assert.equal(hostsAfterBrowse[0].status,undefined,'Browsing Library/Hosts must not auto-trigger host.check')
  assert.equal(hostsAfterBrowse[0].checkedAt,undefined,'No health check timestamp may be recorded passively')

  await shelf.locator('[data-tree-id="root"]').click()
  const hostCard=grid.locator('.library-folder-card[data-folder-kind="host"]')
  await hostCard.hover()
  await hostCard.getByRole('button',{name:/^(Edit Host|编辑云主机)$/}).click()
  const editDialog=page.locator('.library-modal-card[role="dialog"]')
  await expect(editDialog).toBeVisible()
  await editDialog.getByLabel(/^(Name|名称)$/).fill('Staging VM Renamed')
  await editDialog.locator('button[type="submit"]').click()
  await expect(editDialog).toHaveCount(0)
  await expect(hostCard).toContainText('Staging VM Renamed')
  assert.equal((await rpc('host.list'))[0].hasPassword,true,'Editing host with blank password field must preserve saved SSH password')

  await hostCard.hover()
  await hostCard.getByRole('button',{name:/^(Host Permissions|云主机授权)$/}).click()
  const hostAccess=page.locator('.library-access-dialog')
  await expect(hostAccess).toBeVisible()
  await hostAccess.getByRole('button',{name:CANCEL}).click()
  await expect(hostAccess).toHaveCount(0)
  assert.equal((await rpc('host.list'))[0].status,undefined,'Editing a host must not auto-run a health check')
  await page.screenshot({path:path.join(out,'native-hosts.png'),animations:'disabled'})
  pass('Cloud Host card appears/edits with Host Permissions, and Library/Hosts browsing never auto-runs host.check')

  // 7. Instant Super Search across domains -> Mission Notebook deep link -> back to Library.
  const omnibox=shelf.locator('[data-library-omnibox="true"]')
  await omnibox.fill('Unified')
  const hits=shelf.locator('.library-search-hit')
  await expect(hits.first()).toBeVisible({timeout:20000})
  await expect(shelf.locator('.library-search-hit mark').first()).toBeVisible()
  await omnibox.press('ArrowDown')
  await expect(shelf.locator('.library-search-hit.is-active')).toHaveCount(1)
  assert.ok(await shelf.locator('.library-search-hit[data-search-domain="reader"]').count()>0,'Super Search must return Study Reader hits')
  assert.ok(await shelf.locator('.library-search-hit[data-search-domain="notebook"]').count()>0,'Super Search must return Mission Notebook hits')
  assert.ok(await shelf.locator('.library-search-hit[data-search-domain="files"], .library-search-hit[data-search-domain="content"]').count()>0,'Super Search must return files/content hits')
  await page.screenshot({path:path.join(out,'native-search.png'),animations:'disabled'})

  await shelf.locator('.library-search-hit[data-search-domain="notebook"]').first().click()
  const mission=page.locator('.mission-workspace')
  await expect(mission).toBeVisible({timeout:20000})
  await expect(page.getByRole('textbox',{name:/^(Page title|页面标题)$/}).first()).toHaveValue('Unified Search Target',{timeout:25000})
  await zeroIframes('Mission notebook is native and renders zero iframes')

  await page.locator('.company-navigation .library-view-trigger').click()
  await expect(shelf).toBeVisible()
  await expect(shelf.locator('[data-library-omnibox="true"]')).toBeVisible()
  pass('Super Search finds reader/notebook/files hits, jumps to the native Mission page and switches back to Library')

  await page.screenshot({path:path.join(out,'native-library-final.png'),animations:'disabled'})
  if(!web){
    assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(w=>!w.isVisible())),true,'Desktop window stayed hidden throughout test')
  }
  assert.deepEqual(errors,[],'Expected zero uncaught page errors: '+errors.join('; '))
  fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({passed:true,mode,checks,paidModelCalls:0,productionDataUsed:false,iframes:0},null,2)+'\n')
}finally{
  await app?.close()
  await browser?.close()
  await f?.close()
  fs.rmSync(temp,{recursive:true,force:true})
}
