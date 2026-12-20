import assert from 'node:assert/strict'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const h = new E2EChatsHarness()
const url = 'https://grok.com/c/a8eafe79-4d83-4f6d-bdd1-afbcfebbc266'
const prompt = 'Why does a circuit stop working if it is open?'
const stub = 'An open circuit stops.'
const full = 'An open circuit stops conducting because the break interrupts the path the charge needs to follow.'
try {
  await h.start({withExt:true, envOverrides:{AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR:h.makeTempDir()}})
  const call = async (cmd, args = {}) => {
    const r = await h.rpc(cmd,args)
    assert.ok(r.ok,r.error)
    return r.data
  }
  const mock = h.mockExt
  const original = mock._handleTabOp.bind(mock)
  let submissions = 0
  mock._handleTabOp = async (tabId, op, params) => {
    if (op === 'injectAndSubmit' && params.adapter.id === 'grok') {
      submissions++
      const tab = mock.tabs.get(tabId)
      tab.url = url
      tab.responses = [stub]
      tab.history = [{role:'user',text:prompt},{role:'assistant',text:stub}]
      mock.chromeConversations.get('grok').unshift({
        title:'An open circuit',id:url,url,history:[{role:'user',text:prompt},{role:'assistant',text:full}],
      })
      return {ok:true,accepted:true,currentUrl:url,remainingTextLen:0}
    }
    return original(tabId,op,params)
  }
  const c = await call('chats.create',{name:'Electrical circuits',providerId:'grok'})
  await call('chats.send',{characterIds:[c.id],prompt,async:true})
  let round
  for (let i=0;i<72;i++) {
    round = (await call('chats.get',{id:c.id})).rounds.at(-1)
    if (round?.status==='done' || round?.status==='error') break
    await new Promise(resolve=>setTimeout(resolve,300))
  }
  assert.equal(submissions,1)
  assert.equal(round?.status,'done',JSON.stringify(round))
  assert.equal(round.assistantText,full)
  assert.equal(round.sessionUrl,url)
  assert.equal(round.providerHistoryVerified,true)
  console.log('PASS Grok visible reply is reconciled with the full saved answer before completion')
} finally {
  await h.teardown()
}
