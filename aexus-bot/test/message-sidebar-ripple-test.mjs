import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
import {_electron as electron,expect} from '@playwright/test'
import {fixtureCore} from './fixtures/headless-core.mjs'

const require=createRequire(import.meta.url)
const root=path.resolve(path.dirname(new URL(import.meta.url).pathname),'..')
const out=path.join(root,'test-output','message-sidebar-ripple')
fs.mkdirSync(out,{recursive:true})

function desktopExecutable(application){
  const info=path.join(application,'Contents/Info.plist')
  if(fs.existsSync(info)){
    const text=fs.readFileSync(info,'utf8')
    const match=/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(text)
    if(match)return path.join(application,'Contents/MacOS',match[1])
  }
  return path.join(application,'Contents/MacOS/Aexus Bot')
}

const home=fs.mkdtempSync(path.join(os.tmpdir(),'agents-msg-ripple-home-'))
let app,f,page
const errors=[]

try{
  const application=process.env.AEXUS_BOT_TEST_APP
  f=await fixtureCore({
    AEXUS_BOT_HOME:home,
    ...(application?{AEXUS_BOT_BUILTIN_PLUGINS:path.join(application,'Contents/Resources/plugins')}:{}),
  })
  const empA=await f.create('Aster')
  const empB=await f.create('Rowan')
  await f.stop()

  const env={...f.env,AEXUS_BOT_HOME:home,AEXUS_BOT_HIDDEN:'1',AEXUS_BOT_WIDTH:'1360',AEXUS_BOT_HEIGHT:'860'}
  delete env.ELECTRON_RUN_AS_NODE
  app=await electron.launch({
    executablePath:application?desktopExecutable(application):require('electron'),
    args:application?[]:[root],
    env,
  })
  page=await app.firstWindow()
  page.setDefaultTimeout(20000)
  page.on('pageerror',err=>errors.push(err.message))
  assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(w=>!w.isVisible())),true,'Window must stay hidden')

  const call=(cmd,args={})=>page.evaluate(([c,a])=>window.agents.call(c,a),[cmd,args])
  await expect(page.locator('.company-navigation')).toBeVisible()
  await call('settings.set',{language:'en',theme:'violet'})

  const group=await call('chat.create',{name:'Product Room',members:[empA.id,empB.id]})
  const tgNews=await call('channel.source-add',{plugin:'telegram',locator:'tg_news_demo',name:'Computer Science & Engineering'})
  const tgBlogger=await call('channel.source-add',{plugin:'telegram',locator:'tg_tech_blogger',name:'Tech Blogger'})
  const xDaily=await call('channel.source-add',{plugin:'x',locator:'x_design_daily',name:'Design Daily'})
  await call('channel.source-add',{plugin:'youtube',locator:'https://www.youtube.com/@IndieCreator',name:'Indie Creator'})

  // Publish realistic multi-day Telegram posts with quotes, reactions, and views to verify richness & scroll silkiness
  const now=Date.now()
  for(let i=0;i<10;i++){
    const dayOffset=i<5?86400000:0
    await call('channel.publish',{
      sourceId:i%2===0?tgNews.id:tgBlogger.id,
      externalId:`tg-post-${i}`,
      publishedAt:now-dayOffset-(10-i)*600000,
      title:i===9?'Dates Are Not Data, They Are Context · Nikhil Gautam':`Systems Note #${i+1}: High-Frequency Compositor Design`,
      body:i===9
        ? '> A developer recounts a bug where a billing report showed bills from the wrong day due to a timezone mismatch: the frontend sent plain calendar dates without timezone context.\n\nKeep date boundaries explicit and treat GPU scroll frames as a hard 8.3ms budget.'
        : 'Practical notes on keeping scrolling locked at 120fps without full-viewport alpha masks or layout thrashing.',
      authorName:i%2===0?'Computer Science & Engineering':'Tech Blogger',
      telegram:{
        views:19700-i*410,
        subscriberCount:138480,
        reactions:[{emoji:'❤️',count:16+i},{emoji:'👍',count:8+i},{emoji:'🔥',count:4}],
      },
    })
  }
  await call('channel.publish',{
    sourceId:xDaily.id,
    externalId:'x-post-1',
    publishedAt:now-120000,
    title:'Micro-interactions that feel alive',
    body:'Cursor-anchored water ripples and smooth decelerating scroll make an app feel native.',
    authorName:'Design Daily',
  })

  await page.setViewportSize({width:1360,height:860})
  await page.locator('.company-navigation').getByRole('button',{name:/^Message$|^消息$/}).click()
  const sidebar=page.locator('.message-sidebar')
  await expect(sidebar).toBeVisible()
  await expect(sidebar.locator('.message-contact').first()).toBeVisible()

  // 1. Bottom Conversations footer is completely removed and list spans to sidebar bottom
  await expect(sidebar.locator('.message-sidebar-footer')).toHaveCount(0)
  const sidebarGeometry=await sidebar.evaluate(el=>{
    const box=el.getBoundingClientRect()
    const contacts=el.querySelector('.message-contacts')?.getBoundingClientRect()
    const rowHeight=el.querySelector('.message-contact')?.getBoundingClientRect().height??0
    return {sidebarBottom:box.bottom,contactsBottom:contacts?.bottom??0,rowHeight}
  })
  assert.ok(Math.abs(sidebarGeometry.sidebarBottom-sidebarGeometry.contactsBottom)<=4,`Contacts list should reach bottom (diff=${sidebarGeometry.sidebarBottom-sidebarGeometry.contactsBottom})`)
  assert.ok(sidebarGeometry.rowHeight>=56&&sidebarGeometry.rowHeight<=68,`Compact 2-line Telegram row height expected 56..68px, got ${sidebarGeometry.rowHeight}`)
  console.log(`PASS Compact 2-line sidebar (${Math.round(sidebarGeometry.rowHeight)}px/row) with footer removed`)

  // 2. Category tabs show live Telegram unread count badges
  const allBadge=sidebar.locator('.message-category-all .message-category-badge')
  await expect(allBadge).toBeVisible()
  const allUnreadCount=Number(await allBadge.textContent())
  assert.ok(allUnreadCount>=2,`All category unread badge expected >= 2, got ${allUnreadCount}`)
  console.log(`PASS Category tabs show live Telegram unread pills (All: ${allUnreadCount})`)

  // 3. Pointer-down on Telegram channel row spawns cursor-centered water ripple
  const tgRow=sidebar.locator(`.message-contact[data-channel="${tgNews.channelId}"]`).first()
  await expect(tgRow).toBeVisible()
  await expect(tgRow.locator('.message-unread-badge')).toHaveText('10')
  const tgBox=await tgRow.boundingBox()
  const clickX=tgBox.x+tgBox.width*0.72
  const clickY=tgBox.y+tgBox.height*0.45
  await page.mouse.move(clickX,clickY)
  await page.mouse.down()
  const wave=tgRow.locator('.tg-ripple-layer > .tg-ripple-wave')
  await expect(wave).toHaveCount(1)
  const waveInfo=await wave.evaluate((el,expected)=>{
    const parent=el.closest('.message-contact').getBoundingClientRect()
    const left=parseFloat(el.style.left),top=parseFloat(el.style.top),w=parseFloat(el.style.width),h=parseFloat(el.style.height)
    return {
      dx:Math.abs(left+w/2-(expected.clickX-parent.left)),
      dy:Math.abs(top+h/2-(expected.clickY-parent.top)),
      diameter:w,
      aspect:Math.abs(w-h),
      animCount:el.getAnimations().length,
    }
  },{clickX,clickY})
  assert.ok(waveInfo.dx<4&&waveInfo.dy<4,`Ripple origin must match cursor (dx=${waveInfo.dx}, dy=${waveInfo.dy})`)
  assert.ok(waveInfo.aspect<1&&waveInfo.diameter>tgBox.width&&waveInfo.animCount>=1)

  await page.waitForTimeout(130)
  await page.screenshot({path:path.join(out,'01-telegram-sidebar-ripple.png')})
  await page.mouse.up()
  await expect(tgRow).toHaveClass(/selected/)
  await expect(tgRow.locator('.tg-ripple-layer')).toHaveCount(0,{timeout:3000})
  console.log('PASS Channel click spawns cursor-centered Telegram water ripple and cleans up cleanly')

  // 4. Right stage: rich header metadata, blockquote + reactions + views, zero scroll mask-image, sticky date pill, and springing FAB with unread badge
  const channelView=page.locator('.channel-conversation')
  await expect(channelView).toBeVisible()
  await expect(channelView.locator('.channel-news-card').first()).toBeVisible()
  await expect(channelView.locator('.channel-header-subtitle')).toContainText(/10 posts|10 条帖子/)
  await expect(channelView.locator('.telegram-original-reactions').last()).toBeVisible()
  await expect(channelView.locator('.telegram-original-stats').first()).toContainText('19.7K')

  const perfChecks=await channelView.evaluate(el=>{
    const feed=el.querySelector('.channel-feed')
    const date=el.querySelector('.message-date')
    const card=el.querySelector('.channel-news-card')
    const mask=feed?getComputedStyle(feed).maskImage:'none'
    const webkitMask=feed?getComputedStyle(feed).webkitMaskImage:'none'
    const dRect=date?.getBoundingClientRect(),cRect=card?.getBoundingClientRect()
    const overlapsCard=Boolean(dRect&&cRect&&dRect.bottom>cRect.top+1&&dRect.top<cRect.bottom-1)
    return {mask,webkitMask,overlapsCard}
  })
  assert.equal(perfChecks.mask,'none','Scrollable .channel-feed must not use mask-image (120fps scroll requirement)')
  assert.equal(perfChecks.webkitMask,'none','Scrollable .channel-feed must not use -webkit-mask-image')
  assert.equal(perfChecks.overlapsCard,false,'Date pill must sit cleanly between cards without overlapping card headers')

  // Scroll up to reveal the Telegram Jump-to-Latest FAB with its floating unread pill
  const feedEl=channelView.locator('.channel-feed')
  await feedEl.evaluate(el=>{el.scrollTop=0;el.dispatchEvent(new Event('scroll'))})
  const fab=channelView.locator('.channel-jump-latest')
  await expect(fab).toHaveAttribute('data-visible','true')
  await page.waitForTimeout(260)
  await page.screenshot({path:path.join(out,'02-telegram-channel-stage-fab.png')})
  await fab.click()
  await expect(fab).toHaveAttribute('data-visible','false',{timeout:5000})
  console.log('PASS Right stage renders rich Telegram header/cards/reactions/views, sticky dates, zero scroll mask-image, and springing smooth-scroll FAB')

  // 5. Blogger chip ripple + X channel + Group + Keyboard + Reduced motion
  const sourceChip=page.locator('.channel-source-tabs .channel-source-chip').first()
  await expect(sourceChip).toBeVisible()
  const chipBox=await sourceChip.boundingBox()
  await page.mouse.move(chipBox.x+chipBox.width*0.55,chipBox.y+chipBox.height*0.5)
  await page.mouse.down()
  await expect(sourceChip.locator('.tg-ripple-layer > .tg-ripple-wave')).toHaveCount(1)
  await page.mouse.up()
  await expect(sourceChip.locator('.tg-ripple-layer')).toHaveCount(0,{timeout:3000})

  const groupRow=sidebar.locator(`.message-contact[data-chat="${group.id}"]`).first()
  const groupBox=await groupRow.boundingBox()
  await page.mouse.move(groupBox.x+groupBox.width*0.4,groupBox.y+groupBox.height*0.5)
  await page.mouse.down()
  await expect(groupRow.locator('.tg-ripple-layer > .tg-ripple-wave')).toHaveCount(1)
  await page.mouse.up()
  await expect(groupRow).toHaveClass(/selected/)
  await expect(groupRow.locator('.tg-ripple-layer')).toHaveCount(0,{timeout:3000})

  const empRow=sidebar.locator(`.message-contact[data-employee="${empA.id}"]`)
  await empRow.focus()
  await page.keyboard.press('Enter')
  await expect(empRow).toHaveClass(/selected/)
  await expect(empRow.locator('.tg-ripple-layer')).toHaveCount(0,{timeout:3000})

  await page.emulateMedia({reducedMotion:'reduce'})
  const empBRow=sidebar.locator(`.message-contact[data-employee="${empB.id}"]`)
  const empBBox=await empBRow.boundingBox()
  await page.mouse.move(empBBox.x+empBBox.width*0.5,empBBox.y+empBBox.height*0.5)
  await page.mouse.down()
  await expect(empBRow.locator('.tg-ripple-layer')).toHaveCount(0)
  await page.mouse.up()
  await expect(empBRow).toHaveClass(/selected/)
  console.log('PASS Blogger chips, Group/Employee rows, keyboard Enter, and reduced-motion checks passed')

  assert.deepEqual(errors,[],'Expected zero uncaught page errors: '+errors.join('; '))
  console.log('\nALL TELEGRAM-GRADE SIDEBAR + RIGHT STAGE SILKINESS CHECKS PASSED')
}finally{
  if(app){
    await app.evaluate(({BrowserWindow})=>{for(const w of BrowserWindow.getAllWindows())w.webContents.forcefullyCrashRenderer()}).catch(()=>{})
    await app.close().catch(()=>{})
  }
  await f?.close?.().catch(()=>{})
  fs.rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:100})
}
