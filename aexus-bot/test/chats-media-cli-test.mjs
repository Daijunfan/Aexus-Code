import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {setTimeout as sleep} from 'node:timers/promises'
import {launchIsolatedApp} from './fixtures/e2e-harness.mjs'
import {mediaPages,finalBytes} from './fixtures/chats-media-page.mjs'

const homeDir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'aexus-picture-')))
const env={AEXUS_BOT_CHATS_FIXTURE:'0',AEXUS_BOT_CHATS_DISABLE_EXT:'1'}
const launch=(web=false)=>launchIsolatedApp({homeDir,env,web,width:920,height:670})
let ui=await launch()
const chats=(...args)=>ui.f.cli('chats',...args)
const check=(valid,label,details={})=>{
  console.log(valid?'PASS':'FAIL',label,JSON.stringify(details))
  if(!valid)process.exitCode=1
}
const items=[]
try {
  await mediaPages(ui)
  for(const provider of ['chatgpt','gemini']){
    const {id}=await chats('create','--name','一致性 · '+provider,'--provider-id',provider)
    const send=await chats('send','--characters',JSON.stringify([id]),'--prompt','用图说明缓存一致性协议的状态变化。','--async')
    const seen=new Set()
    const start=Date.now()
    while(Date.now()-start<8000){
      const {data}=await ui.f.request(null,'chats.follow',{runId:send.runId})
      for(const event of data.events){
        if(event.imageGen?.status==='partial' && event.imageGen.previewUrl && event.imageGen.progress!=null)seen.add(event.imageGen.progress)
        if(event.fullText)assert.ok(!event.fullText.includes('data:image/'),'base64 must not leak to ordinary text events')
      }
      if(!data.active)break
      await sleep(85)
    }
    const item=await chats('get',id)
    const r=item.rounds.at(-1)
    check(seen.has(32)&&seen.has(78),provider+' real progress and image preview',{steps:[...seen]})
    check(r.status==='done' && r.assistantText.includes('/api/chats-attachments/') && !r.assistantText.includes('data:image/') && !r.assistantText.includes('blob:'),provider+' local reply',{status:r.status,chars:r.assistantText.length,error:r.error?.slice(0,110)})
    const file=r.replyDocuments?.find(d=>d.attachment?.isImage)?.attachment
    check(!!file && r.attachments.length===0,provider+' reply image separate from input')
    items.push({id,provider,file,roundId:r.id})
    if(r.status==='done' && item.sessionUrl){
      const read=await chats('remote-open',provider,'--url',item.sessionUrl,'--character-id',id)
      const imported=read.character.rounds
      check(imported.length===1 && imported[0].id===r.id && imported[0].assistantText===r.assistantText,provider+' idempotent history import',{rounds:imported.length})
    }
  }
  const code=await chats('remote-open','chatgpt','--url','https://chatgpt.com/c/markdown')
  const sample=code.character.rounds[0]
  check(sample.assistantText.includes('![示例](data:image/png;base64,') && !sample.replyDocuments?.length,'preserve literal image markdown in code')
  if(items[0].file){
    const denied=await ui.f.request(null,'chats.attachment-read',{id:code.character.id,roundId:sample.id,attachmentId:items[0].file.id})
    assert.equal(denied.ok,false)
    console.log('PASS unrelated conversation cannot resolve the reply attachment')
  }
  const dir=path.join(homeDir,'chats-web/attachments')
  const files=fs.existsSync(dir)?fs.readdirSync(dir):[]
  check(files.length===1,'deduplicated final asset, no orphan previews',{files:files.length})
  const size=items.reduce((n,item)=>n+fs.statSync(path.join(homeDir,'chats-web',item.id+'.json')).size,0)
  console.log('combined conversation JSON bytes',size)
  await ui.assertHiddenWindows()
  await ui.cleanClose()
  ui=await launch()
  for(const item of items){
    const {id,provider,file,roundId}=item
    if(!file)continue
    const read=await chats('attachment-read',id,'--round-id',roundId,'--attachment-id',file.id)
    assert.deepEqual(Buffer.from(read.dataBase64,'base64'),finalBytes)
    console.log('PASS',provider,'offline original matched after restart',read.size)
  }
  await ui.assertHiddenWindows()
  assert.deepEqual(ui.errors,[])
  if(!process.env.AEXUS_BOT_TEST_APP || process.env.AEXUS_BOT_TEST_PACKAGED_WEB==='1') {
    await ui.cleanClose()
    ui=await launch(true)
    const {page}=ui
    await page.locator('[data-view-id="chats"]').click()
    for(const {id,provider} of items){
      await page.locator('[data-character-id="'+id+'"]').first().click()
      const image=page.locator('#chats-panel-web [data-chats-image-preview]').first()
      await image.waitFor({state:'visible',timeout:5500})
      await image.evaluate(img=>img.decode())
      await sleep(400)
      const bounds=await image.boundingBox()
      const header=await page.locator('#chats-panel-web .chats-stage-toolbar').first().boundingBox()
      const composer=await page.locator('#chats-panel-web .chats-composer').first().boundingBox()
      assert.ok(header && bounds && composer && bounds.y>=header.y+header.height && bounds.y+bounds.height<=composer.y,JSON.stringify({bounds,header,composer}))
      const bytes=await image.evaluate(async img=>{
        const res=await fetch(img.currentSrc)
        return [...new Uint8Array(await res.arrayBuffer())]
      })
      assert.ok(Buffer.from(bytes).equals(finalBytes))
      await image.hover()
      const [download]=await Promise.all([page.waitForEvent('download',{timeout:4000}),
        page.locator('#chats-panel-web .chats-image-action-btn').first().click({timeout:4000})])
      assert.ok(fs.readFileSync(await download.path()).equals(finalBytes))
      await image.click()
      await page.locator('[data-chats-lightbox]').waitFor({state:'visible',timeout:2500})
      await page.keyboard.press('Escape')
      console.log('PASS',provider,'browser bytes, narrow fit, download and zoom',bounds.width,bounds.height)
    }
    assert.deepEqual(ui.errors,[])
  }
} finally {
  await ui.cleanClose()
  fs.rmSync(homeDir,{recursive:true,force:true})
}
