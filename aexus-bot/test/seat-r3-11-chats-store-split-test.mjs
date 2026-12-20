import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fsSync.realpathSync(
  fsSync.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r3-11-test-')),
)

const isolatedHome = path.join(tmpRoot, 'home')
fsSync.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'

try {
  fsSync.symlinkSync(path.join(root, 'node_modules'), path.join(tmpRoot, 'node_modules'), 'dir')

  // =========================================================================
  // 1. Module LOC Gate (<= 600 LOC) & Architecture Cycle Gate (cycles: [])
  // =========================================================================
  {
    const chatsDir = path.join(root, 'src/main/chats')
    const storeFiles = (await fs.readdir(chatsDir))
      .filter((name) => name === 'store.ts' || (name.startsWith('store-') && name.endsWith('.ts')))
      .sort()

    assert.deepEqual(
      storeFiles,
      ['store-helpers.ts', 'store-persistence.ts', 'store-rounds.ts', 'store.ts'],
      'Expected exact decomposed store module set under src/main/chats/',
    )

    for (const file of storeFiles) {
      const content = await fs.readFile(path.join(chatsDir, file), 'utf8')
      const loc = content.split('\n').length
      assert.ok(loc <= 600, `Expected src/main/chats/${file} <= 600 LOC, got ${loc} LOC`)
    }

    const archRaw = execFileSync(
      process.execPath,
      [path.join(root, 'test/architecture-boundaries-test.mjs')],
      {
        cwd: root,
        env: { ...process.env, AEXUS_BOT_HOME: isolatedHome },
        encoding: 'utf8',
      },
    )
    const archJson = JSON.parse(archRaw.trim())
    assert.deepEqual(archJson.after?.cycles, [], 'Expected 0 circular dependencies in architecture graph')
    console.log('PASS 1/5: All src/main/chats/store*.ts modules <= 600 LOC and cycles: []')
  }

  // =========================================================================
  // 2. Public Export & 22-Method Prototype Parity
  // =========================================================================
  const entryFile = path.join(tmpRoot, 'seat-r3-11-entry.ts')
  const bundleFile = path.join(tmpRoot, 'seat-r3-11-bundle.cjs')
  await fs.writeFile(
    entryFile,
    `
export * as StoreFacade from ${JSON.stringify(path.join(root, 'src/main/chats/store.ts'))}
export { writeJsonFileAsync } from ${JSON.stringify(path.join(root, 'src/main/chats/store-helpers.ts'))}
`,
    'utf8',
  )

  await esbuild({
    entryPoints: [entryFile],
    outfile: bundleFile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const { StoreFacade, writeJsonFileAsync } = require(bundleFile)
  const { ChatCharacterStore, chatRequestKey } = StoreFacade

  {
    assert.equal(typeof chatRequestKey, 'function', 'chatRequestKey must remain exported')
    assert.equal(typeof ChatCharacterStore, 'function', 'ChatCharacterStore must remain exported')

    const userKeyA = chatRequestKey({ principal: { kind: 'user' }, clientRequestId: 'req-1' })
    const userKeyB = chatRequestKey({ principal: { kind: 'user' }, clientRequestId: 'req-1' })
    const agentKey = chatRequestKey({
      principal: { kind: 'agent', employeeId: 'emp_1' },
      clientRequestId: 'req-1',
    })
    assert.equal(userKeyA, userKeyB)
    assert.notEqual(userKeyA, agentKey)

    const expectedMethods = [
      'list',
      'listGroups',
      'getGroup',
      'saveGroup',
      'deleteGroup',
      'get',
      'getAccess',
      'getOptional',
      'create',
      'update',
      'setAccess',
      'delete',
      'newChat',
      'fork',
      'appendRound',
      'updateRound',
      'replaceImportedRounds',
      'getHistory',
      'recoverInterruptedRounds',
      'flushSync',
      'flush',
      'close',
    ]
    assert.equal(expectedMethods.length, 22)
    for (const method of expectedMethods) {
      assert.equal(
        typeof ChatCharacterStore.prototype[method],
        'function',
        `ChatCharacterStore.prototype.${method} must be a function`,
      )
    }
    console.log('PASS 2/5: chatRequestKey and ChatCharacterStore (22 public methods) preserved')
  }

  // =========================================================================
  // 3. Isolated Storage (dirA vs dirB vs non-existent dirC) & Orphan Crash Scan
  // =========================================================================
  {
    const dirC = path.join(tmpRoot, 'non-existent-dir-c')
    const storeC = new ChatCharacterStore(dirC)
    assert.equal(storeC.rootDir, dirC)
    assert.equal(fsSync.existsSync(dirC), false, 'Constructor must not eagerly create missing rootDir')
    storeC.flushSync()
    assert.equal(fsSync.existsSync(dirC), false, 'flushSync() on clean store must not create missing rootDir')
    assert.equal(storeC.recoverInterruptedRounds(), 0)
    storeC.close()

    const dirA = path.join(tmpRoot, 'store-dir-a')
    const dirB = path.join(tmpRoot, 'store-dir-b')
    const storeA = new ChatCharacterStore(dirA)
    const storeB = new ChatCharacterStore(dirB)

    const charA = await storeA.create({
      name: 'Alpha Character',
      providerId: 'chatgpt',
      sessionUrl: 'https://chatgpt.com/c/alpha-conv-001',
    })
    assert.equal(charA.remoteConversationId, 'alpha-conv-001')

    const charB = await storeB.create({
      name: 'Beta Character',
      providerId: 'gemini',
      sessionUrl: 'https://gemini.google.com/app/beta-conv-002',
    })
    assert.equal(charB.remoteConversationId, 'beta-conv-002')

    const groupA = await storeA.saveGroup({
      name: 'Alpha Group',
      memberIds: [charA.id],
    })

    assert.equal(storeA.list().length, 1)
    assert.equal(storeA.list()[0].id, charA.id)
    assert.equal(storeA.listGroups().length, 1)
    assert.equal(storeA.listGroups()[0].id, groupA.id)
    assert.equal(storeA.getOptional(charB.id), null)

    assert.equal(storeB.list().length, 1)
    assert.equal(storeB.list()[0].id, charB.id)
    assert.equal(storeB.listGroups().length, 0)
    assert.equal(storeB.getOptional(charA.id), null)

    await storeA.flush()
    await storeB.flush()
    storeA.close()
    storeB.close()

    // Simulate a crash between writing a character file and updating index.json
    const orphanId = 'cc_orphan-crash-test-01'
    const nowIso = new Date().toISOString()
    await fs.writeFile(
      path.join(dirA, `${orphanId}.json`),
      JSON.stringify({
        id: orphanId,
        name: 'Recovered Orphan',
        avatar: charA.avatar,
        providerId: 'claude',
        sessionUrl: null,
        tools: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        rounds: [],
      }) + '\n',
      'utf8',
    )

    const reopenedA = new ChatCharacterStore(dirA)
    assert.ok(
      reopenedA.list().some((item) => item.id === orphanId),
      'Constructor scan must recover orphaned character JSON missing from index.json',
    )
    await reopenedA.flush()
    reopenedA.close()
    console.log('PASS 3/5: Complete directory isolation (dirA/dirB/dirC) and orphan crash-recovery scan verified')
  }

  // =========================================================================
  // 4. Full Round, Access, Fork, NewChat, Import, History, Group & Delete Lifecycle
  // =========================================================================
  {
    const dirLifecycle = path.join(tmpRoot, 'store-lifecycle')
    const store = new ChatCharacterStore(dirLifecycle)

    const base = await store.create({
      name: 'Research Assistant',
      providerId: 'chatgpt',
      tools: ['web_search', 'web_search'],
      connectors: ['github'],
      sessionUrl: 'https://chatgpt.com/c/initial-thread-99',
    })
    assert.deepEqual(base.tools, ['web_search'])
    assert.equal(base.remoteConversationId, 'initial-thread-99')

    // Access grants & REVISION_CONFLICT
    assert.equal(store.getAccess('invalid_id'), null)
    assert.equal(store.getAccess(base.id), undefined)
    const access1 = await store.setAccess(base.id, [{ employeeId: 'emp_1', level: 'write' }], 0)
    assert.equal(access1.revision, 1)
    assert.deepEqual(store.getAccess(base.id), access1)
    await assert.rejects(
      () => store.setAccess(base.id, [], 0),
      (err) => err.code === 'REVISION_CONFLICT' && err.status === 409,
    )

    // Append & update rounds
    const reqOrigin = { principal: { kind: 'agent', employeeId: 'emp_1' }, clientRequestId: 'turn-1' }
    await store.appendRound(base.id, {
      id: 'r1',
      prompt: 'Explain Raft',
      attachments: [],
      assistantText: 'Raft is a consensus...',
      status: 'streaming',
      error: 'temp',
      request: reqOrigin,
      createdAt: '2026-12-18T10:00:00.000Z',
    })
    await store.updateRound(
      base.id,
      'r1',
      { status: 'done', assistantText: 'Raft is a consensus algorithm.', error: undefined },
      'https://chatgpt.com/c/raft-thread-100',
    )
    await store.appendRound(base.id, {
      id: 'r2',
      prompt: 'Compare with Paxos',
      attachments: [],
      assistantText: 'Paxos differs in leader election',
      status: 'interrupted',
      createdAt: '2026-12-18T10:01:00.000Z',
    })
    await store.appendRound(base.id, {
      id: 'r3',
      prompt: 'Summary table',
      attachments: [],
      assistantText: '| Protocol | Leader |',
      status: 'done',
      createdAt: '2026-12-18T10:02:00.000Z',
    })

    const afterRounds = store.get(base.id)
    assert.equal(afterRounds.sessionUrl, 'https://chatgpt.com/c/raft-thread-100')
    assert.equal('error' in afterRounds.rounds[0], false, 'undefined patch field must delete key')

    // getHistory pagination
    const page1 = store.getHistory(base.id, 2)
    assert.deepEqual(
      page1.rounds.map((r) => r.id),
      ['r2', 'r3'],
    )
    assert.equal(page1.nextBeforeRoundId, 'r2')
    const page2 = store.getHistory(base.id, 2, page1.nextBeforeRoundId)
    assert.deepEqual(
      page2.rounds.map((r) => r.id),
      ['r1'],
    )
    assert.equal(page2.nextBeforeRoundId, null)
    assert.throws(
      () => store.getHistory(base.id, 2, 'r_missing'),
      (err) => err.code === 'ROUND_NOT_FOUND' && err.status === 404,
    )

    // fork at r2 (strips request, resets sessionUrl to null)
    await assert.rejects(
      () => store.fork({ id: base.id, roundId: 'nonexistent' }),
      (err) => err.code === 'ROUND_NOT_FOUND' && err.status === 404,
    )
    const forked = await store.fork({ id: base.id, roundId: 'r2', name: 'Raft Branch' })
    assert.equal(forked.name, 'Raft Branch')
    assert.equal(forked.sessionUrl, null)
    assert.equal(forked.forkedFromId, base.id)
    assert.equal(forked.forkedAtRoundId, 'r2')
    assert.equal(forked.rounds.length, 2)
    assert.equal('request' in forked.rounds[0], false, 'fork must strip round.request metadata')

    // replaceImportedRounds merges partial/interrupted r2, keeps local r1, appends r4, revokes access & retires request keys
    const merged = await store.replaceImportedRounds(
      base.id,
      [
        {
          id: 'remote_r2',
          prompt: 'Compare with Paxos',
          attachments: [],
          assistantText: 'Paxos differs in leader election and log replication.',
          status: 'done',
          createdAt: '2026-12-18T10:01:00.000Z',
          updatedAt: '2026-12-18T10:03:00.000Z',
        },
        {
          id: 'remote_r4',
          prompt: 'Add Multi-Paxos',
          attachments: [],
          assistantText: 'Multi-Paxos amortizes phase 1.',
          status: 'done',
          createdAt: '2026-12-18T10:04:00.000Z',
        },
      ],
      'https://chatgpt.com/c/imported-thread-200',
      'gpt-5',
    )
    assert.equal(merged.rounds.length, 4)
    assert.equal(merged.rounds[1].id, 'r2', 'Existing round ID must be preserved on partial merge')
    assert.equal(merged.rounds[1].status, 'done')
    assert.equal(merged.rounds[1].assistantText, 'Paxos differs in leader election and log replication.')
    assert.equal(merged.remoteConversationId, 'imported-thread-200')
    assert.deepEqual(merged.access, { grants: [], revision: 2 })
    assert.ok(merged.retiredRequestKeys?.includes(chatRequestKey(reqOrigin)))

    // Repeating identical replaceImportedRounds short-circuits without bumping access revision or updatedAt
    const mergedNoOp = await store.replaceImportedRounds(
      base.id,
      [
        {
          id: 'remote_r2_dup',
          prompt: 'Compare with Paxos',
          attachments: [],
          assistantText: 'Paxos differs in leader election and log replication.',
          status: 'done',
          createdAt: '2026-12-18T10:01:00.000Z',
        },
      ],
      'https://chatgpt.com/c/imported-thread-200',
    )
    assert.equal(mergedNoOp.access?.revision, 2, 'Unchanged import must short-circuit without revoking access again')
    assert.equal(mergedNoOp.updatedAt, merged.updatedAt, 'Unchanged import must preserve updatedAt')

    // newChat(id, false) clears history & sessionUrl
    const resetChar = await store.newChat(base.id, false)
    assert.equal(resetChar.rounds.length, 0)
    assert.equal(resetChar.sessionUrl, null)
    assert.equal(resetChar.remoteConversationId, undefined)
    assert.equal(resetChar.access?.revision, 3)

    // Group creation & cascade delete
    const grp = await store.saveGroup({
      name: 'Consensus Panel',
      memberIds: [base.id, forked.id],
    })
    assert.equal(grp.conversations.length, 2)
    const childSessionIds = grp.conversations.map((c) => c.id)
    const delGrp = await store.deleteGroup(grp.id)
    assert.deepEqual(delGrp, { ok: true, id: grp.id })
    assert.equal(store.listGroups().length, 0)
    for (const childId of childSessionIds) {
      assert.equal(store.getOptional(childId), null)
    }

    // Character delete raced against in-flight character writes + flushSync cleans up .json and .json.previous
    await store.flush()
    const forkedFile = path.join(dirLifecycle, `${forked.id}.json`)
    assert.equal(fsSync.existsSync(forkedFile), true)
    void store.updateRound(forked.id, 'r1', { assistantText: 'Stale in-flight write before delete' })
    void store.appendRound(forked.id, {
      id: 'r_stale',
      prompt: 'Should never resurrect deleted file',
      attachments: [],
      assistantText: 'Stale',
      status: 'done',
      createdAt: '2026-12-18T10:05:00.000Z',
    })
    await store.delete(forked.id)
    await store.flush()
    store.flushSync()
    assert.equal(fsSync.existsSync(forkedFile), false)
    assert.equal(fsSync.existsSync(`${forkedFile}.previous`), false)
    assert.equal(
      store.list().some((c) => c.id === forked.id),
      false,
      'Deleted character must remain absent from index after concurrent writes drain',
    )
    const diskIndex = JSON.parse(await fs.readFile(path.join(dirLifecycle, 'index.json'), 'utf8'))
    assert.equal(
      diskIndex.characters.some((c) => c.id === forked.id),
      false,
      'Deleted character must remain absent from on-disk index.json',
    )
    assert.throws(
      () => store.get(forked.id),
      (err) => err.code === 'NOT_FOUND' && err.status === 404,
    )

    await store.flush()
    store.close()
    console.log('PASS 4/5: Full round, access, fork, newChat, import, history, group & delete lifecycle verified')
  }

  // =========================================================================
  // 5. Symlink Refusal Guard in writeJsonFileAsync
  // =========================================================================
  {
    const symlinkDir = path.join(tmpRoot, 'symlink-guard')
    await fs.mkdir(symlinkDir, { recursive: true })
    const victimFile = path.join(tmpRoot, 'outside-victim.json')
    await fs.writeFile(victimFile, '{"untouched":true}\n', 'utf8')
    const symlinkPath = path.join(symlinkDir, 'cc_symlinked-target.json')
    await fs.symlink(victimFile, symlinkPath)

    await assert.rejects(
      () => writeJsonFileAsync(symlinkPath, { hacked: true }),
      /Refusing a state-file symlink/,
    )
    const victimAfter = await fs.readFile(victimFile, 'utf8')
    assert.equal(victimAfter, '{"untouched":true}\n', 'Symlink target must remain completely untouched')
    console.log('PASS 5/5: writeJsonFileAsync refuses symlinked target files without touching target')
  }

  console.log('\nALL SEAT-R3-11 CHATS STORE SPLIT TESTS PASSED!')
} finally {
  fsSync.rmSync(tmpRoot, { recursive: true, force: true })
}
