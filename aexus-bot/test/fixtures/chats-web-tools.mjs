// UI-only provider pages in the isolated desktop. Every HTTPS resource in these two test profiles is local.
export async function attachWebToolsFixture(ui) {
  const html = `<!doctype html><meta charset="utf-8"><title>并发控制</title>
    <form onsubmit="return false">
      <button type="button" id="research" aria-label="Deep research" aria-pressed="false">Deep research</button>
      <span id="chips"></span>
      <textarea id="prompt-textarea" aria-controls="picker" placeholder="Ask Grok"></textarea>
      <button type="submit" data-testid="send-button">Send</button>
      <div role="listbox" id="picker"><strong role="heading">Apps</strong></div>
    </form><main></main>
    <script>
      const field = document.querySelector('textarea')
      const research = document.querySelector('#research')
      const menu = document.querySelector('#picker')
      const chips = document.querySelector('#chips')
      const clear = () => menu.querySelectorAll('button').forEach(el=>el.remove())
      document.onkeydown = e=>{ if(e.key==='Escape')clear() }
      field.oninput = () => {
        clear()
        if(!field.value.trim().startsWith('@')) return
        for(const name of ['djf-mac','djf-GPU']){
          const item = document.createElement('button')
          item.type='button'
          item.setAttribute('role','option')
          item.textContent=name
          item.onclick = () => {
            const chip = document.createElement('span')
            chip.className='chip'
            chip.textContent=name
            chips.append(chip)
            field.value=''
            clear()
          }
          menu.append(item)
        }
      }
      research.onclick=()=>research.setAttribute('aria-pressed',String(research.getAttribute('aria-pressed')!=='true'))
      let clicks=0
      document.querySelector('button[type=submit]').onclick = () => {
        fetch('/event/submit')
        const now=Date.now()
        const question=field.value
        const selected=[...chips.children].map(chip=>chip.textContent)
        field.value=''
        chips.replaceChildren()
        if(location.pathname==='/')history.pushState({},'', '/c/'+crypto.randomUUID())
        const turn=document.createElement('article')
        turn.dataset.turn='assistant'
        turn.dataset.testid='assistant-message'
        document.querySelector('main').append(turn)
        if(question.includes('研究') || research.getAttribute('aria-pressed')==='true'){
          turn.dataset.testid='research-plan'
          turn.innerHTML='<h2>研究计划</h2><p>研究 MVCC 并发可见性</p><button>Start research</button>'
          if(question.includes('付费'))turn.insertAdjacentHTML('afterbegin','<div>Upgrade subscription</div>')
          turn.querySelector('button').onclick=()=>{
            const delay=Date.now()-now
            ++clicks
            setTimeout(()=>turn.textContent='研究结果：MVCC 通过快照隔离读写。点击 '+clicks+' 次，间隔 '+delay+' ms',400)
          }
        }else{
          turn.textContent='已附加 '+selected.join(' / ')+'。读取结果：MVCC 使用快照。'
        }
      }
    </script>`
  await ui.app.evaluate(({session,app},{home,html})=>{
    if(app.getPath('userData')!==home+'/electron') throw Error('Temporary profile required')
    globalThis.fixtureSubmits={grok:0,chatgpt:0}
    for(const id of ['grok','chatgpt']){
      session.fromPartition('persist:chats-'+id).protocol.handle('https',request=>{
        if(request.url.endsWith('/event/submit'))globalThis.fixtureSubmits[id]++
        const page=globalThis.fixtureRemovedApp && id==='grok' ? html.replace(",'djf-GPU'",'') : html
        return new Response(page,{headers:{'Content-Type':'text/html;charset=UTF-8'}})
      })
    }
  },{home:ui.home,html})
}
