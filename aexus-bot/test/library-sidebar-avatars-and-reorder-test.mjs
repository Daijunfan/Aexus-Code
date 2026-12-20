// End-to-end Core + CLI + Hidden Desktop & Headless Web verification for:
// 1. Filtering empty retired `channel_aliases` wrappers from Library `assets.tree` while preserving any legacy alias folder containing real user files.
// 2. Rendering real `<GroupAvatar>` and `<ChannelAvatar>` in Library Left Sidebar (`Chats & Channels`), Main Shelf cards/rows, and subfolder headers.
// 3. Pointer drag-and-drop & `Alt+ArrowUp/ArrowDown` reordering for BOTH `Workspaces` and `Chats & Channels` in Library Left Sidebar, synced to Main Shelf and persisted via `settings.set` (`libraryItemOrder`).
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createRequire} from 'node:module'
import {chromium,_electron as electron,expect} from '@playwright/test'
import {fixtureCore} from './fixtures/headless-core.mjs'
import {desktopExecutable} from './fixtures/desktop-app.mjs'

const root=process.cwd(),require=createRequire(import.meta.url),web=process.argv.includes('--web'),mode=web?'web':'desktop'
const probe=net.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r))

let f,page,app,browser
const errors=[]

try{
  const application=process.env.AEXUS_BOT_TEST_APP
  f=await fixtureCore({
    ...(application?{AEXUS_BOT_BUILTIN_PLUGINS:path.join(application,'Contents/Resources/plugins')}:{}),
    ...(web?{AEXUS_BOT_WEB:'1',AEXUS_BOT_WEB_PORT:String(port)}:{}),
  })
  const core=async(cmd,args={})=>{const r=await f.request(null,cmd,args);assert.ok(r.ok,cmd+': '+r.error);return r.data}
  await core('settings.set',{language:'en'})

  const alice=await core('card.create',{title:'铃木老师',folderName:'ling-mu-lao-shi',engine:'codex',model:'gpt-6-luna',effort:'low',avatar:'fate-rin-chibi',color:'#3b82f6'})
  const bob=await core('card.create',{title:'田中老师',folderName:'tian-zhong-lao-shi',engine:'codex',model:'gpt-6-luna',effort:'low',avatar:'fate-medea-chibi',color:'#8b5cf6'})
  const sato=await core('card.create',{title:'佐藤老师',folderName:'zuo-teng-lao-shi',engine:'codex',model:'gpt-6-luna',effort:'low',avatar:'fate-saber-chibi',color:'#f59e0b'})
  await f.ready(alice.id)
  await f.ready(bob.id)
  await f.ready(sato.id)

  const labGroup=await core('chat.create',{name:'零基础日语课',ownerId:alice.id,members:[alice.id,bob.id,sato.id]})
  const designGroup=await core('chat.create',{name:'Design Sync',ownerId:alice.id,members:[alice.id]})

  // Create member role subfolders inside the group shared workspace (`ling-mu-lao-shi`, etc.)
  for(const slug of ['ling-mu-lao-shi','tian-zhong-lao-shi','zuo-teng-lao-shi']){
    await core('conversation.file',{conversation:'group:'+labGroup.id,operation:'mkdir',path:slug})
  }

  const kaliRoot=path.join(f.temp,'kali-host-root')
  for(const sub of ['Kali 云端二组','kali-Linux2','kali-Linux2-reporter']){
    fs.mkdirSync(path.join(kaliRoot,sub),{recursive:true})
  }
  const kaliHost=await core('host.create',{name:'kali-Linux2',host:'aexus-vm-kali-linux2',os:'linux',distribution:'kali',defaultDirectory:kaliRoot})

  await core('channel.source-add',{plugin:'telegram',name:'Solidot',locator:'https://t.me/solidot'})
  await core('channel.source-add',{plugin:'x',name:'OpenAI',locator:'https://x.com/OpenAI'})
  const allChannels=await core('channel.list')
  const tgChannel=allChannels.find(c=>c.kind==='telegram')
  const xChannel=allChannels.find(c=>c.kind==='x')
  assert.ok(tgChannel&&xChannel,'Canonical Telegram and X channels must exist')

  // Seed two retired channel_aliases in SQLite:
  // - nc_retired_empty ('Yummy'): has an empty workspace metadata skeleton -> MUST be filtered out!
  // - nc_retired_files ('Legacy Vault'): has an actual user file on disk -> MUST be preserved!
  const emptyAliasBase=path.join(f.env.AEXUS_BOT_HOME,'conversation-workspaces','channel','nc_retired_empty')
  fs.mkdirSync(path.join(emptyAliasBase,'Yummy'),{recursive:true})
  fs.writeFileSync(path.join(emptyAliasBase,'workspace.json'),JSON.stringify({version:1,folderName:'Yummy',members:{}}))

  const fileAliasBase=path.join(f.env.AEXUS_BOT_HOME,'conversation-workspaces','channel','nc_retired_files')
  fs.mkdirSync(path.join(fileAliasBase,'Legacy Vault'),{recursive:true})
  fs.writeFileSync(path.join(fileAliasBase,'workspace.json'),JSON.stringify({version:1,folderName:'Legacy Vault',members:{}}))
  fs.writeFileSync(path.join(fileAliasBase,'Legacy Vault','notes.md'),'# Preserved user file\n')

  await f.stop()
  const channelDbPath=path.join(f.env.AEXUS_BOT_HOME,'channels','channels.sqlite')
  const sql=new DatabaseSync(channelDbPath)
  const now=Date.now()
  sql.prepare('INSERT INTO channels(id,name,kind,admin_ids,revision,created_at,updated_at) VALUES(?,?,?,?,1,?,?)').run('nc_retired_empty','Yummy','telegram','[]',now,now)
  sql.prepare('INSERT INTO channels(id,name,kind,admin_ids,revision,created_at,updated_at) VALUES(?,?,?,?,1,?,?)').run('nc_retired_files','Legacy Vault','telegram','[]',now,now)
  sql.prepare('INSERT INTO channel_aliases(alias,channel_id) VALUES(?,?)').run('nc_retired_empty',tgChannel.id)
  sql.prepare('INSERT INTO channel_aliases(alias,channel_id) VALUES(?,?)').run('nc_retired_files',tgChannel.id)
  sql.prepare("UPDATE metadata SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='config_revision'").run()
  sql.close()
  await f.start()

  const tree=await core('assets.tree',{})
  const channelNodes=tree.children.find(n=>n.id==='messages').children.find(n=>n.id==='channels').children
  const channelNodeIds=channelNodes.map(n=>n.id)
  assert.ok(channelNodeIds.includes('channel:'+tgChannel.id),'Canonical Telegram channel must appear in assets.tree')
  assert.ok(channelNodeIds.includes('channel:'+xChannel.id),'Canonical X channel must appear in assets.tree')
  assert.ok(channelNodeIds.includes('channel:nc_retired_files'),'Retired alias with real files on disk must be preserved')
  assert.ok(!channelNodeIds.includes('channel:nc_retired_empty'),'Empty retired alias wrapper (Yummy) must be excluded')
  console.log('PASS '+mode+': Retired empty channel_aliases excluded while non-empty legacy workspaces are preserved')

  // Core & CLI validation for settings.set libraryItemOrder
  const aliceToken=await f.token(alice.id)
  assert.equal((await f.request(aliceToken,'settings.set',{libraryItemOrder:{workspaces:['shared']}})).ok,false,'Non-admin employee cannot mutate libraryItemOrder')
  assert.equal((await f.request(null,'settings.set',{libraryItemOrder:{unknownSection:['shared']}})).ok,false)
  assert.equal((await f.request(null,'settings.set',{libraryItemOrder:{workspaces:['shared','shared']}})).ok,false)
  assert.equal((await f.request(null,'settings.set',{libraryItemOrder:{messages:['']}})).ok,false)

  const sessionsBefore=JSON.parse(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME,'sessions.json'),'utf8')).revision
  const cliSaved=await f.cli('settings','set','--library-item-order',JSON.stringify({workspaces:['employee:'+bob.id,'shared','employee:'+alice.id,'employee:'+sato.id,'plan']}))
  assert.deepEqual(cliSaved.libraryItemOrder.workspaces,['employee:'+bob.id,'shared','employee:'+alice.id,'employee:'+sato.id,'plan'])
  const sessionsAfter=JSON.parse(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME,'sessions.json'),'utf8')).revision
  assert.equal(sessionsAfter,sessionsBefore,'UI libraryItemOrder updates must not touch core sessions.json revision')
  console.log('PASS '+mode+': Core & CLI libraryItemOrder validation, RBAC, and decoupled UI persistence')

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
  const rpc=(cmd,args={})=>page.evaluate(async({cmd,args})=>await window.agents.call(cmd,args),{cmd,args})

  await page.locator('.company-navigation .library-view-trigger').click()
  const shelf=page.locator('section.library-view')
  await expect(shelf).toBeVisible()

  const workspacesList=shelf.locator('[data-library-section="workspaces"]')
  const messagesList=shelf.locator('[data-library-section="messages"]')
  await expect(workspacesList).toBeVisible()
  await expect(messagesList).toBeVisible()

  // 1. Verify retired empty alias 'Yummy' is absent, while real avatars render with ZERO white circle/box wrapper!
  await expect(messagesList.locator('[data-sort-key="channel:nc_retired_empty"]')).toHaveCount(0)
  await expect(messagesList.locator(`[data-sort-key="group:${labGroup.id}"] .group-avatar [data-group-avatar-member]`)).toHaveCount(3)
  await expect(messagesList.locator(`[data-sort-key="group:${designGroup.id}"] .group-avatar [data-group-avatar-member]`)).toHaveCount(1)
  await expect(messagesList.locator(`[data-sort-key="channel:${tgChannel.id}"] .channel-avatar[data-platform="telegram"][data-avatar-kind="brand"]`)).toHaveCount(1)
  await expect(messagesList.locator(`[data-sort-key="channel:${xChannel.id}"] .channel-avatar[data-platform="x"][data-avatar-kind="brand"]`)).toHaveCount(1)

  // Verify native employee portraits in sidebar have transparent background and no box-shadow ring
  const navAvatarStyle=await workspacesList.locator(`[data-sort-key="employee:${alice.id}"] .library-nav-avatar`).evaluate(el=>{
    const cs=getComputedStyle(el)
    return {bg:cs.backgroundColor,shadow:cs.boxShadow,borderTopWidth:cs.borderTopWidth}
  })
  assert.equal(navAvatarStyle.bg,'rgba(0, 0, 0, 0)','Sidebar employee avatar wrapper must be transparent')
  assert.equal(navAvatarStyle.shadow,'none','Sidebar employee avatar wrapper must have no ring/box-shadow')
  assert.equal(navAvatarStyle.borderTopWidth,'0px','Sidebar employee avatar wrapper must have no border')

  // Main Shelf Grid also renders real employee, group, channel & host avatars embedded inside sculpted folders with zero white circle/ring
  await expect(shelf.locator(`.library-shelf-grid [data-folder-id="employee:${alice.id}"] .library-sculpted-folder .employee-portrait`)).toHaveCount(1)
  await expect(shelf.locator(`.library-shelf-grid [data-folder-id="group:${labGroup.id}"] .library-sculpted-folder .group-avatar`)).toHaveCount(1)
  await expect(shelf.locator(`.library-shelf-grid [data-folder-id="channel:${tgChannel.id}"] .library-sculpted-folder .channel-avatar[data-platform="telegram"]`)).toHaveCount(1)
  await expect(shelf.locator(`.library-shelf-grid [data-folder-id="host:${kaliHost.id}"] .library-sculpted-folder [data-os="kali"]`)).toHaveCount(1)

  const empFolderCheck=await shelf.locator(`.library-shelf-grid [data-folder-id="employee:${alice.id}"]`).evaluate(card=>{
    const folder=card.querySelector('.library-sculpted-folder')
    const badge=card.querySelector('.library-folder-embedded-badge[data-emblem-kind="avatar"]')
    const portrait=card.querySelector('.employee-portrait')
    const img=card.querySelector('.employee-portrait img')
    const fb=folder.getBoundingClientRect()
    const bb=badge.getBoundingClientRect()
    const checkNoFrame=el=>{
      if(!el)return {bg:'rgba(0, 0, 0, 0)',shadow:'none',border:'0px'}
      const cs=getComputedStyle(el)
      return {bg:cs.backgroundColor,shadow:cs.boxShadow,border:cs.borderTopWidth}
    }
    return {
      insideX:bb.left>fb.left+12&&bb.right<fb.right-12,
      insideY:bb.top>fb.top+16&&bb.bottom<fb.bottom-4,
      badge:checkNoFrame(badge),
      portrait:checkNoFrame(portrait),
      img:checkNoFrame(img),
    }
  })
  assert.equal(empFolderCheck.insideX&&empFolderCheck.insideY,true,'Employee avatar must be strictly embedded inside the folder front body, not hanging off the corner')
  for(const key of ['badge','portrait','img']){
    assert.equal(empFolderCheck[key].bg,'rgba(0, 0, 0, 0)',`${key} must have transparent background`)
    assert.equal(empFolderCheck[key].shadow,'none',`${key} must have no white ring box-shadow`)
    assert.equal(empFolderCheck[key].border,'0px',`${key} must have no border`)
  }
  const shotDir=path.resolve('artifacts/library-embedded-icons/'+mode)
  fs.mkdirSync(shotDir,{recursive:true})
  await page.screenshot({path:path.join(shotDir,'01-all-spaces-embedded.png'),animations:'disabled'})
  console.log('PASS '+mode+': GroupAvatar, ChannelAvatar & Host OS emblems render embedded inside sculpted folders')

  const readWorkspaceSidebar=()=>workspacesList.locator('[data-sort-key]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('data-sort-key')))
  const readWorkspaceShelf=()=>shelf.locator('.library-shelf-grid [data-folder-kind="shared"], .library-shelf-grid [data-folder-kind="employee"], .library-shelf-grid [data-folder-kind="notebook"]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('data-folder-id')))

  // Verify CLI-persisted Workspaces order loaded on boot
  assert.deepEqual(await readWorkspaceSidebar(),['employee:'+bob.id,'shared','employee:'+alice.id,'employee:'+sato.id,'plan'])
  assert.deepEqual(await readWorkspaceShelf(),['employee:'+bob.id,'shared','employee:'+alice.id,'employee:'+sato.id,'plan'])

  // 2. Drag 'plan' (bottom of Workspaces) to the top of Workspaces
  {
    const fromBox=await workspacesList.locator('[data-sort-key="plan"]').boundingBox()
    const toBox=await workspacesList.locator(`[data-sort-key="employee:${bob.id}"]`).boundingBox()
    assert.ok(fromBox&&toBox,'Workspace rows must have layout boxes')
    await page.mouse.move(fromBox.x+fromBox.width/2,fromBox.y+fromBox.height/2)
    await page.mouse.down()
    await page.mouse.move(fromBox.x+fromBox.width/2,fromBox.y+fromBox.height/2-12,{steps:3})
    await page.mouse.move(toBox.x+toBox.width/2,toBox.y+2,{steps:8})
    await page.mouse.up()
  }
  const expectedWorkspaces=['plan','employee:'+bob.id,'shared','employee:'+alice.id,'employee:'+sato.id]
  await expect.poll(readWorkspaceSidebar,{timeout:5000}).toEqual(expectedWorkspaces)
  await expect.poll(readWorkspaceShelf,{timeout:5000}).toEqual(expectedWorkspaces)
  assert.deepEqual((await rpc('settings.get')).libraryItemOrder.workspaces,expectedWorkspaces)
  console.log('PASS '+mode+': Pointer drag-and-drop reorders Workspaces in sidebar + shelf and persists to Core')

  // 3. Drag Telegram channel to the very top of Chats & Channels, then move down 1 slot with Alt+ArrowDown
  const readMessagesSidebar=()=>messagesList.locator('[data-sort-key]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('data-sort-key')))
  const readMessagesShelf=()=>shelf.locator('.library-shelf-grid [data-folder-kind="group"], .library-shelf-grid [data-folder-kind="channel"], .library-shelf-grid [data-folder-kind="direct"]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('data-folder-id')))

  const initialMessages=await readMessagesSidebar()
  assert.ok(initialMessages.indexOf('channel:'+tgChannel.id)>0,'Telegram starts after groups by default')
  {
    const firstKey=initialMessages[0]
    const fromBox=await messagesList.locator(`[data-sort-key="channel:${tgChannel.id}"]`).boundingBox()
    const toBox=await messagesList.locator(`[data-sort-key="${firstKey}"]`).boundingBox()
    assert.ok(fromBox&&toBox,'Message/channel rows must have layout boxes')
    await page.mouse.move(fromBox.x+fromBox.width/2,fromBox.y+fromBox.height/2)
    await page.mouse.down()
    await page.mouse.move(fromBox.x+fromBox.width/2,fromBox.y+fromBox.height/2-12,{steps:3})
    await page.mouse.move(toBox.x+toBox.width/2,toBox.y+2,{steps:8})
    await page.mouse.up()
  }
  const afterDragMessages=['channel:'+tgChannel.id,...initialMessages.filter(k=>k!=='channel:'+tgChannel.id)]
  await expect.poll(readMessagesSidebar,{timeout:5000}).toEqual(afterDragMessages)
  await expect.poll(readMessagesShelf,{timeout:5000}).toEqual(afterDragMessages)
  assert.deepEqual((await rpc('settings.get')).libraryItemOrder.messages,afterDragMessages)

  // Keyboard Alt+ArrowDown on Telegram moves it to index 1
  const tgRow=messagesList.locator(`[data-sort-key="channel:${tgChannel.id}"]`)
  await tgRow.focus()
  await expect(tgRow).toBeFocused()
  await tgRow.press('Alt+ArrowDown')
  const afterKeyMessages=[afterDragMessages[1],'channel:'+tgChannel.id,...afterDragMessages.slice(2)]
  await expect.poll(readMessagesSidebar,{timeout:5000}).toEqual(afterKeyMessages)
  await expect.poll(readMessagesShelf,{timeout:5000}).toEqual(afterKeyMessages)
  assert.deepEqual((await rpc('settings.get')).libraryItemOrder.messages,afterKeyMessages)
  console.log('PASS '+mode+': Pointer drag-and-drop & Alt+ArrowDown reorder Chats & Channels and persist to Core')

  // 4. Clicking into Telegram, 零基础日语课, and kali-Linux2 renders subfolder header, member role avatars, and embedded OS folders cleanly
  await messagesList.locator(`[data-sort-key="channel:${tgChannel.id}"]`).click()
  await expect(shelf.locator('.library-header-avatar .channel-avatar[data-platform="telegram"]')).toHaveCount(1)
  await messagesList.locator(`[data-sort-key="group:${labGroup.id}"]`).click()
  await expect(shelf.locator('.library-header-avatar .group-avatar')).toHaveCount(1)
  await expect(shelf.locator('.library-header-member-strip .library-header-member-pill')).toHaveCount(3)
  for(const [slug,title,portrait] of [['ling-mu-lao-shi','铃木老师','fate-rin-chibi'],['tian-zhong-lao-shi','田中老师','fate-medea-chibi'],['zuo-teng-lao-shi','佐藤老师','fate-saber-chibi']]){
    const memberCard=shelf.locator(`.library-folder-card[data-entry-name="${slug}"]`)
    await expect(memberCard).toBeVisible()
    await expect(memberCard.locator('.library-card-title')).toHaveText(title)
    await expect(memberCard.locator(`[data-portrait="${portrait}"]`)).toHaveCount(1)
  }
  const publishedCard=shelf.locator('.library-folder-card[data-folder-kind="published"]')
  await expect(publishedCard).toBeVisible()
  await expect(publishedCard.locator('.library-card-meta')).not.toContainText('Unknown')
  await page.screenshot({path:path.join(shotDir,'03-group-member-subfolders.png'),animations:'disabled'})
  await shelf.locator(`[data-tree-id="host:${kaliHost.id}"]`).click()
  await expect(shelf.locator('.library-header-os-icon [data-os="kali"]')).toHaveCount(1)
  await page.screenshot({path:path.join(shotDir,'02-kali-host-header.png'),animations:'disabled'})

  if(web){
    await page.reload()
    await page.locator('.company-navigation .library-view-trigger').click()
    await expect.poll(()=>shelf.locator('[data-library-section="workspaces"] [data-sort-key]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('data-sort-key'))),{timeout:5000}).toEqual(expectedWorkspaces)
    await expect.poll(()=>shelf.locator('[data-library-section="messages"] [data-sort-key]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('data-sort-key'))),{timeout:5000}).toEqual(afterKeyMessages)
    console.log('PASS web: Custom Workspaces & Chats & Channels orders survive full browser reload')
  }

  assert.deepEqual(errors,[])
}finally{
  await browser?.close().catch(()=>{})
  await app?.close().catch(()=>{})
  await f?.close().catch(()=>{})
}
