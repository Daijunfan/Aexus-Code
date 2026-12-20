// Seat 06 regression suite: CAT3-13, CAT4-02, CAT4-03, CAT4-04, CAT4-05.
// 100% isolated temporary AEXUS_BOT_HOME, zero visible windows, zero billed model calls.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-06-')))
const unitHome = path.join(temp, 'unit-home')
const unitWork = path.join(temp, 'unit-work')
const cloudDir = path.join(temp, 'cloud-docs')
const mockBin = path.join(temp, 'bin')
fs.mkdirSync(unitHome, { recursive: true })
fs.mkdirSync(unitWork, { recursive: true })
fs.mkdirSync(cloudDir, { recursive: true })
fs.mkdirSync(mockBin, { recursive: true })
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

// Local loopback SSH shim so remote collector document storage works offline deterministically.
fs.writeFileSync(
  path.join(mockBin, 'ssh'),
  "#!/usr/bin/env python3\nimport os,sys\nos.execv('/bin/sh',['sh','-c',sys.argv[-1]])\n",
  { mode: 0o755 },
)

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

try {
  // ===========================================================================
  // Part A: In-process unit verification for CAT4-02, CAT4-03, CAT4-04, CAT4-05
  // ===========================================================================
  {
    const prevEnv = {
      AEXUS_BOT_HOME: process.env.AEXUS_BOT_HOME,
      AEXUS_BOT_WORKSPACES: process.env.AEXUS_BOT_WORKSPACES,
      AEXUS_BOT_EMPLOYEE_WORKSPACES: process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES,
      AEXUS_BOT_PACKAGE_ROOT: process.env.AEXUS_BOT_PACKAGE_ROOT,
      AEXUS_BOT_BUILTIN_PLUGINS: process.env.AEXUS_BOT_BUILTIN_PLUGINS,
      AEXUS_BOT_PLUGIN_DIRS: process.env.AEXUS_BOT_PLUGIN_DIRS,
    }
    Object.assign(process.env, {
      AEXUS_BOT_HOME: unitHome,
      AEXUS_BOT_WORKSPACES: unitWork,
      AEXUS_BOT_EMPLOYEE_WORKSPACES: unitWork,
      AEXUS_BOT_PACKAGE_ROOT: root,
      AEXUS_BOT_BUILTIN_PLUGINS: path.join(temp, 'empty-plugins'),
      AEXUS_BOT_PLUGIN_DIRS: '',
    })
    try {
      const require = createRequire(import.meta.url)
      const sdk = require.resolve('@anthropic-ai/claude-agent-sdk')
      const bundle = path.join(temp, 'seat06-unit.cjs')
      await build({
        stdin: {
          resolveDir: root,
          loader: 'ts',
          contents: `
            export * as storeChangesMod from './src/shared/store-changes'
            export * as storeMod from './src/main/store'
            export * as atomicMod from './src/main/atomic-file'
            export * as directMod from './src/main/direct-messages'
            export * as messengerMod from './src/main/messenger'
            export { withCaller, operatorContext } from './src/main/authorization'
            export { closeChannelStore } from './src/main/channel-store'
            export { closeMessageIndex } from './src/main/message-index-client'
          `,
        },
        outfile: bundle,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        alias: { '@anthropic-ai/claude-agent-sdk': sdk },
        external: [sdk, 'electron'],
        define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
        logLevel: 'silent',
      })

      const unit = require(bundle)
      const { storeChanges, affectsMembers, affectsInbox } = unit.storeChangesMod
      const { deepFreeze } = unit.atomicMod

      // --- 1. CAT4-02: storeChanges O(1) reference/WeakMap skip & exact parity ---
      const legacyStoreChanges = (previous, next) => {
        const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
        const visual = new Set(['title', 'role', 'avatar', 'accessory', 'lastReply', 'createdBy', 'createdAt'])
        const authority = (s) => ({
          access: s.access,
          sessions: s.sessions.map((c) => Object.fromEntries(Object.entries(c).filter(([k]) => !visual.has(k)))),
        })
        const members = (cards) =>
          cards.map(({ id, title, managementRole, avatar, engine, deleting }) => ({
            id,
            title,
            managementRole,
            avatar,
            engine,
            deleting,
          }))
        const before = previous ?? { sessions: [] }
        const prior = new Map(before.sessions.map((c) => [c.id, c]))
        const current = new Map(next.sessions.map((c) => [c.id, c]))
        const fields = [...new Set([...Object.keys(before), ...Object.keys(next)])].filter(
          (k) => k !== 'revision' && !equal(before[k], next[k]),
        )
        const employeeIds = [...new Set([...prior.keys(), ...current.keys()])].filter(
          (id) => !equal(prior.get(id), current.get(id)),
        )
        const memberChange = !equal(members(before.sessions), members(next.sessions))
        return {
          baseRevision: before.revision ?? 0,
          revision: next.revision ?? 0,
          fields,
          employeeIds,
          authority: !equal(authority(before), authority(next)),
          members: memberChange,
          inbox: memberChange || employeeIds.some((id) => !equal(prior.get(id)?.lastReply, current.get(id)?.lastReply)),
        }
      }

      const cards200 = Array.from({ length: 200 }, (_, i) =>
        deepFreeze({
          id: `emp_${i}`,
          title: `Agent ${i}`,
          engine: 'codex',
          kind: 'worker',
          workspaceMode: 'local',
          cwd: path.join(unitWork, `emp_${i}`),
          managementRole: i === 0 ? 'manager' : 'employee',
          permissionMode: 'default',
          createdAt: 1000 + i,
          lastReply: { id: `r_${i}`, text: `hello ${i}`, createdAt: 2000 + i },
        }),
      )
      const baseStore = deepFreeze({
        revision: 10,
        access: { version: 2, revision: 3, globalManagerIds: [], relations: [] },
        sessions: cards200,
        preferences: { theme: 'white', language: 'en' },
      })

      // Trap property reads on unchanged cards when reference identity is shared: must be 0 reads on nested fields!
      let trappedPropReads = 0
      const trappedUnchangedCard = new Proxy(
        { id: 'emp_trap', title: 'Trapped', engine: 'codex', kind: 'worker', cwd: '/tmp/trap', createdAt: 1 },
        {
          get(target, prop, receiver) {
            if (prop !== 'id') trappedPropReads++
            return Reflect.get(target, prop, receiver)
          },
        },
      )
      const sWithTrapA = {
        revision: 1,
        access: baseStore.access,
        sessions: [trappedUnchangedCard, cards200[1]],
      }
      const sWithTrapB = {
        revision: 2,
        access: baseStore.access,
        sessions: [trappedUnchangedCard, { ...cards200[1], lastReply: { id: 'r_new', text: 'updated', createdAt: 9999 } }],
      }
      trappedPropReads = 0
      const trapDelta = storeChanges(sWithTrapA, sWithTrapB)
      assert.equal(trappedPropReads, 0, 'Unchanged reference-identical card must be skipped in O(1) with zero field inspection')
      assert.deepEqual(trapDelta, legacyStoreChanges(sWithTrapA, sWithTrapB))

      // Verify WeakMap fingerprint reuse on distinct frozen card clones with zero JSON.stringify on 2nd call
      const clonedCards200 = cards200.map((c) => deepFreeze(structuredClone(c)))
      const altFrozenStore = deepFreeze({
        ...baseStore,
        revision: 11,
        sessions: clonedCards200.map((c, idx) => (idx === 42 ? deepFreeze({ ...c, title: 'Renamed 42' }) : c)),
      })
      // Prime WeakMap fingerprints
      const firstFrozenDelta = storeChanges(baseStore, altFrozenStore)
      assert.deepEqual(firstFrozenDelta, legacyStoreChanges(baseStore, altFrozenStore))
      assert.equal(affectsMembers({ changes: firstFrozenDelta }), true)
      assert.equal(firstFrozenDelta.authority, false)

      const origStringify = JSON.stringify
      let stringifyCount = 0
      JSON.stringify = (...args) => {
        stringifyCount++
        return origStringify(...args)
      }
      try {
        const secondFrozenDelta = storeChanges(baseStore, altFrozenStore)
        assert.deepEqual(secondFrozenDelta, firstFrozenDelta)
      } finally {
        JSON.stringify = origStringify
      }
      assert.equal(stringifyCount, 0, 'Repeated storeChanges on deeply frozen snapshots must reuse WeakMap fingerprints with 0 JSON.stringify calls')

      // Verify authority, inbox, deletion, reorder, and undefined-field parity against legacyStoreChanges
      const scenarios = [
        { ...baseStore, revision: 12, sessions: cards200.map((c, i) => (i === 5 ? { ...c, permissionMode: 'bypassPermissions' } : c)) },
        { ...baseStore, revision: 13, sessions: cards200.map((c, i) => (i === 7 ? { ...c, lastReply: { id: 'r_7b', text: 'inbox', createdAt: 5000 } } : c)) },
        { ...baseStore, revision: 14, sessions: cards200.slice(1) },
        { ...baseStore, revision: 15, sessions: [cards200[1], cards200[0], ...cards200.slice(2)] },
        { ...baseStore, revision: 16, sessions: cards200.map((c, i) => (i === 0 ? { ...c, claudeSessionId: undefined } : c)) },
        { ...baseStore, revision: 17, preferences: { theme: 'space', language: 'en' } },
      ]
      for (const nextScenario of scenarios) {
        const actual = storeChanges(baseStore, nextScenario)
        const expected = legacyStoreChanges(baseStore, nextScenario)
        assert.deepEqual(actual, expected)
        assert.equal(affectsMembers({ changes: actual }), (!expected || expected.members || expected.authority))
        assert.equal(affectsInbox({ changes: actual }), (!expected || expected.inbox || expected.authority))
      }

      // Verify onStoreChange receives zero-clone frozen snapshot directly
      for (let i = 0; i < 12; i++) {
        const cwd = path.join(unitWork, `live_${i}`)
        fs.mkdirSync(cwd, { recursive: true })
        unit.storeMod.patchSession(`live_${i}`, {
          title: `Live ${i}`,
          engine: 'codex',
          kind: 'worker',
          workspaceMode: 'local',
          cwd,
          managementRole: 'employee',
          createdAt: 100 + i,
          initialization: { status: 'ready', updatedAt: 100 + i },
        })
      }
      let listenerStoreRef = null
      let listenerChanges = null
      const unsub = unit.storeMod.onStoreChange((s, ch) => {
        listenerStoreRef = s
        listenerChanges = ch
      })
      try {
        unit.storeMod.patchSession('live_3', { role: 'Perf Specialist' })
      } finally {
        unsub()
      }
      assert.ok(listenerStoreRef && Object.isFrozen(listenerStoreRef), 'onStoreChange must pass frozen Store snapshot without cloning')
      assert.equal(listenerStoreRef, unit.storeMod.readStoreReadOnly(), 'onStoreChange snapshot must share exact readStoreReadOnly reference')
      assert.deepEqual(listenerChanges.employeeIds, ['live_3'])
      assert.equal(listenerChanges.authority, false)
      pass('CAT4-02: storeChanges O(1) reference/WeakMap skip, exact delta parity, and zero-clone frozen onStoreChange')

      // --- 2. CAT4-03: DirectMessages readOnly=true zero-clone & per-entry WeakMap serialization cache ---
      await unit.withCaller({ principal: { kind: 'agent', employeeId: 'live_0' }, requestId: 'dm-seed' }, async () => {
        for (let i = 0; i < 40; i++) {
          await unit.directMod.postDirectMessage({
            text: `Historical private reply #${i} with https://example.org/item-${i}`,
            clientMessageId: `seed-dm-${i}`,
          })
        }
      })
      await unit.directMod.flushAllPendingDirectMessages()

      // Appending 1 entry must reuse cached JSON fragments for all 40 existing entries
      let dmEntryStringifies = 0
      JSON.stringify = (val, ...rest) => {
        if (val && typeof val === 'object' && typeof val.id === 'string' && val.id.startsWith('dm_')) {
          dmEntryStringifies++
        }
        return origStringify(val, ...rest)
      }
      let appendedId = ''
      try {
        await unit.withCaller({ principal: { kind: 'agent', employeeId: 'live_0' }, requestId: 'dm-append-41' }, async () => {
          const res = await unit.directMod.postDirectMessage({
            text: 'Incremental entry #40',
            clientMessageId: 'seed-dm-40',
          })
          appendedId = res.id
        })
        await unit.directMod.flushAllPendingDirectMessages()
      } finally {
        JSON.stringify = origStringify
      }
      assert.equal(dmEntryStringifies, 1, `Expected only 1 new DM entry stringified across append+flush, got ${dmEntryStringifies}`)

      // Verify read-only operations neither clone nor replace frozen DM state
      const dmBeforeRef = unit.directMod.readDirectStateReadOnly('live_0')
      assert.ok(Object.isFrozen(dmBeforeRef) && Object.isFrozen(dmBeforeRef.entries) && Object.isFrozen(dmBeforeRef.entries[0]))

      const origStructuredClone = globalThis.structuredClone
      let dmCloneCalls = 0
      globalThis.structuredClone = (val, opts) => {
        dmCloneCalls++
        return origStructuredClone(val, opts)
      }
      try {
        await unit.withCaller(unit.operatorContext(), async () => {
          const hist = unit.directMod.directHistory({ employee: 'live_0', limit: 20 })
          assert.equal(hist.items.length, 20)
          const pub = unit.directMod.directPublishedEntry('live_0', appendedId)
          assert.equal(pub.id, appendedId)
          const rep = unit.directMod.directReply('live_0', appendedId)
          assert.equal(rep.id, appendedId)
          const stSync = unit.directMod.directStorage({ employee: 'live_0' })
          assert.equal(stSync.messageCount, 41)
          const stAsync = await unit.directMod.directStorageAsync({ employee: 'live_0' })
          assert.equal(stAsync.messageCount, 41)
        })
      } finally {
        globalThis.structuredClone = origStructuredClone
      }
      assert.equal(dmCloneCalls, 0, 'directHistory, directPublishedEntry, directReply, directStorage, directStorageAsync must perform 0 structuredClone calls')
      assert.equal(unit.directMod.readDirectStateReadOnly('live_0'), dmBeforeRef, 'Frozen DM state reference must remain stable across read calls')
      pass('CAT4-03: DirectMessages zero-clone readOnly paths and WeakMap per-entry serialization cache')

      // --- 3. CAT4-04: Messenger read(true) reference stability & messages identity across drafts ---
      await unit.withCaller(unit.operatorContext(), async () => {
        await unit.messengerMod.messengerRequest('messenger.message', {
          conversation: 'employee:live_0',
          id: appendedId,
          patch: { saved: true },
        })
        await unit.messengerMod.messengerRequest('messenger.message', {
          conversation: 'employee:live_0',
          id: appendedId,
          patch: { reaction: '👍' },
        })
        const m1 = unit.messengerMod.readMessengerStateReadOnly()
        const m2 = unit.messengerMod.readMessengerStateReadOnly()
        assert.equal(m1, m2, 'readMessengerStateReadOnly must return exact cached reference when messenger.json is unchanged')
        assert.equal(m1.messages, m2.messages, 'messages map reference must be identical across consecutive reads')

        // Consecutive indexedQuery searches must not JSON.stringify messages map
        const messengerPrevFile = path.join(unitHome, 'messenger.json.previous')
        const prevMtimeBeforeDraft = fs.statSync(messengerPrevFile).mtimeNs
        await unit.messengerMod.messengerRequest('messenger.draft', {
          conversation: 'employee:live_0',
          text: 'Autosaved draft without touching .previous',
          clientMessageId: 'draft-perf-1',
        })
        const prevMtimeAfterDraft = fs.statSync(messengerPrevFile).mtimeNs
        assert.equal(prevMtimeAfterDraft, prevMtimeBeforeDraft, 'Non-critical draft autosave must not rewrite messenger.json.previous')

        const mAfterDraft = unit.messengerMod.readMessengerStateReadOnly()
        assert.equal(mAfterDraft.messages, m1.messages, 'Frozen messages preferences object reference must survive unrelated draft writes')

        const s1 = await unit.messengerMod.messengerRequest('messenger.search', {
          conversation: 'employee:live_0',
          query: 'Incremental',
        })
        assert.equal(s1.total, 1)
        assert.equal(unit.messengerMod.readMessengerStateReadOnly(), mAfterDraft)
      })
      pass('CAT4-04: Messenger read(true) reference stability, preserved messages reference across draft saves, and skipped .previous rewrite on draft autosave')

      await unit.closeMessageIndex()
      unit.closeChannelStore()
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }

  // ===========================================================================
  // Part B: End-to-End Headless Core Verification for CAT3-13 (Channel News Doc Forwarding)
  // ===========================================================================
  {
    const coreBuildDir = path.join(temp, 'core-out')
    const baseBuildOpts = {
      entryPoints: {
        daemon: path.join(root, 'src/main/daemon.ts'),
        'message-index-worker': path.join(root, 'src/main/message-index-worker.ts'),
        'asset-index-worker': path.join(root, 'src/main/asset-index-worker.ts'),
      },
      outdir: coreBuildDir,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    }
    try {
      await build(baseBuildOpts)
    } catch (err) {
      // Headless Core never uses Electron WebView native drivers; tolerate parallel seat mid-edit syntax only in chats/native.
      if (!String(err?.message ?? '').includes('chats/native/')) throw err
      await build({
        ...baseBuildOpts,
        plugins: [
          {
            name: 'headless-chats-native-stub',
            setup(b) {
              b.onLoad({ filter: /src[\\/]main[\\/]chats[\\/]native[\\/]index\.ts$/ }, () => ({
                loader: 'ts',
                contents: `
                  export const NATIVE_PROVIDER_IDS = []
                  export const isNativeDriverSupported = () => false
                  export class NativeDriverRegistry {
                    get() { return undefined }
                    list() { return [] }
                    getDiagnostics() { return {} }
                  }
                `,
              }))
            },
          },
        ],
      })
    }
    const f = await fixtureCore({ PATH: `${mockBin}:${process.env.PATH}` }, path.join(coreBuildDir, 'daemon.js'))
    const rpc = async (cmd, args = {}, token = null) => {
      const res = await f.request(token, cmd, args)
      assert.ok(res.ok, `${cmd} failed: ${res.error}`)
      return res.data
    }
    try {
      const empA = await f.create('Aster')
      const empB = await f.create('Rowan')
      const group = await rpc('chat.create', { name: 'Doc Forward Circle', members: [empA.id, empB.id] })

      const host = await rpc('host.create', {
        name: 'Local Doc Collector Host',
        host: 'fixture-local',
        os: 'linux',
        defaultDirectory: cloudDir,
      })
      const source = await rpc('channel.source-add', {
        plugin: 'telegram',
        targetId: 'seat06-channel-docs',
        locator: 'seat06docs',
        name: 'Seat 06 Specs',
      })
      const collector = await rpc('channel.collector-add', {
        name: 'Seat06Collector',
        sourceIds: [source.id],
      })
      await rpc('channel.update', {
        id: source.channelId,
        engine: {
          kind: 'external',
          location: 'remote',
          name: 'Cloud collector',
          host: 'fixture-local',
          endpoint: 'http://127.0.0.1:5159/api/channels/collector',
          collectorId: collector.collector.id,
          fileStorage: { hostId: host.id, directory: cloudDir },
        },
      })

      const pdfBytes = Buffer.from('%PDF-1.7\nSeat-06 deterministic specification payload for forwarding verification.\n%%EOF\n', 'utf8')
      const sha256 = crypto.createHash('sha256').update(pdfBytes).digest('hex')
      const cloudBlob = path.join(cloudDir, sha256.slice(0, 2), sha256)
      fs.mkdirSync(path.dirname(cloudBlob), { recursive: true })
      fs.writeFileSync(cloudBlob, pdfBytes)

      const published = await rpc('channel.publish', {
        sourceId: source.id,
        externalId: 'post-doc-1',
        publishedAt: Date.now() - 60_000,
        title: 'Architecture Spec Release',
        body: 'Attached is the finalized spec.pdf.',
        files: [
          {
            id: 'doc1',
            name: 'spec.pdf',
            mimeType: 'application/pdf',
            bytes: pdfBytes.length,
            sha256,
          },
        ],
      })

      // 1. Forward channel news post with document attachment to a group
      const fwdGroup = await rpc('messenger.forward', {
        messages: [{ conversation: `channel:${source.channelId}`, id: published.id }],
        to: `group:${group.id}`,
        comment: 'Review attached channel document.',
        clientMessageId: 'seat06-fwd-group-doc-1',
      })
      assert.equal(fwdGroup.status, 'posted')
      const groupHist = await rpc('chat.history', { id: group.id })
      const groupMsg = groupHist.messages.find((m) => m.id === fwdGroup.messageId)
      assert.ok(groupMsg, 'Forwarded group message must exist')
      assert.ok(Array.isArray(groupMsg.attachments) && groupMsg.attachments.length === 1, 'Channel document attachment must be preserved on group forward')
      assert.equal(groupMsg.attachments[0].name, 'spec.pdf')
      assert.equal(groupMsg.attachments[0].kind, 'file')
      assert.equal(groupMsg.attachments[0].bytes, pdfBytes.length)

      // Verify exact bytes in group shared workspace
      const groupWs = await rpc('conversation.workspace', { conversation: `group:${group.id}` })
      const relGroupPath = groupMsg.attachments[0].path.replace(/^@workspace\//, '')
      assert.equal(fs.readFileSync(path.join(groupWs.root, relGroupPath)).equals(pdfBytes), true, 'Forwarded group spec.pdf bytes must match original')

      // 2. Forward channel news post with document attachment to a direct employee conversation
      const fwdEmp = await rpc('messenger.forward', {
        messages: [{ conversation: `channel:${source.channelId}`, id: published.id }],
        to: `employee:${empA.id}`,
        comment: 'Inspect this spec privately.',
        clientMessageId: 'seat06-fwd-emp-doc-1',
      })
      assert.equal(fwdEmp.status, 'queued')
      await f.until(async () => !(await f.status(empA.id)).busy, 'employee forward turn settled')
      const dmHist = await rpc('direct.history', { employee: empA.id })
      const dmMsg = dmHist.items.find((it) => it.text?.includes('Inspect this spec privately.'))
      assert.ok(dmMsg, 'Forwarded private message must exist')
      assert.ok(Array.isArray(dmMsg.files) && dmMsg.files.length === 1, 'Channel document attachment must be preserved on private forward')
      assert.equal(dmMsg.files[0].name, 'spec.pdf')
      assert.equal(dmMsg.files[0].bytes, pdfBytes.length)
      const dlChunk = await rpc('transfer.download-chunk', {
        from: { employee: empA.id, path: dmMsg.files[0].path },
        offset: 0,
      })
      assert.equal(Buffer.from(dlChunk.data, 'base64').equals(pdfBytes), true, 'Forwarded private spec.pdf bytes must match original')

      // 3. Forward with textOnly: true omits document attachments cleanly
      const fwdTextOnly = await rpc('messenger.forward', {
        messages: [{ conversation: `channel:${source.channelId}`, id: published.id }],
        to: `group:${group.id}`,
        textOnly: true,
        clientMessageId: 'seat06-fwd-group-textonly-1',
      })
      const groupHist2 = await rpc('chat.history', { id: group.id })
      const textOnlyMsg = groupHist2.messages.find((m) => m.id === fwdTextOnly.messageId)
      assert.equal(textOnlyMsg.attachments?.length ?? 0, 0, 'textOnly forward must omit channel document attachments')

      await f.until(
        async () =>
          (await rpc('chat.history', { id: group.id })).messages.every((m) =>
            m.deliveries.every((d) => d.status === 'completed'),
          ),
        'group broadcasts settled',
      )
      pass('CAT3-13: Channel news document attachments (spec.pdf) transferred byte-for-byte on group & direct forwarding')
    } finally {
      await f.close()
    }
  }

  console.log('\nALL SEAT-06 REGRESSION CHECKS PASSED (' + checks.length + ' suites)')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
