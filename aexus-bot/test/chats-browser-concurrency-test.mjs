import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'
import katex from 'katex'
import { findFreePort } from './fixtures/e2e-harness.mjs'
import { E2EChatsHarness, REPO_ROOT } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const awaitingUpload = `<form><div class="ProseMirror" id="prompt-textarea" role="textbox" contenteditable="true" style="height:40px"></div>
<input type="file" hidden><button id="composer-submit-button" type="button" aria-label="Send">Send</button></form><main></main><script>
const form=document.querySelector('form'), editor=document.querySelector('[contenteditable]'), send=form.querySelector('button'), files=form.querySelector('input');
files.onchange=()=>{
  const file=files.files[0];if(!file)return;
  form.querySelector('[data-testid=attachment]')?.remove();
  const chip=document.createElement('div');chip.dataset.testid='attachment';chip.textContent=file.name;form.append(chip);
  const status=document.createElement('span');status.setAttribute('role','status');status.textContent='Uploading…';form.append(status);
  send.disabled=true;
  window.releaseFixtureUpload=()=>{status.remove();send.disabled=false;};
  window.recordUpload(file.name);
};
send.onclick=()=>{
  const text=editor.textContent.trim();if(!text||send.disabled)return;
  window.recordFixtureSend('chatgpt',text,Boolean(form.querySelector('[data-testid=attachment]')));
  editor.textContent='';form.querySelector('[data-testid=attachment]')?.remove();files.value='';
  const main=document.querySelector('main');
  const user=document.createElement('div');user.dataset.turn='user';user.textContent=text;main.append(user);
  const response=document.createElement('article');response.dataset.turn='assistant';response.textContent='Upload received.';main.append(response);
  history.replaceState({},'','/c/c1234567-23ab-44cd-8102-aaaabbbbcccc');
};
</script>`

const independent = (vendor)=>{
  const gemini=vendor==='gemini'
  const equation=katex.renderToString('\\frac{13}{15}\\approx 0.87',{displayMode:true})
  return `${gemini?'<aside><button type="button" aria-label="Send">Send a note</button></aside>':''}
  ${gemini?'<input-container><div class="ql-editor" role="textbox" contenteditable="true" style="height:40px"></div>':'<form><textarea data-testid="chat_input_input"></textarea>'}
  <button type="button" data-testid="chat_input_send_button" aria-label="Send">Send</button>${gemini?'</input-container>':'</form>'}<main></main><script>
const composer=document.querySelector('input-container,form');
const editor=composer.firstElementChild;
const main=document.querySelector('main');
const otherButton=document.querySelector('aside button');
if(otherButton)otherButton.onclick=()=>window.recordFixtureSend('${vendor}','Wrong Send button');
const send=composer.querySelector('button');
let pressed=false;
send.onpointerdown=()=>{pressed=true;};
send.onclick=()=>{
 if(${gemini}&&!pressed)return;
 pressed=false;
 const text=(editor.isContentEditable?editor.textContent:editor.value).trim();if(!text)return;
 window.recordFixtureSend('${vendor}',text);
 if(editor.isContentEditable)editor.textContent='';else editor.value='';
 const user=document.createElement('${gemini?'user-query':'div'}');user.dataset.testid='send_message';user.textContent=text;main.append(user);
 const reply=document.createElement('${gemini?'model-response':'div'}');reply.dataset.testid='receive_message';
 const body=document.createElement('div');body.dataset.testid='message_text_content';body.className='markdown';
 body.innerHTML=${JSON.stringify(`The panel has answered.${gemini?equation:''}`)};
 reply.append(body);
 ${gemini?"window.publishFixtureReply=()=>main.append(reply); window.publishFixtureThread=()=>history.replaceState({},'','/app/boardfixture');":
   "main.append(reply); history.replaceState({},'','/chat/12340001');"}
};
</script>`
}

const h=new E2EChatsHarness()
const desktop=process.argv.includes('--desktop')
let chrome
try {
  await h.start({withExt:false,web:!desktop,envOverrides:{AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR:h.makeTempDir()}})
  const call=async (cmd,args={})=>{const r=await h.rpc(cmd,args);assert.ok(r.ok,r.error);return r.data}
  await call('settings.set',{language:'en'})
  const surface=desktop?await h.launchElectron():await h.launchWeb()
  const {page}=surface
  const extension=h.makeTempDir()
  await fs.cp(path.join(REPO_ROOT,'resources/chrome-extension'),extension,{recursive:true})
  const background=path.join(extension,'background.js')
  const directPort='const DEFAULT_WS_PORT = 19528;'
  const source=await fs.readFile(background,'utf8')
  assert.ok(source.includes(directPort))
  await fs.writeFile(background,source.replace(directPort,`const DEFAULT_WS_PORT = ${await findFreePort()};`))
  chrome=await chromium.launchPersistentContext(h.makeTempDir(),{channel:'chromium',headless:true,args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]})
  const uploads=[],sends=[]
  let released=false
  await chrome.exposeFunction('recordUpload',name=>uploads.push(name))
  await chrome.exposeFunction('recordFixtureSend',(vendor,text,hasAttachment=false)=>sends.push({vendor,text,released,hasAttachment}))
  await chrome.route('https://**/*',route=>{
    const host=new URL(route.request().url()).hostname
    return route.fulfill({contentType:'text/html; charset=utf-8',body:host==='chatgpt.com'?awaitingUpload:
      host==='gemini.google.com'?independent('gemini'):host==='www.doubao.com'?independent('doubao'):'<p>Offline</p>'})
  })
  const worker=chrome.serviceWorkers()[0]??await chrome.waitForEvent('serviceworker')
  await worker.evaluate(port=>chrome.storage.local.set({wsPort:port}),h.extPort)
  await expect.poll(async()=>(await call('chats.status')).extensionConnected,{timeout:15000}).toBe(true)
  const [chatgpt,gemini,doubao]=await Promise.all([
    call('chats.create',{providerId:'chatgpt',name:'Image upload'}),
    call('chats.create',{providerId:'gemini',name:'Gemini panel'}),
    call('chats.create',{providerId:'doubao',name:'Doubao panel'}),
  ])
  await h.openNavView(page,'chats')
  const select=target=>page.locator(`[data-character-id="${target.id}"] .chats-character-open`).click()
  const draft=page.locator('#prompt-input')
  const screenshot=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=','base64')
  const startUpload=async(name,text)=>{
    await select(chatgpt)
    await page.getByRole('tabpanel',{name:'Web AI'}).locator('input[type=file]').setInputFiles({name,mimeType:'image/png',buffer:screenshot})
    await expect(page.locator(`[data-attachment-name="${name}"]`)).toBeVisible()
    await draft.fill(text)
    await draft.press('Enter')
    await expect.poll(()=>uploads.includes(name),{timeout:12000}).toBe(true)
  }
  await page.locator('[data-chats-subpage="board"]').click()
  await page.locator('[data-board-create]').click()
  await expect(page.locator('.chats-board-modal')).toHaveCount(0)
  await page.locator('[data-board-empty-add="true"]').click()
  const dialog=page.locator('.chats-board-modal')
  for(const target of [gemini,doubao])await dialog.locator('label.chats-board-target-row').filter({hasText:target.name}).click()
  await dialog.getByRole('button',{name:'Save Changes'}).click()
  await page.locator('[data-chats-subpage="web"]').click()
  await startUpload('first-image.png','Read the attached sketch.')
  const chatgptTab=chrome.pages().find(p=>p.url().startsWith('https://chatgpt.com/'))
  assert.ok(chatgptTab)
  await page.locator('[data-chats-subpage="board"]').click()
  const question='Why does dry air feel cooler?'
  await page.locator('.chats-board-composer-input').fill(question)
  await page.getByRole('button',{name:'Broadcast',exact:true}).click()
  await expect.poll(()=>sends.filter(item=>item.text===question).length,{timeout:6000}).toBe(2)
  const boardWhileUploading=sends.filter(item=>item.text===question&&!item.released).map(item=>item.vendor).sort()
  released=true
  if(!chatgptTab.isClosed())await chatgptTab.evaluate(()=>window.releaseFixtureUpload())
  const geminiCard=page.locator(`[data-board-card="web:${gemini.id}"]`)
  await expect(geminiCard.getByRole('status')).toHaveText('Waiting for reply')
  await expect(geminiCard.locator('.chats-board-status-dot')).toHaveCSS('animation-name','none')
  await expect(geminiCard.locator('.chats-board-thinking-dot')).toHaveCount(0)
  const geminiTab=chrome.pages().find(p=>p.url()==='https://gemini.google.com/app')
  assert.ok(geminiTab)
  const releasedReplyAt=performance.now()
  await geminiTab.evaluate(()=>window.publishFixtureReply())
  await expect(geminiCard.locator('.rich-math-block .katex')).toHaveCount(1,{timeout:3000})
  const geminiBeforeThreadMs=Math.round(performance.now()-releasedReplyAt)
  assert.equal(geminiTab.url(),'https://gemini.google.com/app')
  await geminiTab.evaluate(()=>window.publishFixtureThread())
  await expect.poll(async()=>(await call('chats.get',{id:gemini.id})).rounds.at(-1)?.assistantText??'')
    .toMatch(/\$\$\n\\frac\{13\}\{15\}\\approx 0\.87\n\$\$/)
  const savedGemini=(await call('chats.get',{id:gemini.id})).rounds.at(-1)
  assert.equal(savedGemini.sessionUrl,'https://gemini.google.com/app/boardfixture')
  assert.equal(sends.filter(item=>item.vendor==='gemini'&&item.text===question).length,1)
  await expect.poll(()=>sends.length,{timeout:14000}).toBe(3)
  await expect.poll(async()=>(await call('chats.get',{id:chatgpt.id})).rounds.at(-1)?.status,{timeout:14000}).toBe('done')

  await page.locator('[data-chats-subpage="web"]').click()
  const cancelled='Do not post this second sketch.'
  await startUpload('cancelled-image.png',cancelled)
  await page.getByRole('button',{name:'Stop',exact:true}).click()
  await expect(page.locator('.chats-focus-scroll [data-round-status]').last()).toHaveAttribute('data-round-status','interrupted')
  const stopped=(await call('chats.get',{id:chatgpt.id})).rounds.at(-1)
  assert.equal(stopped.prompt,cancelled)
  assert.equal(stopped.attachments[0].name,'cancelled-image.png')
  await expect.poll(()=>chatgptTab.isClosed()).toBe(true)
  const lateCancelledSends=sends.filter(item=>item.text===cancelled).length
  const followup='Explain the sketch in plain language.'
  await draft.fill(followup)
  await draft.press('Enter')
  await expect.poll(()=>sends.some(item=>item.text===followup),{timeout:14000}).toBe(true)
  const inheritedAttachment=sends.find(item=>item.text===followup).hasAttachment
  assert.ok(sends.every(item=>item.text!=='Wrong Send button'))
  console.log(JSON.stringify({boardWhileUploading,lateCancelledSends,inheritedAttachment,geminiBeforeThreadMs}))
  assert.deepEqual(boardWhileUploading,['doubao','gemini'])
  assert.equal(lateCancelledSends,0)
  assert.equal(inheritedAttachment,false)

  if (!desktop) {
    await expect.poll(async()=>(await call('chats.get',{id:chatgpt.id})).rounds.at(-1)?.status).toBe('done')
    let releaseGeminiOptions
    const pendingGeminiOptions = new Promise(resolve => { releaseGeminiOptions = resolve })
    let geminiReads = 0
    await page.route('**/api/rpc', async route => {
      const request = route.request().postDataJSON()
      const id = request.args?.characterId
      if (request.cmd !== 'chats.models' || (id !== gemini.id && id !== chatgpt.id)) return route.continue()
      if (id === gemini.id) {
        geminiReads++
        await pendingGeminiOptions
      }
      const name = id === gemini.id ? 'Fixture Gemini model' : 'Fixture ChatGPT model'
      const models = id === gemini.id && geminiReads === 1 ? [] : [{ id: name, name, selected: true }]
      await route.fulfill({ json: { ok: true, data: {
        models, currentModel: name, efforts: [], tools: [], toolsVerified: true,
      } } })
    })
    const chooseModel = page.getByRole('button',{name:'Choose model',exact:true})
    const modelPanel = page.locator('#chats-focus-options')
    try {
      await select(gemini)
      await chooseModel.click()
      await expect.poll(()=>geminiReads).toBe(1)
      await expect(modelPanel.getByText('Reading web models…')).toBeVisible()
      await select(chatgpt)
      await chooseModel.click()
      await expect(modelPanel.getByRole('radio',{name:'Fixture ChatGPT model'})).toBeVisible()
      await select(gemini)
      if (!(await modelPanel.isVisible())) await chooseModel.click()
      await expect(modelPanel.getByText('Reading web models…')).toBeVisible()
      await expect(modelPanel.locator('.is-spinning')).toHaveCount(0)
    } finally {
      releaseGeminiOptions()
    }
    await expect(modelPanel.getByText(/No model picker detected/)).toBeVisible()
    assert.equal(geminiReads,1)
    await chooseModel.click()
    await chooseModel.click()
    await expect(modelPanel.getByRole('radio',{name:'Fixture Gemini model'})).toBeVisible()
    assert.equal(geminiReads,2)
    console.log('PASS separate capability loading states, one active read per chat, static status, and recovery on reopening an empty result')
  }
  if(desktop)await surface.assertHidden()
  assert.deepEqual(h.pageErrors,[])
} finally {await chrome?.close();await h.teardown()}
