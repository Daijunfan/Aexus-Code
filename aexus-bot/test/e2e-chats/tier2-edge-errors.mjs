import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { expect } from '@playwright/test'
import { runStandaloneTier, runTierSuite } from './fixtures/e2e-chats-harness.mjs'
import { assertCharacterInvariant, assertHiddenElectron, assertNoDotGrokInBots } from './lib/assertions.mjs'

export const tests = [
  // =========================================================================
  // A1 Boundaries (7 tests)
  // =========================================================================
  {
    id: 'T2-A1-01',
    area: 'A1',
    title: 'Invalid view ID in view.select & library top-bar removal check',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const bad = await h.raw(null, 'view', 'select', 'nonexistent-view')
      assert.equal(bad.ok, false)
      const list = await h.cli('view', 'list')
      assert.equal(list.views.some((v) => v.id === 'library'), false, 'library must not be in APP_VIEWS')
      const libSel = await h.raw(null, 'view', 'select', 'library')
      if (libSel.ok) {
        assert.ok(
          libSel.data.kind === 'settings' && libSel.data.settings === 'library',
          'If view.select library is kept compatible, it must open Settings Library viewer',
        )
      }
      await h.cli('status')
    },
  },
  {
    id: 'T2-A1-02',
    area: 'A1',
    title: 'Invalid librarySection & conflicting args in view.open',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const e1 = await h.core.create('ViewBoundEmp', 'employee')
      const g1 = await h.cli('chat', 'create', '--name', 'ViewBoundGrp', '--members', JSON.stringify([e1.id]))
      const badSec = await h.raw(null, 'view', 'open', 'library', '--section', 'invalid')
      assert.equal(badSec.ok, false)
      assert.match(badSec.error, /overview, files, search or hosts/i)

      const conflict = await h.raw(null, 'view', 'open', 'messages', '--employee', e1.id, '--chat', g1.id)
      assert.equal(conflict.ok, false)
      assert.match(conflict.error, /Choose one conversation/i)
    },
  },
  {
    id: 'T2-A1-03',
    area: 'A1',
    title: 'Invalid viewAppearance.chats theme/hex color rejected atomically',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const before = await h.cli('settings', 'get')
      const badTheme = await h.raw(null, 'settings', 'set', '--view-appearance', JSON.stringify({ chats: { theme: 'neon', themeColor: 'not-hex' } }))
      assert.equal(badTheme.ok, false)
      const badView = await h.raw(null, 'settings', 'set', '--view-appearance', JSON.stringify({ unknownView: { theme: 'dark' } }))
      assert.equal(badView.ok, false)
      const after = await h.cli('settings', 'get')
      assert.deepEqual(after.viewAppearance, before.viewAppearance)
    },
  },
  {
    id: 'T2-A1-04',
    area: 'A1',
    title: 'Non-Secretary roles rejected from view.select & settings.set',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const { tokens } = await h.createRoles()
      const beforeView = await h.cli('view', 'get')
      for (const role of ['employee', 'manager', 'governor']) {
        const resView = await h.rawApiCall(tokens[role], 'view.select', { id: 'chats' })
        assert.equal(resView.ok, false, `${role} must be rejected from view.select`)
        const resSet = await h.rawApiCall(tokens[role], 'settings.set', { language: 'zh-CN' })
        assert.equal(resSet.ok, false, `${role} must be rejected from settings.set`)
      }
      const afterView = await h.cli('view', 'get')
      assert.equal(afterView.kind, beforeView.kind)
    },
  },
  {
    id: 'T2-A1-05',
    area: 'A1',
    title: 'Rapid view switching race serialization (Chats -> Bots -> News -> Settings -> Close)',
    surfaces: ['web', 'cli'],
    fn: async (h) => {
      await h.start({ withExt: false, web: true })
      const { page } = await h.launchWeb()
      // Deterministic concurrent transport calls exercising navigationQueue serialization
      const results = await page.evaluate(async () => {
        const calls = [
          ['view.select', { id: 'chats' }],
          ['view.select', { id: 'messages' }],
          ['view.select', { id: 'news' }],
          ['view.open', { kind: 'settings' }],
          ['view.close', {}],
        ]
        return Promise.all(calls.map(([cmd, args]) => window.agents.call(cmd, args)))
      })
      assert.equal(results.length, 5)
      const finalView = await h.cli('view', 'get')
      assert.equal(finalView.kind, 'messages', 'Web client navigation is local to its tab')
      await expect(page.locator('.company-navigation [data-view-id="news"]')).toHaveAttribute('aria-pressed', 'true', { timeout: 4_000 })
      // Confirm no stale-view flash back to messages/chats after short settle
      await new Promise((r) => setTimeout(r, 150))
      await expect(page.locator('.company-navigation [data-view-id="news"]')).toHaveAttribute('aria-pressed', 'true', { timeout: 2_000 })
      assert.deepEqual(h.pageErrors, [])
    },
  },
  {
    id: 'T2-A1-06',
    area: 'A1',
    title: 'Unapplied Employee defaults guard in SettingsPanel when switching/closing',
    surfaces: ['web'],
    fn: async (h) => {
      await h.start({ withExt: false, web: true })
      const { page } = await h.launchWeb()
      const panel = await h.openSettings(page)
      const empSummary = panel.locator('.settings-employee-defaults summary').first()
      await empSummary.click()
      const rootInput = panel.getByLabel(/Unified workspaces folder/i)
      await rootInput.fill('/tmp/unsaved-workspaces-check')
      await panel.getByRole('button', { name: /Close settings/i }).click()
      await expect(panel.locator('.settings-employee-error[role="alert"]')).toBeVisible({ timeout: 4_000 })
      await expect(panel).toBeVisible({ timeout: 4_000 })
    },
  },
  {
    id: 'T2-A1-07',
    area: 'A1',
    title: 'Removed channel.convergedTimeline & channel:__converged__ rejected across API & directory',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const desc = await h.raw(null, 'api', 'describe', 'channel.convergedTimeline')
      assert.equal(desc.ok, false, 'api.describe for channel.convergedTimeline must fail')
      const descAll = await h.raw(null, 'api', 'describe', 'channel.convergedTimeline', '--all')
      assert.equal(descAll.ok, false, 'api.describe --all for channel.convergedTimeline must fail')

      const callRes = await h.rawApiCall(null, 'channel.convergedTimeline', {})
      assert.equal(callRes.ok, false, 'api call channel.convergedTimeline must fail')
      assert.ok(callRes.error && String(callRes.error).length > 0, 'Error message must be non-empty')
      assert.match(String(callRes.error), /unknown|not found|removed|retired|unsupported|invalid|unrecognized/i)
      assert.doesNotMatch(String(callRes.error), /(TypeError|ReferenceError|SyntaxError)/i)

      const assertNoConvergedPayload = (payload, label) => {
        const serialized = JSON.stringify(payload)
        assert.doesNotMatch(
          serialized,
          /channel:__converged__|All\s*Feeds/i,
          `${label} must never emit channel:__converged__ or All Feeds`,
        )
      }

      assertNoConvergedPayload(await h.cli('channel', 'list'), 'channel.list (empty)')
      assertNoConvergedPayload(await h.apiCall(null, 'messenger.directory', {}), 'messenger.directory (empty)')

      await h.cli(
        'channel',
        'create',
        '--name',
        'RealNewsChannel',
        '--engine',
        JSON.stringify({ kind: 'external', location: 'local', name: 'rss-feed' }),
      )
      assertNoConvergedPayload(await h.cli('channel', 'list'), 'channel.list (populated)')
      assertNoConvergedPayload(await h.apiCall(null, 'messenger.directory', {}), 'messenger.directory (populated)')
    },
  },

  // =========================================================================
  // A2 Boundaries (6 tests)
  // =========================================================================
  {
    id: 'T2-A2-01',
    area: 'A2',
    title: 'waiting_extension state when Chrome extension is disconnected',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: false, web: true })
      const status = await h.cli('chats', 'status')
      assert.equal(status.extensionConnected, false)
      assert.equal(status.mode, 'waiting_extension')

      const c1 = await h.apiCall(null, 'chats.create', { name: 'WaitChar', providerId: 'gemini' })
      const sendRes = await h.rawApiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Should fail cleanly' })
      assert.equal(sendRes.ok, false)

      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')
      await expect(page.locator('.chats-onboarding, [data-chats-waiting-extension]').first()).toBeVisible({ timeout: 4_000 })
      await h.cli('status')
    },
  },
  {
    id: 'T2-A2-02',
    area: 'A2',
    title: 'unauthenticated and challenge_blocked provider states',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      h.mockExt.setProviderAuth('chatgpt', 'unauthenticated')
      h.mockExt.setProviderAuth('grok', 'challenge_blocked')
      await h.cli('chats', 'sync')
      const providers = await h.cli('chats', 'providers')
      const list = Array.isArray(providers) ? providers : providers.providers
      assert.equal(list.find((p) => p.id === 'chatgpt')?.status, 'unauthenticated')
      assert.equal(list.find((p) => p.id === 'grok')?.status, 'challenge_blocked')

      const cGpt = await h.apiCall(null, 'chats.create', { name: 'UnauthGpt', providerId: 'chatgpt' })
      const res = await h.rawApiCall(null, 'chats.send', { characterIds: [cGpt.id], prompt: 'Blocked send' })
      assert.equal(res.ok, true, 'The batch returns a per-recipient outcome')
      assert.equal(res.data.results[0].ok, false)
      assert.equal(h.mockExt.getRecordedRpcs(r => r.op === 'injectAndSubmit').length, 0)

      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')
      await page.locator(`[data-character-id="${cGpt.id}"] .chats-character-open`).click()
      await expect(page.locator('.chats-unlogged-btn, [data-chats-unlogged]').first()).toBeVisible({ timeout: 4_000 })
    },
  },
  {
    id: 'T2-A2-03',
    area: 'A2',
    title: 'Unknown providerId, empty/whitespace/oversized name & XSS/Unicode in chats.create',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const badProv = await h.rawApiCall(null, 'chats.create', { name: 'Bad', providerId: 'unknown_ai' })
      assert.equal(badProv.ok, false)
      const emptyName = await h.rawApiCall(null, 'chats.create', { name: '   ', providerId: 'gemini' })
      assert.equal(emptyName.ok, false)
      const longName = await h.rawApiCall(null, 'chats.create', { name: 'A'.repeat(300), providerId: 'gemini' })
      assert.equal(longName.ok, false)

      const unicodeName = '角色<script>alert(1)</script>🚀'
      const created = await h.apiCall(null, 'chats.create', { name: unicodeName, providerId: 'gemini' })
      assert.equal(created.name, unicodeName)
    },
  },
  {
    id: 'T2-A2-04',
    area: 'A2',
    title: 'Operations on nonexistent or deleted characterId return structured error',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      for (const cmd of ['chats.get', 'chats.update', 'chats.delete', 'chats.new-chat', 'chats.history']) {
        const res = await h.rawApiCall(null, cmd, { id: 'nonexistent-char-id', ...(cmd === 'chats.update' ? { name: 'X' } : {}) })
        assert.equal(res.ok, false, `${cmd} must fail for nonexistent id`)
      }
    },
  },
  {
    id: 'T2-A2-05',
    area: 'A2',
    title: 'Strict 1-character-per-session invariant on same provider',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'Gem1', providerId: 'gemini' })
      const c2 = await h.apiCall(null, 'chats.create', { name: 'Gem2', providerId: 'gemini' })

      await h.apiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Secret for C1' })
      await h.apiCall(null, 'chats.send', { characterIds: [c2.id], prompt: 'Secret for C2' })

      const g1 = await h.apiCall(null, 'chats.get', { id: c1.id })
      const g2 = await h.apiCall(null, 'chats.get', { id: c2.id })
      assertCharacterInvariant([g1, g2])
      assert.notEqual(g1.sessionUrl, g2.sessionUrl)
      assert.equal(g1.rounds.some((r) => String(r.prompt).includes('Secret for C2')), false)
      assert.equal(g2.rounds.some((r) => String(r.prompt).includes('Secret for C1')), false)
    },
  },
  {
    id: 'T2-A2-06',
    area: 'A2',
    title: 'Extension abrupt disconnect transitions Core to waiting_extension without crash',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const s1 = await h.cli('chats', 'status')
      assert.equal(s1.extensionConnected, true)
      await h.mockExt.disconnectTemporarily()
      await expect.poll(async () => (await h.cli('chats', 'status')).extensionConnected, { timeout: 3_000 }).toBe(false)
      const s2 = await h.cli('chats', 'status')
      assert.equal(s2.mode, 'waiting_extension')
      await h.mockExt.reconnectNow()
      await expect.poll(async () => (await h.cli('chats', 'status')).extensionConnected, { timeout: 3_000 }).toBe(true)
    },
  },

  // =========================================================================
  // A3 Boundaries (6 tests)
  // =========================================================================
  {
    id: 'T2-A3-01',
    area: 'A3',
    title: 'chats.fork with nonexistent id or nonexistent roundId fails cleanly',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'ForkBase', providerId: 'gemini' })
      await h.apiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'R1' })

      const badId = await h.rawApiCall(null, 'chats.fork', { id: 'missing-char-id' })
      assert.equal(badId.ok, false)
      const badRound = await h.rawApiCall(null, 'chats.fork', { id: c1.id, roundId: 'missing-round-id' })
      assert.equal(badRound.ok, false)

      const list = await h.cli('chats', 'list')
      const arr = Array.isArray(list) ? list : list.characters
      assert.equal(arr.length, 1, 'Failed fork must not leave orphan character')
    },
  },
  {
    id: 'T2-A3-02',
    area: 'A3',
    title: 'chats.fork on character with 0 rounds behaves consistently without corruption',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const desc = await h.apiCall(null, 'api.describe', { command: 'chats.fork' })
      assert.equal(desc.name, 'chats.fork')
      const c1 = await h.apiCall(null, 'chats.create', { name: 'EmptyFork', providerId: 'gemini' })
      const res = await h.rawApiCall(null, 'chats.fork', { id: c1.id, name: 'EmptyClone' })
      if (res.ok) {
        assert.equal(res.data.forkedFromId, c1.id)
        assert.deepEqual(res.data.rounds, [])
        assert.notEqual(res.data.id, c1.id)
      } else {
        assert.ok(res.error && res.error.length > 0)
        assert.doesNotMatch(String(res.error), /(Unknown command|TypeError|ReferenceError|SyntaxError)/i)
      }
      const orig = await h.apiCall(null, 'chats.get', { id: c1.id })
      assert.equal(orig.id, c1.id)
    },
  },
  {
    id: 'T2-A3-03',
    area: 'A3',
    title: 'Multi-generation fork chain C1 -> C2 -> C3 maintains full isolation',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'Gen1', providerId: 'claude' })
      await h.apiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Turn 1' })
      const c2 = await h.apiCall(null, 'chats.fork', { id: c1.id, name: 'Gen2' })
      await h.apiCall(null, 'chats.send', { characterIds: [c2.id], prompt: 'Turn 2 on Gen2' })
      const c3 = await h.apiCall(null, 'chats.fork', { id: c2.id, name: 'Gen3' })

      assert.equal(c3.forkedFromId, c2.id)
      assert.equal(c3.rounds.length, 2)
      await h.apiCall(null, 'chats.send', { characterIds: [c3.id], prompt: 'Turn 3 on Gen3' })

      const [g1, g2, g3] = await Promise.all([
        h.apiCall(null, 'chats.get', { id: c1.id }),
        h.apiCall(null, 'chats.get', { id: c2.id }),
        h.apiCall(null, 'chats.get', { id: c3.id }),
      ])
      assert.equal(g1.rounds.length, 1)
      assert.equal(g2.rounds.length, 2)
      assert.equal(g3.rounds.length, 3)
      assertCharacterInvariant([g1, g2, g3])
    },
  },
  {
    id: 'T2-A3-04',
    area: 'A3',
    title: 'Same-provider lock isolation: sending on C2 succeeds while C1 is streaming',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'Lock1', providerId: 'gemini' })
      await h.apiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Initial' })
      const c2 = await h.apiCall(null, 'chats.fork', { id: c1.id, name: 'Lock2' })

      const submits = []
      h.mockExt.setReplyFactory(async ({ tabId, prompt }) => {
        submits.push({ tabId, prompt })
        if (prompt === 'Hold C1') {
          await new Promise((r) => setTimeout(r, 1200))
        }
        return `Done: ${prompt}.`
      })

      const p1 = h.apiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Hold C1' })
      await new Promise((r) => setTimeout(r, 150))
      const t0 = Date.now()
      await h.apiCall(null, 'chats.send', { characterIds: [c2.id], prompt: 'Fast C2' })
      const c2Elapsed = Date.now() - t0
      await p1

      assert.ok(c2Elapsed < 3500, `C2 should not be blocked on C1 provider lock (took ${c2Elapsed}ms)`)
      const g1 = await h.apiCall(null, 'chats.get', { id: c1.id })
      const g2 = await h.apiCall(null, 'chats.get', { id: c2.id })
      assertCharacterInvariant([g1, g2])
    },
  },
  {
    id: 'T2-A3-05',
    area: 'A3',
    title: 'Forking during active streaming either rejects cleanly or snapshots safely',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'MidStream', providerId: 'gemini' })
      await h.apiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Completed round' })

      const release = h.mockExt.holdProviderStream('gemini')
      try {
        const p = h.rawApiCall(null, 'chats.send', { characterIds: [c1.id], prompt: 'Streaming round' })
        await new Promise((r) => setTimeout(r, 250))
        const forkRes = await h.rawApiCall(null, 'chats.fork', { id: c1.id, name: 'MidFork' })
        if (forkRes.ok) {
          assert.notEqual(forkRes.data.id, c1.id)
          assert.notEqual(forkRes.data.status, 'streaming')
        } else {
          assert.ok(forkRes.error)
        }
        release()
        await p.catch(() => {})
      } finally {
        release()
      }
    },
  },
  {
    id: 'T2-A3-06',
    area: 'A3',
    title: 'Non-Secretary employee rejected from chats.fork',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const { tokens } = await h.createRoles()
      const c1 = await h.apiCall(null, 'chats.create', { name: 'ProtectedOrigin', providerId: 'gemini' })
      for (const role of ['employee', 'manager', 'governor']) {
        const denied = await h.rawApiCall(tokens[role], 'chats.fork', { id: c1.id, name: `BadFork-${role}` })
        assert.equal(denied.ok, false, `${role} must be denied chats.fork`)
      }
      const list = await h.cli('chats', 'list')
      const arr = Array.isArray(list) ? list : list.characters
      assert.equal(arr.length, 1)
    },
  },

  // =========================================================================
  // A4 Boundaries (6 tests)
  // =========================================================================
  {
    id: 'T2-A4-01',
    area: 'A4',
    title: 'Partial failure in concurrent chats.send (Promise.allSettled isolation)',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'Ok1', providerId: 'gemini' })
      const c2 = await h.apiCall(null, 'chats.create', { name: 'Fail2', providerId: 'chatgpt' })
      const c3 = await h.apiCall(null, 'chats.create', { name: 'Ok3', providerId: 'deepseek' })

      h.mockExt.setProviderFailure('chatgpt', 'Simulated ChatGPT timeout')
      const res = await h.apiCall(null, 'chats.send', {
        characterIds: [c1.id, c2.id, c3.id],
        prompt: 'Partial failure test',
      })
      assert.ok(res.runId)
      const [g1, g2, g3] = await Promise.all([
        h.apiCall(null, 'chats.get', { id: c1.id }),
        h.apiCall(null, 'chats.get', { id: c2.id }),
        h.apiCall(null, 'chats.get', { id: c3.id }),
      ])
      assert.equal(g1.rounds.at(-1).status, 'done')
      assert.equal(g2.rounds.at(-1).status, 'error')
      assert.equal(g3.rounds.at(-1).status, 'done')

      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')
      await page.locator(`[data-character-id="${c2.id}"] .chats-character-open`).click()
      await page.getByRole('button', { name: 'Restore draft' }).click()
      await expect(page.locator('#prompt-input')).toHaveValue('Partial failure test')
    },
  },
  {
    id: 'T2-A4-02',
    area: 'A4',
    title: 'Empty prompt without attachments, empty characterIds & duplicate characterIds',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'DupCheck', providerId: 'gemini' })
      const emptyPrompt = await h.rawApiCall(null, 'chats.send', { characterIds: [c1.id], prompt: '   ' })
      assert.equal(emptyPrompt.ok, false)
      const emptyIds = await h.rawApiCall(null, 'chats.send', { characterIds: [], prompt: 'hi' })
      assert.equal(emptyIds.ok, false)

      const dup = await h.rawApiCall(null, 'chats.send', { characterIds: [c1.id, c1.id], prompt: 'Dedupe test' })
      if (dup.ok) {
        const g1 = await h.apiCall(null, 'chats.get', { id: c1.id })
        assert.equal(g1.rounds.length, 1, 'Duplicate characterIds must never send twice')
      }
    },
  },
  {
    id: 'T2-A4-03',
    area: 'A4',
    title: 'Special characters, HTML/XSS escaping, CJK, emoji & large prompt',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const payload = '测试中文 🚀 <img src=x onerror="window.__xss=1"> `SELECT * FROM users;`'
      h.mockExt.setReplyFactory(async () => `Echo: ${payload}.`)
      const c1 = await h.apiCall(null, 'chats.create', { name: 'XssGuard', providerId: 'gemini' })
      await h.apiCall(null, 'chats.send', { characterIds: [c1.id], prompt: payload })

      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')
      await expect(page.locator('.chats-view').getByText('测试中文').first()).toBeVisible({ timeout: 4_000 })
      const xssTriggered = await page.evaluate(() => Boolean(window.__xss))
      assert.equal(xssTriggered, false, 'Rendered Markdown must sanitize/escape raw HTML')
    },
  },
  {
    id: 'T2-A4-04',
    area: 'A4',
    title: 'Unknown slash command passthrough & IME composition Enter guard',
    surfaces: ['web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      await h.apiCall(null, 'chats.create', { name: 'ImeChar', providerId: 'gemini' })
      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')

      const input = page.locator('.chats-composer textarea, #prompt-input').first()
      await input.waitFor({ state: 'visible', timeout: 4_000 })

      // Simulate IME composition Enter: must NOT submit
      await input.focus()
      await input.fill('composing text')
      await input.evaluate((el) => {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true }))
      })
      assert.equal(h.mockExt.getRecordedRpcs((r) => r.op === 'injectAndSubmit').length, 0)

      // Unknown slash command passes through literally
      await input.fill('/unknowncmd literal test')
      await input.press('Enter')
      await expect.poll(
        () => h.mockExt.getRecordedRpcs((r) => r.op === 'injectAndSubmit' && String(r.params?.params?.prompt || '').includes('/unknowncmd literal test')).length,
        { timeout: 5_000 },
      ).toBeGreaterThan(0)
    },
  },
  {
    id: 'T2-A4-05',
    area: 'A4',
    title: 'Broadcast to individual conversations leaves group membership unchanged',
    surfaces: ['web', 'cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'NoGrp1', providerId: 'gemini' })
      const c2 = await h.apiCall(null, 'chats.create', { name: 'NoGrp2', providerId: 'chatgpt' })
      await h.apiCall(null, 'chats.send', { characterIds: [c1.id, c2.id], prompt: 'Independent broadcast' })

      const groups = await h.apiCall(null, 'chats.list', {})
      assert.equal((groups.groups ?? groups).length, 0)
      for (const character of [c1, c2]) {
        const saved = await h.apiCall(null, 'chats.get', { id: character.id })
        assert.equal(saved.groupId, undefined)
        assert.equal(saved.rounds.length, 1)
      }

      // Neither character sees the other's reply
      const submits = h.mockExt.getRecordedRpcs((r) => r.op === 'injectAndSubmit')
      for (const s of submits) {
        assert.equal(s.params.params.prompt, 'Independent broadcast')
      }
    },
  },
  {
    id: 'T2-A4-06',
    area: 'A4',
    title: 'chats.stop idempotency when idle or given unknown runId',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const desc = await h.apiCall(null, 'api.describe', { command: 'chats.stop' })
      assert.equal(desc.name, 'chats.stop')

      const idleRes = await h.rawApiCall(null, 'chats.stop', {})
      assert.equal(idleRes.ok, true, `Idle chats.stop must return ok: true, got: ${idleRes.error}`)
      assert.equal(idleRes.data?.stopped ?? idleRes.data?.stoppedRunIds?.length ?? 0, 0)

      const bogusRes = await h.rawApiCall(null, 'chats.stop', { runId: 'bogus-run-id' })
      assert.equal(bogusRes.ok, true, `Unknown runId chats.stop must return ok: true idempotently, got: ${bogusRes.error}`)
      assert.equal(bogusRes.data?.stopped ?? bogusRes.data?.stoppedRunIds?.length ?? 0, 0)
      await h.cli('status')
    },
  },

  // =========================================================================
  // A5 Boundaries (6 tests)
  // =========================================================================
  {
    id: 'T2-A5-01',
    area: 'A5',
    title: 'Switching to nonexistent model fails cleanly without mutating character',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'BadModelChar', providerId: 'chatgpt' })
      await h.apiCall(null, 'chats.model-set', { characterId: c1.id, model: 'gpt-5' })
      const bad = await h.rawApiCall(null, 'chats.model-set', { characterId: c1.id, model: 'nonexistent-model-xyz' })
      assert.equal(bad.ok, false)
      const got = await h.apiCall(null, 'chats.get', { id: c1.id })
      assert.equal(got.model, 'gpt-5')
    },
  },
  {
    id: 'T2-A5-02',
    area: 'A5',
    title: 'Toggling unsupported tool on a provider fails explicitly',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'ClaudeTool', providerId: 'claude' })
      const bad = await h.rawApiCall(null, 'chats.tool-toggle', { characterId: c1.id, tool: 'canvas' })
      assert.equal(bad.ok, false)
      const got = await h.apiCall(null, 'chats.get', { id: c1.id })
      assert.deepEqual(got.tools, [])
    },
  },
  {
    id: 'T2-A5-03',
    area: 'A5',
    title: 'chats.chrome-open rejects untrusted origin URL and missing target',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const desc = await h.apiCall(null, 'api.describe', { command: 'chats.chrome-open' })
      assert.equal(desc.name, 'chats.chrome-open')

      const evil = await h.rawApiCall(null, 'chats.chrome-open', { providerId: 'gemini', url: 'https://evil.example.com/phish' })
      assert.equal(evil.ok, false, 'Untrusted origin URL must be rejected')
      assert.doesNotMatch(String(evil.error), /(Unknown command|TypeError|ReferenceError)/i)

      const empty = await h.rawApiCall(null, 'chats.chrome-open', { providerId: 'gemini' })
      assert.equal(empty.ok, false, 'Missing url and title must be rejected')
      assert.doesNotMatch(String(empty.error), /(Unknown command|TypeError|ReferenceError)/i)
    },
  },
  {
    id: 'T2-A5-04',
    area: 'A5',
    title: 'chats.attachment-upload rejects invalid base64, missing path & sanitizes traversal',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const desc = await h.apiCall(null, 'api.describe', { command: 'chats.attachment-upload' })
      assert.equal(desc.name, 'chats.attachment-upload')

      const badB64 = await h.rawApiCall(null, 'chats.attachment-upload', { name: 'bad.png', dataBase64: '!!!not-base64!!!' })
      assert.equal(badB64.ok, false, 'Invalid base64 must be rejected')
      assert.doesNotMatch(String(badB64.error), /(Unknown command|TypeError|ReferenceError)/i)

      const missingPath = await h.rawApiCall(null, 'chats.attachment-upload', { path: '/nonexistent/e2e-missing-file.txt' })
      assert.equal(missingPath.ok, false, 'Missing path must be rejected')
      assert.doesNotMatch(String(missingPath.error), /(Unknown command|TypeError|ReferenceError)/i)

      const traversal = await h.rawApiCall(null, 'chats.attachment-upload', {
        name: '../../etc/passwd.txt',
        dataBase64: Buffer.from('safe').toString('base64'),
      })
      if (traversal.ok) {
        assert.equal(traversal.data.name, 'passwd.txt', 'Path traversal must be sanitized to basename')
        assert.equal(traversal.data.name.includes('..'), false, 'Path traversal characters must be stripped')
        assert.equal(traversal.data.name.includes('/'), false)
        if (traversal.data.path) {
          assert.ok(traversal.data.path.startsWith(h.home), `Staged file must remain strictly inside APP_HOME (${h.home}), got ${traversal.data.path}`)
        }
      } else {
        assert.doesNotMatch(String(traversal.error), /(Unknown command|TypeError|ReferenceError)/i)
      }
    },
  },
  {
    id: 'T2-A5-05',
    area: 'A5',
    title: 'chats.send rejects unknown attachment ID before dispatching to Chrome',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const c1 = await h.apiCall(null, 'chats.create', { name: 'AttGuard', providerId: 'gemini' })
      const beforeCount = h.mockExt.getRecordedRpcs((r) => r.op === 'injectAndSubmit').length
      const bad = await h.rawApiCall(null, 'chats.send', {
        characterIds: [c1.id],
        prompt: 'Bad attachment',
        attachments: ['missing-attachment-id'],
      })
      assert.equal(bad.ok, false)
      const afterCount = h.mockExt.getRecordedRpcs((r) => r.op === 'injectAndSubmit').length
      assert.equal(afterCount, beforeCount, 'Must not dispatch to Chrome when attachment ID is invalid')
    },
  },
  {
    id: 'T2-A5-06',
    area: 'A5',
    title: 'chats.chrome-sessions handles empty sidebar history & unauthenticated provider',
    surfaces: ['cli', 'web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      h.mockExt.seedChromeConversations('kimi', [])
      h.mockExt.setProviderAuth('qwen', 'unauthenticated')

      const kimi = await h.apiCall(null, 'chats.chrome-sessions', { providerId: 'kimi', refresh: true })
      const kimiList = Array.isArray(kimi) ? kimi : (kimi.conversations ?? kimi.sessions)
      assert.deepEqual(kimiList, [])

      const qwen = await h.rawApiCall(null, 'chats.chrome-sessions', { providerId: 'qwen', refresh: true })
      const qwenList = Array.isArray(qwen.data) ? qwen.data : (qwen.data?.conversations ?? qwen.data?.sessions)
      assert.ok(qwen.ok === false || (Array.isArray(qwenList) && qwenList.length === 0))

      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')
      await page.locator('[data-chats-sidebar-tab="web"], #tab-web').first().click()
      await expect(page.locator('#panel-web, [data-chats-chrome-list]').first()).toBeVisible({ timeout: 4_000 })
    },
  },

  // =========================================================================
  // A6 Boundaries (6 tests)
  // =========================================================================
  {
    id: 'T2-A6-01',
    area: 'A6',
    title: 'Bots category tabs & search never leak Dot or Grok',
    surfaces: ['web'],
    fn: async (h) => {
      await h.start({ withExt: true, withBots: true, web: true })
      await h.core.create('CoderAlpha', 'employee')
      await h.cli('bot', 'sync')
      await h.cli('bot', 'connect', '--provider', 'dots', '--native-id', 'dot-profile-one')
      await h.cli('bot', 'connect', '--provider', 'grok', '--native-id', 'grok-one')

      const { page } = await h.launchWeb()
      await h.openNavView(page, 'messages')
      await assertNoDotGrokInBots(page)
      const search = page.locator('.message-sidebar').getByRole('textbox', { name: /Search conversations/i }).first()
      await search.fill('Grok')
      await assertNoDotGrokInBots(page)
      await search.fill('Dot')
      await assertNoDotGrokInBots(page)
    },
  },
  {
    id: 'T2-A6-02',
    area: 'A6',
    title: 'bot.native-delete safety checks (wrong confirmNativeId / stale version)',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, withBots: true })
      const prof = await h.cli('bot', 'profile', '--provider', 'grok', '--native-id', 'grok-one')
      const wrongConfirm = await h.raw(
        null,
        'bot',
        'native-delete',
        '--provider',
        'grok',
        '--native-id',
        'grok-one',
        '--expected-version',
        String(prof.version),
        '--confirm-native-id',
        'wrong-id',
      )
      assert.equal(wrongConfirm.ok, false)

      const staleVer = await h.raw(
        null,
        'bot',
        'native-delete',
        '--provider',
        'grok',
        '--native-id',
        'grok-one',
        '--expected-version',
        'bad-version',
        '--confirm-native-id',
        'grok-one',
      )
      assert.equal(staleVer.ok, false)
    },
  },
  {
    id: 'T2-A6-03',
    area: 'A6',
    title: 'bot.control rejects unsupported actions per provider',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, withBots: true })
      const pGrok = await h.cli('bot', 'profile', '--provider', 'grok', '--native-id', 'grok-one')
      const badGrok = await h.raw(null, 'bot', 'control', '--provider', 'grok', '--native-id', 'grok-one', '--expected-version', String(pGrok.version), '--action', 'pause')
      assert.equal(badGrok.ok, false)

      const pDot = await h.cli('bot', 'profile', '--provider', 'dots', '--native-id', 'dot-profile-one')
      const badDot = await h.raw(null, 'bot', 'control', '--provider', 'dots', '--native-id', 'dot-profile-one', '--expected-version', String(pDot.version), '--action', 'duplicate')
      assert.equal(badDot.ok, false)
    },
  },
  {
    id: 'T2-A6-04',
    area: 'A6',
    title: 'bot.update rejects stale revision and oversized name',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, withBots: true })
      const dot = await h.cli('bot', 'connect', '--provider', 'dots', '--native-id', 'dot-profile-one')
      const stale = await h.rawApiCall(null, 'bot.update', { id: dot.id, name: 'New', expectedRevision: 999 })
      assert.equal(stale.ok, false)
      const longName = await h.rawApiCall(null, 'bot.update', { id: dot.id, name: 'x'.repeat(200), expectedRevision: 1 })
      assert.equal(longName.ok, false)
    },
  },
  {
    id: 'T2-A6-05',
    area: 'A6',
    title: 'Unauthorized Employee denied bot.list / direct.send / bot.native-create',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, withBots: true })
      const emp = await h.core.create('NoBotEmp', 'employee')
      const tok = await h.core.token(emp.id)
      await h.cli('bot', 'sync')
      const dot = await h.cli('bot', 'connect', '--provider', 'dots', '--native-id', 'dot-profile-one')

      const list = await h.cliAs(tok, 'bot', 'list')
      assert.deepEqual(list, [])
      const sendDenied = await h.rawApiCall(tok, 'direct.send', { employee: dot.id, text: 'Unauthorized' })
      assert.equal(sendDenied.ok, false)
      const createDenied = await h.rawApiCall(tok, 'bot.native-create', { provider: 'grok', name: 'Denied' })
      assert.equal(createDenied.ok, false)
    },
  },
  {
    id: 'T2-A6-06',
    area: 'A6',
    title: 'MockBotsServer offline handling in Chats -> Dot & Grok',
    surfaces: ['web', 'cli'],
    fn: async (h) => {
      await h.start({ withExt: true, withBots: true, web: true })
      await h.cli('bot', 'catalog')
      h.mockBots.setOffline(true)
      const cached = await h.cli('bot', 'catalog')
      assert.ok(cached.providers.every(p => !p.available && p.error))
      assert.equal(cached.items.length, 0)

      const { page } = await h.launchWeb()
      await h.openNavView(page, 'chats')
      await h.switchChatsSubpage(page, 'dot-grok')
      await expect(page.locator('.native-bot-manager, .chats-dot-grok-subpage').first()).toBeVisible({ timeout: 4_000 })
      assert.deepEqual(h.pageErrors, [])
    },
  },

  // =========================================================================
  // A7 Boundaries (6 tests)
  // =========================================================================
  {
    id: 'T2-A7-01',
    area: 'A7',
    title: 'Operator-only Exception 1: Secretary rejected from question.answer',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const { employee, tokens } = await h.createRoles()
      const q = await h.apiCall(tokens.employee, 'question.ask', {
        conversation: `employee:${employee.id}`,
        question: 'Confirm release?',
        options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
        timeoutSeconds: null,
        clientRequestId: `q-t2-a7-01-${Date.now()}`,
      })
      const denied = await h.rawApiCall(tokens.secretary, 'question.answer', {
        id: q.id,
        optionId: 'yes',
        expectedRevision: q.revision ?? 1,
      })
      assert.equal(denied.ok, false)
      assert.match(denied.error, /Only the real user may answer/i)
      await h.apiCall(null, 'question.answer', {
        id: q.id,
        optionId: 'yes',
        expectedRevision: q.revision ?? 1,
      })
    },
  },
  {
    id: 'T2-A7-02',
    area: 'A7',
    title: 'Operator-only Exception 2: Secretary rejected from storage.approve',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const { employee, tokens } = await h.createRoles()
      const cleanReq = await h.apiCall(tokens.employee, 'storage.request-clean', {
        domain: 'employees',
        targetPath: employee.cwd,
        mode: 'cache',
        reason: 'T2-A7-02 approval boundary check',
      })
      const requestId = cleanReq.request?.id ?? cleanReq.id
      assert.ok(requestId, 'Expected requestId from storage.request-clean')

      const denied = await h.rawApiCall(tokens.secretary, 'storage.approve', { requestId, decision: 'approve' })
      assert.equal(denied.ok, false)
      assert.match(denied.error, /Only the real user may approve/i)

      const opRes = await h.apiCall(null, 'storage.approve', { requestId, decision: 'deny' })
      assert.equal(opRes.request?.status ?? opRes.status, 'denied')
    },
  },
  {
    id: 'T2-A7-03',
    area: 'A7',
    title: 'Operator-only Exception 3: Secretary rejected from auth.agent-token',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const { employee, secretary, tokens } = await h.createRoles()
      const d1 = await h.raw(tokens.secretary, 'auth', 'agent-token', employee.id)
      assert.equal(d1.ok, false)
      assert.match(d1.error, /Only the user may issue another Agent identity/i)
      const d2 = await h.raw(tokens.secretary, 'auth', 'agent-token', secretary.id)
      assert.equal(d2.ok, false)
    },
  },
  {
    id: 'T2-A7-04',
    area: 'A7',
    title: 'Secretary appointment, demotion & deletion boundary (userManaged)',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const { employee, secretary, tokens } = await h.createRoles()
      const ts = tokens.secretary

      const cSec = await h.raw(ts, 'card', 'create', '--title', 'IllegalSec', '--management-role', 'secretary', '--engine', 'codex')
      assert.equal(cSec.ok, false)
      const promoteSec = await h.raw(ts, 'card', 'management-role', employee.id, 'secretary')
      assert.equal(promoteSec.ok, false)
      const demoteSec = await h.raw(ts, 'card', 'management-role', secretary.id, 'governor')
      assert.equal(demoteSec.ok, false)
      const delSec = await h.raw(ts, 'card', 'remove', secretary.id)
      assert.equal(delSec.ok, false)
    },
  },
  {
    id: 'T2-A7-05',
    area: 'A7',
    title: 'Non-Secretary roles rejected from chats.* & USER_ONLY_APIS',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const { tokens } = await h.createRoles()
      const c1 = await h.apiCall(null, 'chats.create', { name: 'AuthGuard', providerId: 'gemini' })
      for (const role of ['employee', 'manager', 'governor']) {
        const tok = tokens[role]
        assert.equal((await h.rawApiCall(tok, 'chats.create', { name: 'No', providerId: 'gemini' })).ok, false, `${role} chats.create`)
        assert.equal((await h.rawApiCall(tok, 'chats.send', { characterIds: [c1.id], prompt: 'No' })).ok, false, `${role} chats.send`)
        assert.equal((await h.rawApiCall(tok, 'library.overview', {})).ok, false, `${role} library.overview`)
      }
    },
  },
  {
    id: 'T2-A7-06',
    area: 'A7',
    title: 'Revoked Secretary credential & RETIRED_APIS rejection',
    surfaces: ['cli'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const { secretary, tokens } = await h.createRoles()
      const ts = tokens.secretary
      const listed = await h.cli('api', 'list')
      assert.equal(listed.some((c) => ['config.engine', 'management.global', 'channel.message-send'].includes(c.name)), false)
      const retired = await h.rawApiCall(ts, 'config.engine', { id: secretary.id, engine: 'claude' })
      assert.equal(retired.ok, false)

      await h.cli('auth', 'revoke', secretary.id)
      const afterRevoke = await h.raw(ts, 'auth', 'whoami')
      assert.equal(afterRevoke.ok, false)
      assert.match(afterRevoke.error, /revoked/i)
    },
  },

  // =========================================================================
  // A8 Boundaries (6 tests)
  // =========================================================================
  {
    id: 'T2-A8-01',
    area: 'A8',
    title: 'Unauthenticated Web HTTP/RPC access rejected with 401',
    surfaces: ['web'],
    fn: async (h) => {
      await h.start({ withExt: false, web: true })
      const origin = `http://127.0.0.1:${h.webPort}`
      const res = await fetch(`${origin}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ cmd: 'status', args: {} }),
      })
      assert.equal(res.status, 401)
      const followRes = await fetch(`${origin}/api/follow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ cmd: 'session.follow', args: {} }),
      })
      assert.equal(followRes.status, 401)
    },
  },
  {
    id: 'T2-A8-02',
    area: 'A8',
    title: 'Invalid Web login token rejected cleanly without session cookie',
    surfaces: ['web'],
    fn: async (h) => {
      await h.start({ withExt: false, web: true })
      const { page } = await h.launchWeb({ login: false })
      await page.locator('.web-login input').fill('wrong-invalid-token')
      await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
      await expect(page.locator('.web-login [role="alert"], .web-login .error').first()).toBeVisible({ timeout: 4_000 })
      assert.equal(await page.locator('.company-navigation').count(), 0)
    },
  },
  {
    id: 'T2-A8-03',
    area: 'A8',
    title: 'Web browser-local fake path rejected cleanly in chats.attachment-upload',
    surfaces: ['web', 'cli'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      const res = await h.rawApiCall(null, 'chats.attachment-upload', { path: '/nonexistent/browser-fake/secret.txt' })
      assert.equal(res.ok, false)
    },
  },
  {
    id: 'T2-A8-04',
    area: 'A8',
    title: 'Narrow viewport (1024x680) zero horizontal overflow & reachable composer',
    surfaces: ['web'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true, web: true })
      await h.apiCall(null, 'chats.create', { name: 'Narrow1', providerId: 'gemini' })
      await h.apiCall(null, 'chats.create', { name: 'Narrow2', providerId: 'chatgpt' })
      const { page } = await h.launchWeb({ width: 1024, height: 680 })
      await h.openNavView(page, 'chats')
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
      assert.equal(overflow, false)
      await expect(page.locator('.chats-composer textarea, #prompt-input').first()).toBeVisible({ timeout: 4_000 })
    },
  },
  {
    id: 'T2-A8-05',
    area: 'A8',
    title: 'Hidden Electron reload keeps BrowserWindow invisible & restores Chats',
    surfaces: ['electron'],
    fn: async (h) => {
      await h.start({ withExt: true, strictExt: true })
      const { app, page, assertHidden } = await h.launchElectron()
      await h.openNavView(page, 'chats')
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('.company-navigation').waitFor({ state: 'visible', timeout: 8_000 })
      await assertHiddenElectron(app, 'Electron must stay hidden after reload')
      await assertHidden()
    },
  },
  {
    id: 'T2-A8-06',
    area: 'A8',
    title: 'ui.* CLI inspection works in hidden Electron & rejects non-Secretary employees',
    surfaces: ['cli', 'electron'],
    fn: async (h) => {
      await h.start({ withExt: false })
      const emp = await h.core.create('UiBlockedEmp', 'employee')
      const empTok = await h.core.token(emp.id)
      const { app, assertHidden } = await h.launchElectron()

      const view = await h.cli('ui', 'view')
      assert.ok(view)
      const dom = await h.cli('ui', 'dom', '--selector', '.app-view-button')
      assert.ok(dom)
      const denied = await h.raw(empTok, 'ui', 'view')
      assert.equal(denied.ok, false)
      await assertHiddenElectron(app, 'ui.* must not make hidden Electron visible')
      await assertHidden()
    },
  },
]

export async function run(options = {}) {
  return runTierSuite('tier2', tests, options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runStandaloneTier('tier2', tests, 'tier2-edge-errors.mjs')
}
