import assert from 'node:assert/strict'
import { launchIsolatedApp } from './fixtures/e2e-harness.mjs'

// Static provider page inside a disposable Electron profile. No network, account or model.
const html = `<!doctype html><meta charset="utf-8"><title>数据库并发控制</title>
<button data-testid="profile-button">Profile</button>
<textarea id="prompt-textarea"></textarea><button data-testid="send-button">Send</button>
<main></main>
<script>
const add = (role, text) => {
  const el = document.createElement('article')
  el.dataset.turn = role
  el.dataset.messageAuthorRole = role
  const body = document.createElement('div')
  body.className = role === 'assistant' ? 'markdown' : 'whitespace-pre-wrap'
  body.textContent = text
  el.append(body)
  document.querySelector('main').append(el)
}
const composer = document.querySelector('textarea')
if(location.pathname==='/c/login')document.querySelector('button').dataset.testid='login-button'
if(location.pathname==='/c/persist'){
  add('user','MVCC 为什么需要清理旧版本？')
  add('assistant','长期保留的快照会阻止回收不可见的旧版本。')
}
document.querySelector('[data-testid=send-button]').onclick=()=>{
  add('user',composer.value)
  if(location.pathname==='/')history.pushState({},'', '/c/'+crypto.randomUUID())
  add('assistant','读取一致性快照仍可能发生写偏斜。提交时刻 '+Date.now())
  setTimeout(()=>composer.value='',800)
}
</script>`
const ui = await launchIsolatedApp({env:{AEXUS_BOT_CHATS_FIXTURE:'0',AEXUS_BOT_CHATS_DISABLE_EXT:'1'}})
const {app,f}=ui
try {
  await app.evaluate(({session, app}, {home,html})=>{
    if(app.getPath('userData') !== home+'/electron') throw Error('Expected disposable profile')
    session.fromPartition('persist:chats-chatgpt').protocol.handle('https', () => new Response(html, {headers:{'Content-Type':'text/html; charset=utf-8'}}))
  }, {home:ui.home,html})
  const chats = (...args) => f.cli('chats',...args)
  const create = (name,thread) => chats('create','--name',name,'--provider-id','chatgpt','--transport','native_webview',...(thread?['--session-url','https://chatgpt.com/c/'+thread]:[]))
  const {id:a}=await create('索引')
  const {id:b}=await create('事务')
  const {results} = await chats('send','--characters',JSON.stringify([a,b]),'--prompt','可重复读隔离级别如何处理并发事务中的写偏斜？')
  assert.ok(results.every(x=>x.ok),JSON.stringify(results))
  const at = results.map(r=>Number(r.fullText.split(' ').at(-1))).sort()
  assert.ok(at[1]-at[0]>=500)
  console.log('PASS two native page Send clicks, measured inside pages, gap ms',at[1]-at[0])
  const original=await chats('get',a)
  assert.match(original.sessionUrl,/\/c\//)
  const more=await chats('send','--characters',JSON.stringify([a]),'--prompt','谓词锁如何跟踪跨行依赖？')
  assert.equal(more.results[0].sessionUrl,original.sessionUrl,JSON.stringify(more))
  const {id:c}=await create('清理','persist')
  const attach=()=>chats('webview-attach','--target','web','--id',c,'--bounds',JSON.stringify({x:240,y:120,width:800,height:450}))
  await attach()
  await f.until(async()=> (await chats('get',c)).rounds.length===1,'automatic web archive')
  await chats('webview-detach')
  const archived=await chats('get',c)
  assert.match(archived.rounds[0].assistantText,/一致|快照/)
  assert.match(archived.rounds[0].prompt,/MVCC/)
  await attach()
  await chats('webview-detach')
  assert.deepEqual((await chats('get',c)).rounds,archived.rounds)
  await chats('remote-open','--provider-id','chatgpt','--url',archived.sessionUrl,'--character-id',c)
  assert.deepEqual((await chats('get',c)).rounds,archived.rounds)
  console.log('PASS continuation, automatic archive, repeated attach and import with stable IDs')
  const {id:d}=await create('隔离级别','login')
  const {id:e}=await create('安全暂停')
  const blocked=await chats('send','--characters',JSON.stringify([d,e]),'--prompt','快照读为什么不阻塞普通写入？')
  assert.equal(blocked.results[0].ok,false)
  assert.match(blocked.results[0].error,/登录/)
  assert.equal(blocked.results[1].ok,false)
  assert.match(blocked.results[1].error,/未提交/)
  assert.equal((await chats('protocol-status')).vendorRateLimit.vendors.openai.recent.length,3)
  console.log('PASS login required, zero submissions to blocked page or subsequent sibling')
  await ui.assertHiddenWindows()
  assert.deepEqual(ui.errors,[])
} finally { await ui.cleanClose() }
