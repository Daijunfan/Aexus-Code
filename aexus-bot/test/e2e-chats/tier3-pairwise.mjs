import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { expect } from '@playwright/test'
import { runStandaloneTier, runTierSuite } from './fixtures/e2e-chats-harness.mjs'
import {
  assertCharacterInvariant,
  assertForkIsolation,
  assertNoDotGrokInBots,
  assertTopNavChatsLeftmost,
} from './lib/assertions.mjs'

export const tests = [
  {
    id: 'T3-01',
    area: 'A3xA4',
    title: 'Fork + Concurrent Broadcast on same provider (tabId & reply isolation)',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'GemPrime', providerId: 'gemini' })
      await h.apiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Base turn' })
      const c2 = await h.apiCall(null, 'chats.fork', { id: c1.id, name: 'GemBranch' })

      await h.apiCall(null, 'chats.send', { characterIds: [c1.id, c2.id], prompt: 'Diverge test' })
      const g1 = await h.apiCall(null, 'chats.get', { id: c1.id })
      const g2 = await h.apiCall(null, 'chats.get', { id: c2.id })
      assert.equal(g1.rounds.length, 2)
      assert.equal(g2.rounds.length, 2)
      assertForkIsolation(g1, g2)
      assertCharacterInvariant([g1, g2])
    },
  },
  {
    id: 'T3-02',
    area: 'A7xAll',
    title: 'Secretary supremacy across all 9 domains & Operator-only boundary enforcement',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, withBots: true })
      const { employee, tokens, group } = await h.createRoles({ withGroup: true })
      const ts = tokens.secretary
      const ch = await h.cli(
        'channel',
        'create',
        '--name',
        'SupremacyCh',
        '--engine',
        JSON.stringify({ kind: 'external', location: 'local', name: 'rss-feed' }),
      )

      await h.apiCall(ts, 'view.select', { id: 'chats' })
      await h.apiCall(ts, 'settings.set', { viewAppearance: { chats: { theme: 'midnight', themeColor: '#0f172a' } } })
      const c1 = await h.apiCall(ts, 'chats.create', { name: 'SecPair', providerId: 'gemini' })
      await h.apiCall(ts, 'chats.send', { characterIds: [c1.id], prompt: 'Sec broadcast' })
      await h.apiCall(ts, 'chats.fork', { id: c1.id, name: 'SecPairFork' })
      await h.apiCall(ts, 'library.overview', {})
      await h.apiCall(ts, 'library.search', { query: 'Sec' })
      await h.apiCall(ts, 'bot.sync', {})
      await h.apiCall(ts, 'host.list', {})
      await h.apiCall(ts, 'channel.access', { id: ch.id, employeeIds: [employee.id], expectedRevision: (await h.apiCall(ts, 'channel.access', { id: ch.id })).revision })
      await h.apiCall(ts, 'chat.update', { id: group.id, name: 'Sec Updated Group' })
      const gov = await h.cliAs(ts, 'card', 'create', '--title', 'SecGov2', '--management-role', 'governor', '--engine', 'codex', '--model', 'gpt-6-luna', '--effort', 'low')
      assert.equal(gov.managementRole, 'governor')

      // Operator-only boundaries fail cleanly
      const q = await h.apiCall(tokens.employee, 'question.ask', {
        conversation: `employee:${employee.id}`,
        question: 'Approve?',
        options: [{ id: 'yes', label: 'Yes' }],
        timeoutSeconds: null,
        clientRequestId: `q-t3-02-${Date.now()}`,
      })
      assert.equal(
        (await h.rawApiCall(ts, 'question.answer', { id: q.id, optionId: 'yes', expectedRevision: q.revision ?? 1 })).ok,
        false,
      )
      const cleanReq = await h.apiCall(tokens.employee, 'storage.request-clean', {
        domain: 'employees',
        targetPath: employee.cwd,
        mode: 'cache',
        reason: 'T3-02 Secretary storage.approve boundary',
      })
      const reqId = cleanReq.request?.id ?? cleanReq.id
      const deniedApprove = await h.rawApiCall(ts, 'storage.approve', { requestId: reqId, decision: 'approve' })
      assert.equal(deniedApprove.ok, false)
      assert.match(deniedApprove.error, /Only the real user may approve/i)
      assert.equal((await h.raw(ts, 'auth', 'agent-token', employee.id)).ok, false)
    },
  },
  {
    id: 'T3-03',
    area: 'A6xA4',
    title: 'Dot & Grok subpage switching preserves active Web AI stream',
    surfaces: ['web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, withBots: true, web: true })
      await h.cli('bot', 'sync')
      const dot = await h.cli('bot', 'connect', '--provider', 'dots', '--native-id', 'dot-profile-one')
      const c1 = await h.apiCall(null, 'chats.create', { name: 'StreamSub', providerId: 'gemini' })

      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')
      const release = h.mockExt.holdProviderStream('gemini')
      try {
        const sendPromise = h.apiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Slow web stream' })
        await new Promise((r) => setTimeout(r, 200))
        await h.switchChatsSubpage(page, 'dot-grok')
        await h.cli('direct', 'send', '--employee', dot.id, '--text', 'Dot ping during Web AI stream')
        release()
        await sendPromise
        await h.switchChatsSubpage(page, 'web')
        const ch = await h.apiCall(null, 'chats.get', { id: c1.id })
        assert.equal(ch.rounds.length, 1)
      } finally {
        release()
      }
    },
  },
  {
    id: 'T3-04',
    area: 'A1xA6',
    title: 'Settings Library deep-link from Bots/Chats + view.close return',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: false, web: true })
      const emp = await h.core.create('DeepLinkEmp', 'employee')
      await h.cli('view', 'open', 'messages', '--employee', emp.id)
      await h.cli('view', 'open', 'library', '--section', 'hosts')
      const opened = await h.cli('view', 'get')
      assert.ok(opened.kind === 'library' || (opened.kind === 'settings' && opened.settings === 'library'))
      await h.cli('view', 'close')
      const returned = await h.cli('view', 'get')
      assert.equal(returned.kind, 'messages')
    },
  },
  {
    id: 'T3-05',
    area: 'A8xA2xA3',
    title: 'Web UI + CLI live state parity via /api/events WS',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')

      const c1 = await h.apiCall(null, 'chats.create', { name: 'LiveSyncChar', providerId: 'gemini' })
      await expect(page.locator('.chats-sidebar').getByText('LiveSyncChar')).toBeVisible({ timeout: 5_000 })

      await h.apiCall(null, 'chats.update', { id: c1.id, name: 'LiveRenamedChar' })
      await expect(page.locator('.chats-sidebar').getByText('LiveRenamedChar')).toBeVisible({ timeout: 5_000 })
    },
  },
  {
    id: 'T3-06',
    area: 'A4xA5',
    title: 'Attachment upload + active Web tool + switched model + multi-provider broadcast',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'GemCombo', providerId: 'gemini' })
      const c2 = await h.apiCall(null, 'chats.create', { name: 'GptCombo', providerId: 'chatgpt' })

      await h.apiCall(null, 'chats.model-set', { characterId: c1.id, model: 'gemini-2.5-pro' })
      await h.apiCall(null, 'chats.tool-toggle', { characterId: c1.id, tool: 'deep_research', enabled: true })
      await h.apiCall(null, 'chats.tool-toggle', { characterId: c2.id, tool: 'web_search', enabled: true })

      const png = await h.apiCall(null, 'chats.attachment-upload', {
        name: 'arch.png',
        dataBase64: Buffer.from('PNG_FAKE_BYTES').toString('base64'),
      })
      const ts = await h.apiCall(null, 'chats.attachment-upload', {
        name: 'queue.ts',
        dataBase64: Buffer.from('export const q = 1').toString('base64'),
      })

      await h.apiCall(null, 'chats.send', {
        characterIds: [c1.id, c2.id],
        prompt: 'Analyze screenshot and code',
        attachments: [png.id, ts.id],
      })

      const g1 = await h.apiCall(null, 'chats.get', { id: c1.id })
      const g2 = await h.apiCall(null, 'chats.get', { id: c2.id })
      assert.equal(g1.model, 'gemini-2.5-pro')
      const r1Text = String(g1.rounds[0].assistantText ?? g1.rounds[0].reply ?? '')
      const r2Text = String(g2.rounds[0].assistantText ?? g2.rounds[0].reply ?? '')
      assert.ok(r1Text.includes('arch.png'))
      assert.ok(r2Text.includes('queue.ts'))
    },
  },
  {
    id: 'T3-07',
    area: 'A5xA3',
    title: 'Chrome History import -> Fork at round -> Branching follow-up isolation',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      h.mockExt.seedChromeConversations('claude', [
        {
          id: 'claude-3turn',
          title: '3-Turn Claude Thread',
          url: 'https://claude.ai/chat/3turn',
          active: false,
          history: [
            { role: 'user', text: 'U1' },
            { role: 'assistant', text: 'A1.' },
            { role: 'user', text: 'U2' },
            { role: 'assistant', text: 'A2.' },
            { role: 'user', text: 'U3' },
            { role: 'assistant', text: 'A3.' },
          ],
        },
      ])
      const openRes = await h.apiCall(null, 'chats.chrome-open', {
        providerId: 'claude',
        url: 'https://claude.ai/chat/3turn',
        title: '3-Turn Claude Thread',
      })
      const imported = openRes.character ?? openRes
      assert.equal(imported.rounds.length, 3)

      const branch = await h.apiCall(null, 'chats.fork', {
        id: imported.id,
        roundId: imported.rounds[1].id,
        name: 'ClaudeBranch2',
      })
      assert.equal(branch.rounds.length, 2)
      await h.apiCall(null, 'chats.send', { characterIds: [branch.id], prompt: 'New U3 branch' })

      const origAfter = await h.apiCall(null, 'chats.get', { id: imported.id })
      const branchAfter = await h.apiCall(null, 'chats.get', { id: branch.id })
      assert.equal(origAfter.rounds.length, 3)
      assert.equal(branchAfter.rounds.length, 3)
      assertForkIsolation(origAfter, branchAfter)
    },
  },
  {
    id: 'T3-08',
    area: 'A4xA5',
    title: 'Slash commands (/think, /model, /translate, /clear) + Focus/Broadcast switching',
    surfaces: ['web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      await h.apiCall(null, 'chats.create', { name: 'SlashChat', providerId: 'chatgpt' })
      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')

      const input = page.locator('.chats-composer textarea, #prompt-input').first()
      await input.waitFor({ state: 'visible', timeout: 4_000 })
      await input.fill('/think')
      await expect(page.locator('#chats-command-think')).toBeVisible()
      await input.press('Enter')
      await expect(page.locator('.chats-cap-inline-strip [data-tool-id="think"]')).toHaveAttribute('aria-pressed','true')
      await input.fill('/translate Hello world')
      await input.press('Enter')
      await expect.poll(
        () => h.mockExt.getRecordedRpcs((r) => r.op === 'injectAndSubmit').length,
        { timeout: 5_000 },
      ).toBeGreaterThan(0)
      await input.fill('/clear')
      await input.press('Enter')
    },
  },
  {
    id: 'T3-09',
    area: 'A6xA1',
    title: 'Decoupled Dot & Grok + Bots exclusion + Chats subpage + Direct ledger isolation',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: true, withBots: true, web: true })
      const emp = await h.core.create('LedgerEmp', 'employee')
      await h.cli('chat', 'create', '--name', 'LedgerGrp', '--members', JSON.stringify([emp.id]))
      await h.cli('bot', 'sync')
      const dot = await h.cli('bot', 'connect', '--provider', 'dots', '--native-id', 'dot-profile-one')
      await h.cli('direct', 'send', '--employee', dot.id, '--text', 'Only for Dot')

      const dotHist = await h.cli('direct', 'history', '--employee', dot.id)
      const empHist = await h.cli('direct', 'history', '--employee', emp.id)
      const dotItems = dotHist.items ?? dotHist.entries ?? []
      const empItems = empHist.items ?? empHist.entries ?? []
      assert.ok(Array.isArray(dotHist.items), 'direct.history must return items array')
      assert.ok(Array.isArray(empHist.items), 'direct.history must return items array')
      assert.equal(empItems.some((e) => String(e.text).includes('Only for Dot')), false)
      assert.ok(dotItems.some((e) => String(e.text).includes('Only for Dot')))

      const { page } = await h.launchWeb()
      await h.openNavView(page, 'messages')
      await assertNoDotGrokInBots(page)
      await h.openNavView(page, 'chats')
      await h.switchChatsSubpage(page, 'dot-grok')
      await expect(page.locator('.chats-view').getByText('Primary Dot').first()).toBeVisible({ timeout: 4_000 })
    },
  },
  {
    id: 'T3-10',
    area: 'A1xA4',
    title: 'Per-view appearance (viewAppearance.chats) + Dual Studio Themes (dark/light)',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      await h.cli(
        'settings',
        'set',
        '--view-appearance',
        JSON.stringify({ chats: { theme: 'violet', themeColor: '#7c3aed' }, messages: { theme: 'blue' }, news: { theme: 'mint' } }),
      )
      const prefs = await h.cli('settings', 'get')
      assert.equal(prefs.viewAppearance.chats.theme, 'violet')
      assert.equal(prefs.viewAppearance.messages.theme, 'blue')
      assert.equal(prefs.viewAppearance.news.theme, 'mint')

      const { page } = await h.launchWeb()
      await assertTopNavChatsLeftmost(page)
      await h.openNavView(page, 'chats')
      const themeBtn = page.locator('[data-chats-theme-toggle], #btn-theme').first()
      await themeBtn.waitFor({ state: 'visible', timeout: 4_000 })
      await themeBtn.click()
      const t1 = await page.locator('.chats-view, #app').first().getAttribute('data-theme')
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('.company-navigation').waitFor({ state: 'visible', timeout: 5_000 })
      const t2 = await page.locator('.chats-view, #app').first().getAttribute('data-theme')
      assert.equal(t2, t1)
    },
  },
  {
    id: 'T3-11',
    area: 'A2xA4',
    title: 'Extension disconnect mid-broadcast -> waiting_extension -> reconnect & sync recovery',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'Resil1', providerId: 'gemini' })
      const release = h.mockExt.holdProviderStream('gemini')
      try {
        const sendPromise = h.rawApiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Disconnect mid-stream' })
        await new Promise((r) => setTimeout(r, 200))
        await h.mockExt.disconnectTemporarily()
        release()
        const failed = await sendPromise
        assert.ok(!failed.ok || failed.data.results.every(row=>!row.ok),'Every disconnected target must fail')

        await h.mockExt.reconnectNow()
        await h.cli('chats', 'sync')
        await h.apiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Recovered send' })
        const g1 = await h.apiCall(null, 'chats.get', { id: c1.id })
        assert.ok(g1.rounds.some((r) => r.prompt === 'Recovered send' && r.status === 'done'))
      } finally {
        release()
      }
    },
  },
  {
    id: 'T3-12',
    area: 'A7xRBAC',
    title: 'Role hierarchy RBAC sweep across Operator, Secretary, Governor, Manager, Employee',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, withBots: true })
      const { employee, secretary, tokens } = await h.createRoles()
      const q = await h.apiCall(tokens.employee, 'question.ask', {
        conversation: `employee:${employee.id}`,
        question: 'RBAC Q?',
        options: [{ id: 'ok', label: 'Ok' }],
        timeoutSeconds: null,
        clientRequestId: `q-t3-12-${Date.now()}`,
      })

      const cleanReq = await h.apiCall(tokens.employee, 'storage.request-clean', {
        domain: 'employees',
        targetPath: employee.cwd,
        mode: 'cache',
        reason: 'T3-12 RBAC sweep test',
      })
      const cleanReqId = cleanReq.request?.id ?? cleanReq.id
      assert.ok(cleanReqId, 'Expected requestId from storage.request-clean')

      const matrix = [
        { cmd: 'chats.create', args: { name: 'RbacChar', providerId: 'gemini' }, allow: ['operator', 'secretary'], deny: ['governor', 'manager', 'employee'] },
        { cmd: 'library.overview', args: {}, allow: ['operator', 'secretary'], deny: ['governor', 'manager', 'employee'] },
        { cmd: 'bot.sync', args: {}, allow: ['operator', 'secretary'], deny: ['manager', 'employee'] },
        { cmd: 'question.answer', args: { id: q.id, optionId: 'ok', expectedRevision: q.revision ?? 1 }, allow: ['operator'], deny: ['secretary', 'governor', 'manager', 'employee'] },
        { cmd: 'storage.approve', args: { requestId: cleanReqId, decision: 'deny' }, allow: ['operator'], deny: ['secretary', 'governor', 'manager', 'employee'] },
        { cmd: 'auth.agent-token', args: { id: employee.id }, allow: ['operator'], deny: ['secretary', 'governor', 'manager', 'employee'] },
        { cmd: 'card.remove', args: { id: secretary.id }, allow: [], deny: ['secretary', 'governor', 'manager', 'employee'] },
      ]

      const principalTokens = {
        operator: null,
        secretary: tokens.secretary,
        governor: tokens.governor,
        manager: tokens.manager,
        employee: tokens.employee,
      }

      for (const row of matrix) {
        for (const role of row.allow) {
          const res = await h.rawApiCall(principalTokens[role], row.cmd, row.args)
          assert.equal(res.ok, true, `${row.cmd} should ALLOW ${role}, got: ${res.error}`)
        }
        for (const role of row.deny) {
          const res = await h.rawApiCall(principalTokens[role], row.cmd, row.args)
          assert.equal(res.ok, false, `${row.cmd} should DENY ${role}`)
          assert.doesNotMatch(String(res.error), /(INVALID_ARGUMENTS|Unknown API command)/i, `${row.cmd} DENY for ${role} must fail on auth, not schema`)
        }
      }
    },
  },
]

export async function run(options = {}) {
  return runTierSuite('tier3', tests, options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runStandaloneTier('tier3', tests, 'tier3-pairwise.mjs')
}
