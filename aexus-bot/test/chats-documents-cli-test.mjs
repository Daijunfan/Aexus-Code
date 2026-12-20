import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {launchIsolatedApp} from './fixtures/e2e-harness.mjs'
import {documentsPage,names} from './fixtures/chats-document-page.mjs'

const homeDir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'aexus-docs-')))
const env={AEXUS_BOT_CHATS_DISABLE_EXT:'1',AEXUS_BOT_CHATS_FIXTURE:'0'}
const launch=()=>launchIsolatedApp({homeDir,env})
let ui=await launch()
const chats=(...args)=>ui.f.cli('chats',...args)
try{
  const {prompt,files}=await documentsPage(ui)
  const {id}=await chats('create','--name','数据库原理','--provider-id','grok')
  const sent=await chats('send','--characters',JSON.stringify([id]),'--prompt',prompt)
  const roundId=sent.roundIds[id]
  const save=name=>chats('reply-document',id,'--round-id',roundId,'--file-id',name)
  const receipt=()=>ui.app.evaluate(()=>globalThis.docExports)
  assert.ok(sent.results[0].ok,sent.results[0].error)
  const before=(await chats('get',id)).rounds[0]
  console.log('Official card references in local sample',names.filter(name=>before.assistantText.includes(name)).length)
  assert.equal(await receipt(),0)
  await assert.rejects(save('absent.pdf'))
  const [first,concurrent]=await Promise.all([save(names[0]),save(names[0])])
  assert.equal(concurrent.id,first.id)
  assert.equal(await receipt(),1)
  console.log('PASS first export, concurrent duplicate resolved from local attachment')
  for(const mode of ['duplicate','mismatch']){
    await ui.app.evaluate((_,mode)=>{globalThis.docMode=mode},mode)
    await assert.rejects(save(names[1]),/多个同名|未显示|未找到/)
    assert.equal(await receipt(),1)
  }
  console.log('PASS unknown name, ambiguous document and changed prompt do not trigger download')
  for (const mode of ['wrong-name','wrong-format']) {
    await ui.app.evaluate((_,mode)=>{globalThis.docMode=mode},mode)
    await assert.rejects(save(names[1]))
    const files=(await chats('get',id)).rounds[0].replyDocuments
    assert.equal(files.filter(f=>f.attachment).length,1)
    assert.equal(fs.readdirSync(path.join(homeDir,'chats-web','attachments')).length,1)
  }
  console.log('PASS incorrect filename and document format refused without storing another file')
  await ui.app.evaluate(()=>{globalThis.docMode='normal'})
  const attempts=await receipt()
  const saved=[first,...await Promise.all(names.slice(1).map(save))]
  assert.equal(await receipt(),attempts+3)
  assert.equal((await chats('get',id)).rounds[0].replyDocuments.length,4)
  await ui.assertHiddenWindows()
  await ui.cleanClose()
  ui=await launch()
  for(const [index,name] of names.entries()){
    const file=await save(name)
    assert.equal(file.id,saved[index].id)
    const chunk=await chats('attachment-read',id,'--round-id',roundId,'--attachment-id',file.id)
    assert.ok(files[index].equals(Buffer.from(chunk.dataBase64,'base64')))
    console.log('PASS offline file after restart',name,file.size)
  }
  await ui.assertHiddenWindows()
  assert.deepEqual(ui.errors,[])
  if(!process.env.AEXUS_BOT_TEST_APP||process.env.AEXUS_BOT_TEST_PACKAGED_WEB==='1'){
    await ui.cleanClose()
    ui=await launchIsolatedApp({homeDir,env,web:true,width:920,height:680})
    const {page}=ui
    await page.locator('[data-view-id="chats"]').click()
    await page.locator('[data-character-id="'+id+'"]').first().click()
    await page.locator('[data-chats-preview-document]').first().waitFor({timeout:5000})
    assert.deepEqual(await page.locator('[data-chats-preview-document]').evaluateAll(nodes=>nodes.map(n=>n.dataset.chatsPreviewDocument)),names)
    assert.equal(await page.locator('.chats-markdown a[href*="grok.com/c/"]').count(),1)
    for(const [i,name] of names.entries()){
      await page.locator('[data-chats-preview-document="'+name+'"]').click()
      const dialog=page.locator('[data-reply-preview]')
      await dialog.waitFor({timeout:5000})
      if(i===0)await dialog.locator('[data-pdf-page="1"] canvas').waitFor({timeout:5000})
      else await dialog.getByText(['','WAL recovery','128','Checkpoint'][i],{exact:true}).waitFor({timeout:5000})
      if(i===2){
        assert.deepEqual(await dialog.locator('td').allTextContents(),['Commit','','128'])
      }
      const [download]=await Promise.all([page.waitForEvent('download',{timeout:5000}),dialog.locator('[data-reply-download]').click()])
      assert.equal(download.suggestedFilename(),name)
      assert.ok(fs.readFileSync(await download.path()).equals(files[i]))
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden',timeout:2500})
      console.log('PASS browser inline preview and original download',name)
    }
    assert.deepEqual(ui.errors,[])
  }
}finally{await ui.cleanClose(); fs.rmSync(homeDir,{recursive:true,force:true})}
