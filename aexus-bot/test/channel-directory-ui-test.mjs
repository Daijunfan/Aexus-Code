// All user actions use the CLI against a hidden desktop in an isolated profile.
import assert from 'node:assert/strict'
import {launchIsolatedApp} from './fixtures/e2e-harness.mjs'
const ui=await launchIsolatedApp({web:false,prepareSeed:async({f})=>{await f.cli('settings','set','--language','en')}})
const {f}=ui,{cli:call}=f
let count=0
const seen=async (yes,no=[])=>{
 let data
 for(let i=0;i<50;i++){
  data=JSON.stringify(await call('ui','text'))
  if(yes.every(x=>data.includes(x))&&no.every(x=>!data.includes(x)))return ++count
  await new Promise(r=>setTimeout(r,120))
 }
 throw Error('Expected '+yes+' without '+no+' but got '+data.slice(-710))
}
const click=selector=>call('ui','click',selector)
try{
 const st=await call('status');assert.equal(st.home,ui.home)
 const sources=[]
 for(const label of ['alpha','beta','gamma']){
  const s=await call('channel','source-add','--data',JSON.stringify({plugin:'x',locator:'@trial_'+label,name:'Writer '+label}))
  sources.push(s)
  await call('channel','publish','--data',JSON.stringify({sourceId:s.id,externalId:'first',publishedAt:Date.now()-5000,title:'Report '+label,body:'Evidence-'+label}))
 }
 const [a,b,c]=sources
 const old=await call('view','open','messages','--channel',a.channelId)
 assert.equal(old.kind,'news');assert.equal(old.channelId,a.channelId)
 const all=sources.map(s=>'Evidence-'+s.name.split(' ')[1])
 await seen(all)
 const chip=v=>'[data-source-key="x:'+v.id+'"]'
 await click(chip(b))
 await seen([all[1]],[all[0],all[2]])
 await click(chip(c))
 await seen([all[1],all[2]],[all[0]])
 await click('.channel-all-sources')
 await seen(all)
 console.log('PASS old channel link, three original articles, one and two author filters, clear filters via CLI')
 await click('.channel-source-filter button')
 await call('ui','type','.channel-source-filter input','beta')
 const matching=await f.until(async()=>{
  const rows=await call('ui','dom','--sel','.channel-source-select')
  return rows.length===1&&rows
 },'author search')
 assert.ok(matching[0].visible&&matching[0].text.includes('Writer beta'))
 await click(chip(b));await seen([all[1]],[all[0],all[2]])
 await click('.channel-all-sources')
 await seen(all)
 const order=await call('channel','source-order',a.channelId)
 await call('channel','source-order',a.channelId,'--sources',JSON.stringify([c.id]),'--expected-revision',String(order.revision))
 assert.deepEqual((await call('channel','sources','--plugin','x')).map(x=>x.id),[c.id,a.id,b.id])
 const moved=await call('view','open','messages','--source',b.id)
 assert.equal(moved.kind,'news');assert.equal(moved.channelId,a.channelId)
 await call('view','open','settings');await call('view','close')
 assert.equal((await call('view','get')).channelId,a.channelId)
 await seen(all)
 await ui.assertHiddenWindows()
 assert.deepEqual(ui.errors,[])
 console.log('PASS source picker, order, legacy source link and settings return, hidden windows, '+count+' content checks')
}finally{await ui.cleanClose()}
