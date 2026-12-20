import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect } from '@playwright/test'
import { MOD_KEY, runStandaloneTier, runTierSuite } from './fixtures/e2e-chats-harness.mjs'
import {
  EXPECTED_MIME_MAPPINGS,
  assertCharacterInvariant,
  assertForkIsolation,
  assertNoDotGrokInBots,
  assertNoGroupChatInChats,
  assertTopNavChatsLeftmost,
  assertZeroIframes,
} from './lib/assertions.mjs'

export const tests = [
  {
    id: 'T4-01',
    area: 'Scenario',
    title: 'Cross-AI Architecture Review Studio Workflow (3 chars, model/tool, attachments, broadcast, Fork -> Focus)',
    surfaces: ['web', 'cli'],
    timeoutMs: 90_000,
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'Architect-Gemini', providerId: 'gemini' })
      const c2 = await h.apiCall(null, 'chats.create', { name: 'Reviewer-ChatGPT', providerId: 'chatgpt' })
      const c3 = await h.apiCall(null, 'chats.create', { name: 'Systems-DeepSeek', providerId: 'deepseek' })

      await h.apiCall(null, 'chats.model-set', { characterId: c1.id, model: 'gemini-2.5-pro' })
      await h.apiCall(null, 'chats.tool-toggle', { characterId: c1.id, tool: 'deep_research', enabled: true })

      const mdAtt = await h.apiCall(null, 'chats.attachment-upload', {
        name: 'arch-spec.md',
        dataBase64: Buffer.from('# Architecture Spec\n\nEvent-sourced Core.').toString('base64'),
      })
      const pngAtt = await h.apiCall(null, 'chats.attachment-upload', {
        name: 'diagram.png',
        dataBase64: Buffer.from('PNG_DIAGRAM_DATA').toString('base64'),
      })

      await h.apiCall(null, 'chats.send', {
        characterIds: [c1.id, c2.id, c3.id],
        prompt: 'Review this architecture',
        attachments: [mdAtt.id, pngAtt.id],
      })

      const secClone = await h.apiCall(null, 'chats.fork', { id: c1.id, name: 'Security-Gemini' })
      await h.apiCall(null, 'chats.send', { characterIds: [secClone.id], prompt: 'Harden auth boundary' })

      const allChars = await Promise.all([
        h.apiCall(null, 'chats.get', { id: c1.id }),
        h.apiCall(null, 'chats.get', { id: c2.id }),
        h.apiCall(null, 'chats.get', { id: c3.id }),
        h.apiCall(null, 'chats.get', { id: secClone.id }),
      ])
      assertCharacterInvariant(allChars)
      assertForkIsolation(allChars[0], allChars[3])
      assert.equal(allChars[0].rounds.length, 1)
      assert.equal(allChars[3].rounds.length, 2)

      const { page } = await h.launchWeb()
      await assertTopNavChatsLeftmost(page)
      await h.openNavView(page, 'chats')
      await expect(page.locator('.chats-sidebar').getByText('Security-Gemini')).toBeVisible({ timeout: 5_000 })
      await assertNoGroupChatInChats(page)
    },
  },
  {
    id: 'T4-02',
    area: 'Scenario',
    title: 'Secretary Autonomous Full-Software Orchestration & Operator Boundary Enforcement',
    surfaces: ['cli', 'web'],
    timeoutMs: 90_000,
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const { employee, tokens } = await h.createRoles()
      const ts = tokens.secretary

      await h.apiCall(ts, 'settings.set', {
        viewAppearance: {
          chats: { theme: 'midnight', themeColor: '#1e293b' },
          messages: { theme: 'violet', themeColor: '#5b21b6' },
        },
      })
      await h.apiCall(ts, 'view.select', { id: 'chats' })
      await h.apiCall(ts, 'chats.sync', {})

      const sessions = await h.apiCall(ts, 'chats.chrome-sessions', { providerId: 'claude', refresh: true })
      const list = Array.isArray(sessions) ? sessions : (sessions.conversations ?? sessions.sessions)
      assert.ok(Array.isArray(list) && list.length >= 1, 'Expected claude Chrome sessions')
      const openRes = await h.apiCall(ts, 'chats.chrome-open', {
        providerId: 'claude',
        url: list[0].url,
        title: list[0].title,
      })
      const imported = openRes.character ?? openRes
      assert.ok(imported.id && imported.sessionUrl, 'Imported character must expose id and sessionUrl')
      const forked = await h.apiCall(ts, 'chats.fork', { id: imported.id, name: 'SecClaudeBranch' })
      await h.apiCall(ts, 'chats.send', { characterIds: [imported.id, forked.id], prompt: 'Compare branches' })

      const gov = await h.cliAs(ts, 'card', 'create', '--title', 'SecHiredGov', '--management-role', 'governor', '--engine', 'codex', '--model', 'gpt-6-luna', '--effort', 'low')
      const emp2 = await h.cliAs(ts, 'card', 'create', '--title', 'SecHiredEmp', '--management-role', 'employee', '--engine', 'codex', '--model', 'gpt-6-luna', '--effort', 'low')
      await h.cliAs(ts, 'management', 'bind', '--employee', emp2.id, '--manager', gov.id)
      const grp = await h.cliAs(ts, 'chat', 'create', '--name', 'SecOpsRoom', '--members', JSON.stringify([gov.id, emp2.id]))
      assert.ok(grp.id)

      const libOv = await h.apiCall(ts, 'library.overview', {})
      assert.ok(libOv)
      await h.apiCall(ts, 'library.search', { query: 'Sec' })

      const q = await h.apiCall(tokens.employee, 'question.ask', {
        conversation: `employee:${employee.id}`,
        question: 'Deploy?',
        options: [{ id: 'go', label: 'Go' }],
        timeoutSeconds: null,
        clientRequestId: `q-t4-02-${Date.now()}`,
      })
      assert.equal(
        (await h.rawApiCall(ts, 'question.answer', { id: q.id, optionId: 'go', expectedRevision: q.revision ?? 1 })).ok,
        false,
      )
      assert.equal((await h.raw(ts, 'auth', 'agent-token', employee.id)).ok, false)
      await h.apiCall(null, 'question.answer', { id: q.id, optionId: 'go', expectedRevision: q.revision ?? 1 })
    },
  },
  {
    id: 'T4-03',
    area: 'Scenario',
    title: 'Chrome History Resume -> Branch -> Multi-View Triage -> Settings Library Audit (Web + Hidden Electron)',
    surfaces: ['web', 'electron'],
    timeoutMs: 90_000,
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, withBots: true, web: true })
      await h.core.create('TriageCoder', 'employee')
      await h.cli('bot', 'sync')
      const qwenSessions = await h.apiCall(null, 'chats.chrome-sessions', { providerId: 'qwen', refresh: true })
      const qList = Array.isArray(qwenSessions) ? qwenSessions : (qwenSessions.conversations ?? qwenSessions.sessions)
      assert.ok(Array.isArray(qList) && qList.length >= 1, 'Expected qwen Chrome sessions')
      const qOpenRes = await h.apiCall(null, 'chats.chrome-open', {
        providerId: 'qwen',
        url: qList[0].url,
        title: qList[0].title,
      })
      const qChar = qOpenRes.character ?? qOpenRes
      assert.ok(qChar.id && qChar.sessionUrl, 'Imported Qwen character must expose id and sessionUrl')
      await h.apiCall(null, 'chats.send', { characterIds: [qChar.id], prompt: 'Continue Qwen analysis' })
      await h.apiCall(null, 'chats.fork', { id: qChar.id, name: 'QwenAltBranch' })

      const { page } = await h.launchWeb()
      await assertTopNavChatsLeftmost(page)
      await h.openNavView(page, 'chats')
      await expect(page.locator('.chats-sidebar').getByText('QwenAltBranch')).toBeVisible({ timeout: 5_000 })
      await h.openNavView(page, 'messages')
      await assertNoDotGrokInBots(page)
      await h.openNavView(page, 'news')
      const shelf = await h.openSettingsLibrary(page, 'search')
      await assertZeroIframes(page, 'Web Settings Library')
      await expect(shelf).toBeVisible({ timeout: 4_000 })
      await h.browser.close()
      h.browser = null

      const { page: ePage, assertHidden } = await h.launchElectron()
      await assertTopNavChatsLeftmost(ePage)
      await h.openNavView(ePage, 'messages')
      await assertNoDotGrokInBots(ePage)
      await assertHidden()
      assert.deepEqual(h.pageErrors, [])
    },
  },
  {
    id: 'T4-04',
    area: 'Scenario',
    title: 'Decoupled Dot & Grok Delegation + Native Bot Lifecycle + Web AI Comparison',
    surfaces: ['web', 'cli'],
    timeoutMs: 90_000,
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, withBots: true, web: true })
      await h.core.create('UnaffectedCoder', 'employee')
      await h.cli('bot', 'sync')
      const connectedGrok = await h.cli('bot','connect','--provider','grok','--native-id','grok-one')
      await h.apiCall(null,'bot.update',{id:connectedGrok.id,name:'XResearchGrok',expectedRevision:connectedGrok.bot.profileRevision??1})
      await h.cli('direct', 'send', '--employee', connectedGrok.id, '--text', 'Summarize X trends')

      const chatgpt = await h.apiCall(null, 'chats.create', { name: 'ChatGPT comparison', providerId: 'chatgpt' })
      await h.apiCall(null, 'chats.tool-toggle', { characterId: chatgpt.id, tool: 'web_search', enabled: true })
      const grokWeb = await h.apiCall(null, 'chats.create', { name: 'GrokWeb', providerId: 'grok' })
      await h.apiCall(null, 'chats.send', { characterIds: [chatgpt.id, grokWeb.id], prompt: 'Cross-check X trends' })

      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')
      await h.switchChatsSubpage(page, 'dot-grok')
      await expect(page.locator('.chats-view').getByText('XResearchGrok').first()).toBeVisible({ timeout: 5_000 })
      await h.switchChatsSubpage(page, 'web')
      await expect(page.locator('.chats-sidebar').getByText('ChatGPT comparison')).toBeVisible({ timeout: 5_000 })
      await h.openNavView(page, 'messages')
      await assertNoDotGrokInBots(page)
    },
  },
  {
    id: 'T4-05',
    area: 'Scenario',
    title: 'Resilient Recovery: waiting_extension, challenge_blocked, unauthenticated, stop & Core restart persistence',
    surfaces: ['cli', 'web'],
    timeoutMs: 90_000,
    fn: async (h) => {
      await h.start({ withExt: false, web: true })
      assert.equal((await h.cli('chats', 'status')).mode, 'waiting_extension')

      const { MockExtWsClient } = await import('./fixtures/mock-ext-ws.mjs')
      h.mockExt = new MockExtWsClient({
        port: h.extPort,
        autoReconnect: true,
        reconnectDelayMs: 60,
        tokenFile: path.join(h.home, 'chats-web', 'ext-bridge-token.json'),
      })
      h.mockExt.setProviderAuth('doubao', 'challenge_blocked')
      h.mockExt.setProviderAuth('kimi', 'unauthenticated')
      await h.mockExt.connect({ timeoutMs: 3_000 })
      await h.cli('chats', 'sync')

      const cGem = await h.apiCall(null, 'chats.create', { name: 'ResGem', providerId: 'gemini' })
      const cGpt = await h.apiCall(null, 'chats.create', { name: 'ResGpt', providerId: 'chatgpt' })

      h.mockExt.setProviderFailure('chatgpt', 'Transient GPT error')
      await h.apiCall(null, 'chats.send', { characterIds: [cGem.id, cGpt.id], prompt: 'Resilience round 1' })
      h.mockExt.setProviderFailure('chatgpt', null)
      await h.apiCall(null, 'chats.send', { characterIds: [cGpt.id], prompt: 'Retry GPT' })

      await h.restartCore({ withExt: true })
      const gemAfter = await h.apiCall(null, 'chats.get', { id: cGem.id })
      const gptAfter = await h.apiCall(null, 'chats.get', { id: cGpt.id })
      assert.equal(gemAfter.rounds.length, 1)
      assert.equal(gptAfter.rounds.length, 2)
    },
  },
  {
    id: 'T4-06',
    area: 'Scenario',
    title: '24-MIME Multi-Format Attachment & Theme/Shortcut Accessibility Journey (1024x680 & 1440x960)',
    surfaces: ['web', 'cli'],
    timeoutMs: 90_000,
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'MimeJourney', providerId: 'fixture' })
      const tmp = h.makeTempDir('e2e-24mime-')
      const uploaded = []
      for (const [ext, mime] of EXPECTED_MIME_MAPPINGS) {
        const p = path.join(tmp, `artifact${ext}`)
        fs.writeFileSync(p, `payload-${ext}`)
        const up = await h.apiCall(null, 'chats.attachment-upload', { path: p })
        assert.equal(up.mimeType, mime)
        uploaded.push(up.id)
      }
      await h.apiCall(null, 'chats.send', {
        characterIds: [c1.id],
        prompt: 'Verify all attachments',
        attachments: uploaded.slice(0, 6),
      })

      const { page } = await h.launchWeb({ width: 1024, height: 680 })
      await page.keyboard.press(`${MOD_KEY}+1`)
      await assertTopNavChatsLeftmost(page)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false)
      await page.setViewportSize({ width: 1440, height: 960 })
      await page.keyboard.press(`${MOD_KEY}+2`)
      await page.keyboard.press(`${MOD_KEY}+3`)
      await page.keyboard.press(`${MOD_KEY}+1`)
      assert.deepEqual(h.pageErrors, [])
    },
  },
]

export async function run(options = {}) {
  return runTierSuite('tier4', tests, options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runStandaloneTier('tier4', tests, 'tier4-scenarios.mjs')
}
