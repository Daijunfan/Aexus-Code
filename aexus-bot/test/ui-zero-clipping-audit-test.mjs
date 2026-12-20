// Zero-clipping layout-integrity audit: strict real-pixel bounding-box checks for every visible
// interactive control in the Library shelf, external Study Studio (image + Split Studio PDF),
// Mission Notebook and MindMap submodes at 1440x900, 1100x820 and 960x780. The audit fails when a
// control's text is wider than its own box, or when an ancestor with overflow hidden/clip slices the
// control's bounding rect (the exact regression that renders "ave Copy to Study Library").
// Hidden Electron desktop or headless Web against an isolated temporary AEXUS_BOT_HOME; no
// engine sessions, no paid model calls and no real user state.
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
const out=path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS||'test-output/ui-zero-clipping')
fs.mkdirSync(out,{recursive:true})
// Every fixture lives under this disposable AEXUS_BOT_HOME; the user's real state is never read.
const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-zero-clipping-')))
const workspace=path.join(home,'workspaces','press-analyst')
const probe=net.createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=probe.address().port;await new Promise(resolve=>probe.close(resolve))

const VIEWPORTS=[[1440,900],[1100,820],[960,780]]

let f,page,app,browser
const checks=[],errors=[]
const pass=text=>{checks.push(text);console.log('PASS '+mode+': '+text)}

/** Launch the hidden desktop window or the headless Web client against the fixture Core. */
async function launchApp(){
  const application=process.env.AEXUS_BOT_TEST_APP
  if(web){
    browser=await chromium.launch({headless:true,...(process.env.AGENTS_BROWSER_CHANNEL?{channel:process.env.AGENTS_BROWSER_CHANNEL}:process.platform==='darwin'?{channel:'chrome'}:{})})
    const page=await browser.newPage({viewport:{width:1440,height:900}})
    await page.goto('http://127.0.0.1:'+port)
    await page.locator('.web-login input').fill(fs.readFileSync(path.join(home,'control.token'),'utf8').trim())
    await page.getByRole('button',{name:'Enter workspace',exact:true}).click()
    return page
  }
  await f.stop()
  const env={...f.env,AEXUS_BOT_HIDDEN:'1',AEXUS_BOT_WIDTH:'1440',AEXUS_BOT_HEIGHT:'900'}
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

/**
 * Strict real-pixel clipping audit. Inspects every visible interactive control in the shared
 * chrome/toolbar selector set plus any caller-supplied extras, then for each control:
 *   1. asserts the control's own content is not internally clipped (scrollWidth <= clientWidth + 2),
 *      except for controls that intentionally ellipsize a nested crumb/tab/page name;
 *   2. walks every ancestor up to document.body and asserts an ancestor with overflowX hidden/clip
 *      does not slice the control's bounding rect on the left or right (1.5px tolerance).
 * Returns a detailed violation list; the caller asserts it is empty.
 */
async function assertZeroClippedControls(page,label,extraSelectors=[]){
  const violations=await page.evaluate(({extraSelectors})=>{
    const baseSelectors=[
      'header button',
      '[role="toolbar"] button',
      '.library-studio-topbar button',
      '.library-shelf-topbar button',
      '.nsp-toolbar button',
      '.mn-header button',
      '.mn-toolbar button',
      '.mission-workspace header.topbar button',
      '.database-toolbar button',
      '.company-header button',
    ].join(', ')
    const selector=extraSelectors.length?baseSelectors+', '+extraSelectors.join(', '):baseSelectors
    const ellipsisSelectors=['.library-crumb','.page-tab-main','.library-studio-doctab-btn','.sidebar-page-name','.app-view-button']
    const describe=node=>{
      if(!node||node.nodeType!==1)return String(node)
      let text=node.tagName.toLowerCase()
      if(node.id)text+='#'+node.id
      const classes=Array.from(node.classList).slice(0,3)
      if(classes.length)text+='.'+classes.join('.')
      return text
    }
    const rectOf=rect=>({
      left:Math.round(rect.left*100)/100,
      top:Math.round(rect.top*100)/100,
      right:Math.round(rect.right*100)/100,
      bottom:Math.round(rect.bottom*100)/100,
      width:Math.round(rect.width*100)/100,
      height:Math.round(rect.height*100)/100,
    })
    const violations=[]
    for(const el of document.querySelectorAll(selector)){
      const rect=el.getBoundingClientRect()
      if(!(rect.width>0&&rect.height>0))continue
      const style=getComputedStyle(el)
      if(style.display==='none'||style.visibility==='hidden'||style.opacity==='0')continue
      const text=(el.getAttribute('aria-label')||el.textContent||'').replace(/\s+/g,' ').trim().slice(0,140)
      const selectorText=describe(el)
      // 1. Internal text/content clipping. Intentionally ellipsized controls are exempt.
      const intentionalEllipsis=ellipsisSelectors.some(ellipsis=>el.matches(ellipsis)||Boolean(el.querySelector(ellipsis)))
      if(!intentionalEllipsis&&el.scrollWidth>el.clientWidth+2){
        violations.push({
          kind:'content-clipped',
          selector:selectorText,
          text,
          scrollWidth:el.scrollWidth,
          clientWidth:el.clientWidth,
          btnRect:rectOf(rect),
        })
      }
      // 2. Ancestor overflow slicing. This catches "ave Copy to Study Library" where the button
      // starts before the left edge of an overflow-hidden container.
      let anc=el.parentElement
      while(anc){
        const ancStyle=getComputedStyle(anc)
        if(ancStyle.overflowX==='hidden'||ancStyle.overflowX==='clip'){
          const ancRect=anc.getBoundingClientRect()
          if(rect.left<ancRect.left-1.5||rect.right>ancRect.right+1.5){
            violations.push({
              kind:'ancestor-clipped',
              selector:selectorText,
              text,
              btnRect:rectOf(rect),
              ancSelector:describe(anc),
              ancOverflowX:ancStyle.overflowX,
              ancRect:rectOf(ancRect),
            })
          }
        }
        if(anc===document.body)break
        anc=anc.parentElement
      }
    }
    return violations
  },{extraSelectors})
  assert.equal(
    violations.length,
    0,
    label+' has '+violations.length+' clipped control(s):\n'+JSON.stringify(violations,null,2),
  )
  return violations
}

/** Assert every visible select/toolbar inside the MindMap pane stays inside the pane's bounds. */
async function assertNoPaneOverflow(label){
  const violations=await page.locator('.mn-pane').first().evaluate(pane=>{
    const paneRect=pane.getBoundingClientRect()
    const rectOf=rect=>({
      left:Math.round(rect.left*100)/100,
      right:Math.round(rect.right*100)/100,
      width:Math.round(rect.width*100)/100,
    })
    const describe=node=>{
      let text=node.tagName.toLowerCase()
      if(node.id)text+='#'+node.id
      const classes=Array.from(node.classList).slice(0,3)
      if(classes.length)text+='.'+classes.join('.')
      return text
    }
    const violations=[]
    for(const el of pane.querySelectorAll('select, [role="toolbar"], .mn-toolbar, .mn-submodes, .mn-list-toolbar, .mn-outline-toolbar, .mn-header')){
      const rect=el.getBoundingClientRect()
      if(!(rect.width>0&&rect.height>0))continue
      const style=getComputedStyle(el)
      if(style.display==='none'||style.visibility==='hidden'||style.opacity==='0')continue
      if(rect.left<paneRect.left-1.5||rect.right>paneRect.right+1.5){
        violations.push({
          selector:describe(el),
          text:(el.textContent||'').replace(/\s+/g,' ').trim().slice(0,120),
          rect:rectOf(rect),
          paneRect:rectOf(paneRect),
        })
      }
    }
    return violations
  })
  assert.equal(
    violations.length,
    0,
    label+' has '+violations.length+' pane-overflowing select/toolbar(s):\n'+JSON.stringify(violations,null,2),
  )
}

try{
  // ---- 1. Seed a realistic employee Library workspace under a temporary AEXUS_BOT_HOME ----
  fs.mkdirSync(path.join(workspace,'press'),{recursive:true})

  fs.writeFileSync(path.join(workspace,'press','note.md'),'# Press Note\n\nDraft notes for the news desk.\n')

  // Two-page broadsheet PDF with a warm masthead and a readable body.
  const {PDFDocument,StandardFonts,rgb}=require('pdf-lib')
  const pdf=await PDFDocument.create()
  const bold=await pdf.embedFont(StandardFonts.HelveticaBold)
  const regular=await pdf.embedFont(StandardFonts.Helvetica)
  const pageWidth=595.28,pageHeight=841.89
  const first=pdf.addPage([pageWidth,pageHeight])
  first.drawRectangle({x:0,y:pageHeight-120,width:pageWidth,height:120,color:rgb(0.99,0.84,0.78)})
  first.drawText('FINANCIAL TIMES ASIA',{x:42,y:pageHeight-58,size:26,font:bold,color:rgb(0.11,0.11,0.12)})
  first.drawText('Global Markets & Semiconductor Supply Chain',{x:42,y:pageHeight-88,size:12.5,font:regular,color:rgb(0.24,0.2,0.2)})
  first.drawText('Asia Edition · 1311',{x:42,y:pageHeight-108,size:9,font:regular,color:rgb(0.35,0.27,0.25)})
  for(let line=0;line<28;line++)first.drawLine({start:{x:42,y:pageHeight-170-line*18},end:{x:42+510,y:pageHeight-170-line*18},thickness:.5,color:rgb(0.66,0.64,0.62)})
  const second=pdf.addPage([pageWidth,pageHeight])
  second.drawRectangle({x:0,y:pageHeight-64,width:pageWidth,height:64,color:rgb(0.99,0.84,0.78)})
  second.drawText('FINANCIAL TIMES ASIA · P2',{x:42,y:pageHeight-42,size:16,font:bold,color:rgb(0.11,0.11,0.12)})
  second.drawText('Markets notebook',{x:42,y:pageHeight-96,size:18,font:bold,color:rgb(0.14,0.14,0.14)})
  for(let line=0;line<30;line++)second.drawRectangle({x:42,y:pageHeight-132-line*18,width:line%6===0?380:502,height:4,color:rgb(0.78,0.77,0.75)})
  fs.writeFileSync(path.join(workspace,'FT Asia 1311.pdf'),Buffer.from(await pdf.save()))

  // 900x1300 portrait screenshot PNG with unmistakable bright top (0..48) and bottom (1252..1300)
  // banners, so opening it from the employee folder enters NativeStudyStudio external mode.
  const {createCanvas}=require('@napi-rs/canvas')
  const canvas=createCanvas(900,1300),context=canvas.getContext('2d')
  context.fillStyle='#f7f4ee';context.fillRect(0,0,900,1300)
  context.fillStyle='#ff2d75';context.fillRect(0,0,900,48)
  context.fillStyle='#ffffff';context.font='bold 22px sans-serif';context.fillText('LIVE CAPTURE · TOP BANNER',24,32)
  context.fillStyle='#00b8ff';context.fillRect(0,1252,900,48)
  context.fillStyle='#04263a';context.font='bold 22px sans-serif';context.fillText('LIVE CAPTURE · BOTTOM BANNER',24,1284)
  context.fillStyle='#1a2233';context.font='bold 34px sans-serif';context.fillText('Press briefing screenshot',52,132)
  context.fillStyle='#4b5563';context.font='18px sans-serif';context.fillText('@news_observer · 13:11',52,164)
  for(let block=0;block<9;block++){
    const y=220+block*112
    context.fillStyle=block%3===0?'#dfe8f2':'#eceff3';context.fillRect(52,y,796,88)
    context.fillStyle='#334155';context.font='16px sans-serif'
    context.fillText('Editorial thread paragraph '+(block+1)+' — deterministic layout fixture.',68,y+34)
    context.fillText('Markets, supply chain and reader annotations stay visible.',68,y+62)
  }
  fs.writeFileSync(path.join(workspace,'tweet-capture.png'),await canvas.encode('png'))

  fs.writeFileSync(
    path.join(workspace,'editorial-brief.md'),
    '# Editorial Brief\n\nSection 1 content.\n\n## Details\n\nMore text.',
  )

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

  // ---- 2. Start the disposable Core and launch the Library client ----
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
  const shot=name=>page.screenshot({path:path.join(out,name),animations:'disabled'})

  // =========================================================================
  // State A: Library root shelf ("All Spaces") at 1440, 1100 and 960
  // =========================================================================
  await page.locator('.company-navigation .library-view-trigger').click()
  const shelf=page.locator('section.library-view')
  await expect(shelf).toBeVisible()
  await shelf.locator('[data-tree-id="root"]').click()
  const rootGrid=shelf.locator('.library-shelf-grid')
  await expect(rootGrid).toBeVisible()
  for(const [width,height] of VIEWPORTS){
    await setViewport(width,height)
    await expect(rootGrid).toBeVisible()
    await assertZeroClippedControls(page,`State A Library root shelf (All Spaces) ${width}x${height}`)
    pass(`State A: root shelf "All Spaces" has zero clipped controls at ${width}x${height}`)
  }

  // =========================================================================
  // State B: Employee folder 新闻观察员 in Grid and List views at all three sizes
  // =========================================================================
  const navRow=shelf.locator('.library-nav-row').filter({hasText:'新闻观察员'}).first()
  await expect(navRow).toBeVisible()
  await navRow.click()
  await expect(shelf.locator('.library-breadcrumbs')).toContainText('新闻观察员')

  const viewToggle=shelf.locator('.library-view-toggle button')
  await viewToggle.nth(0).click()
  const grid=shelf.locator('.library-shelf-grid')
  await expect(grid).toBeVisible()
  const gridFile=name=>grid.locator(`.library-file-card[data-entry-name="${name}"]`)
  await expect(gridFile('tweet-capture.png')).toBeVisible()

  for(const [width,height] of VIEWPORTS){
    await setViewport(width,height)
    await expect(gridFile('tweet-capture.png')).toBeVisible()
    await assertZeroClippedControls(page,`State B employee folder grid ${width}x${height}`)
    pass(`State B: employee folder Grid view has zero clipped controls at ${width}x${height}`)
  }

  await viewToggle.nth(1).click()
  const table=shelf.locator('.library-list-table')
  await expect(table).toBeVisible()
  await expect(table.locator('tr[data-entry-name="FT Asia 1311.pdf"]')).toBeVisible()
  for(const [width,height] of VIEWPORTS){
    await setViewport(width,height)
    await expect(table.locator('tr[data-entry-name="FT Asia 1311.pdf"]')).toBeVisible()
    await assertZeroClippedControls(
      page,
      `State B employee folder list ${width}x${height}`,
      ['.library-list-table .library-card-actions button'],
    )
    pass(`State B: employee folder List view Actions column has zero clipped buttons at ${width}x${height}`)
  }

  await viewToggle.nth(0).click()
  await expect(grid).toBeVisible()

  // =========================================================================
  // State C: external PNG -> NativeStudyStudio external mode + image viewer
  // =========================================================================
  await setViewport(1440,900)
  await gridFile('tweet-capture.png').click()
  const studio=page.locator('.library-studio-root')
  await expect(studio).toBeVisible()
  const primaryButton=page.locator('button.library-studio-btn-primary')
  await expect(primaryButton).toBeVisible()
  await expect(primaryButton).toContainText(/Save Copy to Study Library|Save to Study/)
  const mediaImage=page.locator('.nsp-media-image')
  await expect(mediaImage).toBeVisible()
  await expect.poll(()=>mediaImage.evaluate(img=>img.complete&&img.naturalWidth>0),{timeout:30000,message:'External PNG must render in the Study Studio image viewer'}).toBe(true)
  pass('State C: external tweet-capture.png opens NativeStudyStudio with the image viewer and Save Copy to Study Library button')

  for(const [width,height] of VIEWPORTS){
    await setViewport(width,height)
    await expect(primaryButton).toBeVisible()
    await expect(primaryButton).toContainText(/Save Copy to Study Library|Save to Study/)

    // Reset zoom to 100% fit at the start of each viewport check.
    const zoomReset=page.locator('.nsp-toolbar .nsp-zoom-pct').first()
    if(await zoomReset.isVisible())await zoomReset.click()
    await page.waitForTimeout(80)

    // The primary button must stay fully inside its topbar parent at every width.
    const containment=await primaryButton.evaluate(el=>{
      const parent=el.parentElement
      const btnRect=el.getBoundingClientRect()
      const parentRect=parent.getBoundingClientRect()
      return {
        left:btnRect.left,
        right:btnRect.right,
        width:btnRect.width,
        parentLeft:parentRect.left,
        parentRight:parentRect.right,
      }
    })
    assert.ok(
      containment.left>=containment.parentLeft-0.5,
      `State C ${width}x${height}: Save Copy button left edge (${containment.left}) is before its parent (${containment.parentLeft})`,
    )
    assert.ok(
      containment.right<=containment.parentRight+0.5,
      `State C ${width}x${height}: Save Copy button right edge (${containment.right}) exceeds its parent (${containment.parentRight})`,
    )

    // The image top AND bottom edges must be fully visible at scrollTop === 0 in 100% fit mode.
    const fitCheck=await page.evaluate(()=>{
      const scroller=document.querySelector('.nsp-media-scroller')
      const image=document.querySelector('.nsp-media-image')
      if(!scroller||!image)return null
      scroller.scrollTop=0
      const scrollerRect=scroller.getBoundingClientRect()
      const imageRect=image.getBoundingClientRect()
      return {imageTop:imageRect.top,imageBottom:imageRect.bottom,scrollerTop:scrollerRect.top,scrollerBottom:scrollerRect.bottom}
    })
    assert.ok(fitCheck,'State C: the image scroller and image must exist')
    assert.ok(
      fitCheck.imageTop>=fitCheck.scrollerTop-0.5,
      `State C ${width}x${height}: image top ${fitCheck.imageTop} is above scroller top ${fitCheck.scrollerTop} at scrollTop 0`,
    )
    assert.ok(
      fitCheck.imageBottom<=fitCheck.scrollerBottom+0.5,
      `State C ${width}x${height}: image bottom ${fitCheck.imageBottom} exceeds scroller bottom ${fitCheck.scrollerBottom} in 100% fit mode`,
    )

    await assertZeroClippedControls(page,`State C external image studio ${width}x${height}`)
    if(width===1100)await shot('01-studio-external-image-1100px.png')
    if(width===960)await shot('02-studio-external-image-960px.png')

    // Zoom In must actually enlarge the rendered image width.
    const renderedWidth=()=>mediaImage.evaluate(img=>img.getBoundingClientRect().width)
    const initialWidth=await renderedWidth()
    const zoomIn=page.locator('.nsp-toolbar [aria-label="Zoom in"]').first()
    await expect(zoomIn).toBeVisible()
    await expect(zoomIn).toBeEnabled()
    await zoomIn.click()
    await expect.poll(renderedWidth,{timeout:5000,message:`State C ${width}x${height}: Zoom In must increase the rendered image width`}).toBeGreaterThan(initialWidth+1)
    await zoomReset.click()
    pass(`State C: external image studio, Save Copy button and image viewer are unclipped at ${width}x${height}; Zoom In enlarged the image from ${Math.round(initialWidth)}px`)
  }

  // =========================================================================
  // State D: Study Library PDF in Split Studio -> topbar, PDF toolbar, MindMap header tabs
  // =========================================================================
  await studio.locator('.library-studio-topbar [aria-label="Back to Library"]').click()
  await expect(grid).toBeVisible()
  await setViewport(1440,900)
  await gridFile('FT Asia 1311.pdf').click()
  const pdfStudio=page.locator('.library-studio-root')
  await expect(pdfStudio).toBeVisible()
  await expect(pdfStudio.locator('.nsp-toolbar').first()).toBeVisible()
  // External PDF opens in clean single-pane reader (no multi-view switcher); save a copy to Study Library and open it there for Split Studio checks.
  await expect(pdfStudio.locator('[data-studio-layout]')).toHaveCount(0)
  const savePdfBtn=pdfStudio.locator('button.library-studio-btn-primary')
  await expect(savePdfBtn).toBeEnabled()
  await savePdfBtn.click()
  await expect(savePdfBtn).toHaveCount(0,{timeout:30000})
  await pdfStudio.locator('.library-studio-topbar [aria-label="Back to Library"]').click()
  await expect(pdfStudio).toHaveCount(0)
  await shelf.locator('[data-tree-id="reader:library"]').click()
  await gridFile('FT Asia 1311.pdf').click()
  await expect(pdfStudio).toBeVisible()
  await expect(pdfStudio.locator('.nsp-toolbar').first()).toBeVisible()

  // Bind the Study Library PDF to a fresh study set so the MindMap header and its four tab modes render.
  const createForm=pdfStudio.locator('.mn-create-form')
  await expect(createForm).toBeVisible({timeout:30000})
  await createForm.locator('input[name="title"]').fill('Zero Clipping PDF Study')
  await createForm.locator('button[type="submit"]').click()
  await expect(pdfStudio.locator('.mn-submodes')).toBeVisible({timeout:30000})
  const splitButton=pdfStudio.locator('[data-studio-layout="split"]')
  await splitButton.click()
  await expect(splitButton).toHaveAttribute('aria-pressed','true')

  for(const [width,height] of [VIEWPORTS[1],VIEWPORTS[2]]){
    await setViewport(width,height)
    await expect(pdfStudio.locator('.library-studio-topbar')).toBeVisible()
    await expect(pdfStudio.locator('.nsp-toolbar').first()).toBeVisible()
    for(const tabName of ['Mind Map','Outline','Cards','Review']){
      await expect(pdfStudio.locator('.mn-submodes [role="tab"]').filter({hasText:tabName})).toBeVisible()
    }

    await assertZeroClippedControls(page,`State D Split Studio topbar/PDF toolbar/MindMap header ${width}x${height}`)
    await assertNoPaneOverflow(`State D Mind Map submode ${width}x${height}`)
    pass(`State D: Split Studio topbar, PDF toolbar and MindMap header tabs are unclipped at ${width}x${height}`)

    await pdfStudio.locator('.mn-submodes [role="tab"]').filter({hasText:'Outline'}).click()
    await expect(pdfStudio.locator('.mn-outline-host')).toBeVisible()
    await assertNoPaneOverflow(`State D Outline submode ${width}x${height}`)
    await assertZeroClippedControls(page,`State D Outline submode ${width}x${height}`)
    pass(`State D: Outline submode toolbar/selects stay inside the MindMap pane at ${width}x${height}`)

    await pdfStudio.locator('.mn-submodes [role="tab"]').filter({hasText:'Cards'}).click()
    await expect(pdfStudio.locator('.mn-list')).toBeVisible()
    await assertNoPaneOverflow(`State D Cards submode ${width}x${height}`)
    await assertZeroClippedControls(page,`State D Cards submode ${width}x${height}`)
    pass(`State D: Cards submode toolbar/selects stay inside the MindMap pane at ${width}x${height}`)

    await pdfStudio.locator('.mn-submodes [role="tab"]').filter({hasText:'Mind Map'}).click()
    await expect(pdfStudio.locator('.mn-map')).toBeVisible()
  }

  // =========================================================================
  // State E: Mission view with an open page at 1440, 1100 and 960
  // =========================================================================
  await page.locator('.company-navigation .app-view-button').filter({hasText:/Mission/i}).first().click()
  const mission=page.locator('.mission-workspace')
  await expect(mission).toBeVisible()
  await expect(mission.locator('.app-shell')).toBeVisible()
  await expect(mission.locator('.sidebar')).toBeVisible()
  await mission.locator('.sidebar-add').click()
  const titleInput=mission.getByRole('textbox',{name:/^(Page title|页面标题)$/})
  await expect(titleInput).toBeVisible()
  await titleInput.fill('Zero Clipping Mission Page')
  await page.waitForTimeout(300)
  pass('State E: Mission Notebook opened a native page with no legacy shell')

  for(const [width,height] of VIEWPORTS){
    await setViewport(width,height)
    await expect(mission.locator('header.topbar')).toBeVisible()
    await assertZeroClippedControls(page,`State E Mission page ${width}x${height}`)
    pass(`State E: Mission page topbar has zero clipped controls at ${width}x${height}`)
    if(width===960)await shot('03-mission-page-960px.png')
  }

  assert.deepEqual(errors,[],'Expected zero uncaught page errors: '+errors.join('; '))
  fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({
    passed:true,
    mode,
    viewports:VIEWPORTS,
    checks,
    errors,
    paidModelCalls:0,
    realEngineSessions:0,
    productionDataUsed:false,
    hiddenWindows:!web,
  },null,2)+'\n')
  console.log(`\nALL ${checks.length} ZERO-CLIPPING AUDIT CHECKS PASSED (${mode.toUpperCase()})`)
}catch(error){
  console.error(error)
  await page?.screenshot({path:path.join(out,'failure.png'),animations:'disabled'}).catch(()=>{})
  throw error
}finally{
  await stopApp()
  await f?.close().catch(()=>{})
  fs.rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:100})
}
