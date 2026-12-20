import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium } from '@playwright/test'

const browser = await chromium.launch({headless: true})
try {
  const page = await browser.newPage()
  await page.route('https://gemini.test/**', route => route.fulfill({contentType: 'text/html; charset=utf-8', body: '<main><model-response></model-response></main>'}))
  await page.goto('https://gemini.test/app/example')
  await page.evaluate(() => {
    window.chrome ??= {}
    window.chrome.runtime = {id: 'relay', getManifest: () => ({version: 'test'}), onMessage: {addListener() {}}}
  })
  for (const name of ['dom-to-markdown.js', 'content.js']) {
    await page.addScriptTag({path: path.resolve(import.meta.dirname, '../resources/chrome-extension', name)})
  }
  const read = (autoConfirmResearch = false) => page.evaluate(async confirm => {
    const result = await new Promise(resolve => window.__AEXUS_CHATS_CONTENT_LISTENER__({
      op: 'responseSnapshot', params: {
        adapter: {id: 'gemini', responseSelectors: ['model-response'], streamingSelectors: ['model-response thinking-overlay']},
        deepResearchEnabled: true, autoConfirmResearch: confirm,
      },
    }, {id: 'relay'}, resolve))
    if (!result.ok) throw Error(result.error)
    return result.data
  }, autoConfirmResearch)

  const turn = page.locator('model-response')
  await turn.evaluate(node => {
    node.innerHTML = '<thinking-overlay style="display:block;min-height:12px"></thinking-overlay><p>Finished answer</p>'
  })
  assert.equal((await read()).isGenerating, false, 'An empty thinking overlay must not keep a completed reply streaming')

  await turn.evaluate(node => {
    node.innerHTML = '<p>这是该主题的研究方案。</p><deep-research-confirmation-widget><gem-button data-test-id="edit-button"><button>修改方案</button></gem-button><gem-button data-test-id="confirm-button"><button>开始研究</button></gem-button></deep-research-confirmation-widget>'
    node.dataset.starts = '0'
    node.querySelector('[data-test-id="confirm-button"] button').onclick = () => node.dataset.starts = String(Number(node.dataset.starts) + 1)
  })
  assert.equal((await read()).researchPlanReady, true)
  assert.equal((await read()).isGenerating, true)
  assert.equal(await turn.getAttribute('data-starts'), '0')
  await read(true)
  await read(true)
  assert.equal(await turn.getAttribute('data-starts'), '1')

  await turn.evaluate(node => {
    node.innerHTML = '<p>很好。</p><immersive-entry-chip style="display:none"><gem-processing-card class="processing" role="status"><span class="current-step">正在研究 55 个网站…</span></gem-processing-card></immersive-entry-chip>'
  })
  const working = await read(true)
  assert.equal(working.researchActive, true)
  assert.equal(working.isGenerating, true)
  assert.equal(working.livePhase, '正在研究 55 个网站…')
  await turn.evaluate(node => {
    node.innerHTML = `<p>I've completed your research.</p>
      <immersive-entry-chip><gem-processing-card class="completed"><span class="card-title">Garden study</span>
      <gem-button class="open-button"><button>Open</button></gem-button></gem-processing-card></immersive-entry-chip>`
    node.querySelector('button').onclick = () => {
      const panel = document.createElement('deep-research-immersive-panel')
      panel.innerHTML = `<h2 class="title-text">Garden study</h2><div class="markdown"><h1>Conservation projects</h1><p>The two gardens protect seed collections.</p></div>
        <div class="used-sources"><a href="https://example.org/seeds"><span class="sub-title">Seed collections</span></a></div>
        <div class="unused-sources"><a href="https://example.org/unused">Unused source</a></div>`
      document.body.append(panel)
    }
  })
  const pending = await read()
  assert.equal(pending.isGenerating, true)
  assert.equal(pending.lastText, '')
  const history = await page.evaluate(async () => {
    const result = await new Promise(resolve => window.__AEXUS_CHATS_CONTENT_LISTENER__({
      op: 'extractHistory', params: {adapter: {id: 'gemini', responseSelectors: ['model-response']}},
    }, {id: 'relay'}, resolve))
    if (!result.ok) throw Error(result.error)
    return result.data
  })
  const final = await read()
  assert.equal(final.isGenerating, false)
  assert.match(final.lastText, /Conservation projects/)
  assert.match(final.lastText, /https:\/\/example\.org\/seeds/)
  assert.doesNotMatch(final.lastText, /example\.org\/unused/)
  assert.equal(history.at(-1).text, final.lastText)
  console.log('PASS native Gemini research plan, read-only inspection, one confirmation, progress, completed report and used sources')
} finally {
  await browser.close()
}
