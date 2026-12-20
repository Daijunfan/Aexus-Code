// Seat 08 Round 3 regression suite:
// 1. Module LOC (<= 600 LOC across store.ts + store-*.ts) & zero runtime circular dependencies
// 2. Barrel export parity (all 18 runtime exports present with exact types)
// 3. Tick stat memo (<= 1 statSync per file across microtask bursts), synchronous FS mutation invalidation, & .previous crash recovery
// 4. UI preferences isolation (ui-preferences.json vs sessions.json revision) & transactStore CAS conflict retry + session helpers
// 100% isolated temporary AEXUS_BOT_HOME, zero visible windows, zero billed model calls.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r3-08-')))
const unitHome = path.join(temp, 'unit-home')
const unitWork = path.join(temp, 'unit-work')
fs.mkdirSync(unitHome, { recursive: true })
fs.mkdirSync(unitWork, { recursive: true })
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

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

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

try {
  // ===========================================================================
  // 1. Module LOC (<= 600 LOC) & Architecture Zero-Cycle Gate
  // ===========================================================================
  {
    const mainDir = path.join(root, 'src', 'main')
    const storeFiles = fs
      .readdirSync(mainDir)
      .filter((name) => name === 'store.ts' || /^store-[^/]+\.ts$/.test(name))
      .sort()

    assert.ok(
      storeFiles.length >= 6,
      `Expected store.ts plus decomposed store-*.ts submodules, found: ${storeFiles.join(', ')}`,
    )
    for (const name of [
      'store.ts',
      'store-cache.ts',
      'store-io.ts',
      'store-transactions.ts',
      'store-sessions.ts',
      'store-preferences.ts',
    ]) {
      assert.ok(storeFiles.includes(name), `Expected ${name} in src/main/`)
    }

    const lineSummary = []
    for (const name of storeFiles) {
      const fullPath = path.join(mainDir, name)
      const content = fs.readFileSync(fullPath, 'utf8')
      const lines = content.split(/\r?\n/).length
      assert.ok(lines <= 600, `${name} exceeds 600 LOC limit (${lines} LOC)`)
      lineSummary.push(`${name}:${lines}`)
    }
    const barrelLines = fs.readFileSync(path.join(mainDir, 'store.ts'), 'utf8').split(/\r?\n/).length
    assert.ok(barrelLines <= 100, `store.ts barrel must be <= 100 LOC (${barrelLines} LOC)`)

    const archOut = execFileSync(process.execPath, [path.join(root, 'test', 'architecture-boundaries-test.mjs')], {
      cwd: root,
      encoding: 'utf8',
    })
    const archJson = JSON.parse(archOut)
    assert.deepEqual(archJson?.after?.cycles, [], 'architecture-boundaries-test must report cycles: []')

    pass(`Test 1: Module LOC <= 600 (${lineSummary.join(', ')}) and architecture cycles: []`)
  }

  // ===========================================================================
  // 2. Barrel Export Parity
  // ===========================================================================
  const require = createRequire(import.meta.url)
  const bundle = path.join(temp, 'seat-r3-08-store.cjs')
  await build({
    stdin: {
      resolveDir: root,
      loader: 'ts',
      contents: `export * as storeMod from './src/main/store'`,
    },
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const { storeMod } = require(bundle)

  {
    assert.equal(typeof storeMod.STORE_NO_WRITE, 'symbol', 'STORE_NO_WRITE must be a symbol')
    const expectedFunctions = [
      'invalidateStoreTickCache',
      'readStoreReadOnly',
      'readStore',
      'onStoreChange',
      'enqueueStoreWrite',
      'writeStore',
      'transactStore',
      'updateStore',
      'migrateEmployeePermissionDefaults',
      'storePath',
      'uiPreferencesPath',
      'patchSession',
      'removeSession',
      'employeeFields',
      'updateEmployee',
      'getPreferences',
      'setPreferences',
    ]
    for (const fnName of expectedFunctions) {
      assert.equal(typeof storeMod[fnName], 'function', `Expected function export ${fnName} on src/main/store.ts`)
    }
    assert.equal(storeMod.storePath(), path.join(unitHome, 'sessions.json'))
    assert.equal(storeMod.uiPreferencesPath(), path.join(unitHome, 'ui-preferences.json'))

    pass('Test 2: All 18 runtime barrel exports verified on src/main/store.ts')
  }

  // ===========================================================================
  // 3. Tick Stat Memo + Same-Tick FS Write Invalidation + .previous Fallback
  // ===========================================================================
  {
    const empWork = path.join(unitWork, 'emp_s08')
    fs.mkdirSync(empWork, { recursive: true })

    storeMod.patchSession('emp_s08', {
      title: 'Store Split Engineer',
      engine: 'codex',
      kind: 'worker',
      workspaceMode: 'local',
      cwd: empWork,
      managementRole: 'employee',
      createdAt: 1000,
      initialization: { status: 'ready', updatedAt: 1000 },
    })

    // Ensure ui-preferences.json also exists so both files are stat'd once per tick
    storeMod.setPreferences({ pageZoom: 1.1 })

    // Enter a clean microtask before counting per-file statSync calls
    await Promise.resolve()
    storeMod.invalidateStoreTickCache()

    const origStatSync = fs.statSync
    const perFileStats = new Map()
    fs.statSync = function (targetPath, ...rest) {
      const key = String(targetPath)
      perFileStats.set(key, (perFileStats.get(key) ?? 0) + 1)
      return origStatSync.call(this, targetPath, ...rest)
    }

    let firstRef
    try {
      for (let i = 0; i < 250; i++) {
        const snap = storeMod.readStoreReadOnly()
        if (i === 0) firstRef = snap
        else assert.equal(snap, firstRef, 'Repeated readStoreReadOnly() in one tick must return identical frozen reference')
      }
      for (const [file, count] of perFileStats.entries()) {
        assert.ok(count <= 1, `Expected <= 1 statSync for ${file} in a single tick, got ${count}`)
      }

      // Synchronous external fs.writeFileSync in the SAME microtask must clear tickStatCache immediately!
      const rawDisk = JSON.parse(fs.readFileSync(storeMod.storePath(), 'utf8'))
      rawDisk.revision = (rawDisk.revision ?? 0) + 1
      rawDisk.sessions[0].title = 'Externally Mutated Same Tick'
      fs.writeFileSync(storeMod.storePath(), JSON.stringify(rawDisk) + '\n', 'utf8')

      const afterSyncFsWrite = storeMod.readStoreReadOnly()
      assert.notEqual(afterSyncFsWrite, firstRef)
      assert.equal(afterSyncFsWrite.sessions[0].title, 'Externally Mutated Same Tick')
    } finally {
      fs.statSync = origStatSync
    }

    // Corrupt sessions.json while valid sessions.json.previous exists and verify recovery
    const sessionsFile = storeMod.storePath()
    const prevFile = sessionsFile + '.previous'
    assert.equal(fs.existsSync(prevFile), true, 'sessions.json.previous must exist after structural write')
    const validPrevRaw = JSON.parse(fs.readFileSync(prevFile, 'utf8'))

    fs.writeFileSync(sessionsFile, '{corrupt', 'utf8')
    const recovered = storeMod.readStoreReadOnly()
    assert.equal(recovered.sessions.length, 1)
    assert.equal(recovered.sessions[0].id, 'emp_s08')
    assert.equal(recovered.sessions[0].title, validPrevRaw.sessions[0].title)

    // Subsequent write heals sessions.json without overwriting .previous with corrupt bytes
    storeMod.updateEmployee('emp_s08', { title: 'Healed Store Engineer', color: '#4f46e5' })
    const healed = storeMod.readStoreReadOnly()
    assert.equal(healed.sessions[0].title, 'Healed Store Engineer')
    assert.equal(healed.sessions[0].color, '#4f46e5')
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(prevFile, 'utf8')))

    pass('Test 3: Tick stat memo (<= 1 statSync/file), same-microtask fs.writeFileSync invalidation, and .previous recovery')
  }

  // ===========================================================================
  // 4. UI Preferences Isolation & transactStore CAS Conflict Retry
  // ===========================================================================
  {
    const revBeforeUi = storeMod.readStoreReadOnly().revision
    const events = []
    const unsubscribe = storeMod.onStoreChange((snap, changes) => {
      events.push({ snap, changes })
    })

    try {
      const updatedPrefs = storeMod.setPreferences({ theme: 'midnight' })
      assert.equal(updatedPrefs.theme, 'midnight')
    } finally {
      unsubscribe()
    }

    const revAfterUi = storeMod.readStoreReadOnly().revision
    assert.equal(revAfterUi, revBeforeUi, 'UI-only setPreferences must not bump sessions.json revision')
    const uiDisk = JSON.parse(fs.readFileSync(storeMod.uiPreferencesPath(), 'utf8'))
    assert.equal(uiDisk.preferences.theme, 'midnight')
    assert.equal(events.length, 1, 'UI-only setPreferences must emit 1 store change notification')
    assert.deepEqual(events[0].changes.fields, ['preferences'])
    assert.equal(events[0].changes.authority, false)

    // Verify STORE_NO_WRITE no-op transaction leaves revision untouched
    const noOpTx = storeMod.transactStore(() => storeMod.STORE_NO_WRITE)
    assert.equal(noOpTx.changed, false)
    assert.equal(noOpTx.result, undefined)
    assert.equal(storeMod.readStoreReadOnly().revision, revAfterUi)

    // Simulate concurrent external revision bump during first transactStore reducer attempt -> automatic CAS retry
    let attempts = 0
    const casTx = storeMod.transactStore((draft) => {
      attempts++
      if (attempts === 1) {
        // Bump sessions.json revision behind transactStore's back before writeStore commits
        const concurrentDisk = JSON.parse(fs.readFileSync(storeMod.storePath(), 'utf8'))
        concurrentDisk.revision = (concurrentDisk.revision ?? 0) + 1
        concurrentDisk.sessions[0].role = 'Concurrent External Update'
        fs.writeFileSync(storeMod.storePath(), JSON.stringify(concurrentDisk) + '\n', 'utf8')
      }
      const emp = draft.sessions.find((s) => s.id === 'emp_s08')
      emp.accessory = emp.accessory
      emp.title = 'CAS Retried Engineer'
      return 'cas-committed'
    })

    assert.equal(attempts, 2, 'transactStore must retry automatically after STORE_REVISION_CONFLICT')
    assert.equal(casTx.changed, true)
    assert.equal(casTx.result, 'cas-committed')
    const finalSnap = storeMod.readStoreReadOnly()
    assert.equal(finalSnap.sessions[0].title, 'CAS Retried Engineer')
    assert.equal(finalSnap.sessions[0].role, 'Concurrent External Update', 'Retry must replay against latest concurrent state')

    // Verify enqueueStoreWrite serializes async tasks and migrateEmployeePermissionDefaults / removeSession work cleanly
    const order = []
    await Promise.all([
      storeMod.enqueueStoreWrite(async () => {
        await new Promise((r) => setTimeout(r, 15))
        order.push('first')
      }),
      storeMod.enqueueStoreWrite(() => {
        order.push('second')
      }),
    ])
    assert.deepEqual(order, ['first', 'second'])

    storeMod.migrateEmployeePermissionDefaults()
    assert.equal(storeMod.readStoreReadOnly().fullAccessDefaultApplied, true)

    storeMod.removeSession('emp_s08')
    assert.equal(storeMod.readStoreReadOnly().sessions.length, 0)

    pass('Test 4: UI preferences isolation, STORE_NO_WRITE, transactStore CAS retry, enqueueStoreWrite, and session lifecycle')
  }

  console.log('\nALL SEAT-08 ROUND-3 REGRESSION CHECKS PASSED (' + checks.length + ' suites)')
} finally {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(temp, { recursive: true, force: true })
}
