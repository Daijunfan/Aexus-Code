import {fixtureCore} from './fixtures/headless-core.mjs'
import {profileApplication} from './fixtures/profile-application.mjs'
import {writeNativeProfiles} from './fixtures/native-profiles.mjs'
import {desktopExecutable} from './fixtures/desktop-app.mjs'
import {createReady,readyEmployee,acceptedMessage} from './fixtures/ui-contracts.mjs'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {_electron as electron,expect} from '@playwright/test'
const root=path.resolve(import.meta.dirname,'..'),require=createRequire(import.meta.url),built=process.env.AEXUS_BOT_TEST_APP?null:await profileApplication(),f=await fixtureCore({CLINE_BIN:path.join(root,'test/fixtures/process-adapter.cjs')},built?path.join(built.directory,'out/main/daemon.js'):undefined),control=f.control,output=path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS||'artifacts/company-messages');fs.mkdirSync(output,{recursive:true});await f.stop();writeNativeProfiles(f.env,{engines:['cline']})
const env={...f.env,AEXUS_BOT_HIDDEN:'1',AEXUS_BOT_WIDTH:'1440',AEXUS_BOT_HEIGHT:'1000'};delete env.ELECTRON_RUN_AS_NODE;const application=process.env.AEXUS_BOT_TEST_APP,app=await electron.launch({executablePath:application?desktopExecutable(application):require('electron'),args:application?[]:[built.directory],env}),page=await app.firstWindow(),errors=[]
page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message))
const call=(cmd,args={})=>page.evaluate(async({cmd,args})=>{try{return await window.agents.call(cmd,args)}catch(error){throw Error(error?.message||JSON.stringify(error))}},{cmd,args})
const publish=async(card,text,key)=>{const result=await f.request(await f.token(card.id),'direct.post',{text,clientMessageId:key});assert.ok(result.ok,result.error);return result.data}
const messageAction=async(row,name)=>{await row.hover();await row.getByRole('button',{name:'Message options',exact:true}).click();await page.getByRole('menuitem',{name,exact:true}).click()}
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='
const composer=page.locator('.message-conversation .composer textarea')

try{
 await page.locator('.message-view').waitFor();await call('settings.set',{shellTheme:'light'})
 const people=[]
 for(const [title,avatar,profession] of [['Aster','fate-saber-chibi','Product designer'],['Rowan','byte','Software engineer'],['Nova','fate-gilgamesh-chibi','Research analyst'],['Mira','marmalade','Product reviewer']])people.push(await createReady(call,{title,avatar,profession,engine:'codex',model:'gpt-6-luna'}))
 const [aster,rowan,nova]=people
 for(const [card,text,reply] of [[rowan,'How is the new workspace coming along?','The navigation is ready. I am checking the smaller screen layouts next.'],[nova,'Review the product notes.','I found three opportunities to simplify the onboarding. The notes are ready for you.'],[aster,'Let’s make the workspace feel a little more human.','Absolutely. I put together a calmer direction for the workspace.\n\n**A little more space. A lot more focus.**\n\nThe conversation stays at the center, with clear typography and a quieter background. Your employees keep their own character, and everything you already built stays connected.\n\nShall I refine the small-screen layout next?']]){
  fs.writeFileSync(path.join(control,card.id+'.reply.txt'),reply);await call('session.send',{employee:card.id,text:'NATIVE_ONLY_MESSAGES_SENTINEL '+card.title});await acceptedMessage(call,card.id,'NATIVE_ONLY_MESSAGES_SENTINEL '+card.title);assert.equal((await call('direct.history',{employee:card.id})).items.length,0);await call('direct.send',{employee:card.id,text,clientMessageId:'messages-initial-'+card.id});await acceptedMessage(call,card.id,text);await publish(card,reply,'messages-published-'+card.id)
 }
 const records=await call('session.list'),refs=records.sessions.map(c=>({id:c.id,cwd:c.cwd,engine:c.engine,threadId:c.threadId}))
 await expect(page.locator('.message-contact')).toHaveCount(4)
 await expect(page.locator('.message-welcome')).toContainText('Select a conversation');await page.screenshot({animations:'disabled',path:path.join(output,'messages-welcome.png')})
 assert.deepEqual(await call('terminal.list'),[],'Messages home never opens a terminal')
 await page.getByRole('button',{name:'Message Aster',exact:true}).click();await expect(page.locator('.message-thread-header')).toContainText('Aster');await expect(composer).toBeEnabled();await expect(page.locator('.message-conversation .transcript')).toContainText('A lot more focus.');await expect(page.locator('.message-conversation .transcript')).not.toContainText('NATIVE_ONLY_MESSAGES_SENTINEL')
 await expect(page.locator('.message-thread-header')).toContainText('Aster');assert.equal((await call('terminal.list')).length,0,'opening a direct message never starts a terminal')
 await expect(page.locator('.message-unread-dot')).toHaveCount(3)
 await page.getByRole('button',{name:'Search conversation',exact:true}).click();const find=page.getByRole('textbox',{name:'Find in conversation'});await find.fill('workspace');await expect(page.locator('.conversation-search [role=status]')).toHaveText('1 of 2')
 await find.press('Enter');await expect(page.locator('.conversation-search [role=status]')).toHaveText('2 of 2');await expect(page.locator('.turn.assistant[data-search-match=true]')).toBeVisible();await find.fill('missing-word-123');await expect(page.locator('.conversation-search [role=status]')).toHaveText('No results')
 await find.press('Escape');await expect(page.locator('.conversation-search')).toHaveCount(0);await expect(page.locator('.message-thread-header')).toContainText('Aster');await expect(page.getByRole('button',{name:'Latest messages',exact:true})).toHaveCount(0)
 await page.keyboard.press('Meta+f');await expect(find).toBeFocused();await page.getByRole('button',{name:'Close conversation search'}).click()
 await page.keyboard.press('Meta+k');await expect(page.locator('.spotlight-input-row input')).toBeFocused();await page.keyboard.press('Escape')
 // Exercise the renderer clipboard contract without replacing the user's clipboard.
 await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.testCopiedMessage=text}}}))
 const assistant=page.locator('.turn.assistant').last();await messageAction(assistant,'Copy text');await expect.poll(()=>page.evaluate(()=>window.testCopiedMessage||'')).toContain('A lot more focus.')
 assert.ok((await page.evaluate(()=>window.testCopiedMessage)).includes('A lot more focus.'))
 await messageAction(assistant,'Reply');await expect(page.getByRole('region',{name:'Conversation with Aster'}).getByLabel('Reply preview')).toContainText('Absolutely');await expect(composer).toHaveValue('');await expect(composer).toBeFocused();await page.getByRole('button',{name:'Cancel reply',exact:true}).click()
 await expect(page.locator('.message-date')).toContainText('Today')
 await composer.evaluate(el=>el.blur());await page.mouse.move(320,100)
 for(const theme of ['white','black']){await call('settings.set',{shellTheme:theme==='black'?'dark':'light'});await expect(page.locator('html')).toHaveAttribute('data-theme',theme);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));await page.screenshot({animations:'disabled',path:path.join(output,'messages-'+theme+'.png')})}
 await call('settings.set',{shellTheme:'light'})
 await composer.fill('Aster draft stays here');await page.getByRole('button',{name:'Message Rowan',exact:true}).click();await expect(page.locator('.message-thread-header')).toContainText('Rowan');await expect(composer).toHaveValue('')
 await composer.fill('Rowan draft stays here');await page.getByRole('button',{name:'Message Aster',exact:true}).click();await expect(page.locator('.message-thread-header')).toContainText('Aster');await expect(composer).toHaveValue('Aster draft stays here')
 await page.getByRole('textbox',{name:'Search conversations'}).fill('Product');await expect(page.locator('.message-contact')).toHaveCount(2)
 await page.getByRole('button',{name:'Clear search'}).click();await expect(page.locator('.message-contact')).toHaveCount(4)
 await expect(page.locator('.message-contact[data-unread=true]')).toHaveCount(3);await expect(page.getByRole('tab',{name:'All',exact:true})).toHaveCount(0)
 await page.getByRole('button',{name:'Conversation settings',exact:true}).click();await expect(page.getByRole('dialog',{name:'Conversation settings',exact:true})).toBeVisible();await expect(page.getByRole('dialog',{name:'Conversation settings',exact:true})).toContainText('Reasoning')
 await page.getByRole('button',{name:'Close conversation settings',exact:true}).click();await expect(page.getByRole('dialog',{name:'Conversation settings',exact:true})).toHaveCount(0)
 await page.getByRole('button',{name:'Employee profile',exact:true}).click();await expect(page.getByRole('dialog',{name:'Employee information',exact:true})).toContainText('Product designer');await page.keyboard.press('Escape');await expect(page.getByRole('dialog',{name:'Employee information',exact:true})).toHaveCount(0)
 await composer.fill('A new message from the messenger');await composer.press('Enter');await acceptedMessage(call,aster.id,'A new message from the messenger')
 await expect(page.locator('.message-conversation .transcript')).toContainText('A new message from the messenger')
 assert.ok((await call('session.transcript',{id:aster.id})).text.includes('A new message from the messenger'))
 // Synthetic Cline configuration was written into the isolated native profile before startup.
 const cline=await createReady(call,{title:'Cline QA',engine:'cline',permissionMode:'default',avatar:'hoots',model:'deepseek-flash'})
 await expect(page.locator('.message-contact')).toHaveCount(5);await page.getByRole('button',{name:'Message Cline QA',exact:true}).click();await expect(page.locator('.message-thread-header')).toContainText('Cline QA');await expect(composer).toBeEnabled()
 await composer.evaluate((element,base64)=>{const transfer=new DataTransfer();transfer.items.add(new File([Uint8Array.from(atob(base64),c=>c.charCodeAt(0))],'screen.png',{type:'image/png'}));element.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}))},png)
 await expect(page.locator('.attachment-chips button')).toHaveCount(1);await composer.fill('Inspect the screenshot');await composer.press('Enter')
 await acceptedMessage(call,cline.id,'Inspect the screenshot');const received=(await call('session.transcript',{employee:cline.id})).items.filter(item=>item.role==='assistant').flatMap(item=>item.blocks.filter(block=>block.kind==='text').map(block=>block.text)).join('\n');assert.ok(received.includes('IMAGE_RECEIVED 1'),'The real native protocol received exactly one image');await publish(cline,'IMAGE_RECEIVED 1','cline-image-published');await expect(page.locator('.message-conversation .transcript')).toContainText('IMAGE_RECEIVED 1');await expect(page.locator('.message-conversation .transcript .message-photo img')).toBeVisible()
 await page.locator('.message-conversation .transcript .message-photo').click();const gallery=page.getByRole('dialog',{name:'Image preview'});await expect(gallery).toBeVisible();await gallery.getByRole('button',{name:'Zoom in',exact:true}).click();await expect(gallery.getByRole('status',{name:'Zoom level'})).toHaveText('150%');await page.keyboard.press(process.platform==='darwin'?'Meta+=':'Control+=');await expect(gallery.getByRole('status',{name:'Zoom level'})).toHaveText('200%');assert.equal((await call('settings.get')).pageZoom,1);await gallery.getByRole('button',{name:'Fit image',exact:true}).click();await expect(gallery.getByRole('status',{name:'Zoom level'})).toHaveText('100%');await page.getByRole('button',{name:'Close image preview'}).click();await expect(gallery).toHaveCount(0);await expect(page.locator('.message-conversation .transcript .message-photo')).toBeFocused()
 await composer.fill('WRITE_FIXTURE');await composer.press('Enter');await expect(page.locator('.approval')).toBeVisible();await page.getByRole('button',{name:'Allow once',exact:true}).click();await expect(page.locator('.approval')).toHaveCount(0);await acceptedMessage(call,cline.id,'WRITE_FIXTURE')
 assert.equal(fs.readFileSync(path.join(cline.cwd,'approval.txt'),'utf8'),'approved')
 // The current departure guard protects an unfinished transfer; retry keeps the exact original draft/bytes.
 await composer.fill('Cline pending upload draft');await page.evaluate(()=>{window.messageTestRead=Blob.prototype.arrayBuffer;Blob.prototype.arrayBuffer=async function(){const read=window.messageTestRead;Blob.prototype.arrayBuffer=read;await new Promise(resolve=>window.resumeTestRead=resolve);return read.call(this)}})
 await composer.evaluate((element,base64)=>{const transfer=new DataTransfer();transfer.items.add(new File([Uint8Array.from(atob(base64),c=>c.charCodeAt(0))],'delayed.png',{type:'image/png'}));element.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}))},png)
 await page.waitForFunction(()=>!!window.resumeTestRead)
 await page.getByRole('button',{name:'Message Rowan',exact:true}).click();await expect(page.locator('.app-error').filter({hasText:'Finish or cancel attachment transfers before leaving.'})).toBeVisible();await expect(page.locator('.message-thread-header')).toContainText('Cline QA');await expect(composer).toHaveValue('Cline pending upload draft')
 await page.evaluate(()=>{window.resumeTestRead();delete window.resumeTestRead})
 await expect.poll(()=>fs.existsSync(path.join(cline.cwd,'uploads'))?fs.readdirSync(path.join(cline.cwd,'uploads')).length:0).toBe(2)
 assert.equal(fs.existsSync(path.join(cline.cwd,'.agents-attachments')),false)
 await expect.poll(async()=>(await call('messenger.state')).drafts['employee:'+cline.id]?.images?.length).toBe(1);const pendingImage=(await call('messenger.state')).drafts['employee:'+cline.id].images[0];assert.equal(pendingImage,'uploads/delayed.png');assert.deepEqual(fs.readdirSync(path.join(cline.cwd,'uploads')).sort(),['delayed.png','screen.png']);assert.equal(Buffer.from((await call('workspace.image',{employee:cline.id,path:pendingImage})).data,'base64').equals(Buffer.from(png,'base64')),true);await page.evaluate(()=>{Blob.prototype.arrayBuffer=window.messageTestRead;delete window.messageTestRead});await page.getByRole('button',{name:'Message Rowan',exact:true}).click();await expect(page.locator('.message-thread-header')).toContainText('Rowan');await expect(page.locator('.attachment-chips button')).toHaveCount(0);assert.equal(fs.existsSync(path.join(rowan.cwd,'.agents-attachments')),false)
 await page.getByRole('button',{name:'Message Cline QA',exact:true}).click();await expect(page.locator('.message-thread-header')).toContainText('Cline QA')
 await expect(page.locator('.attachment-chips button')).toHaveCount(1);await expect(composer).toHaveValue('Cline pending upload draft');assert.ok(!(await call('session.transcript',{employee:cline.id})).text.includes('Cline pending upload draft'));await page.locator('.attachment-chips button').click()

 await page.getByRole('button',{name:'Message Aster',exact:true}).click();await expect(page.locator('.message-thread-header')).toContainText('Aster');await expect(composer).toBeEnabled()
 fs.writeFileSync(path.join(control,aster.id+'.hold-user'),'');await composer.fill('Hold this work');await composer.press('Enter');await expect(page.getByRole('button',{name:'Stop',exact:true})).toBeVisible()
 await composer.fill('Follow up after this');await page.getByRole('button',{name:'Queue message',exact:true}).click();await expect(page.locator('.task-queue')).toContainText('Follow up after this')
 const queuedRow=page.locator('.turn.user').filter({hasText:'Follow up after this'})
 const queuedReceipt=queuedRow.locator('.message-receipt')
 await expect(queuedReceipt).toHaveText('Queued')
 await expect(queuedReceipt).toHaveAttribute('title','Queue position 1')
 await page.getByRole('button',{name:'Remove queued message',exact:true}).click();await expect(page.locator('.task-queue')).toHaveCount(0)
 await expect(queuedReceipt).toHaveAttribute('data-receipt-state','interrupted')
 await expect(queuedReceipt).toHaveText('Not delivered')
 await page.getByRole('button',{name:'Stop',exact:true}).click();await expect.poll(async()=>(await call('session.status',{employee:aster.id}))[0].busy).toBe(false)
 fs.unlinkSync(path.join(control,aster.id+'.hold-user'))
 const details=page.getByRole('dialog',{name:'Message delivery details'})
 const interruptedId=await queuedRow.getAttribute('data-chat-item')
 await queuedReceipt.click()
 await details.getByRole('button',{name:'Retry',exact:true}).click()
 await acceptedMessage(call,aster.id,'Follow up after this')
 await expect(queuedReceipt).toHaveText('Received')
 await expect(queuedRow).toHaveAttribute('data-chat-item',interruptedId)
 const disconnect=path.join(control,aster.id+'.fail-connect')
 fs.writeFileSync(disconnect,'')
 await call('session.close',{id:(await call('session.status',{employee:aster.id}))[0].sessionId})
 await expect.poll(async()=>(await call('session.status',{employee:aster.id}))[0].sessionId).toBeFalsy()
 await expect(composer).toBeEnabled()
 const failedText='Retry after a fixture engine outage'
 const retryFiles=page.locator('.message-inline-composer input[type=file]')
 await retryFiles.setInputFiles([
   {name:'retry.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')},
   {name:'retry.txt',mimeType:'text/plain',buffer:Buffer.from('retry attachment')},
 ])
 await expect(page.locator('.message-attachment-draft img')).toBeVisible()
 await expect(page.locator('.message-attachment-draft .message-file-wrap')).toHaveCount(1)
 await composer.fill(failedText)
 await composer.press('Enter')
 const failed=page.locator('.turn.user').filter({hasText:failedText}).locator('[data-receipt-state=failed]')
 await expect(failed).toHaveText('Not delivered',{timeout:15000})
 const failedId=await page.locator('.turn.user').filter({hasText:failedText}).getAttribute('data-chat-item')
 await expect(page.locator('.session-opening,[data-offline-clone-trigger]')).toHaveCount(0)
 await expect(composer).toBeEnabled()
 await expect(page.locator('.message-attachment-draft')).toHaveCount(0)
 await composer.fill('Keep this separate draft')
 fs.unlinkSync(disconnect)
 await failed.click()
 await expect(details.locator('.message-receipt-error')).toContainText('Fixture engine disconnected')
 await expect(page.locator('.turn.user').filter({hasText:failedText}).locator('.message-actions')).toBeHidden()
 await page.screenshot({path:path.join(output,'private-failed.png'),animations:'disabled',scale:'css'})
 await details.getByRole('button',{name:'Retry',exact:true}).click()
 await acceptedMessage(call,aster.id,failedText)
 await expect(details).toHaveCount(0)
 await expect(composer).toHaveValue('Keep this separate draft')
 await expect(page.locator('.message-attachment-draft')).toHaveCount(0)
 const checkRetry=async()=>{
   await expect(queuedRow).toHaveAttribute('data-chat-item',interruptedId)
   await expect(queuedReceipt).toHaveText('Received')
   const row=page.locator('.message-conversation .turn.user').filter({hasText:failedText})
   await expect(row).toHaveCount(1)
   await expect(row).toHaveAttribute('data-chat-item',failedId)
   await expect(row.locator('.message-receipt')).toHaveText('Received')
   await expect(row).not.toContainText('Not delivered')
   await row.locator('.message-receipt').click()
   await expect(details).toBeVisible()
   await expect(details.getByRole('button',{name:'Retry',exact:true})).toHaveCount(0)
   await page.keyboard.press('Escape')
   await expect(details).toHaveCount(0)
   const attempts=(await call('direct.history',{employee:aster.id})).items.filter(item=>item.text===failedText)
   assert.deepEqual(attempts.map(item=>[item.id,item.delivery.state]),[[failedId,'accepted']])
   assert.deepEqual(attempts[0].files.map(file=>file.name),['retry.txt'])
   assert.equal((await call('workspace.image',{employee:aster.id,path:attempts[0].images[0]})).data,png)
 }
 await checkRetry()
 await page.reload()
 await checkRetry()
 await expect(composer).toHaveValue('Keep this separate draft')
 console.log('PASS private Retry: failed and interrupted each resolve to one Received bubble, original attachments and separate draft preserved before and after reload')
 await composer.fill('')
 const nativeBefore=(await call('session.status',{employee:aster.id}))[0].threadId
 await page.getByRole('button',{name:'Open Workbench',exact:true}).click();await expect(page.locator('.message-view .message-sidebar')).toBeVisible();await expect(page.locator('.message-stage .message-agent-conversation .employee-workbench')).toBeVisible();await expect(page.locator('.conversation-dialog .transcript')).toContainText('A new message from the messenger');await expect(page.locator('.conversation-dialog .transcript')).toContainText('NATIVE_ONLY_MESSAGES_SENTINEL')
 await call('view.close');await expect(page.locator('.message-view')).toBeVisible();assert.equal((await call('session.status',{employee:aster.id}))[0].threadId,nativeBefore)
 await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(720,900))
 await expect(page.locator('.message-back')).toBeVisible();await expect(page.locator('.message-sidebar')).toBeHidden();await page.screenshot({animations:'disabled',path:path.join(output,'messages-compact.png')})
 await page.getByRole('button',{name:'Back to conversations',exact:true}).click();await expect(page.locator('.message-sidebar')).toBeVisible();await expect(page.locator('.message-stage')).toBeHidden()
 for(const width of [540,720,1024,1440]){await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,1000),width);const fit=await page.locator('.company-header').evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));assert.ok(fit.scroll<=fit.width,'header does not overflow at '+width)}
 await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1440,1000))
 await page.getByRole('button',{name:'Open Library',exact:true}).click()
 await expect(page.locator('.application-library-trigger')).toHaveAttribute('aria-pressed','true')
 await call('view.open',{kind:'messages'});await page.getByRole('button',{name:'Message Cline QA',exact:true}).click();await expect(page.locator('.message-thread-header')).toContainText('Cline QA');await expect(composer).toBeEnabled()
 await call('card.remove',{id:cline.id});await expect(page.locator('.message-contact')).toHaveCount(4);await expect(page.locator('.message-welcome')).toBeVisible()
 const after=await call('session.list');assert.deepEqual(after.sessions.map(c=>({id:c.id,cwd:c.cwd,engine:c.engine,threadId:c.threadId})),refs)
 fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({passed:true,checks:['current direct published ledger with separate native originals','search/unread/copy/reply/date/shortcuts/themes','independent durable drafts and filters','current native configuration and real screenshot protocol delivery','immutable private photo and gallery controls','real approval and delayed upload recipient isolation','queue/cancel/stop','engine outage, retry with image and file, separate draft preserved','same native workspace roundtrip','responsive header and narrow navigation','delete current recipient while preserving other identities'],errors,productionDataUsed:false,paidModelCalls:0},null,2)+'\n');assert.deepEqual(errors,[]);assert.ok(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(window=>!window.isVisible())))
 console.log('PASS Messages UI: original histories, one row per employee, scoped drafts, search/unread, real send/queue/stop/approval/photos, no automatic terminals, workspace roundtrip, responsive layouts and unchanged native identities')
}catch(error){await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{});fs.writeFileSync(path.join(output,'failure.json'),JSON.stringify({error:error.stack,errors},null,2)+'\n');throw error}finally{await app.close();await f.close();built?.dispose()}
