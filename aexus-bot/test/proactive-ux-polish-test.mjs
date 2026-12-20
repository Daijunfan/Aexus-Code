// Proactive UX polish regression: real DOM/bounding-box assertions at 1080x800 for
//   A. the localized Message category rail ("全部" on one line, not squeezed/clipped),
//   B. the Library Python-file inspector (full-width preview, no legacy explorer chrome),
//      the external multi-page PDF (zero horizontal overflow at default fit zoom, one-shot
//      "Save Copy to Study Library") and CardInspectorDrawer's Escape auto-save,
//   C. a wide Markdown table opened in the Mission Side Peek (panel inside the viewport),
//   D. Round 2 regressions: a "%"/"+" filename streams its reader asset over both hosts,
//      Web library cards omit desktop-only Reveal actions while inner action buttons keep
//      Enter isolated from the card (Rename opens, no inspector), Pinyin IME Escape does
//      not close Mission Find, and the preview disk cache overwrites one slot per source.
// Hidden Electron desktop or headless Web against an isolated temporary AEXUS_BOT_HOME;
// no engine sessions, no paid model calls and no real user state.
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
const out=path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS||'test-output/proactive-ux-polish')
fs.mkdirSync(out,{recursive:true})
// Every fixture lives under this disposable AEXUS_BOT_HOME; the user's real state is never read.
const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-proactive-ux-')))
const workspace=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-proactive-ws-')))
const probe=net.createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=probe.address().port;await new Promise(resolve=>probe.close(resolve))

const VIEWPORT_WIDTH=1080,VIEWPORT_HEIGHT=800

let f,page,app,browser
const checks=[],errors=[]
const pass=text=>{checks.push(text);console.log('PASS '+mode+': '+text)}

/** List persisted preview JSON files under <AEXUS_BOT_HOME>/preview-cache. */
function previewJsonFiles(directory){
  const files=[]
  let entries=[]
  try{entries=fs.readdirSync(directory,{withFileTypes:true})}catch{return files}
  for(const entry of entries){
    const target=path.join(directory,entry.name)
    if(entry.isDirectory())files.push(...previewJsonFiles(target))
    else if(entry.isFile()&&entry.name.endsWith('.json'))files.push(target)
  }
  return files
}
const countPreviewJson=directory=>previewJsonFiles(directory).length
/** The one cache slot carrying a given source version stamp, if it was written. */
function previewSlotFor(directory,version){
  return previewJsonFiles(directory).find(file=>{
    try{return JSON.parse(fs.readFileSync(file,'utf8')).version===version}catch{return false}
  })
}

/** Launch the hidden desktop window or the headless Web client against the fixture Core. */
async function launchApp(){
  const application=process.env.AEXUS_BOT_TEST_APP
  if(web){
    browser=await chromium.launch({headless:true,...(process.env.AGENTS_BROWSER_CHANNEL?{channel:process.env.AGENTS_BROWSER_CHANNEL}:process.platform==='darwin'?{channel:'chrome'}:{})})
    const page=await browser.newPage({viewport:{width:VIEWPORT_WIDTH,height:VIEWPORT_HEIGHT}})
    await page.goto('http://127.0.0.1:'+port)
    await page.locator('.web-login input').fill(fs.readFileSync(path.join(home,'control.token'),'utf8').trim())
    await page.getByRole('button',{name:'Enter workspace',exact:true}).click()
    return page
  }
  await f.stop()
  const env={...f.env,AEXUS_BOT_HIDDEN:'1',AEXUS_BOT_WIDTH:String(VIEWPORT_WIDTH),AEXUS_BOT_HEIGHT:String(VIEWPORT_HEIGHT)}
  delete env.ELECTRON_RUN_AS_NODE
  app=await electron.launch({executablePath:application?desktopExecutable(application):require('electron'),args:application?[]:[root],env})
  const page=await app.firstWindow()
  assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(window=>!window.isVisible())),true,'Desktop window must stay hidden')
  return page
}

async function stopApp(){
  if(app){
    await app.evaluate(({BrowserWindow})=>{for(const window of BrowserWindow.getAllWindows())window.webContents.forcefullyCrashRenderer()}).catch(()=>{})
    await app.close().catch(()=>{})
  }
  await browser?.close().catch(()=>{})
}

/** Resize both the Electron BrowserWindow and the page viewport, then wait for layout to settle. */
async function setViewport(width,height){
  if(!web&&app){
    await app.evaluate(({BrowserWindow},[w,h])=>{
      const window=BrowserWindow.getAllWindows()[0]
      if(window)window.setSize(w,h)
    },[width,height])
  }
  await page.setViewportSize({width,height})
  await page.waitForTimeout(120)
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
}

try{
  // ---- 1. Seed a realistic employee workspace under a temporary AEXUS_BOT_HOME ----
  fs.mkdirSync(workspace,{recursive:true})
  fs.writeFileSync(
    path.join(workspace,'make_press.py'),
    "#!/usr/bin/env python3\n\ndef make_press(headline: str) -> str:\n    return f'{headline} — ready for the morning edition'\n\n\nif __name__ == '__main__':\n    print(make_press('Markets rally'))\n",
  )

  // Three-page broadsheet PDF, far wider than a phone column, rendered by the in-place studio.
  const {PDFDocument,StandardFonts,rgb}=require('pdf-lib')
  const pdf=await PDFDocument.create()
  const bold=await pdf.embedFont(StandardFonts.HelveticaBold)
  const regular=await pdf.embedFont(StandardFonts.Helvetica)
  const pageWidth=595.28,pageHeight=841.89
  for(let number=1;number<=3;number++){
    const sheet=pdf.addPage([pageWidth,pageHeight])
    sheet.drawRectangle({x:0,y:pageHeight-110,width:pageWidth,height:110,color:rgb(0.99,0.84,0.78)})
    sheet.drawText('FINANCIAL TIMES ASIA',{x:42,y:pageHeight-54,size:24,font:bold,color:rgb(0.11,0.11,0.12)})
    sheet.drawText(`Global Markets & Semiconductor Supply Chain · Page ${number}`,{x:42,y:pageHeight-84,size:11.5,font:regular,color:rgb(0.24,0.2,0.2)})
    sheet.drawText('Asia Edition · 1311',{x:42,y:pageHeight-100,size:9,font:regular,color:rgb(0.35,0.27,0.25)})
    for(let line=0;line<28;line++)sheet.drawLine({start:{x:42,y:pageHeight-170-line*18},end:{x:42+510,y:pageHeight-170-line*18},thickness:.5,color:rgb(0.66,0.64,0.62)})
  }
  const pdfBytes=Buffer.from(await pdf.save())
  fs.writeFileSync(path.join(workspace,'FT Asia 1311.pdf'),pdfBytes)
  // Round 2: a filename containing a literal percent sign and a plus must survive the
  // reader import and the HTTP asset layer without a double-decode URIError.
  const PERCENT_PDF='FT +25% Q3.pdf'
  fs.writeFileSync(path.join(workspace,PERCENT_PDF),pdfBytes)

  // Minimal store record: an employee whose cwd is this Library workspace.
  fs.writeFileSync(
    path.join(home,'sessions.json'),
    JSON.stringify({
      revision:0,
      sessions:[{
        id:'press-analyst',
        title:'新闻观察员',
        engine:'codex',
        kind:'worker',
        workspaceMode:'local',
        workEnvironment:'team',
        group:'Local',
        avatar:'avatar-3',
        color:'#3b6fd4',
        cwd:workspace,
        createdAt:Date.now(),
        managementRole:'employee',
        position:{x:280,y:205},
      }],
      preferences:{theme:'white',language:'en'},
    }),
  )

  // ---- 2. Start the disposable Core and launch the hidden client ----
  const application=process.env.AEXUS_BOT_TEST_APP
  f=await fixtureCore({
    AEXUS_BOT_HOME:home,
    ...(application?{AEXUS_BOT_BUILTIN_PLUGINS:path.join(application,'Contents/Resources/plugins')}:{}),
    ...(web?{AEXUS_BOT_WEB:'1',AEXUS_BOT_WEB_PORT:String(port)}:{}),
  })
  page=await launchApp()
  page.setDefaultTimeout(30000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.locator('.company-navigation').waitFor()
  await setViewport(VIEWPORT_WIDTH,VIEWPORT_HEIGHT)
  const shot=name=>page.screenshot({path:path.join(out,name),animations:'disabled'})
  const rpc=(cmd,args={})=>page.evaluate(({cmd,args})=>window.agents.call(cmd,args),{cmd,args})
  const readerCall=(method,params={})=>rpc('reader.call',{method,params})
  const notebookCall=(method,params={})=>rpc('notebook.call',{method,params})

  // Switch the deterministic fixture to the exact localized midnight state under test.
  await rpc('settings.set',{language:'zh-CN',theme:'midnight'})

  // =========================================================================
  // A. Message view: the "全部" category pill must stay on one readable line
  // =========================================================================
  await page.locator('.company-navigation .messages-view-trigger').click()
  const allCategory=page.locator('.message-sidebar .message-category-all')
  await expect(allCategory).toBeVisible()
  await expect(allCategory).toHaveText('全部')
  await expect.poll(()=>page.evaluate(()=>document.documentElement.dataset.theme),{timeout:15000,message:'Messages must apply the midnight theme'}).toBe('midnight')
  const categoryBox=await allCategory.evaluate(el=>{
    const box=el.getBoundingClientRect()
    return {
      width:box.width,
      height:box.height,
      scrollWidth:el.scrollWidth,
      clientWidth:el.clientWidth,
      whiteSpace:getComputedStyle(el).whiteSpace,
    }
  })
  assert.ok(categoryBox.height<=36,`"全部" category pill height ${categoryBox.height} exceeds 36px`)
  assert.ok(categoryBox.width>=38,`"全部" category pill width ${categoryBox.width} is below 38px`)
  assert.ok(
    categoryBox.scrollWidth<=categoryBox.clientWidth+1,
    `"全部" category pill clips its label: scrollWidth ${categoryBox.scrollWidth} > clientWidth ${categoryBox.clientWidth}`,
  )
  await shot('01-message-category-1080x800.png')
  pass('Message "全部" category renders on a single unclipped line (height <= 36, width >= 38)')

  // =========================================================================
  // B0. Percent-sign filename: "FT +25% Q3.pdf" imports and streams over the
  //     desktop agents-media://reader/ scheme and the Web /api/reader-asset/ route.
  // =========================================================================
  const percentOpened=await rpc('reader.open',{workspace,path:PERCENT_PDF})
  const percentDocument=percentOpened?.document
  assert.ok(percentDocument?.id,`reader.open must import ${PERCENT_PDF}`)
  assert.equal(percentDocument.path,PERCENT_PDF,'The imported document must keep its literal % and + filename')
  assert.equal(percentDocument.originalAsset,`original/${percentDocument.id}`)
  const percentAssetSuffix=(percentDocument.originalAsset||`original/${percentDocument.id}`)
    .split('/').map(segment=>encodeURIComponent(segment)).join('/')
    +'?workspace='+encodeURIComponent(workspace)
  const readerAssetUrl=web
    ? `/api/reader-asset/${percentAssetSuffix}`
    : `agents-media://reader/${percentAssetSuffix}`
  const percentAsset=await page.evaluate(async ({url,credentials})=>{
    const response=await fetch(url,{headers:{Range:'bytes=0-255'},credentials})
    const bytes=new Uint8Array(await response.arrayBuffer())
    return {
      status:response.status,
      contentType:response.headers.get('content-type')||'',
      totalBytes:response.headers.get('x-total-bytes')||response.headers.get('content-range')||'',
      prefix:new TextDecoder().decode(bytes.slice(0,5)),
    }
  },{url:readerAssetUrl,credentials:web?'include':'same-origin'})
  assert.ok([200,206].includes(percentAsset.status),`Reader asset for ${PERCENT_PDF} returned HTTP ${percentAsset.status}; a double decode would raise URIError and 404`)
  assert.match(percentAsset.contentType,/application\/pdf/i,'Reader asset must stream as application/pdf')
  assert.equal(percentAsset.prefix,'%PDF-','Reader asset must return the PDF bytes, not an error document')
  assert.ok(percentAsset.totalBytes,'Reader asset response must advertise its total byte length')
  await rpc('reader.close',{id:percentOpened.id})
  pass(`"${PERCENT_PDF}" imports with its literal %/+ name and streams its reader asset with HTTP ${percentAsset.status}`)

  // =========================================================================
  // B. Library: Python inspector -> external PDF -> save-once -> Escape auto-save
  // =========================================================================
  await page.locator('.company-navigation .library-view-trigger').click()
  const shelf=page.locator('section.library-view')
  await expect(shelf).toBeVisible()
  await shelf.locator('[data-tree-id="root"]').click()
  const navRow=shelf.locator('.library-nav-row').filter({hasText:'新闻观察员'}).first()
  await expect(navRow).toBeVisible()
  await navRow.click()
  await expect(shelf.locator('.library-breadcrumbs')).toContainText('新闻观察员')
  await expect(shelf.locator('.library-file-card[data-entry-name="FT +25% Q3.pdf"]')).toBeVisible({timeout:30000})

  // Round 2 (Web): desktop-only actions stay out of the browser, and pressing Enter
  // on an inner action button must not bubble into the card's inspector shortcut.
  if(web){
    await expect(
      shelf.locator('.library-file-card button[aria-label="Reveal in Finder"], .library-file-card button[aria-label="在访达中显示"]'),
    ).toHaveCount(0)
    const webPythonFile=shelf.locator('.library-file-card[data-entry-name="make_press.py"]')
    await expect(webPythonFile).toBeVisible({timeout:30000})
    const renameButton=webPythonFile.locator('.library-card-actions button[aria-label="Rename"], .library-card-actions button[aria-label="重命名"]')
    await expect(renameButton).toHaveCount(1)
    await webPythonFile.hover()
    await renameButton.focus()
    await page.keyboard.press('Enter')
    const renameDialog=page.locator('.library-modal-card[role="dialog"]')
    await expect(renameDialog).toBeVisible({timeout:15000})
    await expect(renameDialog).toContainText(/Rename|重命名/)
    await expect(page.locator('.library-inspect-shell')).toHaveCount(0)
    await renameDialog.getByRole('button',{name:/Cancel|取消/}).click()
    await expect(renameDialog).toHaveCount(0)
    pass('Web library cards render no "Reveal in Finder" action, and Enter on the inner Rename button opens only the rename dialog')
  }

  const pythonFile=shelf.locator('.library-file-card[data-entry-name="make_press.py"]')
  await expect(pythonFile).toBeVisible({timeout:30000})
  await pythonFile.click()
  const inspect=page.locator('.library-inspect-shell')
  await expect(inspect).toBeVisible({timeout:30000})
  const inspectLayout=await page.evaluate(()=>{
    const toolbar=document.querySelector('.library-inspect-workspace .file-toolbar')
    const list=document.querySelector('.library-inspect-workspace .file-list')
    const main=document.querySelector('.library-inspect-workspace .file-main-column')
    return {
      toolbarDisplay:toolbar?getComputedStyle(toolbar).display:null,
      listDisplay:list?getComputedStyle(list).display:null,
      mainWidth:main?main.getBoundingClientRect().width:0,
    }
  })
  assert.equal(inspectLayout.toolbarDisplay,'none','The legacy file toolbar must be hidden in the Library inspector')
  assert.equal(inspectLayout.listDisplay,'none','The legacy file list must be hidden in the Library inspector')
  assert.ok(inspectLayout.mainWidth>=600,`Inspector preview column width ${inspectLayout.mainWidth} is below 600px`)
  await expect(inspect.locator('.library-breadcrumbs')).toContainText('新闻观察员')
  await expect(inspect.locator('.library-breadcrumbs')).toContainText('make_press.py')
  await expect(inspect.locator('.workspace-error')).toHaveCount(0)
  await expect(inspect.locator('textarea[aria-label]')).toHaveValue(/def make_press/)
  await shot('02-library-python-inspector-1080x800.png')
  pass('Library .py inspector hides the explorer chrome and gives the full-width preview >= 600px')

  await inspect.getByRole('button',{name:/返回目录|Back to Folder/}).click()
  await expect(inspect).toHaveCount(0)
  const pdfFile=shelf.locator('.library-file-card[data-entry-name="FT Asia 1311.pdf"]')
  await expect(pdfFile).toBeVisible({timeout:30000})
  await pdfFile.click()
  const studio=page.locator('.library-studio-root')
  await expect(studio).toBeVisible({timeout:30000})
  await expect(page.locator('.pdf-page').first()).toBeVisible({timeout:30000})

  // The document pane's legacy class is .native-pdf-scroller; accept the renamed alias too.
  const pdfScroller=page.locator('.nsp-pdf-scroller, .native-pdf-scroller').first()
  await expect(pdfScroller).toBeVisible()
  const pdfOverflow=await pdfScroller.evaluate(el=>({scrollWidth:el.scrollWidth,clientWidth:el.clientWidth}))
  assert.ok(
    pdfOverflow.scrollWidth<=pdfOverflow.clientWidth+1,
    `PDF scroller has horizontal overflow at default fit zoom: scrollWidth ${pdfOverflow.scrollWidth} > clientWidth ${pdfOverflow.clientWidth}`,
  )
  pass('External multi-page PDF renders with zero horizontal overflow at default fit zoom')

  const saveCopy=page.locator('.library-studio-topbar-right button').filter({has:page.locator('.studio-save-label-full')}).first()
  await expect(saveCopy).toBeVisible({timeout:30000})
  await expect(saveCopy).toHaveAttribute('aria-label',/存入精读书库|Save Copy to Study Library/)
  await expect(saveCopy).toBeEnabled()
  await saveCopy.click()
  await expect.poll(()=>saveCopy.getAttribute('aria-label'),{timeout:30000,message:'Save Copy must transition to its saved state'}).toMatch(/已存入精读书库|Saved to Study Library/)
  await expect(saveCopy).toBeDisabled()
  await shot('03-studio-saved-copy-1080x800.png')
  pass('Save Copy to Study Library becomes a disabled "已存入精读书库" button after one click')

  // Open the saved PDF inside MarginNote Study Library to enter multi-view Split Studio, then create a study set and root note.
  await studio.getByRole('button',{name:/返回资源库|Back to Library/}).click()
  await expect(studio).toHaveCount(0)
  await shelf.locator('[data-tree-id="reader:library"]').click()
  const savedStudyPdf=shelf.locator('.library-file-card[data-entry-name="FT Asia 1311.pdf"]')
  await expect(savedStudyPdf).toBeVisible({timeout:30000})
  await savedStudyPdf.click()
  await expect(studio).toBeVisible({timeout:30000})
  const createForm=studio.locator('.mn-create-form')
  await expect(createForm).toBeVisible({timeout:30000})
  await createForm.locator('input[name="title"]').fill('UX Polish Study')
  await createForm.locator('button[type="submit"]').click()
  await expect(studio.locator('.mn-submodes')).toBeVisible({timeout:30000})
  const rootNote=studio.locator('.mn-toolbar').getByRole('button',{name:/新建根节点|Root Note/}).first()
  await expect(rootNote).toBeVisible()
  await rootNote.click()
  await studio.locator('[data-qb-inspect="true"]').click()
  const inspector=page.locator('.mn-inspector')
  await expect(inspector).toBeVisible({timeout:15000})
  const titleField=inspector.locator('label.mn-field').filter({hasText:/标题|Title/}).first().locator('input')
  await expect(titleField).toBeVisible()
  await titleField.fill('Auto saved UX card')
  await titleField.press('Escape')
  await expect(inspector).toHaveCount(0)

  const findSetId=()=>page.evaluate(async ({title})=>{
    const result=await window.agents.call('reader.call',{method:'study.list',params:{}})
    return (result?.sets||[]).find(set=>set.title===title)?.id||''
  },{title:'UX Polish Study'})
  await expect.poll(findSetId,{timeout:15000,message:'The UI study set must be visible through study.list'}).not.toBe('')
  const setId=await findSetId()
  const cardTitles=()=>page.evaluate(async ({setId})=>{
    const result=await window.agents.call('reader.call',{method:'study.get',params:{setId}})
    return (result?.cards||[]).map(card=>card.title)
  },{setId})
  await expect.poll(cardTitles,{timeout:20000,message:'Escape must auto-save the edited card title to Core'}).toContain('Auto saved UX card')
  pass('CardInspectorDrawer Escape closes without Save and auto-saves the edited title to Core')

  // =========================================================================
  // C. Mission Side Peek with a wide Markdown table stays inside the viewport
  // =========================================================================
  const basePage=await notebookCall('page.create',{title:'UX Polish Mission',color:'white'})
  const tablePage=await notebookCall('page.create',{title:'Wide Table Peek',color:'white'})
  const tableMarkdown=[
    '## Wide Market Table',
    '',
    '| Desk | Region | Instrument | Position | Delta | Notional | Currency | Owner | Status | Notes |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    '| Equities | Asia Pacific | Semiconductor basket with a deliberately long descriptive name | Long | +2.41% | 128,400,000 | USD | Press Analyst | Reviewed | Wide table fixture for Side Peek containment |',
    '| Rates | Europe | Sovereign curve steepener | Short | -0.18% | 92,750,000 | EUR | Newsdesk | Pending | Long descriptive cells must not widen the peek panel |',
  ].join('\n')
  await notebookCall('page.write-markdown',{pageId:tablePage.id,markdown:tableMarkdown})

  await page.locator('.company-navigation .app-view-button').filter({hasText:/Mission/}).first().click()
  const mission=page.locator('.mission-workspace')
  await expect(mission).toBeVisible()
  // The notebook registers its GUI client on mount; retry until Core reaches it.
  await expect.poll(async()=>{
    try{await notebookCall('page.open',{pageId:basePage.id});return true}catch{return false}
  },{timeout:15000,message:'Mission Notebook GUI must register before page.open'}).toBe(true)
  await notebookCall('page.open',{pageId:tablePage.id,mode:'side'})
  const peek=page.locator('.peek-panel')
  await expect(peek).toBeVisible({timeout:15000})
  await expect(peek.locator('table')).toBeVisible()
  const peekBounds=await peek.boundingBox()
  assert.ok(peekBounds,'Side Peek panel must have a bounding box')
  const viewportWidth=await page.evaluate(()=>window.innerWidth)
  assert.ok(peekBounds.x>=0,`Side Peek panel starts at x=${peekBounds.x}, outside the viewport`)
  assert.ok(
    peekBounds.x+peekBounds.width<=viewportWidth+1,
    `Side Peek panel right edge ${peekBounds.x+peekBounds.width} exceeds viewport width ${viewportWidth}`,
  )
  await shot('04-mission-side-peek-1080x800.png')
  pass('Mission wide-table Side Peek panel stays entirely inside the 1080px viewport')

  // =========================================================================
  // C2. Chinese Pinyin IME: Escape during composition must not close Find
  // =========================================================================
  const findBar=page.locator('.find-bar')
  await page.keyboard.press(process.platform==='darwin'?'Meta+f':'Control+f')
  await page.waitForTimeout(250)
  if(!(await findBar.count())){
    // Host menu accelerators may swallow ⌘F; fall back to the same window-level shortcut.
    await page.evaluate(darwin=>window.dispatchEvent(new KeyboardEvent('keydown',{
      key:'f',
      metaKey:darwin,
      ctrlKey:!darwin,
      bubbles:true,
      cancelable:true,
    })),process.platform==='darwin')
  }
  await expect(findBar).toBeVisible({timeout:15000})
  const findInput=findBar.locator('input')
  await expect(findInput).toBeFocused()
  await findInput.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{
    key:'Escape',
    keyCode:229,
    isComposing:true,
    bubbles:true,
    cancelable:true,
  })))
  await page.waitForTimeout(200)
  await expect(findBar).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(findBar).toHaveCount(0)
  pass('Mission Find ignores Escape while an IME composition is active (keyCode 229 / isComposing) and closes on a normal Escape')

  // =========================================================================
  // D. Preview disk cache: editing a source reuses its one hash slot
  // =========================================================================
  const previewCache=path.join(home,'preview-cache')
  const findPreviewEntryId=async()=>{
    const result=await rpc('assets.browse',{query:'make_press.py'})
    return (result.entries||[]).find(entry=>entry.name==='make_press.py'&&!entry.directory)?.id||''
  }
  await expect.poll(findPreviewEntryId,{timeout:30000,message:'assets.browse must expose make_press.py for preview'}).not.toBe('')
  const previewEntryId=await findPreviewEntryId()
  const makePressPath=path.join(workspace,'make_press.py')
  const firstPreview=await rpc('assets.preview',{id:previewEntryId})
  assert.equal(firstPreview.kind,'image',`make_press.py must render a cover, got ${firstPreview.kind}: ${firstPreview.reason||''}`)
  await expect.poll(()=>previewSlotFor(previewCache,firstPreview.version),{timeout:30000,message:'assets.preview must persist make_press.py in preview-cache'}).toBeTruthy()
  const firstVersion=firstPreview.version
  const previewSlot=previewSlotFor(previewCache,firstVersion)
  // Let any cover renders queued by the Library grid settle so the slot count baseline is stable.
  let previewSlotsBefore=countPreviewJson(previewCache)
  for(let sample=0;sample<20;sample++){
    await page.waitForTimeout(500)
    const current=countPreviewJson(previewCache)
    if(current===previewSlotsBefore)break
    previewSlotsBefore=current
  }
  fs.appendFileSync(makePressPath,"\n# Round 2 preview cache overwrite probe\n")
  const secondPreview=await rpc('assets.preview',{id:previewEntryId})
  assert.equal(secondPreview.kind,'image',`make_press.py must still render after editing, got ${secondPreview.kind}: ${secondPreview.reason||''}`)
  await expect.poll(()=>previewSlotFor(previewCache,secondPreview.version),{timeout:30000,message:'The reused cache slot must be rewritten with the new source version'}).toBeTruthy()
  assert.notEqual(secondPreview.version,firstVersion,'Editing the source must change the preview version stamp')
  assert.equal(previewSlotFor(previewCache,secondPreview.version),previewSlot,'The new cover must overwrite the same hash slot, not allocate a second one')
  const previewSlotsAfter=countPreviewJson(previewCache)
  assert.equal(previewSlotsAfter,previewSlotsBefore,`Editing make_press.py grew preview-cache from ${previewSlotsBefore} to ${previewSlotsAfter} JSON slots; the hash slot must be overwritten`)
  pass('Editing make_press.py overwrites its single preview-cache slot and adds no orphan JSON files')

  assert.deepEqual(errors,[],'Expected zero uncaught page errors: '+errors.join('; '))
  if(!web)assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(window=>!window.isVisible())),true,'Desktop window must remain hidden')
  fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({
    passed:true,
    mode,
    viewport:{width:VIEWPORT_WIDTH,height:VIEWPORT_HEIGHT},
    checks,
    errors,
    paidModelCalls:0,
    realEngineSessions:0,
    productionDataUsed:false,
    hiddenWindows:!web,
  },null,2)+'\n')
  console.log('PASS proactive-ux-polish-test')
}catch(error){
  console.error(error)
  await page?.screenshot({path:path.join(out,'failure.png'),animations:'disabled'}).catch(()=>{})
  throw error
}finally{
  await stopApp()
  await f?.close().catch(()=>{})
  fs.rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:100})
  fs.rmSync(workspace,{recursive:true,force:true,maxRetries:10,retryDelay:100})
}
