// Library file thumbnails end-to-end: an isolated employee workspace ("新闻观察员") containing a
// multi-page PDF, a >1.15 MB editorial PNG, Python, Markdown, a sensitive dotfile and a non-rasterizable
// archive. Verifies Grid/List thumbnail rendering, PDF page badges, graphic fallbacks, hidden-file
// handling and the on-disk preview cache. Hidden Electron desktop or headless Web; no paid model calls,
// no engine sessions and no real user state.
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
const out=path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS||'test-output/library-file-thumbnails')
fs.mkdirSync(out,{recursive:true})
// Every fixture lives under this disposable AEXUS_BOT_HOME; the user's real state is never read.
const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-library-file-thumbnails-')))
const workspace=path.join(home,'workspaces','press-analyst')
const probe=net.createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=probe.address().port;await new Promise(resolve=>probe.close(resolve))

const GRID_FILES=['FT Asia 1311.pdf','ft-us-huang-p7.png','make_press.py','editorial-brief.md']
const LIST_FILES=['FT Asia 1311.pdf','ft-us-huang-p7.png','make_press.py']

let f,page,app,browser
const checks=[],errors=[]
const pass=text=>{checks.push(text);console.log('PASS '+mode+': '+text)}

/** Launch the hidden desktop window or the headless Web client against the fixture Core. */
async function launchApp(){
  const application=process.env.AEXUS_BOT_TEST_APP
  if(web){
    browser=await chromium.launch({headless:true,...(process.env.AGENTS_BROWSER_CHANNEL?{channel:process.env.AGENTS_BROWSER_CHANNEL}:process.platform==='darwin'?{channel:'chrome'}:{})})
    const page=await browser.newPage({viewport:{width:1440,height:960}})
    await page.goto('http://127.0.0.1:'+port)
    await page.locator('.web-login input').fill(fs.readFileSync(path.join(home,'control.token'),'utf8').trim())
    await page.getByRole('button',{name:'Enter workspace',exact:true}).click()
    return page
  }
  await f.stop()
  const env={...f.env,AEXUS_BOT_HIDDEN:'1',AEXUS_BOT_WIDTH:'1440',AEXUS_BOT_HEIGHT:'960'}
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

/** Recursively count cached preview JSON files under <AEXUS_BOT_HOME>/preview-cache. */
function countPreviewJson(directory){
  let count=0
  let entries=[]
  try{entries=fs.readdirSync(directory,{withFileTypes:true})}catch{return 0}
  for(const entry of entries){
    const target=path.join(directory,entry.name)
    if(entry.isDirectory())count+=countPreviewJson(target)
    else if(entry.isFile()&&entry.name.endsWith('.json'))count++
  }
  return count
}

try{
  // ---- 1. Seed a realistic employee Library workspace under a temporary AEXUS_BOT_HOME ----
  fs.mkdirSync(path.join(workspace,'press'),{recursive:true})

  fs.writeFileSync(
    path.join(workspace,'press','edition-index.md'),
    '# Press Edition Index\n\n- FT Asia 1311 — markets and semiconductor supply chain\n- Editorial desk hand-off notes\n',
  )

  // Three-page broadsheet PDF with a warm salmon masthead and two-column body rules.
  const {PDFDocument,StandardFonts,rgb}=require('pdf-lib')
  const pdf=await PDFDocument.create()
  const bold=await pdf.embedFont(StandardFonts.HelveticaBold)
  const regular=await pdf.embedFont(StandardFonts.Helvetica)
  const pageWidth=595.28,pageHeight=841.89
  const first=pdf.addPage([pageWidth,pageHeight])
  first.drawRectangle({x:0,y:pageHeight-132,width:pageWidth,height:132,color:rgb(0.99,0.84,0.78)})
  first.drawText('FINANCIAL TIMES ASIA',{x:42,y:pageHeight-66,size:27,font:bold,color:rgb(0.11,0.11,0.12)})
  first.drawText('Global Markets & Semiconductor Supply Chain',{x:42,y:pageHeight-94,size:12.5,font:regular,color:rgb(0.24,0.2,0.2)})
  first.drawText('Tuesday · Asia Edition · 1311',{x:42,y:pageHeight-116,size:9,font:regular,color:rgb(0.35,0.27,0.25)})
  const columnTop=pageHeight-168,columnWidth=240,columnGap=32
  for(const column of [0,1]){
    const x=42+column*(columnWidth+columnGap)
    first.drawRectangle({x,y:columnTop-330,width:columnWidth,height:330,color:rgb(0.97,0.96,0.94)})
    for(let line=0;line<22;line++){
      const width=column===0?columnWidth-(line%5===0?52:0):columnWidth-(line%7===0?74:0)
      first.drawLine({start:{x,y:columnTop-18-line*13},end:{x:x+width,y:columnTop-18-line*13},thickness:.5,color:rgb(0.62,0.6,0.58)})
    }
  }
  first.drawText('Huang steps back from the board as fab capacity tightens',{x:42,y:columnTop-366,size:14,font:bold,color:rgb(0.12,0.12,0.12)})
  for(let line=0;line<8;line++)first.drawLine({start:{x:42,y:columnTop-390-line*13},end:{x:42+columnWidth*2+columnGap,y:columnTop-390-line*13},thickness:.5,color:rgb(0.68,0.66,0.64)})
  const second=pdf.addPage([pageWidth,pageHeight])
  second.drawRectangle({x:0,y:pageHeight-64,width:pageWidth,height:64,color:rgb(0.99,0.84,0.78)})
  second.drawText('FINANCIAL TIMES ASIA · P2',{x:42,y:pageHeight-42,size:16,font:bold,color:rgb(0.11,0.11,0.12)})
  second.drawText('Markets notebook',{x:42,y:pageHeight-96,size:18,font:bold,color:rgb(0.14,0.14,0.14)})
  for(let line=0;line<30;line++)second.drawRectangle({x:42,y:pageHeight-132-line*18,width:line%6===0?380:502,height:4,color:rgb(0.78,0.77,0.75)})
  const third=pdf.addPage([pageWidth,pageHeight])
  third.drawRectangle({x:0,y:pageHeight-64,width:pageWidth,height:64,color:rgb(0.99,0.84,0.78)})
  third.drawText('FINANCIAL TIMES ASIA · P3',{x:42,y:pageHeight-42,size:16,font:bold,color:rgb(0.11,0.11,0.12)})
  third.drawText('Technology and supply chain',{x:42,y:pageHeight-102,size:18,font:bold,color:rgb(0.14,0.14,0.14)})
  for(let line=0;line<26;line++)third.drawRectangle({x:42+(line%2)*268,y:pageHeight-140-Math.floor(line/2)*20,width:236,height:5,color:rgb(0.8,0.79,0.77)})
  fs.writeFileSync(path.join(workspace,'FT Asia 1311.pdf'),Buffer.from(await pdf.save()))

  // Large editorial chart PNG: deterministic RGB noise texture plus solid bar-chart foreground.
  const {createCanvas}=require('@napi-rs/canvas')
  const canvas=createCanvas(1400,1000),context=canvas.getContext('2d')
  context.fillStyle='#f7f4ee';context.fillRect(0,0,1400,1000)
  const region={x:70,y:250,width:1260,height:660}
  const texture=context.createImageData(region.width,region.height)
  let seed=0x2f6e2b1
  const nextByte=()=>{seed=(seed*1664525+1013904223)>>>0;return (seed>>>16)&255}
  for(let index=0;index<region.width*region.height;index++){
    texture.data[index*4]=nextByte()
    texture.data[index*4+1]=nextByte()
    texture.data[index*4+2]=nextByte()
    texture.data[index*4+3]=255
  }
  context.putImageData(texture,region.x,region.y)
  context.fillStyle='rgba(255,255,255,0.16)';context.fillRect(region.x,region.y,region.width,region.height)
  context.fillStyle='#141414';context.font='bold 34px sans-serif';context.fillText('SEMICONDUCTOR CAPACITY · WEEKLY',70,110)
  context.fillStyle='#5c5c5c';context.font='18px sans-serif';context.fillText('Source: editorial desk · deterministic fixture',70,150)
  const palette=['#1f5f9e','#c7473c','#2f7d5a','#b9862f']
  for(let bar=0;bar<11;bar++){
    const height=180+((bar*97)%360)
    context.fillStyle=palette[bar%palette.length]
    context.fillRect(region.x+58+bar*105,region.y+region.height-height-64,72,height)
    context.fillStyle='#202020';context.font='16px sans-serif'
    context.fillText(String(12+bar*3),region.x+66+bar*105,region.y+region.height-30)
  }
  context.strokeStyle='#343434';context.lineWidth=3
  context.beginPath();context.moveTo(region.x+28,region.y+30);context.lineTo(region.x+28,region.y+region.height-56);context.lineTo(region.x+region.width-24,region.y+region.height-56);context.stroke()
  const png=await canvas.encode('png')
  assert.ok(png.length>1.15*1024*1024,'Editorial fixture PNG must exceed 1.15 MiB: '+png.length)
  fs.writeFileSync(path.join(workspace,'ft-us-huang-p7.png'),png)

  fs.writeFileSync(
    path.join(workspace,'make_press.py'),
    `"""Build the daily international press edition bundle."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path


@dataclass
class PressBuilder:
    """Assemble edition metadata and page assets for publishing."""

    edition_date: date
    sections: list[str] = field(default_factory=list)

    def add_section(self, name: str) -> None:
        # Sections stay in editorial order for the nightly build.
        self.sections.append(name)

    def build_daily_edition(self, output: Path) -> Path:
        payload = {
            "date": self.edition_date.isoformat(),
            "sections": self.sections,
            "status": "ready",
        }
        output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        return output
`,
  )

  fs.writeFileSync(
    path.join(workspace,'editorial-brief.md'),
    '# Daily Editorial Brief\n\nKey highlights from international press editions and market analysis.\n',
  )
  fs.writeFileSync(path.join(workspace,'.env'),'SECRET_API_KEY=do_not_render_in_thumbnail\n')
  fs.writeFileSync(path.join(workspace,'press-bundle.zip'),Buffer.from('504b0506'+'00'.repeat(18),'hex'))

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

  await page.locator('.company-navigation .library-view-trigger').click()
  const shelf=page.locator('section.library-view')
  await expect(shelf).toBeVisible()

  const navRow=shelf.locator('.library-nav-row').filter({hasText:'新闻观察员'}).first()
  await expect(navRow).toBeVisible()
  await navRow.click()
  await expect(shelf.locator('.library-breadcrumbs')).toContainText('新闻观察员')

  // Grid view is the primary shelf presentation.
  const viewToggle=shelf.locator('.library-view-toggle button')
  await viewToggle.nth(0).click()
  const grid=shelf.locator('.library-shelf-grid')
  await expect(grid).toBeVisible()

  const fileCard=name=>grid.locator(`.library-file-card[data-entry-name="${name}"]`)

  // ---- 3. Employee folder card renders the employee portrait ----
  const pressFolder=grid.locator('.library-folder-card[data-entry-name="press"]')
  await expect(pressFolder).toBeVisible()
  await expect(pressFolder.locator('.employee-portrait')).toBeVisible()
  pass('Grid view shows the press/ subfolder card with the employee portrait')

  // ---- 4. Rasterizable files show image-cover thumbnails with no generic icon ----
  for(const name of GRID_FILES){
    const card=fileCard(name)
    await expect(card).toBeVisible()
    assert.equal(await card.locator('.library-card-icon').count(),0,`${name} must not fall back to a generic card icon`)
    await expect.poll(()=>card.locator('.library-file-thumb').getAttribute('data-preview').catch(()=>null),{timeout:30000,message:`${name} thumbnail must resolve to an image cover`}).toBe('image')
    const image=card.locator('img.library-file-thumb-img')
    await expect(image).toBeVisible()
    await expect.poll(()=>image.evaluate(img=>img.complete&&img.naturalWidth>40&&img.naturalHeight>40&&img.naturalWidth<=360&&img.naturalHeight<=480).catch(()=>false),{timeout:30000,message:`${name} thumbnail must decode within the bounded cover size`}).toBe(true)
  }
  pass('PDF, PNG, Python and Markdown cards render bounded image-cover thumbnails without .library-card-icon')

  // PDF page-count badge plus format label.
  const pdfBadges=fileCard('FT Asia 1311.pdf').locator('.library-file-thumb-badges')
  await expect(pdfBadges).toContainText(/3\s*(p|页)/i)
  await expect(pdfBadges).toContainText('PDF')
  pass('FT Asia 1311.pdf thumbnail badge reports three pages and the PDF format')

  // ---- 5. Non-rasterizable archive shows the graphic fallback at full height ----
  const zipCard=fileCard('press-bundle.zip')
  await expect(zipCard).toBeVisible()
  assert.equal(await zipCard.locator('.library-card-icon').count(),0,'Archive must use the graphic cover, not a generic card icon')
  const zipThumb=zipCard.locator('.library-file-thumb')
  await expect(zipThumb).toHaveAttribute('data-preview','graphic')
  const zipBox=await zipThumb.boundingBox()
  assert.ok(zipBox&&zipBox.height>=110,'Archive graphic cover must be at least 110px tall; got '+(zipBox?.height??'null'))
  pass('press-bundle.zip renders a full-height graphic cover with no generic card icon')

  // ---- 6. Sensitive dotfiles never render image covers, even when hidden files are shown ----
  const hiddenToggle=shelf.locator('.library-page-header input[type="checkbox"]').first()
  await hiddenToggle.check()
  const envCard=fileCard('.env')
  await expect(envCard).toBeVisible()
  await expect(envCard.locator('.library-file-thumb')).toHaveAttribute('data-preview','graphic')
  await hiddenToggle.uncheck()
  pass('.env appears with Hidden files enabled but keeps the graphic cover; SECRET_API_KEY is never rendered')

  await shot('01-library-file-thumbnails-grid.png')

  // ---- 7. List view renders miniature covers for every rasterizable file ----
  await shelf.locator('.library-view-toggle button').nth(1).click()
  const table=shelf.locator('.library-list-table')
  await expect(table).toBeVisible()
  for(const name of LIST_FILES){
    const row=table.locator(`tr[data-entry-name="${name}"]`)
    await expect(row).toBeVisible()
    const image=row.locator('.library-list-cell-thumb img.library-file-thumb-img')
    await expect(image).toBeVisible()
    await expect.poll(()=>image.evaluate(img=>img.complete&&img.naturalWidth>40).catch(()=>false),{timeout:30000,message:`${name} list row must show a miniature cover`}).toBe(true)
  }
  await shot('02-library-file-thumbnails-list.png')
  pass('List view shows visible miniature covers inside .library-list-cell-thumb for PDF, PNG and Python rows')

  // ---- 8. Preview covers are persisted in the on-disk cache under the temporary home ----
  const previewCache=path.join(home,'preview-cache')
  await expect.poll(()=>countPreviewJson(previewCache),{timeout:30000,message:'Preview thumbnails must be persisted under AEXUS_BOT_HOME/preview-cache'}).toBeGreaterThanOrEqual(3)
  pass('At least three rendered covers are persisted as JSON files in '+previewCache)

  assert.deepEqual(errors,[],'Expected zero uncaught page errors: '+errors.join('; '))
  fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({passed:true,mode,checks,errors,paidModelCalls:0,realEngineSessions:0,productionDataUsed:false,hiddenWindows:!web,previewCache},null,2)+'\n')
}catch(error){
  console.error(error)
  await page?.screenshot({path:path.join(out,'failure.png'),animations:'disabled'}).catch(()=>{})
  throw error
}finally{
  await stopApp()
  await f?.close().catch(()=>{})
  fs.rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:100})
}
