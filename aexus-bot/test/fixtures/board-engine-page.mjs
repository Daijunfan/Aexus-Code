// Exercise the desktop page driver without opening a live account or submitting to a model.
export async function attachBoardPage(ui) {
  const html = `<!doctype html><meta charset="utf-8"><title>线程调度</title>
    <button data-testid="profile-button">Profile</button>
    <form id="composer" onsubmit="return false">
      <button type="button" id="effort" aria-label="Thinking effort: Medium" aria-haspopup="menu">Medium</button>
      <textarea id="prompt-textarea"></textarea>
      <button type="button" data-testid="send-button" id="composer-submit-button">Send prompt</button>
    </form><main></main>
    <script>
      const field = document.querySelector('textarea')
      const effort = document.querySelector('#effort')
      effort.onclick = () => {
        const menu = document.createElement('div')
        menu.setAttribute('role', 'menu')
        for (const level of ['Low', 'Medium', 'High', 'Extra High']) {
          const opt = document.createElement('button')
          opt.setAttribute('role', 'menuitemradio')
          opt.setAttribute('aria-checked', String(level === effort.textContent))
          opt.textContent = level
          opt.onclick = () => { effort.textContent = level; effort.setAttribute('aria-label', 'Thinking effort: ' + level); menu.remove() }
          menu.append(opt)
        }
        document.body.append(menu)
      }
      document.onkeydown = e => { if(e.key==='Escape') document.querySelector('[role="menu"]')?.remove() }
      document.querySelector('#composer-submit-button').onclick = () => {
        const text = field.value.trim()
        fetch('/event/sent?' + new URLSearchParams({text, effort:effort.textContent}))
        if(!location.pathname.startsWith('/c/')) history.pushState(null,'','/c/'+crypto.randomUUID())
        field.value = ''
        for(const role of ['user','assistant']){
          const turn=document.createElement('article')
          turn.dataset.turn=role
          turn.dataset.messageAuthorRole=role
          const body=document.createElement('div')
          body.className=role==='assistant'?'markdown':'whitespace-pre-wrap'
          body.textContent=role==='user'?text:'本地测试回执 · '+effort.textContent+' · '+text
          turn.append(body)
          document.querySelector('main').append(turn)
        }
      }
    </script>`
  await ui.app.evaluate(({session,app},{home,html})=>{
    if(app.getPath('userData')!==home+'/electron') throw Error('Temporary profile required')
    globalThis.testSubmissions=[]
    session.fromPartition('persist:chats-chatgpt').protocol.handle('https',request=>{
      const url=new URL(request.url)
      if(url.pathname==='/event/sent')globalThis.testSubmissions.push({at:Date.now(),...Object.fromEntries(url.searchParams)})
      return new Response(html,{headers:{'Content-Type':'text/html;charset=UTF-8'}})
    })
  },{home:ui.home,html})
}
