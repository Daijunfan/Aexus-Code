import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {chromium,_electron as electron,expect} from '@playwright/test'
import {fixtureCore} from './fixtures/headless-core.mjs'
import {profileApplication} from './fixtures/profile-application.mjs'
const native=process.env.AC_GALLERY_DESKTOP==='1'||process.argv.includes('--desktop'),require=createRequire(import.meta.url),probe=net.createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=probe.address().port;await new Promise(resolve=>probe.close(resolve))
const application=await profileApplication(),f=await fixtureCore(native?{}:{AEXUS_BOT_WEB:'1',AEXUS_BOT_WEB_PORT:String(port)},path.join(application.directory,'out/main/daemon.js')),out=path.join(f.root,'artifacts/message-gallery'),mode=native?'desktop':'web';fs.mkdirSync(out,{recursive:true});let browser,app,page,context
try{
 if(native){await f.stop();const env={...f.env,AEXUS_BOT_HIDDEN:'1',AEXUS_BOT_WIDTH:'1440',AEXUS_BOT_HEIGHT:'1000'};delete env.ELECTRON_RUN_AS_NODE;app=await electron.launch({executablePath:process.env.AEXUS_BOT_TEST_APP||require('electron'),args:process.env.AEXUS_BOT_TEST_APP?[]:[application.directory],env});page=await app.firstWindow();await expect(page.locator('.message-view')).toBeVisible()}
 else{browser=await chromium.launch({...(process.platform==='darwin'?{channel:'chrome'}:{}),headless:true});context=await browser.newContext({viewport:{width:1440,height:1000},acceptDownloads:true,recordVideo:process.env.AEXUS_BOT_RECORD_VIDEO==='1'?{dir:path.join(out,'video'),size:{width:1440,height:1000}}:undefined});page=await context.newPage();await page.goto('http://127.0.0.1:'+port);await page.locator('.web-login input').fill(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME,'control.token'),'utf8').trim());await page.getByRole('button',{name:'Enter workspace',exact:true}).click();await expect(page.locator('.message-view')).toBeVisible()}
 page.setDefaultTimeout(15000);const errors=[];page.on('pageerror',e=>errors.push(e.message));const call=(cmd,args={})=>page.evaluate(([cmd,args])=>window.agents.call(cmd,args),[cmd,args]);await page.evaluate(()=>{window.galleryMotion=[];const animate=Element.prototype.animate;Element.prototype.animate=function(frames,options){window.galleryMotion.push({className:this.className,exit:this.dataset.galleryExit,frames,duration:options.duration});return animate.call(this,frames,options)}})
 await call('settings.set',{theme:'white'});const a=await f.create('Aster','Product Studio'),b=await f.create('Rowan','Product Studio');await f.cli('avatar','update','byte','--enabled','true');await f.cli('card','avatar',a.id,'fate-saber-chibi');await f.cli('card','avatar',b.id,'byte')
 const bytes=await page.evaluate(()=>Array.from({length:8},(_,index)=>{const canvas=document.createElement('canvas');canvas.width=index===0?750:1200;canvas.height=index===0?1000:index===2?1200:800;const ctx=canvas.getContext('2d'),colors=[['#d0dbcf','#668776'],['#e7d8c7','#ba9071'],['#d7deee','#8193b8'],['#e8d6dc','#ab8193'],['#dfdccb','#9c9778'],['#d2e4df','#76a598'],['#d9d9ee','#918dac'],['#e9dfd0','#aa9675']][index];ctx.fillStyle=colors[0];ctx.fillRect(0,0,canvas.width,canvas.height);ctx.fillStyle=colors[1];ctx.beginPath();ctx.arc(canvas.width*.68,canvas.height*.57,canvas.width*.34,0,Math.PI*2);ctx.fill();ctx.fillStyle='#ffffffa0';ctx.beginPath();ctx.roundRect(70,70,canvas.width-140,canvas.height-140,30);ctx.fill();ctx.fillStyle='#44554e';ctx.font='22px sans-serif';ctx.fillText('PRODUCT STUDIO  /  '+String(index+1).padStart(2,'0'),115,145);ctx.font='52px Georgia';ctx.fillText(['Room to think.','Warmth in detail.','A clear direction.','Softly connected.','Quiet confidence.','Together, better.','A fresh outlook.','One shared story.'][index],115,245);ctx.font='24px sans-serif';ctx.fillText('A collection of considered moments.',115,canvas.height-140);return canvas.toDataURL('image/png').split(',')[1]})),paths=bytes.map((_,index)=>'.agents-attachments/study-'+(index+1)+'.png')
 for(let index=0;index<paths.length;index++)await call('workspace.write',{employee:a.id,path:paths[index],contentBase64:bytes[index],create:true})
 const idle=()=>f.until(async()=>!(await f.status(a.id)).busy,'gallery fixture turn')
 fs.writeFileSync(path.join(f.control,a.id+'.reply.txt'),'A coherent collection. Each image has room to breathe.');await call('direct.send',{employee:a.id,text:'A few directions for a calmer, more considered conversation.',images:paths.slice(0,5),clientMessageId:'gallery-private-album'});await f.received(a.id,'A few directions for a calmer, more considered conversation.');await idle();await call('direct.send',{employee:a.id,text:'One more perspective to complete the story.',images:[paths[5]],clientMessageId:'gallery-private-last'});await f.received(a.id,'One more perspective to complete the story.');await idle();const users=(await call('direct.history',{employee:a.id})).items.filter(item=>item.role==='user'),album=users[0],last=users[1];assert.ok([...album.images,...last.images].every(value=>value.startsWith('@direct/')));assert.deepEqual(album.images.map(image=>album.imageNames[image]),paths.slice(0,5).map(value=>value.split('/').at(-1)))
 await page.getByRole('button',{name:'Message Aster',exact:true}).click();const row=page.locator(`[data-chat-item="${album.id}"]`);await expect(row.locator('.message-album .message-photo')).toHaveCount(5);await expect(row.locator('.message-album img')).toHaveCount(5);await expect(row.locator('.message-album')).toHaveAttribute('data-leading-portrait','true')
 const geometry=await row.locator('.message-album').evaluate(el=>({grid:el.getBoundingClientRect().toJSON(),tiles:[...el.querySelectorAll('button')].map(tile=>tile.getBoundingClientRect().toJSON())}));assert.ok(geometry.grid.width>=300,'album keeps a readable width');assert.ok(geometry.tiles.every(tile=>tile.width>=80&&tile.height>=80));assert.ok(geometry.tiles[0].height>geometry.tiles[2].height*1.8,'portrait-led album preserves its tall lead image');await row.scrollIntoViewIfNeeded();await page.screenshot({animations:'disabled',path:path.join(out,mode+'-album.png')})
 // Personal hidden messages stay outside the opened gallery; its order is stable while data refreshes.
 await f.cli('messenger','message','employee:'+a.id,last.id,'--patch','{"hidden":true}');await expect(page.locator(`[data-chat-item="${last.id}"]`)).toContainText('Message hidden for you');await row.getByRole('button',{name:'View image study-2.png',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Image preview'}),position=dialog.getByLabel('Image position'),photo=dialog.locator('.message-image-viewport>img:not([data-gallery-exit])');await expect(position).toHaveText('Image 2 of 5');await call('messenger.message',{conversation:'employee:'+a.id,id:last.id,patch:{hidden:false}});await expect(position).toHaveText('Image 2 of 5');await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0)
 await row.getByRole('button',{name:'View image study-2.png',exact:true}).click();await expect(position).toHaveText('Image 2 of 6');await page.keyboard.press('ArrowRight');await expect(position).toHaveText('Image 3 of 6');await expect(photo).toHaveAttribute('alt','study-3.png');await expect(dialog).toContainText('1200 × 1200');if(!native)await expect.poll(()=>page.evaluate(()=>window.galleryMotion.some(entry=>entry.duration===220&&entry.frames[0].transform==='translateX(65px) scale(.985)'))).toBe(true);await dialog.getByRole('button',{name:'Show image 5: study-5.png'}).click();await expect(position).toHaveText('Image 5 of 6');await dialog.getByRole('button',{name:'Next image',exact:true}).click();await expect(position).toHaveText('Image 6 of 6');await expect(dialog.getByRole('button',{name:'Next image',exact:true})).toBeDisabled();await expect(dialog.locator('.message-gallery-caption')).toHaveText('One more perspective to complete the story.')
 await dialog.getByRole('button',{name:'Zoom in',exact:true}).click();await page.keyboard.press('ArrowLeft');await expect(position).toHaveText('Image 6 of 6');await expect(dialog.getByLabel('Zoom level')).toHaveText('150%');assert.equal((await call('settings.get')).pageZoom,1);await dialog.getByRole('button',{name:'Fit image'}).click();await page.keyboard.press('ArrowLeft');await expect(position).toHaveText('Image 5 of 6');if(!native)await expect.poll(()=>page.evaluate(()=>window.galleryMotion.some(entry=>entry.duration===220&&entry.frames[0].transform==='translateX(-65px) scale(.985)'))).toBe(true);await page.keyboard.press('ArrowRight');await expect(position).toHaveText('Image 6 of 6')
 if(!native){const pending=page.waitForEvent('download');await dialog.getByRole('link',{name:'Download image'}).click();const download=await pending;assert.equal(download.suggestedFilename(),'study-6.png');assert.deepEqual(fs.readFileSync(await download.path()),Buffer.from(bytes[5],'base64'))}
 await page.screenshot({animations:'disabled',path:path.join(out,mode+'-gallery.png')});await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(page.getByRole('button',{name:'View image study-6.png',exact:true})).toBeFocused();await expect(page.locator('[data-gallery-exit]')).toHaveCount(0)
 // Missing media is visible and retryable, without changing a neighboring image or source.
 const snapshot=album.images[3],snapshotPath=path.join(f.env.AEXUS_BOT_HOME,'direct','media',a.id,album.id,snapshot.split('/').at(-1));fs.renameSync(path.join(a.cwd,paths[3]),path.join(f.temp,'original-workspace-image.png'));assert.equal((await call('workspace.image',{employee:a.id,path:snapshot})).data,bytes[3],'published private bytes survive removal of the original workspace image');fs.renameSync(path.join(f.temp,'original-workspace-image.png'),path.join(a.cwd,paths[3]));fs.renameSync(snapshotPath,path.join(f.temp,'temporarily-unavailable.png'));await row.getByRole('button',{name:'View image study-1.png',exact:true}).click();await page.keyboard.press('ArrowRight');await page.keyboard.press('ArrowRight');await page.keyboard.press('ArrowRight');await expect(position).toHaveText('Image 4 of 6');await expect(dialog.getByRole('button',{name:'Retry preview'})).toBeVisible();fs.renameSync(path.join(f.temp,'temporarily-unavailable.png'),snapshotPath);await dialog.getByRole('button',{name:'Retry preview'}).click();await expect(photo).toHaveAttribute('alt','study-4.png');await expect(dialog).toContainText('1200 × 800');await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0)
 await page.getByRole('button',{name:'Search conversation',exact:true}).click();await page.getByRole('textbox',{name:'Find in conversation'}).fill('perspective');await page.getByRole('button',{name:'View image study-6.png',exact:true}).click();await expect(dialog).toBeVisible();await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(page.getByRole('textbox',{name:'Find in conversation'})).toHaveValue('perspective');await page.getByRole('button',{name:'Close conversation search'}).click()
 // Group and shared-content galleries use the same viewer and stay within authorized sources.
 const group=await call('chat.create',{name:'Visual direction',members:[a.id,b.id]});const forwarded=await call('messenger.forward',{messages:[{conversation:'employee:'+a.id,id:album.id}],to:'group:'+group.id,clientMessageId:'gallery-group'});await f.until(async()=>(await call('chat.history',{id:group.id})).messages.find(item=>item.id===forwarded.messageId)?.deliveries.every(delivery=>delivery.status==='completed'),'forwarded gallery broadcast');for(const person of [a,b]){const native=(await call('session.transcript',{employee:person.id})).items.filter(item=>item.role==='user'&&item.context?.origin.kind==='group'&&item.context.origin.messageId===forwarded.messageId);assert.deepEqual(native.map(item=>item.context.phase),['work'],'forwarded work has one native input per member')};let releaseImage
 if(!native){const pending=new Promise(resolve=>releaseImage=resolve);const groupPath=(await call('chat.history',{id:group.id})).messages[0].attachments[0].path;await page.route('**/api/rpc',async route=>{const request=route.request().postDataJSON();if(request.cmd==='chat.file'&&request.args.operation==='image'&&request.args.path===groupPath)await pending;await route.continue()})}
 await page.getByRole('button',{name:'Open group Visual direction',exact:true}).click();if(!native){await page.locator('.group-message .message-photo').first().click();await expect(dialog).toBeVisible();await expect(dialog.locator('.message-gallery-placeholder')).toContainText('Loading image…');releaseImage();await expect(photo).toHaveAttribute('alt','study-1.png');await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await page.unroute('**/api/rpc')}
 await expect(page.locator('.group-message .message-album img')).toHaveCount(5);await page.locator('.group-message .message-photo').nth(1).click();await expect(position).toHaveText('Image 2 of 5');await page.keyboard.press('End');await expect(position).toHaveText('Image 5 of 5');await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0)
 await page.getByRole('button',{name:'Group shared content'}).click();await page.getByRole('button',{name:'Media',exact:true}).click();await expect(page.locator('.message-library .message-photo')).toHaveCount(5);await page.locator('.message-library .message-photo').first().click();await expect(position).toHaveText('Image 1 of 5');await page.keyboard.press('ArrowRight');await expect(position).toHaveText('Image 2 of 5');await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(page.getByRole('dialog',{name:'Conversation content'})).toBeVisible();await expect(page.locator('.message-library .message-photo').nth(1)).toBeFocused();await page.getByRole('button',{name:'Close message library'}).click()
 if(!native){
  await page.setViewportSize({width:390,height:900});await page.locator('.group-message .message-photo').first().click();await expect(position).toHaveText('Image 1 of 5');const cdp=await context.newCDPSession(page),area=await dialog.locator('.message-image-viewport').boundingBox(),center={x:area.x+area.width/2,y:area.y+area.height/2}
  const touch=(type,points)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:points.map((point,index)=>({...point,id:index+1,radiusX:4,radiusY:4,force:1}))})
  await touch('touchStart',[{x:center.x+70,y:center.y}]);await touch('touchMove',[{x:center.x-70,y:center.y}]);await touch('touchEnd',[]);await expect(position).toHaveText('Image 2 of 5')
  await touch('touchStart',[{x:center.x-40,y:center.y},{x:center.x+40,y:center.y}]);await touch('touchMove',[{x:center.x-80,y:center.y},{x:center.x+80,y:center.y}]);await touch('touchEnd',[]);await expect.poll(async()=>Number((await dialog.getByLabel('Zoom level').textContent()).replace('%',''))).toBeGreaterThanOrEqual(180);assert.equal((await call('settings.get')).pageZoom,1);await dialog.getByRole('button',{name:'Fit image'}).click();await expect(dialog.getByLabel('Zoom level')).toHaveText('100%');await touch('touchStart',[center]);await touch('touchMove',[{x:center.x,y:center.y+160}]);await touch('touchEnd',[]);await expect(dialog).toHaveCount(0)
 }
 await call('settings.set',{language:'zh-CN'});await page.locator('.group-message .message-photo').nth(2).click();const chinese=page.getByRole('dialog',{name:'图片预览'});await expect(chinese.getByLabel('图片位置')).toHaveText('第 3 张，共 5 张');await page.screenshot({animations:'disabled',path:path.join(out,mode+'-gallery-zh.png')});if(!native){await page.setViewportSize({width:740,height:420});await expect(chinese.locator('.message-image-viewport')).toBeVisible();const fit=await chinese.locator('.message-image-viewport>img:not([data-gallery-exit])').evaluate(el=>({image:el.getBoundingClientRect().toJSON(),area:el.parentElement.getBoundingClientRect().toJSON()}));assert.ok(fit.image.height>=80&&fit.image.bottom<=fit.area.bottom+1,'landscape viewport keeps the image visible');const toolbar=await chinese.locator('.message-image-zoom').boundingBox();assert.ok(Math.abs(toolbar.x+toolbar.width/2-370)<2,'landscape zoom controls stay centered');await page.screenshot({animations:'disabled',path:path.join(out,'web-gallery-landscape.png')});await page.setViewportSize({width:390,height:900})};await page.getByRole('button',{name:'关闭图片预览'}).click();await expect(chinese).toHaveCount(0)
 await page.emulateMedia({reducedMotion:'reduce'});await page.evaluate(()=>window.galleryMotion=[]);await page.locator('.group-message .message-photo').first().click();await page.keyboard.press('ArrowRight');await expect(chinese.getByLabel('图片位置')).toHaveText('第 2 张，共 5 张');await page.keyboard.press('Escape');await expect(chinese).toHaveCount(0);await expect(page.locator('[data-gallery-exit]')).toHaveCount(0);assert.deepEqual(await page.evaluate(()=>window.galleryMotion),[])
 await page.emulateMedia({reducedMotion:'no-preference'});const groupPaths=[]
 for(let i=0;i<16;i++){const data=Buffer.from(bytes[i%bytes.length],'base64'),upload=await call('messenger.upload-begin',{conversation:'group:'+group.id,name:'collection-'+i+'.png',bytes:data.length});for(let offset=0;offset<data.length;offset+=upload.chunkBytes)await call('transfer.upload-chunk',{id:upload.id,offset,data:data.subarray(offset,offset+upload.chunkBytes).toString('base64')});groupPaths.push((await call('transfer.upload-commit',{id:upload.id})).destination)}
 let large
 for(const count of [2,3,4,8,16]){const message=await call('chat.post',{kind:'message',id:group.id,text:'Collection of '+count,images:groupPaths.slice(0,count),clientMessageId:'gallery-size-'+count}),entry=page.locator(`[data-chat-item="${message.id}"]`);await expect(entry.locator('.message-photo')).toHaveCount(count);await entry.scrollIntoViewIfNeeded();const bounds=await entry.locator('.message-album').evaluate(el=>({width:el.getBoundingClientRect().width,tiles:[...el.children].map(node=>node.getBoundingClientRect().toJSON())}));assert.ok(bounds.tiles.every(tile=>tile.width>=44&&tile.height>=44&&tile.width<=bounds.width+1),'album '+count+' retains usable cells');large=entry}
 await large.locator('.message-photo').first().click();await expect(chinese.getByLabel('图片位置')).toHaveText('第 23 张，共 38 张');await expect(chinese.locator('.message-gallery-filmstrip button')).toHaveCount(7);await page.keyboard.press('End');await expect(chinese.getByLabel('图片位置')).toHaveText('第 38 张，共 38 张');await expect(chinese.locator('.message-gallery-filmstrip button')).toHaveCount(7);await page.keyboard.press('Home');await expect(chinese.getByLabel('图片位置')).toHaveText('第 1 张，共 38 张');await page.keyboard.press('Escape');await expect(chinese).toHaveCount(0);await expect(page.locator('.group-message').first().locator('.message-photo').first()).toBeFocused();await expect(page.locator('[data-gallery-exit]')).toHaveCount(0)
 assert.deepEqual(errors,[]);assert.deepEqual(await call('terminal.list'),[]);await f.until(async()=>(await call('chat.history',{id:group.id})).messages.every(message=>message.deliveries.every(delivery=>delivery.status==='completed'))&&!(await f.status(a.id)).busy&&!(await f.status(b.id)).busy,'all explicit gallery publications acknowledged');for(const person of [a,b]){const native=(await call('session.transcript',{employee:person.id})).items.filter(item=>item.role==='user'),groupInputs=native.filter(item=>item.context?.origin.kind==='group'&&item.context.origin.id===group.id);assert.equal(groupInputs.filter(item=>item.context.phase==='work').length,1,'only the explicit forward runs group work');assert.equal(groupInputs.filter(item=>item.context.phase==='read').length,5,'five explicit album publications are read once');assert.equal(native.length,person.id===a.id?8:6,'gallery navigation does not create extra native input')};fs.writeFileSync(path.join(out,mode+'-verification.json'),JSON.stringify({passed:true,platform:native?'hidden Electron on macOS':'headless Chromium on macOS',checks:['2/3/4/5/8/16-image album geometry and portrait-aware layout','38-image gallery with bounded seven-thumbnail window','ordered same-conversation gallery','hidden-message exclusion and frozen navigation order','arrows, keyboard, filmstrip, zoom/pan separation','caption and selected-image identity','return to selected source and focus','immutable private source bytes and missing-snapshot retry','group and library gallery scope','library remains open on viewer Escape','Chinese and reduced-motion behavior',...(native?[]:['directional page animation','selected original download bytes','opening while thumbnail bytes are pending','mobile touch swipe','two-finger pinch','vertical dismissal'])]},null,2));console.log('PASS gallery '+mode+': albums, ordered navigation, focus/source return, missing-image retry, scoped group/shared media, bilingual and reduced motion'+(native?'':', touch swipe/pinch/dismissal'))
 await call('settings.set',{language:'en',shellTheme:'dark'})
 if(!native)await page.setViewportSize({width:1240,height:920})
 const names=['brief.txt','notes.wav','clip.mp4','loose.md']
 const blocks=[
  {kind:'divider',label:'Tiles 1–5 · Mosaic'},
  {kind:'callout',tone:'success',title:'Ready',text:'**Reviewed**'},
  {kind:'kv',title:'Summary',columns:3,items:[{label:'Status',value:'Ready',tone:'success'},{label:'Open',value:'1',tone:'warning'},{label:'Total',value:'5'}]},
  {kind:'media',images:[1,2,3,4,5],preset:'mosaic',captions:['A','B','C','D','E']},
  {kind:'files',files:[2,3,1]},
  {kind:'divider',label:'Next'},
  {kind:'checklist',items:[{text:'Review',checked:true,meta:'Today'},{text:'Publish'}]},
 ]
 const uploads=[]
 for(const name of names){
  const data=Buffer.from('fixture '+name)
  const upload=await call('messenger.upload-begin',{conversation:'group:'+group.id,name,bytes:data.length})
  await call('transfer.upload-chunk',{id:upload.id,offset:0,data:data.toString('base64')})
  uploads.push((await call('transfer.upload-commit',{id:upload.id})).destination)
 }
 const rich=await call('chat.post',{id:group.id,kind:'message',images:groupPaths.slice(0,5),files:uploads,
  layout:{blocks:blocks.map(block=>block.kind==='files'?{...block,files:[2,uploads[2],1]}:block)},clientMessageId:'rich-group'})
 const verifyBlocks=async id=>{
  const row=page.locator('[data-chat-item="'+id+'"]')
  await expect(row.locator('.message-callout[data-tone=success] .markdown strong')).toHaveText('Reviewed')
  await expect(row.locator('.message-kv dl[data-columns="3"] dd')).toHaveText(['Ready','1','5'])
  await expect(row.locator('.message-checklist [aria-checked=true]')).toContainText('Today')
  await expect(row.locator('.message-checklist [aria-checked=false]')).toHaveText('Publish')
  await expect(row.locator('.message-divider')).toHaveText(['Tiles 1–5 · Mosaic','Next'])
  await expect(row.locator('.message-block-files .message-file')).toHaveCount(3)
  await expect(row.locator('.message-block-files .has-media')).toHaveCount(2)
  await expect(row.locator('.message-layout-blocks > .message-file-wrap')).toContainText('loose.md')
  await expect(row.locator('.message-file')).toHaveCount(4)
  const mosaic=row.locator('[data-media-preset=mosaic]')
  await expect(mosaic.locator('.message-photo')).toHaveCount(5)
  for(const shellTheme of ['dark','light']){
    await call('settings.set',{shellTheme})
    await expect(page.locator('html')).toHaveAttribute('data-shell-theme',shellTheme)
    const heading=row.locator('.message-divider').first()
    await heading.evaluate(node=>node.scrollIntoView({block:'center'}))
    await heading.hover()
    const actions=row.locator('.message-actions')
    await expect(actions).toBeVisible()
    await expect(actions).toBeInViewport({ratio:0.99})
    const bar=await actions.boundingBox()
    for(const title of [heading,row.locator('.message-block-title').first()]){
      assert.ok(bar.y+bar.height<=(await title.boundingBox()).y,shellTheme+' hover toolbar clears heading')
    }
    await actions.locator('.message-options-trigger').hover()
    await page.screenshot({animations:'disabled',path:path.join(out,mode+'-'+(id===rich.id?'group':'private')+'-toolbar-'+shellTheme+'.png')})
    await mosaic.scrollIntoViewIfNeeded()
    await expect(mosaic.locator('img')).toHaveCount(5)
    await expect(mosaic.locator('.message-media-tile-caption')).toHaveText(['A','B','C','D','E'])
    await expect(mosaic.locator('.message-media-tile-caption').first()).toBeInViewport({ratio:0.99})
    await mosaic.locator('.message-photo').first().hover()
    await mosaic.locator('img').first().evaluate(img=>img.getAnimations().forEach(animation=>animation.finish()))
    const tiles=await mosaic.locator('.message-media-tile').evaluateAll(nodes=>nodes.map(node=>{
      const img=node.querySelector('img').getBoundingClientRect(),cap=node.querySelector('.message-media-tile-caption').getBoundingClientRect()
      return {imgHeight:img.height,imgBottom:img.bottom,capTop:cap.top,capHeight:cap.height,capBottom:cap.bottom,tileBottom:node.getBoundingClientRect().bottom}
    }))
    await mosaic.screenshot({animations:'disabled',path:path.join(out,mode+'-'+(id===rich.id?'group':'private')+'-mosaic-'+shellTheme+'.png')})
    assert.ok(tiles.every(t=>t.imgHeight>0&&t.capHeight>0&&t.capTop>=t.imgBottom&&t.capBottom<=t.tileBottom),shellTheme+' mosaic '+JSON.stringify(tiles))
  }
  const sizes=await mosaic.locator('.message-media-tile').evaluateAll(nodes=>nodes.map(n=>[n.clientWidth,n.clientHeight]))
  assert.ok(sizes[0][0]>1.9*sizes[1][0]&&sizes[0][1]>1.9*sizes[1][1]&&sizes[1][1]>40,JSON.stringify(sizes))
  await mosaic.locator('.message-photo').nth(3).click()
  await expect(dialog.locator('.message-gallery-caption')).toHaveText('D')
  await page.keyboard.press('ArrowRight')
  await expect(dialog.locator('.message-gallery-caption')).toHaveText('E')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
 }
 await verifyBlocks(rich.id)
 const presets=[
  ['mosaic',1,'single'],['mosaic',2,'row',2],['mosaic',3,'mosaic',3],['mosaic',4,'mosaic',4],
  ['row',3,'row',3],['2x2',4,'grid-2x2',2],['6-grid',6,'grid',3],['3x3',9,'grid-3x3',3],
  ['hero',5,'hero'],['compare',2,'compare',2],['masonry',6,'masonry'],['carousel',6,'strip'],
  ...[1,2,3,4,5,6].map(columns=>['grid',7,'grid',columns])
 ]
 for(const [preset,count,expected,columns] of presets){
  const gallery={preset,...(preset==='grid'?{columns}:{})}
  const post=await call('chat.post',{id:group.id,kind:'message',text:'Layout '+preset,images:groupPaths.slice(0,count),
    layout:{gallery},clientMessageId:'layout-'+preset+'-'+count+'-'+(columns||0)})
  const block=page.locator('[data-chat-item="'+post.id+'"] [data-media-preset="'+expected+'"]')
  await expect(block.locator('.message-photo')).toHaveCount(count)
  if(columns)assert.equal(await block.locator('.message-media-grid').evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),columns,preset)
  if(expected==='mosaic'){
    const tiles=await block.locator('.message-media-tile').evaluateAll(nodes=>nodes.map(el=>el.clientHeight))
    assert.ok(tiles.every(height=>height>0)&&tiles[0]>1.9*tiles[1],JSON.stringify(tiles))
  }
  if(expected==='strip'){
    await block.scrollIntoViewIfNeeded()
    await expect.poll(()=>block.locator('.message-media-strip').evaluate(el=>el.scrollWidth>el.clientWidth)).toBe(true)
    await block.getByRole('button',{name:'Next image'}).click()
    await expect.poll(()=>block.locator('.message-media-strip').evaluate(el=>el.scrollLeft)).toBeGreaterThan(0)
  }
 }
 assert.deepEqual(errors,[])
 console.log('PASS gallery presets: mosaic 1-5, row, 4/6/9 grids, columns 1-6, hero, compare, masonry and carousel')
 await call('settings.set',{shellTheme:'light'})
 fs.mkdirSync(path.join(b.cwd,'reports'),{recursive:true})
 const privateFiles=names.map(name=>'reports/'+name)
 for(const name of privateFiles)fs.writeFileSync(path.join(b.cwd,name),'fixture '+name)
 fs.mkdirSync(path.dirname(path.join(b.cwd,paths[0])),{recursive:true})
 for(let i=0;i<5;i++)fs.writeFileSync(path.join(b.cwd,paths[i]),Buffer.from(bytes[i],'base64'))
 const published=await f.request(await f.token(b.id),'direct.post',{images:paths.slice(0,5),files:privateFiles,layout:{blocks:blocks.map(block=>block.kind==='files'?{...block,files:[2,privateFiles[2],1]}:block)},clientMessageId:'rich-private'})
 assert.ok(published.ok,published.error)
 await call('view.open',{kind:'messages',employee:b.id})
 await verifyBlocks(published.data.id)
 console.log('PASS private/group rich blocks: mosaic geometry, clicked caption and arrows, callout, kv, checklist, files by path/index, footer and divider')
 if(page.video()){const video=page.video();await context.close();await video.saveAs(path.join(out,'gallery-interactions.webm'))}
}catch(error){await page?.screenshot({animations:'disabled',path:path.join(out,mode+'-failure.png')}).catch(()=>{});throw error}finally{await app?.close();await browser?.close();await f.close();application.dispose()}
