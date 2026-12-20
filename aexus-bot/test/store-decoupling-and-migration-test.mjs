import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { buildSync } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = process.cwd()

const bundleDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-store-bundle-')))
const bundleEntry = (entryPoint, outName) => {
  const outfile = path.join(bundleDir, outName)
  buildSync({
    entryPoints: [path.join(root, entryPoint)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron', 'node-pty', '@napi-rs/*', '@open-spaced-repetition/*'],
  })
  return outfile
}

const migrationBundle = bundleEntry('src/main/home-migration.ts', 'home-migration.cjs')
const storeBundle = bundleEntry('src/main/store.ts', 'store.cjs')
const receiptsBundle = bundleEntry('src/main/reply-receipts.ts', 'reply-receipts.cjs')

try {
  // --- 1. Smooth migration from legacy data directory to ~/.aexus-bot (isolated fake HOME) ---
  {
    const fakeUserHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-migrate-')))
    const legacyDir = path.join(fakeUserHome, 'Agents' + 'Company')
    const targetDir = path.join(fakeUserHome, '.aexus-bot')
    try {
      fs.mkdirSync(path.join(legacyDir, 'engines'), { recursive: true })
      fs.mkdirSync(path.join(legacyDir, 'cloud-hosts', 'ssh', 'lab'), { recursive: true })
      fs.mkdirSync(path.join(legacyDir, 'cli', 'bin'), { recursive: true })
      fs.mkdirSync(path.join(legacyDir, 'agent-access', 'emp1', 'bin'), { recursive: true })

      fs.writeFileSync(
        path.join(legacyDir, 'sessions.json'),
        JSON.stringify({
          revision: 4,
          sessions: [
            {
              id: 'emp1',
              title: 'Analyst',
              engine: 'codex',
              kind: 'worker',
              cwd: path.join(fakeUserHome, 'Aexus-bot-workspaces', 'analyst'),
              createdAt: Date.now(),
            },
          ],
          preferences: {
            theme: 'space',
            sidebarWidth: 78,
            explorerWidth: 310,
            language: 'zh-CN',
            defaultPermissionMode: 'acceptEdits',
            defaultCodexModel: 'gpt-5',
          },
        }),
      )
      fs.writeFileSync(
        path.join(legacyDir, 'engines', 'settings.json'),
        JSON.stringify({
          claude: { binary: path.join(legacyDir, 'engines', 'claude', 'claude') },
        }),
      )
      fs.writeFileSync(
        path.join(legacyDir, 'cloud-hosts', 'hosts.json'),
        JSON.stringify({
          hosts: [
            {
              id: 'h1',
              identityFile: path.join(legacyDir, 'cloud-hosts', 'ssh', 'lab', 'id_ed25519'),
              defaultDirectory: 'C:\\Users\\demo\\project',
            },
          ],
        }),
      )
      fs.writeFileSync(
        path.join(legacyDir, 'cloud-hosts', 'ssh', 'lab', 'config'),
        `Host lab\n  IdentityFile ${path.join(legacyDir, 'cloud-hosts', 'ssh', 'lab', 'id_ed25519')}\n`,
      )
      fs.mkdirSync(path.join(legacyDir, 'direct'), { recursive: true })
      fs.writeFileSync(
        path.join(legacyDir, 'direct', 's_emp1.json'),
        JSON.stringify({
          version: 1,
          revision: 1,
          readSequence: 0,
          entries: [
            {
              id: 'dm_1',
              text: `Keep prose reference ${legacyDir}/notes intact`,
              sources: {
                '@direct/dm_1/file_1': {
                  root: path.join(legacyDir, 'direct', 'media', 's_emp1', 'dm_1'),
                  path: 'file_1.webp',
                  bytes: 123,
                  modifiedAt: 1,
                  binding: JSON.stringify([
                    '/home/lab/work',
                    {
                      host: 'vm-lab',
                      identityFile: path.join(legacyDir, 'cloud-hosts', 'ssh', 'lab', 'id_ed25519'),
                    },
                  ]),
                },
              },
            },
          ],
        }),
      )
      fs.writeFileSync(
        path.join(legacyDir, 'engineering.json'),
        JSON.stringify({
          version: 1,
          projects: [{ id: 'eng_1', promptDirectory: path.join(legacyDir, 'engineering', 'eng_1', 'prompts') }],
        }),
      )
      fs.writeFileSync(path.join(legacyDir, 'cli', 'bin', 'agents'), '#!/bin/sh\necho old\n')
      fs.writeFileSync(path.join(legacyDir, 'agent-access', 'emp1', 'bin', 'tool'), '#!/bin/sh\necho old\n')
      // Active lock with current live PID must refuse migration cleanly.
      fs.writeFileSync(
        path.join(legacyDir, 'runtime.lock'),
        JSON.stringify({ pid: process.pid, host: os.hostname(), nonce: 'live-test' }),
      )

      const runMigration = (script) => {
        const res = spawnSync(process.execPath, ['-e', script], {
          cwd: root,
          encoding: 'utf8',
          env: { ...process.env, HOME: fakeUserHome },
        })
        assert.equal(res.status, 0, `Migration subprocess failed: ${res.stderr || res.stdout}`)
        return JSON.parse(res.stdout.trim())
      }

      const blocked = runMigration(`
        const { ensureHomeMigrated } = require(${JSON.stringify(migrationBundle)});
        try {
          ensureHomeMigrated({ env: {}, userHome: ${JSON.stringify(fakeUserHome)} });
          console.log(JSON.stringify({ blocked: false }));
        } catch (e) {
          console.log(JSON.stringify({ blocked: true, message: e.message }));
        }
      `)
      assert.equal(blocked.blocked, true, 'Migration must refuse while a live legacy PID holds runtime.lock')
      assert.ok(fs.existsSync(legacyDir), 'Blocked migration must leave legacy directory untouched')
      assert.equal(fs.existsSync(targetDir), false)

      // Replace lock with dead PID so smooth migration succeeds.
      fs.writeFileSync(
        path.join(legacyDir, 'runtime.lock'),
        JSON.stringify({ pid: 999999, host: os.hostname(), nonce: 'stale-test' }),
      )

      const migrated = runMigration(`
        const { ensureHomeMigrated } = require(${JSON.stringify(migrationBundle)});
        const first = ensureHomeMigrated({ env: {}, userHome: ${JSON.stringify(fakeUserHome)} });
        const second = ensureHomeMigrated({ env: {}, userHome: ${JSON.stringify(fakeUserHome)} });
        console.log(JSON.stringify({ first, second }));
      `)
      assert.equal(migrated.first.migrated, true)
      assert.equal(migrated.first.reason, 'migrated')
      assert.equal(migrated.first.extractedUiPreferences, true)
      assert.equal(migrated.second.migrated, false)
      assert.equal(migrated.second.reason, 'target-exists')

      assert.equal(fs.existsSync(legacyDir), false, 'Legacy directory should be moved cleanly')
      assert.equal(fs.existsSync(targetDir), true, 'New ~/.aexus-bot directory should exist')
      assert.equal(fs.existsSync(path.join(targetDir, 'runtime.lock')), false, 'Stale runtime.lock should be removed')
      assert.equal(fs.existsSync(path.join(targetDir, 'cli', 'bin')), false, 'Stale cli/bin shims should be cleared')
      assert.equal(fs.existsSync(path.join(targetDir, 'agent-access', 'emp1', 'bin')), false)

      const enginesCfg = JSON.parse(fs.readFileSync(path.join(targetDir, 'engines', 'settings.json'), 'utf8'))
      assert.equal(enginesCfg.claude.binary, path.join(targetDir, 'engines', 'claude', 'claude'))

      const hostsCfg = JSON.parse(fs.readFileSync(path.join(targetDir, 'cloud-hosts', 'hosts.json'), 'utf8'))
      assert.equal(hostsCfg.hosts[0].identityFile, path.join(targetDir, 'cloud-hosts', 'ssh', 'lab', 'id_ed25519'))
      assert.equal(hostsCfg.hosts[0].defaultDirectory, 'C:\\Users\\demo\\project', 'Remote path must stay intact')

      const sshCfg = fs.readFileSync(path.join(targetDir, 'cloud-hosts', 'ssh', 'lab', 'config'), 'utf8')
      assert.ok(sshCfg.includes(path.join(targetDir, 'cloud-hosts', 'ssh', 'lab', 'id_ed25519')))

      const directDoc = JSON.parse(fs.readFileSync(path.join(targetDir, 'direct', 's_emp1.json'), 'utf8'))
      const rebasedSource = directDoc.entries[0].sources['@direct/dm_1/file_1']
      assert.equal(rebasedSource.root, path.join(targetDir, 'direct', 'media', 's_emp1', 'dm_1'))
      assert.equal(
        JSON.parse(rebasedSource.binding)[1].identityFile,
        path.join(targetDir, 'cloud-hosts', 'ssh', 'lab', 'id_ed25519'),
      )
      assert.ok(directDoc.entries[0].text.includes(legacyDir), 'Prose text inside chat message should remain untouched')

      const engDoc = JSON.parse(fs.readFileSync(path.join(targetDir, 'engineering.json'), 'utf8'))
      assert.equal(engDoc.projects[0].promptDirectory, path.join(targetDir, 'engineering', 'eng_1', 'prompts'))

      const uiPrefs = JSON.parse(fs.readFileSync(path.join(targetDir, 'ui-preferences.json'), 'utf8'))
      assert.equal(uiPrefs.preferences.theme, 'space')
      assert.equal(uiPrefs.preferences.sidebarWidth, 78)
      assert.equal(uiPrefs.preferences.explorerWidth, 310)
      assert.equal(uiPrefs.preferences.language, 'zh-CN')
      console.log('PASS 1: Smooth migration moves legacy dir to ~/.aexus-bot, rebases internal paths, extracts ui-preferences.json, and guards live PID')
    } finally {
      fs.rmSync(fakeUserHome, { recursive: true, force: true })
    }
  }

  // --- 2. Store CAS retry, deep-clone isolation, serial write queue & UI preferences separation ---
  {
    const tempHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-store-unit-')))
    const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-store-ws-')))
    try {
      const res = spawnSync(
        process.execPath,
        [
          '-e',
          `
          (async () => {
            const assert = require('node:assert/strict');
            const fs = require('node:fs');
            const path = require('node:path');
            const {
              readStore,
              writeStore,
              patchSession,
              transactStore,
              enqueueStoreWrite,
              setPreferences,
              storePath,
              uiPreferencesPath,
              onStoreChange,
            } = require(${JSON.stringify(storeBundle)});
            const { publishReply } = require(${JSON.stringify(receiptsBundle)});

            const ws = ${JSON.stringify(workDir)};
            const e1 = path.join(ws, 'emp-1');
            const e2 = path.join(ws, 'emp-2');
            fs.mkdirSync(e1, { recursive: true });
            fs.mkdirSync(e2, { recursive: true });

            patchSession('emp-1', { title: 'Emp 1', engine: 'codex', kind: 'worker', cwd: e1, createdAt: 1, initialization: { status: 'ready', updatedAt: 1 } });
            patchSession('emp-2', { title: 'Emp 2', engine: 'codex', kind: 'worker', cwd: e2, createdAt: 2, initialization: { status: 'ready', updatedAt: 2 } });

            // (a) UI-only setPreferences writes ONLY ui-preferences.json, never bumping sessions.json revision.
            const beforeRev = readStore().revision;
            const events = [];
            const off = onStoreChange((_s, changes) => events.push(changes));
            for (let w = 60; w <= 90; w += 2) {
              setPreferences({ sidebarWidth: w, explorerWidth: 180 + w, theme: w % 4 === 0 ? 'space' : 'white' });
            }
            off();
            const afterUiStore = readStore();
            assert.equal(afterUiStore.revision, beforeRev, 'UI layout/theme writes must NOT bump core sessions.json revision');
            assert.ok(fs.existsSync(uiPreferencesPath()), 'ui-preferences.json must exist');
            assert.equal(afterUiStore.preferences.sidebarWidth, 90);
            assert.equal(afterUiStore.preferences.explorerWidth, 270);
            assert.ok(afterUiStore.preferencesRevision >= 16, 'preferencesRevision must advance independently');
            assert.ok(events.length >= 16 && events.every(c => c.fields.includes('preferences') && !c.authority && !c.members));

            // (b) Core preference updates sessions.json without losing ui-preferences.json values.
            setPreferences({ defaultPermissionMode: 'acceptEdits' });
            const afterCorePref = readStore();
            assert.equal(afterCorePref.revision, beforeRev + 1);
            assert.equal(afterCorePref.preferences.defaultPermissionMode, 'acceptEdits');
            assert.equal(afterCorePref.preferences.sidebarWidth, 90);
            const rawSessionsJson = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
            assert.equal(rawSessionsJson.preferences.sidebarWidth, undefined, 'UI layout keys must stay decoupled from sessions.json');

            // (c) Simulated external revision conflict inside transactStore replays reducer automatically (no throw).
            let attempts = 0;
            const { store: casStore } = transactStore((draft) => {
              attempts++;
              if (attempts <= 3) {
                const disk = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
                disk.revision = (disk.revision ?? 0) + 1;
                fs.writeFileSync(storePath(), JSON.stringify(disk));
              }
              const card = draft.sessions.find(c => c.id === 'emp-1');
              card.role = 'cas-attempt-' + attempts;
              return attempts;
            });
            assert.equal(attempts, 4, 'transactStore must automatically replay reducer on revision conflicts');
            assert.equal(casStore.sessions.find(c => c.id === 'emp-1').role, 'cas-attempt-4');

            // (d) Deep-clone isolation: mutating returned object or failing writeStore never dirties cache.
            const stale = readStore();
            stale.sessions[0].initialization.status = 'failed';
            stale.revision = 0;
            assert.throws(() => writeStore(stale), /State changed during operation/);
            assert.equal(readStore().sessions[0].initialization.status, 'ready', 'Memory cache must remain pristine after failed write');

            // (e) reply-receipts publishReply runs through transactStore with zero conflicts.
            publishReply('emp-1', [{ id: 'it-1', role: 'assistant', blocks: [{ kind: 'text', text: 'Receipt 1' }], createdAt: Date.now() }], 'turn-1');
            publishReply('emp-2', [{ id: 'it-2', role: 'assistant', blocks: [{ kind: 'text', text: 'Receipt 2' }], createdAt: Date.now() }], 'turn-2');
            const withReplies = readStore();
            assert.equal(withReplies.sessions.find(c => c.id === 'emp-1').lastReply.text, 'Receipt 1');
            assert.equal(withReplies.sessions.find(c => c.id === 'emp-2').lastReply.text, 'Receipt 2');

            // (f) enqueueStoreWrite serializes concurrent async writers strictly in FIFO order.
            const order = [];
            await Promise.all([
              enqueueStoreWrite(async () => { order.push('start-1'); await new Promise(r => setTimeout(r, 30)); order.push('end-1'); }),
              enqueueStoreWrite(async () => { order.push('start-2'); await new Promise(r => setTimeout(r, 10)); order.push('end-2'); }),
              enqueueStoreWrite(async () => { order.push('start-3'); order.push('end-3'); }),
            ]);
            assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);

            console.log(JSON.stringify({ ok: true }));
          })().catch((e) => { console.error(e); process.exit(1); });
          `,
        ],
        {
          cwd: root,
          encoding: 'utf8',
          env: { ...process.env, AEXUS_BOT_HOME: tempHome },
        },
      )
      assert.equal(res.status, 0, `Store unit subprocess failed:\n${res.stderr}\n${res.stdout}`)
      assert.equal(JSON.parse(res.stdout.trim()).ok, true)
      console.log('PASS 2: Store CAS replay, deep-clone cache isolation, ui-preferences.json decoupling, reply receipts & serial queue all verified')
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true })
      fs.rmSync(workDir, { recursive: true, force: true })
    }
  }

  // --- 3. Live Core RPC stress test: concurrent employee mutations + rapid sidebar/theme dragging ---
  {
    const f = await fixtureCore()
    try {
      const rpc = async (cmd, args = {}) => {
        const r = await f.request(null, cmd, args)
        assert.ok(r.ok, `${cmd} failed: ${r.error}`)
        return r.data
      }
      const e1 = await f.create('WorkerAlpha', 'codex')
      const e2 = await f.create('WorkerBeta', 'codex')
      const e3 = await f.create('WorkerGamma', 'codex')

      const ops = []
      for (let i = 0; i < 15; i++) {
        ops.push(rpc('settings.set', { sidebarWidth: 56 + (i % 40), theme: i % 2 === 0 ? 'space' : 'white', explorerWidth: 200 + i * 5 }))
        ops.push(rpc('card.update', { id: [e1.id, e2.id, e3.id][i % 3], patch: { role: `role-${i}` } }))
      }
      await Promise.all(ops)

      const listed = await rpc('session.list')
      assert.equal(listed.sessions.length, 3)
      assert.ok(fs.existsSync(path.join(f.env.AEXUS_BOT_HOME, 'ui-preferences.json')), 'Core must persist ui-preferences.json separately')
      const prefs = await rpc('settings.get')
      assert.ok(prefs.sidebarWidth >= 56 && prefs.sidebarWidth <= 96)
      assert.equal(listed.preferences.sidebarWidth, prefs.sidebarWidth)
      assert.ok((listed.preferencesRevision ?? 0) >= 15)
      console.log('PASS 3: Live Core RPC handles 30 concurrent settings.set + card.update calls with zero revision conflicts')
    } finally {
      await f.close()
    }
  }

  // --- 4. Brand purge contract verification ---
  {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    assert.equal(pkg.name, 'aexus-bot')
    assert.equal(pkg.build.appId, 'com.aexusbot.app')
    const corePaths = fs.readFileSync(path.join(root, 'src/shared/core-paths.ts'), 'utf8')
    assert.ok(corePaths.includes('.aexus-bot') && corePaths.includes('AEXUS_BOT_HOME'))
    assert.equal(fs.existsSync(path.join(root, 'docs/deploy/aexus-bot.service')), true)
    assert.deepEqual(fs.readdirSync(path.join(root, 'docs/deploy')), ['aexus-bot.service'])
    console.log('PASS 4: Package name, appId, core paths, and systemd unit cleanly branded as Aexus Bot')
  }
} finally {
  fs.rmSync(bundleDir, { recursive: true, force: true })
}
