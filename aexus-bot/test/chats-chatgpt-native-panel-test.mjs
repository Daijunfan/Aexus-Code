import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'
import { findFreePort } from './fixtures/e2e-harness.mjs'
import { E2EChatsHarness, REPO_ROOT } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const panelOrigin = 'https://connector-id-dfbccc248e43b6fe7d187129e21b5ec8.web-sandbox.oaiusercontent.com'
const study = 'a1234567-23ab-44cd-8102-aaaabbbbcccc'
const studyUrl = `https://chatgpt.com/c/${study}`
const archiveUrl = 'https://chatgpt.com/c/b1234567-23ab-44cd-8102-aaaabbbbcccc'
const provider = `<form><button type="button" id="menu" aria-label="Add files and more" aria-expanded="false">Menu</button>
  <div role="menu" hidden><button type="button" data-list-navigation-item id="image"><div data-menu-row-content>Create image<br>Visualize anything</div></button>
  <button type="button" role="menuitem" id="research">Deep research</button></div>
  <div data-composer-markdown class="ProseMirror" role="textbox" contenteditable="true" style="height:36px"><p></p></div>
  <input type="file" accept="image/*" hidden>
  <button type="button" aria-label="Send prompt" id="send">Send</button></form><main></main>
<script>
  const menu = document.querySelector('[role=menu]'), trigger = document.querySelector('#menu');
  const editor = document.querySelector('[contenteditable]');
  trigger.onclick = () => { menu.hidden = !menu.hidden; trigger.setAttribute('aria-expanded',String(!menu.hidden)); };
  document.addEventListener('keydown', e => { if (e.key==='Escape' && !menu.hidden) trigger.click(); });
  function pick(mode){
    for(const old of editor.querySelectorAll('[data-prompt-link-href]')) old.replaceWith(old.textContent);
    const chip=document.createElement('span');
    chip.contentEditable='false';
    if(mode==='image') {
      chip.dataset.inlineSelectionPill='';chip.dataset.systemHintType='picture_v2';
      chip.dataset.promptLinkHref='chatgpt-system-hint://picture_v2';chip.textContent='Create image';
    } else {
      chip.setAttribute('app-mention-path','app://connector_openai_deep_research');
      chip.dataset.promptLinkHref='app://connector_openai_deep_research';chip.textContent='Deep research';
    }
    editor.querySelector('p').append(chip,' ');
    menu.hidden=true;trigger.setAttribute('aria-expanded','false');
  }
  document.querySelector('#image').onclick=()=>pick('image');
  document.querySelector('#research').onclick=()=>pick('research');
  document.querySelector('input[type=file]').onchange = event => {
    const file=event.target.files[0];
    const preview=new Image();preview.src=URL.createObjectURL(file);preview.alt=file.name;
    document.querySelector('form').append(preview);
    editor.querySelector('p').prepend('Old text from before the upload ');
  };
  document.querySelector('#send').onclick=()=>{
    const copy=editor.cloneNode(true);
    copy.querySelectorAll('[data-prompt-link-href]').forEach(chip=>chip.remove());
    window.readNativeSend(copy.textContent.trim(),[...editor.querySelectorAll('[data-prompt-link-href]')].map(chip=>chip.dataset.promptLinkHref));
    setTimeout(()=>{
      editor.innerHTML='<p></p>';
      const canvas=document.createElement('canvas');canvas.width=128;canvas.height=128;
      const ctx=canvas.getContext('2d');ctx.fillStyle='green';ctx.fillRect(0,0,128,128);
      const turn=document.createElement('div');turn.dataset.virtualizedTurn='';
      turn.innerHTML='<div data-turn="user"><img alt="User attachment"></div><div data-response-body><div data-testid="generated-image-gallery"><button><img alt="Generated image 1"></button></div></div><article data-turn="assistant"><div class="markdown">The drawing is ready.</div></article>';
      for(const img of turn.querySelectorAll('img'))img.src=canvas.toDataURL();
      document.querySelector('main').replaceChildren(turn);
      history.replaceState({},'','/c/b1234567-23ab-44cd-8102-aaaabbbbcccc');
    },2400);
  }
</script>`
const report = `<main><p>Research completed in less than one minute</p><p>0 sources</p>
<button><h2>Questions before research</h2><p>What floor area needs heating?</p>
<p>What is your current heating system?</p><ol start="3"><li>Include your climate region so the comparison can reflect winter temperatures.</li></ol></button></main>`
const studyPage = `<div data-chatgpt-conversation-selection-target="${study}"><div data-virtualized-turn>
<div data-chatgpt-search-unit-key="t:user"><span data-prompt-link-href="app://connector_openai_deep_research">Deep research</span><p>Compare heat pumps.</p></div>
<div data-response-body><div id="study-panel" data-mcp-app-frame data-mcp-app-origin-generated="${panelOrigin}"></div></div>
<div data-chatgpt-search-unit-key="t:assistant"><div class="markdown">Started deep research.</div></div></div></div>${provider}
<script>setTimeout(()=>{document.querySelector('#study-panel').innerHTML='<iframe title="Deep research" src="${panelOrigin}/?fixture=1"></iframe>';},1500)</script>`
const archivedImage = `<div data-virtualized-turn>
<div data-chatgpt-search-unit-key="archived:user"><span data-prompt-link-href="chatgpt-system-hint://picture_v2">Create image</span><p>Archived image request.</p></div>
<div data-response-body id="saved-gallery"></div>
<div data-chatgpt-search-unit-key="archived:assistant"><div class="markdown">The saved drawing.</div></div></div>${provider}
<script>setTimeout(()=>{
  const canvas=document.createElement('canvas');canvas.width=canvas.height=128;
  canvas.getContext('2d').fillRect(0,0,128,128);
  document.querySelector('#saved-gallery').innerHTML='<div data-testid="generated-image-gallery"><button><img alt="Archived image" src="'+canvas.toDataURL()+'"></button></div>';
},1500)</script>`

const h = new E2EChatsHarness()
let chrome
try {
  await h.start({withExt:false,web:true,envOverrides:{ AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR:h.makeTempDir() }})
  const call=async (cmd,args={})=>{const result=await h.rpc(cmd,args);assert.ok(result.ok,result.error);return result.data}
  await call('settings.set',{language:'en'})
  const {page}=await h.launchWeb()
  const extension=h.makeTempDir()
  await fs.cp(path.join(REPO_ROOT,'resources/chrome-extension'),extension,{recursive:true})
  const workerFile=path.join(extension,'background.js')
  await fs.writeFile(workerFile,(await fs.readFile(workerFile,'utf8')).replace('const DEFAULT_WS_PORT = 19528;',`const DEFAULT_WS_PORT = ${await findFreePort()};`))
  chrome=await chromium.launchPersistentContext(h.makeTempDir(),{channel:'chromium',headless:true,args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]})
  const submissions=[]
  await chrome.exposeFunction('readNativeSend',(prompt,chips)=>submissions.push({prompt,chips}))
  await chrome.route('https://**/*',route=>{
    const url=new URL(route.request().url())
    return route.fulfill({contentType:'text/html; charset=utf-8',body:url.origin===panelOrigin ? report : url.href===studyUrl ? studyPage : url.href===archiveUrl ? archivedImage : provider})
  })
  const worker=chrome.serviceWorkers()[0]??await chrome.waitForEvent('serviceworker')
  await worker.evaluate(port=>chrome.storage.local.set({wsPort:port}),h.extPort)
  await expect.poll(async()=>(await call('chats.status')).extensionConnected).toBe(true)

  const character=await call('chats.create',{providerId:'chatgpt',name:'Image composer'})
  const available=await call('chats.models',{characterId:character.id,refresh:true})
  assert.ok(available.tools?.some(tool=>tool.id==='image'))
  assert.ok(available.tools?.some(tool=>tool.id==='deep_research'))
  const image=await call('chats.tool-toggle',{characterId:character.id,tool:'image',enabled:true})
  assert.deepEqual(image.activeTools,['image'])
  const studyMode=await call('chats.tool-toggle',{characterId:character.id,tool:'deep_research',enabled:true})
  assert.deepEqual(studyMode.activeTools,['deep_research'])
  await call('chats.tool-toggle',{characterId:character.id,tool:'image',enabled:true})
  const attachment=await call('chats.attachment-upload',{name:'sketch.png',dataBase64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII='})
  const sent=await call('chats.send',{characterIds:[character.id],prompt:'Paint a field of wildflowers.',attachments:[attachment.id]})
  assert.ok(sent.results[0].ok,sent.results[0].error)
  assert.deepEqual(submissions,[{prompt:'Paint a field of wildflowers.',chips:['chatgpt-system-hint://picture_v2']}])
  assert.match(sent.results[0].fullText,/!\[Generated image 1\]/)
  assert.doesNotMatch(sent.results[0].fullText,/User attachment/)
  const imageHistory=await call('chats.chrome-open',{providerId:'chatgpt',url:archiveUrl,name:'Archived image'})
  assert.match(imageHistory.character.rounds[0].assistantText,/!\[Archived image\]/)

  const opened=await call('chats.chrome-open',{providerId:'chatgpt',url:studyUrl,name:'Heating report'})
  const round=opened.character.rounds[0]
  assert.equal(round.prompt,'Compare heat pumps.')
  assert.equal(round.researchState?.stage,'clarifying')
  assert.deepEqual(round.researchState.questions,['What floor area needs heating?','What is your current heating system?'])
  assert.match(round.assistantText,/winter temperatures/)
  await h.openNavView(page,'chats')
  await page.locator(`[data-character-id="${opened.character.id}"] .chats-character-open`).click()
  const card=page.locator('[data-research-stage="clarifying"]')
  await expect(card).toContainText('What floor area needs heating?')
  await expect(page.locator('.chats-markdown ol')).toHaveAttribute('start','3')
  await card.getByRole('button',{name:'Reply & Start Research'}).click()
  await expect(page.locator('#prompt-input')).toBeFocused()
  await expect(page.getByRole('button',{name:'Send',exact:true})).toBeDisabled()
  assert.equal(submissions.length,1)
  console.log('PASS ChatGPT inline image receipt, exclusive native modes, scoped report frame, follow-up focus')
} finally {await chrome?.close();await h.teardown()}
