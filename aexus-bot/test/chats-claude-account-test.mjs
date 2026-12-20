import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'
import { findFreePort } from './fixtures/e2e-harness.mjs'
import { E2EChatsHarness, REPO_ROOT } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const pools = [{ id:'abc', label:'Account A' }, { id:'bac', label:'Account B' }]
const document = { id:'generated-report', name:'Report.pdf' }
const documentBytes = '%PDF-1.7\nfixture\n%%EOF'
const thinkingSummary = 'Compare the available measurements first.'
const portal = `<!doctype html><html><body>
<div id="pools"></div>
<button id="model">GPT</button><div id="model-menu" hidden>
<button role="option" aria-selected="false"><img alt="Claude">Claude test model</button></div>
<button id="output-button">Chat</button><div id="output-menu" role="listbox" hidden>
<button data-output="chat" aria-selected="true">Chat</button><button data-output="docx" aria-selected="false">Word</button>
<button data-output="xlsx" aria-selected="false">Excel</button><button data-output="pptx" aria-selected="false">PowerPoint</button></div>
<div id="attachment-chips"></div><form id="composer"><input type="file" hidden><textarea id="prompt"></textarea><button type="button" id="send">Send</button></form>
<main></main><script>
let pool = 'abc', model = 'GPT', output = 'chat';
for (const item of ${JSON.stringify(pools)}) {
  const b = document.createElement('button'); b.className = 'pool';
  b.innerHTML = '<div class="pool-name"><span class="pool-check"></span>' + item.label + '<span class="pool-status">Online</span></div>';
  b.setAttribute('aria-pressed', String(pool === item.id));
  b.onclick = () => { pool = item.id; document.querySelectorAll('.pool').forEach(x => x.setAttribute('aria-pressed', String(x === b))); };
  document.querySelector('#pools').append(b);
}
const menu = document.querySelector('#model-menu');
document.querySelector('#model').onclick = () => menu.hidden = !menu.hidden;
menu.firstElementChild.onclick = () => { model='Claude'; menu.firstElementChild.setAttribute('aria-selected','true'); document.querySelector('#model').textContent='Claude test model'; menu.hidden=true; };
const outputButton = document.querySelector('#output-button'), outputMenu = document.querySelector('#output-menu');
outputButton.onclick = () => outputMenu.hidden = !outputMenu.hidden;
for (const option of outputMenu.children) option.onclick = () => {
  output = option.dataset.output;
  for (const item of outputMenu.children) item.setAttribute('aria-selected', String(item === option));
  outputButton.textContent = option.textContent;
  outputMenu.hidden = true;
};
document.querySelector('[type=file]').onchange = event => {
  const file=event.target.files[0];
  if (!location.search) history.replaceState({},'', '/?chat=upload-test');
  const chip=document.createElement('span'); chip.className='attachment-chip'; chip.textContent=file.name;
  document.querySelector('#attachment-chips').append(chip);
};
const send = document.querySelector('#send');
send.onclick = () => {
  if (send.classList.contains('stop')) {
    window.recordClaudeStop(new URL(location.href).searchParams.get('chat'));
    send.classList.remove('stop');send.textContent='Send';return;
  }
  const input = document.querySelector('#prompt'); if (!input.value) return;
  const text = input.value; input.value = '';
  if (!location.search) history.replaceState({},'', '/?chat='+crypto.randomUUID());
  window.recordClaudeSend(pool,model,text,new URL(location.href).searchParams.get('chat'),output);
  const turn = document.createElement('article'); turn.className='message assistant';
  const body=document.createElement('div'); body.className='message-text'; body.textContent='Received '+text; turn.append(body); document.querySelector('main').append(turn);
  if (text==='expired upload credential') {
    body.textContent=''; const error=document.createElement('div');error.className='message-error';error.textContent='Upload credential expired';turn.append(error);
  }
  if (text==='hold before stop') { send.classList.add('stop');send.textContent='Stop'; }
  if (!location.search) history.replaceState({},'', '/?chat='+crypto.randomUUID());
};
</script></body></html>`

const h = new E2EChatsHarness()
const desktop = process.argv.includes('--desktop')
let chrome
try {
  // Stub only the catalog on the disposable Core. The real portal never receives a test request.
  const preload = path.join(h.makeTempDir(), 'catalog.cjs')
  const statusFile = path.join(path.dirname(preload),'status.json')
  await fs.writeFile(statusFile,JSON.stringify({pools}))
  const catalogStub = `const originalFetch = globalThis.fetch; globalThis.fetch = (url, ...args) =>
    String(url) === 'http://127.0.0.1:8766/api/status' ? Promise.resolve(Response.json(JSON.parse(require('node:fs').readFileSync(${JSON.stringify(statusFile)},'utf8')))) : originalFetch(url, ...args);`
  await fs.writeFile(preload, catalogStub)
  await h.start({ withExt:false, web:!desktop, envOverrides: {
    NODE_OPTIONS: '--require=' + preload, AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR:h.makeTempDir(),
  } })
  const call = async (cmd, args = {}) => { const r = await h.rpc(cmd, args); assert.ok(r.ok, r.error); return r.data }
  await call('settings.set', { language:'en' })
  const surface = desktop ? await h.launchElectron({ extraEnv:{ NODE_OPTIONS:'' } }) : await h.launchWeb()
  if (desktop) await surface.app.evaluate((_electron, entries) => {
    const original = globalThis.fetch
    globalThis.testClaudeCatalog = {pools:entries}
    globalThis.fetch = (url, ...args) => String(url) === 'http://127.0.0.1:8766/api/status'
      ? Promise.resolve(Response.json(globalThis.testClaudeCatalog)) : original(url, ...args)
  }, pools)
  const { page } = surface
  assert.deepEqual(await call('chats.claude-accounts'), { accounts:pools })
  const setImageState = async (ready, stage) => {
    const catalog = {pools:[{...pools[0],image_ready:true},{...pools[1],image_ready:ready,image_recovery:true}],
      extensions:[{pool:'bac',image_stage:stage}]}
    await fs.writeFile(statusFile,JSON.stringify(catalog))
    if (desktop) await surface.app.evaluate((_electron,status)=>{globalThis.testClaudeCatalog=status},catalog)
  }
  await setImageState(false,'图片连接需要重新登录微软')
  assert.deepEqual((await call('chats.claude-accounts')).accounts.map(a=>a.imageStatus),['ready','verify-login'])
  const extension = h.makeTempDir()
  await fs.cp(process.env.AEXUS_BOT_TEST_EXTENSION_DIR || path.join(REPO_ROOT, 'resources/chrome-extension'), extension, {recursive:true})
  const bg = path.join(extension, 'background.js')
  const instrument = 'async function sendTabOp(tabId, op, params = {}) {'
  const workerSource = await fs.readFile(bg,'utf8')
  assert.ok(workerSource.includes(instrument))
  await fs.writeFile(bg, workerSource.replace('const DEFAULT_WS_PORT = 19528;', 'const DEFAULT_WS_PORT = '+await findFreePort()+';')
    .replace(instrument,instrument+`
      if (op === 'copilotConversation' && params.action === 'follow') globalThis.fixtureNativeFollows=(globalThis.fixtureNativeFollows||0)+1;
      if (op === 'startResponseWatch' && params.adapter?.id === 'claude_code') globalThis.fixtureNativeDomWatches=(globalThis.fixtureNativeDomWatches||0)+1;
    `))
  chrome = await chromium.launchPersistentContext(h.makeTempDir(), { channel:'chromium', headless:true, args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`] })
  let available = pools
  const receipts = []
  let sequence=0, subscriptions=0, stopCount=0
  let releaseFinal
  const finalAllowed = new Promise(resolve=>{releaseFinal=resolve})
  const nativeChats=new Map()
  await chrome.exposeFunction('recordClaudeSend',(pool,model,text,id,output)=>{
    receipts.push({pool,model,text,output})
    const chat=nativeChats.get(id) ?? {id,title:'Portal chat',pool,model:'opus',messages:[],files:[],generation:null}
    nativeChats.set(id,chat)
    const sender={id:++sequence,role:'user',content:text,pool,model:'opus',created:1700000000+sequence}
    chat.messages.push(sender)
    const assistant={...sender,role:'assistant',id:++sequence,content:'Received '+text}
    if(text==='expired upload credential'){assistant.content='';assistant.error='Upload credential expired'}
    if(text==='native stream'||text==='hold before stop'){chat.generation=assistant.id;chat.pending=assistant}
    else chat.messages.push(assistant)
  })
  await chrome.exposeFunction('recordClaudeStop',id=>{
    const chat=nativeChats.get(id)
    assert.equal(chat.messages.at(-1).content,'hold before stop')
    stopCount++
    chat.messages.push({...chat.pending,content:'One partial answer.',error:'回答已停止'})
    chat.generation=null
  })
  await chrome.route('**/*',async route => {
    const url = new URL(route.request().url())
    if (url.origin !== 'http://127.0.0.1:8766') return route.fulfill({ contentType:'text/html', body:'<p>Offline</p>' })
    if (url.pathname === '/api/status') return route.fulfill({json:{pools:available}})
    const [,apiPath,resource,id,action,generation]=url.pathname.split('/')
    if(apiPath==='api' && resource==='chats'){
      const chat=nativeChats.get(id)
      if(action==='generation' && chat?.generation===Number(generation)){
        let events
        if (chat.messages.at(-1).content==='hold before stop') {
          events=[{type:'delta',text:'One partial answer.'}]
        } else {
          subscriptions++
          events=subscriptions===2
            ? [{type:'reasoning',text:'Compare the '},{type:'delta',text:'Portal'}]
            : [{type:'reasoning',text:thinkingSummary},{type:'delta',text:'Portal partial'}]
        }
        if(subscriptions===3 && chat.messages.at(-1).content==='native stream'){
          await finalAllowed
          events.push({type:'delta',text:' and final.'},{type:'done'})
          chat.messages.push({...chat.pending,content:'Portal partial and final.',reasoning:thinkingSummary,artifacts:[document]})
          chat.generation=null
        }
        return route.fulfill({status:200,headers:{'Content-Type':'application/x-ndjson','X-Generation-Id':generation},body:events.map(x=>JSON.stringify(x)).join('\n')+'\n'})
      }
      if(chat) return route.fulfill({json:chat})
      if(id==='upload-test')return route.fulfill({json:{id,pool:'abc',model:'opus',messages:[],files:[{name:'note.txt'}]}})
      return route.fulfill({status:404,json:{detail:'Unknown chat'}})
    }
    if(url.pathname === `/api/files/${document.id}/download`) return route.fulfill({contentType:'application/pdf',body:documentBytes})
    if (url.pathname.startsWith('/api/')) return route.fulfill({json:[]})
    return route.fulfill({ contentType:'text/html; charset=utf-8', body:portal })
  })
  const worker = chrome.serviceWorkers()[0] ?? await chrome.waitForEvent('serviceworker')
  await worker.evaluate(port => chrome.storage.local.set({ wsPort:port }), h.extPort)
  await expect.poll(async () => (await call('chats.status')).extensionConnected).toBe(true)
  await h.openNavView(page, 'chats')
  const create = async accountId => {
    await page.locator('[data-chats-new-character]').click()
    const dialog = page.locator('[data-chats-character-dialog]')
    await expect(dialog.locator('[data-provider-option^="claude"]')).toHaveCount(1)
    await dialog.getByRole('radio', {name:/^Claude/}).click()
    await expect(dialog).not.toContainText(/Opus|5\.5/)
    const accounts = dialog.getByLabel('Claude account', {exact:true})
    await expect(accounts.locator('option')).toHaveCount(3)
    await accounts.selectOption(accountId)
    if (accountId === 'bac') await expect(dialog.getByRole('status')).toContainText('Microsoft sign-in')
    else await expect(dialog).not.toContainText('Microsoft sign-in')
    await dialog.getByRole('button', {name:'Create',exact:true}).click()
    await expect(dialog).toBeHidden()
    const { characters } = await call('chats.list')
    const chat = characters.find(c => c.providerId === (accountId ? 'claude_code' : 'claude') && c.accountId === (accountId || undefined))
    assert.ok(chat); assert.equal(chat.model, undefined); assert.equal(chat.name,'Claude')
    return chat
  }
  await create('')
  const a = await create('abc')
  const b = await create('bac')
  await page.reload()
  await page.locator(`[data-character-id="${b.id}"] .chats-character-open`).click()
  await expect(page.locator('#prompt-input')).toHaveAttribute('placeholder','Message Claude… (/ commands)')
  await page.locator('.chats-composer input[type=file]').setInputFiles({name:'pixel.png',mimeType:'image/png',
    buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=','base64')})
  const notice=page.locator('.chats-account-image-notice')
  await expect(notice).toContainText('Account B')
  await expect(notice).toContainText('Microsoft sign-in')
  await page.locator(`[data-character-id="${a.id}"] .chats-character-open`).click()
  await expect(notice).toBeHidden()
  await page.locator(`[data-character-id="${b.id}"] .chats-character-open`).click()
  await expect(notice).toBeVisible()
  await setImageState(false,'图片上传等待同账号续期凭据')
  await notice.getByRole('button',{name:'Check again'}).click()
  await expect(notice).toContainText('restore this account')
  await setImageState(true,'图片连接需要重新登录微软')
  await notice.getByRole('button',{name:'Check again'}).click()
  await expect(notice).toBeHidden()
  await expect.poll(async()=>(await call('chats.claude-accounts')).accounts[1].imageStatus).toBe('ready')
  await page.locator('[data-remove-attachment]').click()
  await page.locator('#prompt-input').fill('second account')
  await page.locator('#prompt-input').press('Enter')
  await expect(page.locator('.chats-focus-scroll [data-round-status="done"]')).toContainText('Received second account', {timeout:20000})
  const file = await call('chats.attachment-upload', {name:'note.txt',dataBase64:Buffer.from('hello').toString('base64')})
  const first = await call('chats.send', { characterIds:[a.id], prompt:'first account', attachments:[file.id] })
  assert.equal(first.results[0].ok,true,first.results[0].error)
  assert.deepEqual(receipts,[{pool:'bac',model:'Claude',text:'second account',output:'chat'},{pool:'abc',model:'Claude',text:'first account',output:'chat'}])
  const fork = await call('chats.fork', {id:b.id})
  assert.equal(fork.accountId,'bac')
  const group = await call('chats.group-save', { name:'Account group', memberIds:[a.id,b.id] })
  assert.deepEqual(group.conversations.map(c=>c.accountId).sort(), ['abc','bac'])
  available = [pools[0]]
  const result = await call('chats.send', {characterIds:[b.id], prompt:'must not fall back'})
  assert.equal(result.results[0].ok,false)
  assert.match(result.results[0].error,/账号/)
  assert.equal(receipts.length,2)
  const failure=await call('chats.send',{characterIds:[a.id],prompt:'expired upload credential'})
  assert.equal(failure.results[0].ok,false)
  assert.match(failure.results[0].error,/Upload credential expired/)
  const failed=(await call('chats.get',{id:a.id})).rounds.at(-1)
  assert.equal(failed.status,'error')
  assert.equal(failed.assistantText,'')
  await page.locator(`[data-character-id="${a.id}"] .chats-character-open`).click()
  const word=page.locator('[data-chats-tool="docx"]:visible').first()
  await expect(word).toBeVisible()
  await word.click()
  await expect(word).toHaveAttribute('aria-pressed','true')
  await page.locator('#prompt-input').fill('native stream')
  await page.locator('#prompt-input').press('Enter')
  const row=page.locator('.chats-focus-scroll [data-round-status]').last()
  try {
    await expect(row.locator('.chats-markdown')).toHaveText('Portal partial',{timeout:15000})
    await expect(row).toHaveAttribute('data-round-status','streaming')
    await expect.poll(()=>subscriptions).toBe(3)
    await page.reload()
    await page.locator(`[data-character-id="${a.id}"] .chats-character-open`).click()
    await expect(row.locator('.chats-markdown')).toHaveText('Portal partial')
    const thought = row.locator('.chats-thinking-toggle')
    await expect(thought).toBeVisible()
    if (await thought.getAttribute('aria-expanded')==='false') await thought.click()
    await expect(row.locator('.chats-thinking-body')).toHaveText(thinkingSummary)
    const count=()=>worker.evaluate(()=>globalThis.fixtureNativeFollows||0)
    const before=await count()
    await new Promise(resolve=>setTimeout(resolve,5000))
    const extraFollowRpc=(await count())-before
    const domWatches=await worker.evaluate(()=>globalThis.fixtureNativeDomWatches||0)
    assert.ok(extraFollowRpc <= 1, 'Native workbench should wait for a revision in silence')
    assert.equal(domWatches,0)
    console.log(JSON.stringify({quietWindowMs:5000,extraFollowRpc,domWatches}))
  } finally { releaseFinal() }
  await expect(row).toHaveAttribute('data-round-status','done',{timeout:12000})
  await expect(row.locator('.chats-markdown')).toHaveText('Portal partial and final.')
  const savedRound=(await call('chats.get',{id:a.id})).rounds.at(-1)
  assert.equal(savedRound.thinkingText,thinkingSummary)
  assert.deepEqual(savedRound.replyDocuments,[document])
  const saveButton=row.locator('[data-chats-reply-document="Report.pdf"]')
  await expect(saveButton).toBeVisible()
  const askForDocument={id:a.id,roundId:savedRound.id,fileId:document.id}
  if (!desktop) {
    const [download]=await Promise.all([page.waitForEvent('download'),saveButton.click()])
    assert.equal(download.suggestedFilename(),document.name)
    assert.equal(await fs.readFile(await download.path(),'utf8'),documentBytes)
  }
  const stored=await call('chats.reply-document',askForDocument)
  assert.equal(stored.name,document.name)
  const chunk=await call('chats.attachment-read',{id:a.id,roundId:savedRound.id,attachmentId:stored.id})
  assert.equal(Buffer.from(chunk.dataBase64,'base64').toString(),documentBytes)
  assert.equal((await h.rpc('chats.reply-document',{...askForDocument,fileId:'unrelated'})).ok,false)
  assert.equal(receipts.filter(receipt=>receipt.text==='native stream').length,1)
  assert.equal(receipts.find(receipt=>receipt.text==='native stream').output,'docx')
  assert.equal(subscriptions,3)
  const linked=(await call('chats.get',{id:a.id})).sessionUrl
  const imported=(await call('chats.chrome-open',{providerId:'claude_code',url:linked})).character
  assert.equal(imported.accountId,'abc')
  assert.equal(imported.rounds.at(-1).accountId,'abc')
  assert.equal(imported.rounds.at(-1).thinkingText,thinkingSummary)
  assert.deepEqual(imported.rounds.at(-1).replyDocuments,[document])
  assert.equal(imported.rounds.find(r=>r.prompt==='expired upload credential').status,'error')
  const rejected=await h.rpc('chats.chrome-open',{providerId:'claude_code',url:linked,characterId:b.id})
  assert.equal(rejected.ok,false)
  assert.equal((await call('chats.get',{id:b.id})).accountId,'bac')
  await page.locator(`[data-character-id="${a.id}"] .chats-character-open`).click()
  await page.locator('#prompt-input').fill('hold before stop')
  await page.locator('#prompt-input').press('Enter')
  await expect(row.locator('.chats-markdown')).toHaveText('One partial answer.',{timeout:15000})
  await page.getByRole('button',{name:'Stop',exact:true}).click()
  await expect(row).toHaveAttribute('data-round-status','interrupted')
  await expect.poll(()=>stopCount).toBe(1)
  assert.equal(receipts.filter(receipt=>receipt.text==='hold before stop').length,1)
  if (desktop) await surface.assertHidden()
  assert.deepEqual(h.pageErrors,[])
  console.log('PASS Claude picker, account-scoped image status, draft preservation, renewal and recheck, identity on send, reload, fork and group')
} finally {
  await chrome?.close()
  await h.teardown()
}
