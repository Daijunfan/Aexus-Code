// Offline pages in a fresh Electron partition. Images are existing project assets.
import fs from 'node:fs'
export const finalBytes=fs.readFileSync('Aexus-bot.png')
const preview=fs.readFileSync('src/renderer/src/assets/chat-providers/doubao.png')
const src=b=>'data:image/png;base64,'+b.toString('base64')
export async function mediaPages(ui,ms=1750) {
  const html=`<!doctype html><meta charset="utf-8"><title>缓存一致性</title>
    <style>model-response,generated-image,user-query{display:block}img{width:180px;height:180px}</style>
    <main></main>
    <form onsubmit="return false"><textarea id="prompt-textarea"></textarea>
      <div class="ql-editor" role="textbox" contenteditable="true" style="height:46px"></div>
      <button type="submit" data-testid="send-button" aria-label="Send message">Send</button></form>
    <script>
    const gem=location.hostname==='gemini.google.com'
    document.querySelector(gem?'textarea':'.ql-editor').remove()
    const input=document.querySelector('.ql-editor,textarea')
    const main=document.querySelector('main')
    const promptText='用图说明缓存一致性协议的状态变化。'
    const show=async (q,staticPage)=>{
      const question=document.createElement(gem?'user-query':'article')
      question.dataset.messageAuthorRole=question.dataset.turn='user'
      question.textContent=q
      const reply=document.createElement(gem?'model-response':'article')
      reply.dataset.messageAuthorRole=reply.dataset.turn='assistant'
      reply.innerHTML='<div class="markdown">缓存行状态</div><generated-image data-testid="generated-image"><progress max="100" value="32"></progress><img alt="本地示例"></generated-image>'
      const pic=reply.querySelector('img')
      const meter=reply.querySelector('progress')
      const stop=document.createElement('button')
      stop.dataset.testid='stop-button'
      stop.setAttribute('aria-label','Stop')
      stop.textContent='Stop'
      main.append(question,reply,stop)
      if(!staticPage){
        pic.src='${src(preview)}'
        await new Promise(r=>setTimeout(r,${ms}))
        meter.value=78
        await new Promise(r=>setTimeout(r,560))
      }
      pic.src=URL.createObjectURL(await (await fetch('${src(finalBytes)}')).blob())
      await pic.decode()
      meter.remove()
      stop.remove()
    }
    document.querySelector('button[type=submit]').onclick=()=>{
      const q=gem?input.innerText:input.value
      if(gem)input.replaceChildren()
      else input.value=''
      history.pushState({},'',gem?'/app/media12345678':'/c/media12345678')
      show(q,false)
    }
    if(location.pathname.endsWith('media12345678'))show(promptText,true)
    if(location.pathname==='/c/markdown'){
      main.innerHTML='<article data-turn="user" data-message-author-role="user">Markdown 图片语法如何使用？</article><article data-turn="assistant" data-message-author-role="assistant"><pre><code></code></pre></article>'
      main.querySelector('code').textContent='![示例](${src(preview)})'
    }
    </script>`
  await ui.app.evaluate(({session,app},{home,html})=>{
    if(app.getPath('userData')!==home+'/electron')throw Error('Test profile required')
    for(const provider of ['chatgpt','gemini']){
      session.fromPartition('persist:chats-'+provider).protocol.handle('https',()=>new Response(html,{headers:{'Content-Type':'text/html;charset=utf-8'}}))
    }
  },{home:ui.home,html})
}
