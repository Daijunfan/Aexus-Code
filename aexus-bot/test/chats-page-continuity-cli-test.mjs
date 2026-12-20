import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { launchIsolatedApp } from './fixtures/e2e-harness.mjs'

// The only pages are served from memory inside this temporary Electron partition.
const ui = await launchIsolatedApp({env:{AEXUS_BOT_CHATS_FIXTURE:'0',AEXUS_BOT_CHATS_DISABLE_EXT:'1'}})
const {app,f}=ui
const chats=(...args)=>f.cli('chats',...args)
const create=async name=>(await chats('create','--provider-id','chatgpt','--name',name)).id
const send=(id,q)=>chats('send','--characters',JSON.stringify([id]),'--prompt',q,'--async')
const read=async id=>(await chats('get',id)).rounds.at(-1)
const until=async (id,fn,timeout=4600)=>{
  const end=Date.now()+timeout
  let r
  do {
    r=await read(id)
    if(fn(r))break
    await sleep(80)
  } while(Date.now()<end)
  return r
}
const receipt=()=>app.evaluate(()=>globalThis.testPageActions)
const done=r=>r?.status!=='streaming'
const results=[]
function check(label,valid,info){
  results.push(valid)
  console.log(valid?'PASS':'FAIL',label,JSON.stringify(info))
}
try {
  const html=`<!doctype html><meta charset="utf-8"><title>数据库</title>
    <form onsubmit="return false"><textarea id="prompt-textarea"></textarea>
    <button type="submit" data-testid="send-button" disabled>Send</button></form>
    <main></main>
    <script>
    const input=document.querySelector('textarea')
    const submit=document.querySelector('button')
    const main=document.querySelector('main')
    function show(q,text,stream){
      main.replaceChildren()
      for(const [role,content] of [['user',q],['assistant',text]]) {
        const node=document.createElement('article')
        node.dataset.turn=role
        node.dataset.messageAuthorRole=role
        const body=document.createElement('div')
        body.className=role==='assistant'?'markdown':'whitespace-pre-wrap'
        body.textContent=content
        node.append(body)
        main.append(node)
      }
      if(stream){
        const stop=document.createElement('button')
        stop.dataset.testid='stop-button'
        stop.textContent='Stop'
        stop.onclick=()=>{fetch('/event/stop');stop.remove()}
        main.append(stop)
      }
    }
    input.oninput=()=>{
      if(input.value.includes('抢占')) {
        fetch('/event/draft')
        setTimeout(()=>submit.disabled=false,1300)
      } else submit.disabled=!input.value
    }
    submit.onclick=()=>{
      fetch('/event/submit')
      const q=input.value
      input.value=''
      const id=q.includes('旧记录')?'changed':q.includes('换页')?'switch':q.includes('重载')?'reload':q.includes('心跳')?'hold':'normal'
      if(location.pathname!=='/cold')history.pushState({},'', '/c/'+id)
      if(q.includes('流水线')) {
        setTimeout(()=>show(q,'延迟首段',false),1800)
        return
      }
      if(id==='normal')return show(q,'本轮提交成功',false)
      show(q,'快照读',true)
      if(id==='switch')setTimeout(()=>{
        history.pushState({},'', '/c/other')
        show('另一条会话','不属于当前会话的内容',false)
      },560)
      if(id==='reload'||id==='changed')setTimeout(()=>location.reload(),560)
      if(id==='hold')setTimeout(()=>show(q,'快照读仍可继续',false),1600)
    }
    if(location.pathname==='/c/reload')setTimeout(()=>show('页面重载后事务快照为何仍然可读？','快照读不需要重发事务',false),750)
    if(location.pathname==='/c/changed')show('旧的问题','旧的回答',false)
    if(location.pathname==='/c/hold')show('无关问题','页面刷新打断了生成',false)
    </script>`
  await app.evaluate(({session,app},{home,html})=>{
    if(app.getPath('userData')!==home+'/electron')throw Error('Isolated profile required')
    globalThis.testPageActions={submit:0,draft:0,stop:0,startup:0}
    session.fromPartition('persist:chats-chatgpt').protocol.handle('https',async req=>{
      const pathname=new URL(req.url).pathname
      if(pathname==='/cold'){
        globalThis.testPageActions.startup++
        await new Promise(resolve=>setTimeout(resolve,420))
      }
      if(pathname.startsWith('/event/')){
        globalThis.testPageActions[pathname.slice(7)]++
        return new Response('ok')
      }
      return new Response(html,{headers:{'Content-Type':'text/html;charset=utf-8'}})
    })
  },{home:ui.home,html})
  const cancel=await create('调度')
  const run=await send(cancel,'抢占调度怎样避免优先级反转？')
  await f.until(async()=> (await receipt()).draft===1,'pending input')
  await chats('stop','--run-id',run.runId)
  await sleep(1540)
  const cancelled=await read(cancel)
  const a=await receipt()
  check('cancel while button disabled',a.submit===0&&cancelled.status==='interrupted',{...a,status:cancelled.status})
  await send(cancel,'互斥量为何需要优先级继承？')
  const follow=await until(cancel,done)
  check('next explicit message after cancellation',follow.status==='done'&&(await receipt()).submit===a.submit+1,follow.status)

  const switching=await create('换页')
  await send(switching,'换页过程中为什么要更新 TLB？')
  const moved=await until(switching,done)
  check('different thread cannot replace original',moved.status!=='done'&&moved.assistantText==='快照读'&&moved.sessionUrl?.endsWith('/c/switch'),
    {status:moved.status,text:moved.assistantText,url:moved.sessionUrl})
  const hold=await create('切换视图')
  await send(hold,'心跳超时怎样影响 Raft 领导者选举？')
  await until(hold,r=>r?.assistantText==='快照读')
  const attached=await chats('webview-attach','--target','web','--id',hold,'--url','https://chatgpt.com/','--bounds','{"x":300,"y":90,"width":760,"height":550}')
  await chats('webview-detach')
  const held=await until(hold,done,3400)
  check('opening original view during generation',attached.url?.endsWith('/c/hold')&&held.assistantText==='快照读仍可继续'&&held.status==='done',
    {status:held.status,url:attached.url,text:held.assistantText})
  const id=await create('整页重载')
  const count=(await receipt()).submit
  await send(id,'页面重载后事务快照为何仍然可读？')
  const reloaded=await until(id,done)
  const clicks=(await receipt()).submit-count
  check('same-thread reload continues without second submit',reloaded.status==='done'&&reloaded.assistantText==='快照读不需要重发事务'&&clicks===1,
    {status:reloaded.status,text:reloaded.assistantText,clicks})
  const mismatch=await create('恢复身份核验')
  await send(mismatch,'数据库旧记录如何被 MVCC 回收？')
  const unsafe=await until(mismatch,done)
  check('reloaded page with another last question is not accepted',
    unsafe.status==='error'&&unsafe.assistantText==='快照读',{status:unsafe.status,text:unsafe.assistantText})
  const jobs=await Promise.all(['流水线 A','流水线 B','流水线 C'].map(create))
  const accepted=(await receipt()).submit
  const batch=await chats('send','--characters',JSON.stringify(jobs),'--prompt','流水线冒险如何影响指令吞吐量？','--async')
  await f.until(async()=>(await receipt()).submit>accepted,'first page click')
  const cancelledAt=performance.now()
  await chats('stop','--run-id',batch.runId,'--character-id',jobs[1])
  const middle=await until(jobs[1],done,900)
  const latency=performance.now()-cancelledAt
  const beforeFirstReply=(await receipt()).submit-accepted
  const [first,last]=await Promise.all([until(jobs[0],done,6500),until(jobs[2],done,6500)])
  const submitted=(await receipt()).submit-accepted
  check('cancel middle recipient immediately, third waits for first reply',
    middle.status==='interrupted' && first.status==='done' && last.status==='done' && beforeFirstReply===1 && submitted===2 && latency<1000,
    {middle:middle.status, latencyMs:Math.round(latency),beforeFirstReply,submitted})
  const cold=(await chats('create','--name','冷启动','--provider-id','chatgpt','--session-url','https://chatgpt.com/cold')).id
  const opening=f.request(null,'chats.models',{characterId:cold})
  await f.until(async()=>(await receipt()).startup===1,'initial page load')
  await send(cold,'分支预测失败为什么要清空流水级？')
  const [loaded,answer]=await Promise.all([opening,until(cold,done)])
  check('model scan and first send share one load',loaded.ok && answer.status==='done' && (await receipt()).startup===1,
    {status:answer.status,loads:(await receipt()).startup,error:answer.error})
  const entries=(await chats('protocol-status')).vendorRateLimit.vendors.openai.recent
  const min=Math.min(...entries.slice(1).map((s,i)=>s.at-entries[i].at))
  check('vendor floor kept',min>=500,{min})
  await ui.assertHiddenWindows()
  assert.deepEqual(ui.errors,[])
  assert.ok(results.every(Boolean))
}finally{await ui.cleanClose()}
