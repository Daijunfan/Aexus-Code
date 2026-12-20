import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium } from '@playwright/test'

const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  await page.route('https://grok.com/**', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: { 'Content-Security-Policy': "connect-src 'none'" },
    body: `<form>
      <div role="textbox" contenteditable="true" aria-label="Message Grok"> </div>
      <button type="button" id="attach" data-testid="attach-button" aria-expanded="false">Add files</button>
      <button type="button" id="model-select-trigger" aria-expanded="false" aria-label="Model: Expert">Expert</button>
      </form><script>
      const model = document.querySelector('#model-select-trigger')
      const attach = document.querySelector('#attach')
      const composer = document.querySelector('[contenteditable]')
      function close() {
        for (const el of document.querySelectorAll('[role=menu]')) el.remove()
        for (const control of [attach, model]) control.setAttribute('aria-expanded', 'false')
      }
      function menu(id, owner, content) {
        const el = document.createElement('div')
        el.id = id
        el.setAttribute('role','menu')
        el.setAttribute('data-open','')
        el.setAttribute('aria-labelledby', owner.id)
        el.innerHTML = content
        document.body.append(el)
        owner.setAttribute('aria-expanded','true')
        return el
      }
      document.addEventListener('keydown', event => { if (event.key === 'Escape') close() })
      model.onclick = () => {
        const open = model.getAttribute('aria-expanded') === 'true'
        close()
        if (open) return
        menu('file-actions', attach, '<div role="menuitem" tabindex="0">Upload a file</div>')
        const panel = menu('models', model, '<div role="menuitemcheckbox" tabindex="0">Fast</div><div role="menuitemcheckbox" aria-checked="true" tabindex="0">Expert</div><div role="menuitemcheckbox" aria-disabled="true" tabindex="-1">Heavy</div>')
        model.setAttribute('aria-controls','models')
        panel.querySelector('[role=menuitemcheckbox]').onclick = () => {
          close()
          model.textContent = 'Fast'
          model.setAttribute('aria-label','Model: Fast')
        }
      }
      attach.onclick = () => {
        close()
        const main = menu('attach-menu', attach, '<div id="skills" role="menuitem" aria-haspopup="menu" tabindex="0">Skills</div>')
        const skills = main.firstElementChild
        skills.onclick = () => {
          const list = menu('skills-menu', skills, '<div role="menuitem" tabindex="0">docx</div><div role="menuitem" tabindex="0">Manage skills</div>')
          list.firstElementChild.onclick = () => {
            close()
            composer.innerHTML = '<p><span contenteditable="false" data-composer-chip>docx</span> </p>'
          }
        }
      }
      </script>`,
  }))
  await page.goto('https://grok.com/')
  await page.evaluate(() => {
    window.chrome ??= {}
    window.chrome.runtime = { id: 'relay', getManifest: () => ({ version: 'test' }), onMessage: { addListener() {} } }
  })
  for (const name of ['dom-to-markdown.js', 'content.js', 'composer-options.js']) {
    await page.addScriptTag({ path: path.resolve(import.meta.dirname, '../resources/chrome-extension', name) })
  }
  const models = await page.evaluate(() => new Promise(resolve => {
    window.__AEXUS_CHATS_CONTENT_LISTENER__({
      op: 'readModels', params: { adapter: { id: 'grok', modelTriggerSelectors: ['#model-select-trigger'] } },
    }, { id: 'relay' }, resolve)
  }))
  assert.ok(models.ok, models.error)
  assert.deepEqual(models.data.map(model => model.name), ['Fast', 'Expert', 'Heavy'])
  assert.equal(models.data.at(-1).disabled, true)

  const choices = await page.evaluate(() => window.aexusNativeComposer.query({
    adapter: { inputSelectors: ['[contenteditable]'] },
    trigger: '@', query: 'doc', expectedPageUrl: location.href,
  }))
  assert.deepEqual(choices.map(choice => [choice.label, choice.kind]), [['docx', 'skill']])
  const receipt = await page.evaluate(async selections => {
    const el = document.querySelector('[contenteditable]')
    await window.aexusNativeComposer.apply({el, selections, expectedPageUrl: location.href, prompt: 'Explain a rainbow.'})
    return window.aexusNativeComposer.confirm(el, selections)
  }, choices)
  assert.deepEqual(receipt, ['docx'])
  assert.match(await page.getByRole('textbox').innerText(), /Explain a rainbow/)
  const documentReply = await page.evaluate(() => new Promise(resolve => {
    history.replaceState({}, '', '/c/verified-story?rid=local-nav')
    const turn = document.createElement('div')
    turn.setAttribute('data-testid', 'assistant-message')
    turn.textContent = 'Here is the story. <grok:render card_type="rendered_file_card" type="render_file"></grok:render>'
    const user = document.createElement('div')
    user.setAttribute('data-testid','user-message')
    user.innerHTML = '<h2 data-no-copy="true">You</h2><span data-bubble-text>docx skill  Explain this.</span>'
    Object.defineProperty(user.querySelector('[data-bubble-text]'), 'innerText', { value:'' })
    document.body.append(user)
    document.body.append(turn)
    setTimeout(() => {
      const opener = document.createElement('button')
      opener.setAttribute('aria-label', 'Open Story.docx')
      opener.dataset.artifactCard = 'docs'
      opener.onclick = () => {
        opener.setAttribute('aria-label', 'Hide Story.docx')
        const pane = document.createElement('div')
        pane.setAttribute('role', 'toolbar')
        pane.setAttribute('aria-label', 'Pane')
        pane.innerHTML = '<button aria-label="Download">Download</button>'
        pane.firstElementChild.onclick = () => {
          const url = URL.createObjectURL(new Blob(['Grok native bytes']))
          const link = document.createElement('a')
          link.href = url; link.download = 'Story.docx'; link.click()
          URL.revokeObjectURL(url)
        }
        document.body.append(pane)
      }
      turn.append(opener)
    }, 60)
    window.__AEXUS_CHATS_CONTENT_LISTENER__({
      op: 'extractHistory', params: {adapter: {id: 'grok', responseSelectors: ['[data-testid="assistant-message"]'], userMessageSelectors: ['[data-testid="user-message"]']}},
    }, {id:'relay'}, resolve)
  }))
  assert.ok(documentReply.ok, documentReply.error)
  assert.equal(documentReply.data[0].text, 'docx skill  Explain this.')
  assert.match(documentReply.data.at(-1).text, /Story\.docx.*https:\/\/grok\.com\/c\/verified-story/)
  assert.doesNotMatch(documentReply.data.at(-1).text, /grok:render|local-nav/)
  await page.addScriptTag({ path: path.resolve(import.meta.dirname, '../resources/chrome-extension/grok-documents.js') })
  const exported = await page.evaluate(async () => {
    const original = HTMLAnchorElement.prototype.click
    const originalCreateUrl = URL.createObjectURL
    const file = await globalThis.aexusGrokReplyDocument({
      url: 'https://grok.com/c/verified-story', name: 'Story.docx', prompt: 'Explain this.', selections: ['docx'],
    })
    return { name:file.name, bytes:atob(file.dataBase64), restored:original === HTMLAnchorElement.prototype.click && originalCreateUrl === URL.createObjectURL }
  })
  assert.deepEqual(exported, { name:'Story.docx', bytes:'Grok native bytes', restored:true })
  const legacy = await page.evaluate(() => globalThis.aexusGrokReplyDocument({
    url:'https://grok.com/c/verified-story', name:'Story.docx', prompt:'Youdocx skill  Explain this.',
  }))
  assert.equal(legacy.dataBase64,Buffer.from('Grok native bytes').toString('base64'))
  await assert.rejects(page.evaluate(() => globalThis.aexusGrokReplyDocument({
    url:'https://grok.com/c/unrelated', name:'Story.docx', prompt:'Explain this.', selections:['docx'],
  })), /已切换会话/)
  console.log('PASS Grok model menu ownership, native skills, document cards and verified native export')
} finally {
  await browser.close()
}
