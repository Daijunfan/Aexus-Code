import assert from 'node:assert/strict'
import {launchIsolatedApp} from './fixtures/e2e-harness.mjs'

// No requests leave the temporary desktop. The segmented controls remount the composer.
const ui=await launchIsolatedApp({env:{AEXUS_BOT_CHATS_FIXTURE:'0',AEXUS_BOT_CHATS_DISABLE_EXT:'1'}})
const {app,f}=ui
const cli=(...args)=>f.cli('chats',...args)
const ask=(id,prompt,...args)=>cli('send','--characters',JSON.stringify([id]),'--prompt',prompt,...args)
const results=[]
try {
  const html=`<!doctype html><meta charset="utf-8">
  <div role="toolbar"><button aria-pressed="true" id="chat">Chat</button><button aria-pressed="false" id="work"></button></div>
  <main></main>
  <form onsubmit="return false">
    <div class="ql-editor" contenteditable="true" role="textbox" style="width:420px;height:45px"></div>
    <textarea placeholder="Ask Grok"></textarea><button type="submit" aria-label="Send message">发送</button>
  </form>
  <script>
  const gemini=location.hostname==='gemini.google.com'
  const mode=gemini?'任务':'Builder'
  const chat=document.querySelector('#chat')
  const work=document.querySelector('#work')
  document.querySelector(gemini?'textarea':'.ql-editor').remove()
  const read=()=>document.querySelector('textarea,.ql-editor')
  work.textContent=mode
  let clicks=0
  function select(active){
    if(location.pathname.endsWith('/unavailable'))return
    clicks++
    chat.setAttribute('aria-pressed',String(!active))
    work.setAttribute('aria-pressed',String(active))
    read().replaceWith(read().cloneNode())
  }
  work.onclick=()=>select(work.getAttribute('aria-pressed')!=='true')
  chat.onclick=()=>select(false)
  const main=document.querySelector('main')
  document.querySelector('button[type=submit]').onclick=()=>{
    fetch('/event/submitted')
    const el=read()
    const value=gemini?el.innerText:el.value
    if(gemini)el.replaceChildren()
    else el.value=''
    history.pushState({},'',gemini?'/app/a1234567':'/c/b1234567')
    const response=document.createElement(gemini?'model-response':'article')
    response.style.display='block'
    response.dataset.testid='assistant-message'
    const content=document.createElement('div')
    content.className='markdown'
    content.textContent=(work.getAttribute('aria-pressed')==='true'?mode:'Chat')+' '+clicks+' · '+value
    response.append(content)
    main.append(response)
  }
  </script>`
  await app.evaluate(({app,session},{home,html})=>{
    if(app.getPath('userData')!==home+'/electron')throw Error('Expected isolated home')
    globalThis.modeSubmits=0
    for(const key of ['gemini','grok']){
      session.fromPartition('persist:chats-'+key).protocol.handle('https',req=>{
        if(req.url.endsWith('event/submitted'))globalThis.modeSubmits++
        return new Response(html,{headers:{'Content-Type':'text/html;charset=utf-8'}})
      })
    }
  },{home:ui.home,html})
  const count=()=>app.evaluate(()=>globalThis.modeSubmits)
  for(const [provider,mode,label] of [['grok','builder','Builder'],['gemini','task','任务']]){
    const {id}=await cli('create','--provider-id',provider,'--name','内存模型')
    await cli('mode-set',id,mode)
    const first=(await ask(id,'无锁队列如何解决 ABA 问题？')).results[0]
    console.log(provider,mode,first.ok?first.fullText:first.error)
    results.push(first.ok&&first.fullText.includes(label+' 1'))
    if(!first.ok)continue
    const second=(await ask(id,'Hazard pointer 的回收时机如何确定？')).results[0]
    console.log(provider,'continue',second.ok?second.fullText:second.error)
    results.push(second.ok&&second.fullText.includes(label+' 1'))
    await cli('mode-set',id,'default')
    const third=(await ask(id,'内存回收怎样避免指针悬空？')).results[0]
    console.log(provider,'back',third.ok?third.fullText:third.error)
    results.push(third.ok&&third.fullText.includes('Chat 2'))
  }
  const at=await count()
  const {id}=await cli('create','--provider-id','grok','--name','模式不可用','--session-url','https://grok.com/c/unavailable')
  await cli('mode-set',id,'builder')
  const rejected=(await ask(id,'环形缓冲区的写指针如何处理整数溢出？')).results[0]
  assert.equal(rejected.ok,false)
  assert.equal(await count(),at)
  console.log('PASS no submission without confirmed control',rejected.error)
  await ui.assertHiddenWindows()
  assert.deepEqual(ui.errors,[])
  assert.ok(results.length===6 && results.every(Boolean))
  assert.equal(at,6)
} finally {await ui.cleanClose()}
