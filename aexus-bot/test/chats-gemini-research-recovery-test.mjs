import assert from 'node:assert/strict'
import {E2EChatsHarness} from './e2e-chats/fixtures/e2e-chats-harness.mjs'
const h=new E2EChatsHarness(),prompt='Compare two tidal power stations.',official='我们的服务器已达负载上限。请稍后再试。',url='https://gemini.google.com/app/ab110caf'
try{
 await h.start({withExt:true,envOverrides:{AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR:h.makeTempDir()}})
 const call=async(cmd,args={})=>{const r=await h.rpc(cmd,args);assert.ok(r.ok,r.error);return r.data}
 const ext=h.mockExt,original=ext._handleTabOp.bind(ext)
 const oldUrl='https://gemini.google.com/app/212222dd'
 ext.chromeConversations.get('gemini').unshift({id:oldUrl,title:'Existing conversation',url:oldUrl,
   history:[{role:'user',text:'Existing question'},{role:'assistant',text:'Existing answer'}]})
 await call('chats.chrome-sessions',{providerId:'gemini',refresh:true})
 await call('chats.chrome-history',{providerId:'gemini',url:oldUrl})
 const fresh=await call('chats.create',{name:'Fresh conversation',providerId:'gemini'})
 const freshPrompt='Why does metal feel colder than wood?'
 let freshSubmitUrl
 let sent=0
 // The provider acknowledges the prompt at its landing page, then saves a thread separately.
 ext._handleTabOp=async(tabId,op,params)=>{
   if(op==='injectAndSubmit'&&params.adapter.id==='gemini'&&params.prompt===freshPrompt)freshSubmitUrl=ext.tabs.get(tabId)?.url
   if(op==='injectAndSubmit'&&params.adapter.id==='gemini'&&params.prompt===prompt){
    sent++
    ext.chromeConversations.get('gemini').unshift({id:url,title:'Tidal energy',url,history:[{role:'user',text:prompt},{role:'assistant',text:official}]})
    return {ok:true,accepted:true,currentUrl:'https://gemini.google.com/app',remainingTextLen:0}
   }
   return original(tabId,op,params)
 }
 await call('chats.send',{characterIds:[fresh.id],prompt:freshPrompt})
 assert.equal(freshSubmitUrl,'https://gemini.google.com/app','A diagnostic history tab cannot become a fresh chat')
 const chat=await call('chats.create',{name:'Research',providerId:'gemini',tools:['deep_research']})
 await call('chats.send',{characterIds:[chat.id],prompt,async:true})
 let r
 for(let i=0;i<140;i++){
   r=(await call('chats.get',{id:chat.id})).rounds.at(-1)
   if(r&&!['sending','streaming'].includes(r.status))break
   await new Promise(resolve=>setTimeout(resolve,650))
 }
 assert.equal(sent,1);assert.equal(r.status,'error',JSON.stringify(r));assert.equal(r.error,official);assert.equal(r.sessionUrl,url)
 console.log('PASS confirmed a delayed new Gemini research thread by its prompt, retained its source URL and exact overload response, one submission.')
} finally{await h.teardown()}
