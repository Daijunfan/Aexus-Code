// Commercial-grade backend architecture & performance verification suite.
// 100% isolated temporary AEXUS_BOT_HOME; 0 visible windows; 0 billed model calls.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { build, buildSync } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-commercial-perf-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(scratch, 'node_modules'), 'dir')

const checks = []
const metrics = {}
function pass(label) {
  checks.push(label)
  console.log('PASS ' + label)
}

function bundleModule(entryRel, outName) {
  const outfile = path.join(scratch, outName)
  buildSync({
    entryPoints: [path.join(root, entryRel)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })
  return outfile
}

let f = null

try {
  // =========================================================================
  // 1. readStoreReadOnly() Zero-Copy Fast-Path Consistency & Throughput Benchmark
  // =========================================================================
  {
    const storeBundle = bundleModule('src/main/store.ts', 'store-bench.cjs')
    const atomicBundle = bundleModule('src/main/atomic-file.ts', 'atomic-bench.cjs')
    const hostsBundle = bundleModule('src/main/cloud-hosts.ts', 'hosts-bench.cjs')
    const storeHome = path.join(scratch, 'store-home')
    const storeWork = path.join(scratch, 'store-work')
    fs.mkdirSync(storeHome, { recursive: true })
    fs.mkdirSync(storeWork, { recursive: true })

    const benchScript = path.join(scratch, 'run-store-bench.cjs')
    fs.writeFileSync(
      benchScript,
      `
      'use strict';
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const storeMod = require(${JSON.stringify(storeBundle)});
      const atomicMod = require(${JSON.stringify(atomicBundle)});
      const hostsMod = require(${JSON.stringify(hostsBundle)});
      const { readStore, readStoreReadOnly, patchSession, setPreferences, onStoreChange, storePath, uiPreferencesPath } = storeMod;

      const sessions = Array.from({ length: 240 }, (_, i) => ({
        id: 'emp_' + i,
        title: 'Researcher ' + String(i).padStart(3, '0'),
        engine: i % 2 === 0 ? 'codex' : 'claude',
        kind: 'worker',
        workspaceMode: 'local',
        cwd: path.join(${JSON.stringify(storeWork)}, 'emp_' + i),
        managementRole: i === 0 ? 'secretary' : i % 20 === 0 ? 'manager' : 'employee',
        createdAt: 1700000000000 + i,
        role: 'Autonomous hypothesis verification specialist #' + i,
      }));
      fs.writeFileSync(
        storePath(),
        JSON.stringify({
          revision: 1,
          fullAccessDefaultApplied: true,
          access: { version: 2, revision: 1, globalManagerIds: [], relations: [] },
          sessions,
          preferences: { theme: 'white', language: 'zh-CN', sidebarWidth: 72 },
        }),
      );
      setPreferences({ explorerWidth: 280, terminalHeight: 240 });

      // Exact data parity + reference sharing for readStoreReadOnly vs defensive clone for readStore
      const ro1 = readStoreReadOnly();
      const ro2 = readStoreReadOnly();
      const rw1 = readStore();
      const rw2 = readStore();
      assert.equal(ro1, ro2, 'readStoreReadOnly must return O(1) cached object reference when underlying files are unchanged');
      assert.notEqual(rw1, rw2, 'readStore must continue returning independent deep clones');
      assert.notEqual(ro1, rw1, 'readStoreReadOnly reference must be isolated from readStore clone');
      assert.deepEqual(ro1, rw1, 'readStoreReadOnly and readStore must return identical logical Store contents');

      // Runtime deepFreeze enforcement on readStoreReadOnly() and readJsonImmutable()
      assert.ok(Object.isFrozen(ro1), 'readStoreReadOnly root must be frozen');
      assert.ok(Object.isFrozen(ro1.sessions), 'readStoreReadOnly.sessions array must be frozen');
      assert.ok(Object.isFrozen(ro1.sessions[0]), 'readStoreReadOnly session card must be deeply frozen');
      assert.ok(Object.isFrozen(ro1.preferences), 'readStoreReadOnly.preferences must be deeply frozen');
      assert.throws(() => { ro1.sessions[0].title = 'ILLEGAL_INPLACE_MUTATION'; }, TypeError);
      assert.throws(() => { ro1.sessions.push({ id: 'injected' }); }, TypeError);
      assert.throws(() => { ro1.preferences.explorerWidth = 999; }, TypeError);

      const immFile = path.join(${JSON.stringify(storeHome)}, 'immutable-check.json');
      atomicMod.atomicJson(immFile, { nested: { items: [{ ok: true }] } });
      const immVal = atomicMod.readJsonImmutable(immFile, () => ({}));
      assert.ok(Object.isFrozen(immVal) && Object.isFrozen(immVal.nested) && Object.isFrozen(immVal.nested.items[0]));
      assert.throws(() => { immVal.nested.items[0].ok = false; }, TypeError);
      const mutVal = atomicMod.readJson(immFile, () => ({}));
      mutVal.nested.items[0].ok = false;
      assert.equal(atomicMod.readJsonImmutable(immFile, () => ({})).nested.items[0].ok, true);

      // Mutating readStore() output never contaminates readStoreReadOnly()
      rw1.sessions[0].title = 'CORRUPTED_LOCAL_MUTATION';
      rw1.preferences.explorerWidth = 519;
      assert.equal(readStoreReadOnly().sessions[0].title, 'Researcher 000');
      assert.equal(readStoreReadOnly().preferences.explorerWidth, 280);

      // Immediate cache invalidation on patchSession (core store write)
      patchSession('emp_5', { title: 'Updated Researcher 005' });
      const roAfterPatch = readStoreReadOnly();
      assert.notEqual(roAfterPatch, ro1);
      assert.equal(roAfterPatch.sessions.find(s => s.id === 'emp_5').title, 'Updated Researcher 005');
      assert.equal(roAfterPatch, readStoreReadOnly(), 'Subsequent readStoreReadOnly hits updated cache');

      // Immediate cache invalidation on UI-only preference update (ui-preferences.json)
      setPreferences({ explorerWidth: 332 });
      const roAfterUi = readStoreReadOnly();
      assert.notEqual(roAfterUi, roAfterPatch);
      assert.equal(roAfterUi.preferences.explorerWidth, 332);
      assert.ok(fs.existsSync(uiPreferencesPath()));

      // Mixed UI + unchanged Core setPreferences MUST include 'preferences' in StoreChanges.fields
      setPreferences({ theme: 'white', defaultCodexModel: 'gpt-5' });
      const observedChanges = [];
      const unsub = onStoreChange((_s, ch) => observedChanges.push(ch));
      try {
        setPreferences({ theme: 'space', defaultCodexModel: 'gpt-5' });
      } finally {
        unsub();
      }
      assert.equal(observedChanges.length, 1);
      assert.ok(observedChanges[0].fields.includes('preferences'), 'Mixed UI + unchanged Core patch must notify preferences field');
      assert.equal(readStoreReadOnly().preferences.theme, 'space');

      // Immediate cache invalidation & remote re-hydration when cloud-hosts/hosts.json changes via updateCloudHost
      const host = hostsMod.createCloudHost({
        name: 'Lab GPU Host',
        host: '10.20.30.11',
        port: 22,
        os: 'linux',
        defaultDirectory: '/data/work',
      });
      patchSession('emp_cloud_1', {
        title: 'Cloud Researcher',
        engine: 'codex',
        kind: 'worker',
        workspaceMode: 'cloud',
        hostId: host.id,
        remoteRoot: '/data/work',
        cwd: '/data/work/emp_cloud_1',
        managementRole: 'employee',
        createdAt: Date.now(),
      });
      assert.equal(readStoreReadOnly().sessions.find(s => s.id === 'emp_cloud_1').remote.host, '10.20.30.11');
      assert.equal(readStoreReadOnly().sessions.find(s => s.id === 'emp_cloud_1').remote.port, 22);
      hostsMod.updateCloudHost(host.id, { host: '10.20.30.99', port: 2222 });
      assert.equal(readStoreReadOnly().sessions.find(s => s.id === 'emp_cloud_1').remote.host, '10.20.30.99', 'readStoreReadOnly must re-hydrate card.remote after updateCloudHost');
      assert.equal(readStore().sessions.find(s => s.id === 'emp_cloud_1').remote.port, 2222, 'readStore must reflect updated cloud host port immediately');
      storeMod.removeSession('emp_cloud_1');

      // Immediate cache invalidation on external same-mtime edit & atomic rename
      const diskRaw = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
      const prevStat = fs.statSync(storePath());
      diskRaw.sessions[1].title = 'External InPlace Edit';
      fs.writeFileSync(storePath(), JSON.stringify(diskRaw));
      fs.utimesSync(storePath(), prevStat.atime, prevStat.mtime);
      assert.equal(readStoreReadOnly().sessions[1].title, 'External InPlace Edit');

      diskRaw.revision += 1;
      diskRaw.sessions[2].title = 'Atomic Replaced Edit';
      fs.writeFileSync(storePath() + '.next', JSON.stringify(diskRaw));
      fs.renameSync(storePath() + '.next', storePath());
      assert.equal(readStoreReadOnly().sessions[2].title, 'Atomic Replaced Edit');

      // Fail-closed on corrupt JSON, clean recovery when repaired
      const goodBackup = fs.readFileSync(storePath(), 'utf8');
      fs.writeFileSync(storePath(), '{corrupt-json');
      assert.throws(() => readStoreReadOnly(), /unreadable/);
      fs.writeFileSync(storePath(), goodBackup);
      assert.equal(readStoreReadOnly().sessions[2].title, 'Atomic Replaced Edit');

      // Warmup + Throughput Benchmark (2000 iterations on 240-employee store)
      for (let i = 0; i < 100; i++) {
        readStoreReadOnly();
        readStore();
      }
      const iterations = 2000;
      const rwSamples = [];
      const tRw0 = performance.now();
      for (let i = 0; i < iterations; i++) {
        const s0 = performance.now();
        const s = readStore();
        rwSamples.push(performance.now() - s0);
        if (s.sessions.length !== 240) throw new Error('unexpected count');
      }
      const rwTotalMs = performance.now() - tRw0;

      const roSamples = [];
      const tRo0 = performance.now();
      for (let i = 0; i < iterations; i++) {
        const s0 = performance.now();
        const s = readStoreReadOnly();
        roSamples.push(performance.now() - s0);
        if (s.sessions.length !== 240) throw new Error('unexpected count');
      }
      const roTotalMs = performance.now() - tRo0;

      rwSamples.sort((a, b) => a - b);
      roSamples.sort((a, b) => a - b);
      const speedup = rwTotalMs / Math.max(0.001, roTotalMs);
      assert.ok(speedup >= 3, 'Expected readStoreReadOnly speedup >= 3x, got ' + speedup.toFixed(2) + 'x');

      console.log(JSON.stringify({
        employees: 240,
        iterations,
        readStoreTotalMs: Number(rwTotalMs.toFixed(2)),
        readStoreMedianMs: Number(rwSamples[Math.floor(iterations * 0.5)].toFixed(4)),
        readStoreP95Ms: Number(rwSamples[Math.floor(iterations * 0.95)].toFixed(4)),
        readStoreOpsPerSec: Math.round((iterations / rwTotalMs) * 1000),
        readStoreReadOnlyTotalMs: Number(roTotalMs.toFixed(2)),
        readStoreReadOnlyMedianMs: Number(roSamples[Math.floor(iterations * 0.5)].toFixed(4)),
        readStoreReadOnlyP95Ms: Number(roSamples[Math.floor(iterations * 0.95)].toFixed(4)),
        readStoreReadOnlyOpsPerSec: Math.round((iterations / roTotalMs) * 1000),
        speedupX: Number(speedup.toFixed(2)),
      }));
      `,
    )

    const run = spawnSync(process.execPath, [benchScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HOME: storeHome,
        AEXUS_BOT_WORKSPACES: storeWork,
        AEXUS_BOT_EMPLOYEE_WORKSPACES: storeWork,
      },
    })
    assert.equal(run.status, 0, `Store benchmark subprocess failed:\n${run.stderr || run.stdout}`)
    metrics.storeBenchmark = JSON.parse(run.stdout.trim())
    pass(
      `readStoreReadOnly() parity, immediate invalidation & ${metrics.storeBenchmark.speedupX}x speedup (${metrics.storeBenchmark.readStoreReadOnlyOpsPerSec.toLocaleString()} ops/s vs ${metrics.storeBenchmark.readStoreOpsPerSec.toLocaleString()} ops/s)`,
    )
  }

  // =========================================================================
  // 2. Multiplexed SSH File Tunnel Timeout Isolation & 3-Strike Circuit Breaker
  // =========================================================================
  {
    const tunnelBundle = bundleModule('src/main/tunnel.ts', 'tunnel-bench.cjs')
    const tunnelHome = path.join(scratch, 'tunnel-home')
    const fakeTunnelDir = path.join(scratch, 'mock-tunnel')
    fs.mkdirSync(tunnelHome, { recursive: true })
    fs.mkdirSync(fakeTunnelDir, { recursive: true })

    const prepareLogFile = path.join(fakeTunnelDir, 'prepare-count.log')
    const mockRpcServer = path.join(fakeTunnelDir, 'mock-rpc-server.cjs')
    fs.writeFileSync(
      mockRpcServer,
      `
      'use strict';
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'mock', pid: process.pid } } }) + '\\n');
          return;
        }
        if (msg.method === 'tools/list') {
          const names = ['execute', 'read_file', 'write_file', 'edit_file', 'list_files'];
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: names.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })) },
          }) + '\\n');
          return;
        }
        if (msg.method === 'ping') {
          // Intentionally delay/withhold ping when simulating hung remote cancellation
          if (global.__hangPingOnCancel) return;
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
          return;
        }
        if (msg.method === 'tools/call') {
          if (msg.params?.name === 'execute') {
            const cmd = String(msg.params?.arguments?.command || '');
            if (cmd.startsWith('hang-subchild:')) {
              const pidRecordFile = cmd.slice('hang-subchild:'.length);
              global.__hangPingOnCancel = true;
              const { spawn } = require('node:child_process');
              const sub = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 10000);'], {
                stdio: 'ignore',
              });
              require('node:fs').writeFileSync(pidRecordFile, JSON.stringify({ serverPid: process.pid, subPid: sub.pid }));
              return;
            }
            if (cmd.startsWith('sleep:')) {
              const ms = Number(cmd.slice(6)) || 40;
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { content: [{ type: 'text', text: JSON.stringify({ exit_code: 0, stdout: 'ok', pid: process.pid }) }] }
                }) + '\\n');
              }, ms);
              return;
            }
            if (cmd === 'rpc-eof-error') {
              process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: 'Archive closed before EOF while spawning tar' }
              }) + '\\n');
              return;
            }
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ exit_code: 0, stdout: cmd, pid: process.pid }) }] }
            }) + '\\n');
            return;
          }
          const op = msg.params?.arguments?.operation;
          const args = msg.params?.arguments?.args || {};
          if (op === 'rpc-business-error') {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: 'File closed before EOF during spawn check' }
            }) + '\\n');
            return;
          }
          if (op === 'hang') {
            // Intentionally never reply to simulate a single slow/hung remote file op
            return;
          }
          if (op === 'delayed') {
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, pid: process.pid, tag: args.tag }) }] }
              }) + '\\n');
            }, Number(args.delayMs || 30));
            return;
          }
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, pid: process.pid, tag: args.tag }) }] }
          }) + '\\n');
        }
      });
      `,
    )

    const spawnLogFile = path.join(fakeTunnelDir, 'spawn-pids.log')
    // Minimal bridge.py invoked by tunnel.ts prepareRemote()
    fs.writeFileSync(
      path.join(fakeTunnelDir, 'bridge.py'),
      [
        'import json, sys, time',
        'op = sys.argv[1]',
        'payload = json.loads(sys.stdin.read() or "{}")',
        'host = (payload.get("target") or {}).get("host", "")',
        'if "slow-handshake" in host:',
        '  time.sleep(0.18)',
        `open(${JSON.stringify(prepareLogFile)}, "a", encoding="utf-8").write(op + ":" + host + "\\n")`,
        'print(json.dumps({',
        '  "cwd": "/remote/workspace",',
        '  "args": [],',
        `  "server": {"command": ${JSON.stringify(process.execPath)}, "args": [${JSON.stringify(mockRpcServer)}]},`,
        '  "instructions": ""',
        '}))',
      ].join('\n') + '\n',
    )

    const tunnelScript = path.join(scratch, 'run-tunnel-test.cjs')
    fs.writeFileSync(
      tunnelScript,
      `
      'use strict';
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const { remoteFiles, closeRemote, closeRemoteFiles, executeRemote, closeRemoteExecPool, remoteExecPoolStats, isFatalTunnelError, openTunnelTools, prepareRemote } = require(${JSON.stringify(tunnelBundle)});

      (async () => {
        const target = { host: 'gpu-node-01', directory: '/remote/workspace', os: 'linux' };

        // 2a. Concurrent initial calls deduplicate into a SINGLE prepareRemote SSH launch
        const [c1, c2, c3] = await Promise.all([
          remoteFiles('conn-dedup', target, 'fast', { tag: 'a' }, 500),
          remoteFiles('conn-dedup', target, 'fast', { tag: 'b' }, 500),
          remoteFiles('conn-dedup', target, 'fast', { tag: 'c' }, 500),
        ]);
        assert.equal(c1.pid, c2.pid);
        assert.equal(c2.pid, c3.pid);
        const initialPid = c1.pid;
        const preparesAfterInit = fs.readFileSync(${JSON.stringify(prepareLogFile)}, 'utf8').trim().split('\\n').length;
        assert.equal(preparesAfterInit, 1, 'Concurrent remoteFiles calls must share 1 prepared SSH tunnel');

        // 2b. Single request timeout MUST NOT kill concurrent in-flight sibling request or tunnel PID
        const [hungOutcome, siblingOutcome] = await Promise.allSettled([
          remoteFiles('conn-dedup', target, 'hang', { tag: 'slow-1' }, 80),
          remoteFiles('conn-dedup', target, 'delayed', { tag: 'sibling-survives', delayMs: 130 }, 600),
        ]);
        assert.equal(hungOutcome.status, 'rejected');
        assert.match(hungOutcome.reason.message, /远程文件操作超时/);
        assert.equal(siblingOutcome.status, 'fulfilled', 'Concurrent sibling request must NOT be killed by single timeout');
        assert.equal(siblingOutcome.value.pid, initialPid, 'Shared SSH tunnel process must remain alive');

        // 2c. Two timeouts followed by a valid response resets consecutiveTimeouts to 0 (no circuit trip)
        await assert.rejects(() => remoteFiles('conn-dedup', target, 'hang', { tag: 't1' }, 60), /远程文件操作超时/);
        await assert.rejects(() => remoteFiles('conn-dedup', target, 'hang', { tag: 't2' }, 60), /远程文件操作超时/);
        const resetCheck = await remoteFiles('conn-dedup', target, 'fast', { tag: 'reset-counter' }, 500);
        assert.equal(resetCheck.pid, initialPid, '2 timeouts (< 3) must keep tunnel alive and valid JSON-RPC resets counter');

        // Another 2 timeouts STILL must not trip because counter was reset to 0!
        await assert.rejects(() => remoteFiles('conn-dedup', target, 'hang', { tag: 't2a' }, 60), /远程文件操作超时/);
        await assert.rejects(() => remoteFiles('conn-dedup', target, 'hang', { tag: 't2b' }, 60), /远程文件操作超时/);
        const stillSame = await remoteFiles('conn-dedup', target, 'fast', { tag: 'still-alive' }, 500);
        assert.equal(stillSame.pid, initialPid, 'Counter reset prevented premature circuit break');

        // 2d. Three CONSECUTIVE timeouts trip circuit breaker, close hung tunnel, and auto-recover with fresh PID
        await assert.rejects(() => remoteFiles('conn-dedup', target, 'hang', { tag: 'strike-1' }, 60), /远程文件操作超时/);
        await assert.rejects(() => remoteFiles('conn-dedup', target, 'hang', { tag: 'strike-2' }, 60), /远程文件操作超时/);
        await assert.rejects(() => remoteFiles('conn-dedup', target, 'hang', { tag: 'strike-3' }, 60), /远程文件操作超时/);

        const recovered = await remoteFiles('conn-dedup', target, 'fast', { tag: 'fresh-tunnel' }, 500);
        assert.notEqual(recovered.pid, initialPid, '3 consecutive timeouts must evict dead tunnel and spawn a fresh tunnel');

        // 2e. Tightened isFatalTunnelError MUST NOT evict healthy tunnel on business JSON-RPC errors mentioning EOF/closed/spawn
        assert.equal(isFatalTunnelError(new Error('File closed before EOF during spawn check')), false);
        assert.equal(isFatalTunnelError(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })), true);
        assert.equal(isFatalTunnelError(Object.assign(new Error('stream destroyed'), { code: 'ERR_STREAM_DESTROYED' })), true);
        await assert.rejects(() => remoteFiles('conn-dedup', target, 'rpc-business-error', {}, 500), /File closed before EOF/);
        const afterBizErr = await remoteFiles('conn-dedup', target, 'fast', { tag: 'survives-biz-err' }, 500);
        assert.equal(afterBizErr.pid, recovered.pid, 'Business JSON-RPC error with EOF/closed/spawn must NOT evict live tunnel');

        // 2f. Eviction during in-flight prepareRemote handshake discards stale entry without spawning orphan RemoteFiles
        const slowTarget = { host: 'slow-handshake-node', directory: '/remote/workspace', os: 'linux' };
        const evictedPromise = remoteFiles('conn-evict-race', slowTarget, 'fast', { tag: 'evicted' }, 1000);
        await new Promise((r) => setTimeout(r, 30));
        closeRemote('conn-evict-race');
        await assert.rejects(evictedPromise, /关闭/);

        // 2g. execPool per-host cold-start semaphore (max 2 concurrent prepares) & poolGeneration shutdown guard
        const execTarget = { host: 'exec-pool-gpu', directory: '/remote/workspace', os: 'linux' };
        const burstResults = await Promise.all(
          Array.from({ length: 6 }, (_, i) => executeRemote(execTarget, 'sleep:45', 5)),
        );
        const uniqueExecPids = new Set(burstResults.map((r) => r.pid));
        assert.ok(uniqueExecPids.size <= 2, 'execPool must cap per-host concurrent connections to EXEC_POOL_MAX_PER_HOST=2, got ' + uniqueExecPids.size);
        const statsBeforeClose = remoteExecPoolStats();
        assert.ok(statsBeforeClose.pooled <= 2 && statsBeforeClose.reusedTotal >= 4);

        const slowExecTarget = { host: 'slow-handshake-exec', directory: '/remote/workspace', os: 'linux' };
        const inflightExec = executeRemote(slowExecTarget, 'echo hi', 5);
        await new Promise((r) => setTimeout(r, 30));
        closeRemoteExecPool();
        await assert.rejects(inflightExec, /关闭/);
        const statsAfterClose = remoteExecPoolStats();
        assert.equal(statsAfterClose.pooled, 0, 'closeRemoteExecPool must leave 0 pooled connections after in-flight handshake settles');
        assert.equal(statsAfterClose.inflight, 0);

        // 2h. Reused execPool connections interrupted by closeRemoteExecPool() MUST NOT retry/resurrect child processes or leak host-cmd-* dirs
        const reusedRaceTarget = { host: 'exec-reuse-race-gpu', directory: '/remote/workspace', os: 'linux' };
        const [warm1, warm2] = await Promise.all([
          executeRemote(reusedRaceTarget, 'sleep:30', 5),
          executeRemote(reusedRaceTarget, 'sleep:30', 5),
        ]);
        const warmPids = [...new Set([warm1.pid, warm2.pid])];
        assert.equal(warmPids.length, 2, 'Pre-warmed 2 distinct pooled connections');
        assert.equal(remoteExecPoolStats().pooled, 2);
        const preparesBeforeReusedClose = fs.readFileSync(${JSON.stringify(prepareLogFile)}, 'utf8').trim().split('\\n').length;

        // Fire 2 slow commands that reuse both idle pooled connections (reused === true, attempt === 0)
        const reusedSlow1 = executeRemote(reusedRaceTarget, 'sleep:250', 5);
        const reusedSlow2 = executeRemote(reusedRaceTarget, 'sleep:250', 5);
        await new Promise((r) => setTimeout(r, 35));
        closeRemoteExecPool();

        const [out1, out2] = await Promise.allSettled([reusedSlow1, reusedSlow2]);
        assert.equal(out1.status, 'rejected', 'In-flight reused command #1 must reject on closeRemoteExecPool');
        assert.equal(out2.status, 'rejected', 'In-flight reused command #2 must reject on closeRemoteExecPool');
        await new Promise((r) => setTimeout(r, 60));

        const statsAfterReusedClose = remoteExecPoolStats();
        assert.equal(statsAfterReusedClose.pooled, 0, 'Pool must remain empty after closeRemoteExecPool on reused connections');
        assert.equal(statsAfterReusedClose.inflight, 0, 'Zero inflight prepares allowed after closeRemoteExecPool');
        const preparesAfterReusedClose = fs.readFileSync(${JSON.stringify(prepareLogFile)}, 'utf8').trim().split('\\n').length;
        assert.equal(preparesAfterReusedClose, preparesBeforeReusedClose, 'executeRemote MUST NOT retry or spawn a new prepareRemote after closeRemoteExecPool');

        const tunnelRootDir = require('node:path').join(${JSON.stringify(tunnelHome)}, 'tunnel');
        const residualHostCmdDirs = fs.existsSync(tunnelRootDir)
          ? fs.readdirSync(tunnelRootDir).filter((name) => name.startsWith('host-cmd-'))
          : [];
        assert.deepEqual(residualHostCmdDirs, [], 'Zero residual host-cmd-* session directories may remain after closeRemoteExecPool');

        for (const pid of warmPids) {
          let dead = false;
          for (let i = 0; i < 30; i++) {
            try {
              process.kill(pid, 0);
              await new Promise((r) => setTimeout(r, 20));
            } catch {
              dead = true;
              break;
            }
          }
          assert.equal(dead, true, 'Pre-warmed pooled child process ' + pid + ' must be terminated after closeRemoteExecPool');
        }

        // 2i. openTunnelTools abort + immediate close(): zero orphan detached processes (incl. process group) & zero referenced timers
        {
          const origSetTimeout = global.setTimeout;
          const origClearTimeout = global.clearTimeout;
          const trackedTimers = new Set();
          const refViolations = [];
          let trackingActive = true;
          global.setTimeout = function(fn, ms, ...rest) {
            const handle = origSetTimeout(fn, ms, ...rest);
            if (trackingActive && ms >= 500) {
              trackedTimers.add(handle);
              queueMicrotask(() => {
                if (trackingActive && trackedTimers.has(handle) && typeof handle.hasRef === 'function' && handle.hasRef()) {
                  refViolations.push(ms);
                }
              });
            }
            return handle;
          };
          global.clearTimeout = function(handle) {
            trackedTimers.delete(handle);
            return origClearTimeout(handle);
          };

          const toolLaunch = await prepareRemote('open-tools-abort-close', 'pi', target);
          const toolSet = await openTunnelTools(toolLaunch);
          const pidRecordFile = require('node:path').join(${JSON.stringify(tunnelHome)}, 'abort-close-pids.json');
          const abortCtl = new AbortController();
          const hungExec = toolSet.call('execute', { command: 'hang-subchild:' + pidRecordFile, timeout: 60 }, abortCtl.signal);

          for (let i = 0; i < 60 && !fs.existsSync(pidRecordFile); i++) {
            await new Promise((r) => origSetTimeout(r, 15));
          }
          assert.equal(fs.existsSync(pidRecordFile), true, 'Mock MCP server & stubborn subchild must be running');
          const { serverPid, subPid } = JSON.parse(fs.readFileSync(pidRecordFile, 'utf8'));

          // Exact Pi/Cline teardown sequence: abort() (sets client=undefined & sends 2.5s ping) -> immediate close()
          abortCtl.abort();
          toolSet.close();
          trackingActive = false;
          global.setTimeout = origSetTimeout;
          global.clearTimeout = origClearTimeout;

          await assert.rejects(hungExec);
          assert.deepEqual(refViolations, [], 'All tunnel request/ping/idle timers must call .unref()');
          assert.equal(trackedTimers.size, 0, 'openTunnelTools.close() must immediately clearTimeout all in-flight execute & 2.5s ping timers');

          for (const [label, pid] of [['detached MCP server', serverPid], ['process-group subchild', subPid]]) {
            let dead = false;
            for (let i = 0; i < 40; i++) {
              try {
                process.kill(pid, 0);
                await new Promise((r) => origSetTimeout(r, 20));
              } catch {
                dead = true;
                break;
              }
            }
            assert.equal(dead, true, label + ' PID ' + pid + ' must be terminated after abort()+close() with zero orphan leak');
          }
        }

        closeRemoteFiles();
        console.log(JSON.stringify({ initialPid, recoveredPid: recovered.pid, deduplicatedPrepares: preparesAfterInit, execPoolPids: uniqueExecPids.size }));
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
      `,
    )

    const tunnelRun = spawnSync(process.execPath, [tunnelScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HOME: tunnelHome,
        AEXUS_BOT_TUNNEL_DIR: fakeTunnelDir,
      },
    })
    assert.equal(tunnelRun.status, 0, `Tunnel resilience test failed:\n${tunnelRun.stderr || tunnelRun.stdout}`)
    metrics.tunnelResilience = JSON.parse(tunnelRun.stdout.trim())
    pass(
      'SSH RemoteFiles isolates single timeouts, preserves concurrent sibling RPCs, resets counter on valid JSON-RPC, and trips circuit breaker at 3 consecutive timeouts',
    )
  }

  // =========================================================================
  // 3–6. Live Headless Core Verification (Chat Index, @mention Relay, Workbench, Notebook Events, 4-in-1 Study Trace)
  // =========================================================================
  const daemonEntry = bundleModule('src/main/daemon.ts', 'daemon.cjs')
  f = await fixtureCore({}, daemonEntry)

  const rpc = async (cmd, args = {}, token = null) => {
    const res = await f.request(token, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }
  const deny = async (cmd, args = {}, token = null) => {
    const res = await f.request(token, cmd, args)
    assert.equal(res.ok, false, `${cmd} should have been rejected`)
    return res.error
  }

  const secretary = await f.create('Chief Secretary', 'secretary')
  const governor = await f.create('Seminar Governor', 'governor')
  const manager = await f.create('Seminar Manager', 'manager')
  const alpha = await f.create('Seminar Alpha', 'employee')
  const beta = await f.create('Seminar Beta', 'employee')
  const gamma = await f.create('Seminar Gamma', 'employee')
  const outsider = await f.create('Outsider Agent', 'employee')

  const secTok = await f.token(secretary.id)
  const alphaTok = await f.token(alpha.id)
  const betaTok = await f.token(beta.id)
  const gammaTok = await f.token(gamma.id)

  // -------------------------------------------------------------------------
  // 3. 10,000-Message Group History O(1) Versioned Index & replyCount Cache
  // -------------------------------------------------------------------------
  {
    const benchGroup = await rpc('chat.create', {
      name: '10k History Benchmark Group',
      members: [alpha.id, beta.id, gamma.id],
      ownerId: alpha.id,
      clientRequestId: 'perf-10k-group',
    })
    let details = await rpc('chat.details', { id: benchGroup.id })
    details = await rpc(
      'chat.details-update',
      {
        id: benchGroup.id,
        patch: { topicsEnabled: true, permissions: { topics: true } },
        expectedRevision: details.details.revision,
      },
      alphaTok,
    )
    const subTopic = await rpc(
      'chat.topic-create',
      { id: benchGroup.id, name: 'Deep Threads', color: 'teal', clientRequestId: 'perf-subtopic' },
      alphaTok,
    )

    // Seed 10,000 realistic messages on disk (including a 150-reply deep nested thread & topic split) while stopped, then start Core
    await f.stop()
    const historyPath = path.join(f.env.AEXUS_BOT_HOME, 'chats', `${benchGroup.id}.json`)
    const nowBase = Date.now() - 10_000_000
    const seeded = []
    const rootMsgId = 'gm_root_0001'
    const topicRootId = 'gm_topic_root_0002'
    seeded.push({
      id: rootMsgId,
      sequence: 1,
      createdAt: nowBase + 1,
      author: { kind: 'agent', employeeId: alpha.id },
      authorName: alpha.title,
      text: 'Root hypothesis #1',
      kind: 'summary',
      mentions: [],
      deliveries: [],
      clientMessageId: 'seed-1',
      fingerprint: 'fp-1',
    })
    seeded.push({
      id: topicRootId,
      sequence: 2,
      createdAt: nowBase + 2,
      topicId: subTopic.id,
      author: { kind: 'agent', employeeId: beta.id },
      authorName: beta.title,
      text: 'Subtopic thread root',
      kind: 'summary',
      mentions: [],
      deliveries: [],
      clientMessageId: 'seed-2',
      fingerprint: 'fp-2',
    })

    let prevChainId = rootMsgId
    for (let seq = 3; seq <= 10000; seq++) {
      const id = `gm_seed_${String(seq).padStart(5, '0')}`
      const isChainReply = seq <= 152 // 150 nested replies under rootMsgId
      const isTopicReply = !isChainReply && seq <= 202 // 50 replies under topicRootId
      const useSubTopic = isTopicReply || (!isChainReply && seq % 5 === 0)
      const msg = {
        id,
        sequence: seq,
        createdAt: nowBase + seq,
        ...(useSubTopic ? { topicId: subTopic.id } : {}),
        author: { kind: 'agent', employeeId: seq % 2 === 0 ? alpha.id : beta.id },
        authorName: seq % 2 === 0 ? alpha.title : beta.title,
        text: `Synthetic benchmark message #${seq}`,
        kind: 'summary',
        mentions: [],
        deliveries: [],
        ...(isChainReply ? { replyTo: prevChainId } : isTopicReply ? { replyTo: topicRootId } : {}),
        clientMessageId: `seed-${seq}`,
        fingerprint: `fp-${seq}`,
      }
      if (isChainReply) prevChainId = id
      seeded.push(msg)
    }
    fs.writeFileSync(historyPath, JSON.stringify(seeded) + '\n')
    await f.start()

    // Warm up the versioned index once
    const firstPage = await rpc('chat.history', { id: benchGroup.id, limit: 50 })
    assert.equal(firstPage.messages.length, 50)
    assert.equal(firstPage.messages.at(-1).sequence, 10000)
    assert.equal(firstPage.nextBefore, 9951)

    // Verify exact precomputed replyCount on rootMsgId (150 nested replies) & topicRootId (50 replies)
    const aroundRoot = await rpc('chat.history', { id: benchGroup.id, around: rootMsgId, limit: 5 })
    const rootLoaded = aroundRoot.messages.find((m) => m.id === rootMsgId)
    assert.equal(rootLoaded.replyCount, 150, 'Nested 150-hop reply chain must roll up to root message')

    const aroundTopicRoot = await rpc('chat.history', {
      id: benchGroup.id,
      topicId: subTopic.id,
      around: topicRootId,
      limit: 5,
    })
    assert.equal(aroundTopicRoot.messages.find((m) => m.id === topicRootId).replyCount, 50)

    // Benchmark 60 sequential socket RPC pages across 10,000 messages (cursors, around, topic filter)
    const pageTimes = []
    for (let i = 0; i < 60; i++) {
      const cursor = 10000 - (i % 20) * 400
      const t0 = performance.now()
      const res =
        i % 3 === 0
          ? await rpc('chat.history', { id: benchGroup.id, before: cursor, limit: 50 })
          : i % 3 === 1
            ? await rpc('chat.history', { id: benchGroup.id, topicId: subTopic.id, before: cursor, limit: 40 })
            : await rpc('chat.history', { id: benchGroup.id, around: 'gm_seed_05000', limit: 30 })
      pageTimes.push(performance.now() - t0)
      assert.ok(res.messages.length > 0)
    }
    pageTimes.sort((a, b) => a - b)
    metrics.chatHistory10kBenchmark = {
      totalMessages: 10000,
      rpcIterations: pageTimes.length,
      medianRpcMs: Number(pageTimes[Math.floor(pageTimes.length * 0.5)].toFixed(3)),
      p95RpcMs: Number(pageTimes[Math.floor(pageTimes.length * 0.95)].toFixed(3)),
    }
    assert.ok(
      metrics.chatHistory10kBenchmark.medianRpcMs < 15,
      `Expected 10k chatHistory socket RPC median < 15ms, got ${metrics.chatHistory10kBenchmark.medianRpcMs}ms`,
    )

    // Verify immediate index invalidation on new reply, trash, and restore!
    const liveReply = await rpc(
      'chat.post',
      {
        id: benchGroup.id,
        replyTo: prevChainId,
        text: 'Live reply #151 on deep chain',
        clientMessageId: 'live-151',
      },
      alphaTok,
    )
    assert.equal(
      (await rpc('chat.history', { id: benchGroup.id, around: rootMsgId, limit: 3 })).messages.find(
        (m) => m.id === rootMsgId,
      ).replyCount,
      151,
      'Appending a new reply must immediately update cached replyCount to 151',
    )

    await rpc('chat.message-trash', { id: benchGroup.id, messages: [{ id: liveReply.id, expectedRevision: 0 }] }, alphaTok)
    assert.equal(
      (await rpc('chat.history', { id: benchGroup.id, around: rootMsgId, limit: 3 })).messages.find(
        (m) => m.id === rootMsgId,
      ).replyCount,
      150,
      'Trashing a reply must immediately decrement cached replyCount back to 150',
    )

    await rpc(
      'chat.message-restore',
      { id: benchGroup.id, messages: [{ id: liveReply.id, expectedRevision: 1 }] },
      alphaTok,
    )
    assert.equal(
      (await rpc('chat.history', { id: benchGroup.id, around: rootMsgId, limit: 3 })).messages.find(
        (m) => m.id === rootMsgId,
      ).replyCount,
      151,
      'Restoring a reply must immediately increment cached replyCount back to 151',
    )

    pass(
      `10,000-message chatHistory O(limit) index cache verified (median socket RPC ${metrics.chatHistory10kBenchmark.medianRpcMs}ms, replyCount live invalidation on post/trash/restore)`,
    )
  }

  // -------------------------------------------------------------------------
  // 4. Multi-Agent @mention Seminar Relay & Depth >= 3 Circuit Breaker
  // -------------------------------------------------------------------------
  {
    const seminar = await rpc('chat.create', {
      name: 'Adversarial Hypothesis Seminar',
      members: [alpha.id, beta.id, gamma.id],
      ownerId: alpha.id,
      clientRequestId: 'seminar-relay-group',
    })

    // Non-member mention must be rejected cleanly
    await deny(
      'chat.post',
      { id: seminar.id, text: 'Invalid outsider mention', mentions: [outsider.id], clientMessageId: 'bad-mention' },
      alphaTok,
    )

    // Muted member must not become a workTarget even when mentioned
    await rpc('chat.mute', { id: seminar.id, member: gamma.id, muted: true })

    // Human kickoff message (sequence 1)
    const humanPrompt = await rpc('chat.send', {
      id: seminar.id,
      text: 'Kick off peer falsification seminar',
      mentions: [alpha.id],
      clientMessageId: 'seminar-kickoff',
    })
    await f.received(alpha.id, 'Kick off peer falsification seminar')

    // Relay Depth 0 (< 3): Peer Employee Alpha replies to Human and @mentions Peer Employee Beta & Muted Gamma + self
    const relay1 = await rpc(
      'chat.post',
      {
        id: seminar.id,
        replyTo: humanPrompt.id,
        kind: 'summary',
        text: 'Hypothesis v1 proposed; @Beta please attempt falsification',
        mentions: [alpha.id, beta.id, gamma.id],
        clientMessageId: 'relay-depth-0',
      },
      alphaTok,
    )
    const betaDeliv1 = relay1.deliveries.find((d) => d.employeeId === beta.id)
    const gammaDeliv1 = relay1.deliveries.find((d) => d.employeeId === gamma.id)
    assert.equal(betaDeliv1.mode, 'work', 'Depth 0: ready unmuted peer Beta must receive mode=work')
    assert.equal(gammaDeliv1.mode, 'awareness', 'Muted member Gamma must remain awareness')
    assert.equal(
      relay1.deliveries.some((d) => d.employeeId === alpha.id),
      false,
      'Sender Alpha must not deliver to self',
    )
    // Verify Peer Employee Beta actually executes the routed work turn without Supervisor privileges!
    await f.received(beta.id, 'Hypothesis v1 proposed; @Beta please attempt falsification')

    // Relay Depth 1 (< 3): Beta replies to Alpha's message and @mentions Alpha
    const relay2 = await rpc(
      'chat.post',
      {
        id: seminar.id,
        replyTo: relay1.id,
        kind: 'question',
        text: 'Counter-example found on boundary case; @Alpha revise',
        mentions: [alpha.id],
        clientMessageId: 'relay-depth-1',
      },
      betaTok,
    )
    assert.equal(
      relay2.deliveries.find((d) => d.employeeId === alpha.id).mode,
      'work',
      'Depth 1: Alpha must receive mode=work',
    )
    await f.received(alpha.id, 'Counter-example found on boundary case; @Alpha revise')

    // Relay Depth 2 (< 3): Alpha replies to Beta's message and @mentions Beta
    const relay3 = await rpc(
      'chat.post',
      {
        id: seminar.id,
        replyTo: relay2.id,
        kind: 'result',
        text: 'Boundary constraint tightened; @Beta final check',
        mentions: [beta.id],
        clientMessageId: 'relay-depth-2',
      },
      alphaTok,
    )
    assert.equal(
      relay3.deliveries.find((d) => d.employeeId === beta.id).mode,
      'work',
      'Depth 2: Beta must still receive mode=work',
    )
    await f.received(beta.id, 'Boundary constraint tightened; @Beta final check')

    // Relay Depth 3 (>= 3): Beta replies to relay3 and @mentions Alpha -> CIRCUIT BREAKER MUST DOWNGRADE TO AWARENESS!
    const relay4 = await rpc(
      'chat.post',
      {
        id: seminar.id,
        replyTo: relay3.id,
        kind: 'decision',
        text: 'Confirmed; attempting 4th bot-to-bot @Alpha ping',
        mentions: [alpha.id],
        clientMessageId: 'relay-depth-3-breaker',
      },
      betaTok,
    )
    assert.deepEqual(relay4.mentions, [alpha.id], 'Explicit mention metadata is preserved on the message')
    assert.equal(
      relay4.deliveries.find((d) => d.employeeId === alpha.id).mode,
      'awareness',
      'Depth >= 3 circuit breaker MUST automatically downgrade delivery mode to awareness to prevent infinite Bot loops',
    )

    // Operator intervention resets consecutive agentRelayDepth back to 0!
    const humanFollowup = await rpc('chat.send', {
      id: seminar.id,
      replyTo: relay4.id,
      text: 'Human moderator approves next round',
      mentions: [alpha.id],
      clientMessageId: 'human-reset-turn',
    })
    const relayAfterReset = await rpc(
      'chat.post',
      {
        id: seminar.id,
        replyTo: humanFollowup.id,
        kind: 'summary',
        text: 'Fresh round after human intervention; @Beta check',
        mentions: [beta.id],
        clientMessageId: 'relay-after-human-reset',
      },
      alphaTok,
    )
    assert.equal(
      relayAfterReset.deliveries.find((d) => d.employeeId === beta.id).mode,
      'work',
      'Human reply resets consecutive agentRelayDepth back to 0',
    )
    await f.received(beta.id, 'Fresh round after human intervention; @Beta check')

    // 4b. MCP aexus_bot_api schema contract, CLI bin/agents --mentions, & Discussion Tool mentions schema
    const apiContractBundle = bundleModule('src/main/api-contract.ts', 'api-contract-check.cjs')
    const discToolBundle = bundleModule('src/main/discussion-tool.ts', 'disc-tool-check.cjs')
    const { createRequire } = await import('node:module')
    const localReq = createRequire(import.meta.url)
    const { validateApiArguments } = localReq(apiContractBundle)
    const { DISCUSSION_TOOL } = localReq(discToolBundle)
    validateApiArguments('chat.post', {
      id: seminar.id,
      text: 'MCP schema check with mentions',
      mentions: [beta.id],
      kind: 'summary',
    })
    assert.throws(() =>
      validateApiArguments('chat.post', {
        id: seminar.id,
        text: 'Invalid empty mention',
        mentions: [''],
      }),
    )
    assert.ok(DISCUSSION_TOOL.inputSchema.properties.mentions, 'DISCUSSION_TOOL must declare optional mentions array')

    const cliPostParse = spawnSync(
      process.execPath,
      [
        path.join(root, 'bin', 'agents'),
        'chat',
        'post',
        seminar.id,
        '--text',
        'CLI mention check',
        '--mentions',
        JSON.stringify([beta.id]),
        '--kind',
        'question',
        '--json',
      ],
      { cwd: root, env: { ...process.env, AEXUS_BOT_PARSE_ONLY: '1' }, encoding: 'utf8' },
    )
    assert.equal(cliPostParse.status, 0, cliPostParse.stderr)
    const parsedCliPost = JSON.parse(cliPostParse.stdout.trim())
    assert.equal(parsedCliPost.cmd, 'chat.post')
    assert.deepEqual(parsedCliPost.args.mentions, [beta.id])

    // 4c. Loop Bypass Path #1: Omitted replyTo Bot-to-Bot ping-pong MUST break at >= 3 turns
    const noReplyGroup = await rpc('chat.create', {
      name: 'Omitted ReplyTo Loop Guard',
      members: [alpha.id, beta.id],
      ownerId: alpha.id,
      clientRequestId: 'no-replyto-loop-group',
    })
    await rpc('chat.send', {
      id: noReplyGroup.id,
      text: 'Start omitted-replyTo test',
      mentions: [alpha.id],
      clientMessageId: 'nr-human-0',
    })
    const nr1 = await rpc('chat.post', { id: noReplyGroup.id, text: 'No-replyTo ping 1', mentions: [beta.id], clientMessageId: 'nr-1' }, alphaTok)
    const nr2 = await rpc('chat.post', { id: noReplyGroup.id, text: 'No-replyTo pong 2', mentions: [alpha.id], clientMessageId: 'nr-2' }, betaTok)
    const nr3 = await rpc('chat.post', { id: noReplyGroup.id, text: 'No-replyTo ping 3', mentions: [beta.id], clientMessageId: 'nr-3' }, alphaTok)
    const nr4 = await rpc('chat.post', { id: noReplyGroup.id, text: 'No-replyTo pong 4 must downgrade', mentions: [alpha.id], clientMessageId: 'nr-4' }, betaTok)
    assert.equal(nr1.deliveries.find((d) => d.employeeId === beta.id).mode, 'work')
    assert.equal(nr2.deliveries.find((d) => d.employeeId === alpha.id).mode, 'work')
    assert.equal(nr3.deliveries.find((d) => d.employeeId === beta.id).mode, 'work')
    assert.equal(nr4.deliveries.find((d) => d.employeeId === alpha.id).mode, 'awareness', 'Omitted replyTo 4th agent turn must downgrade to awareness')

    // 4d. Loop Bypass Path #2: Star-reply anchored to root human message MUST break at >= 3 turns
    const starHuman = await rpc('chat.send', {
      id: noReplyGroup.id,
      text: 'Human root for star-reply test',
      mentions: [alpha.id],
      clientMessageId: 'star-human-root',
    })
    const sr1 = await rpc('chat.post', { id: noReplyGroup.id, replyTo: starHuman.id, text: 'Star reply 1', mentions: [beta.id], clientMessageId: 'sr-1' }, alphaTok)
    const sr2 = await rpc('chat.post', { id: noReplyGroup.id, replyTo: starHuman.id, text: 'Star reply 2', mentions: [alpha.id], clientMessageId: 'sr-2' }, betaTok)
    const sr3 = await rpc('chat.post', { id: noReplyGroup.id, replyTo: starHuman.id, text: 'Star reply 3', mentions: [beta.id], clientMessageId: 'sr-3' }, alphaTok)
    const sr4 = await rpc('chat.post', { id: noReplyGroup.id, replyTo: starHuman.id, text: 'Star reply 4 must downgrade', mentions: [alpha.id], clientMessageId: 'sr-4' }, betaTok)
    assert.equal(sr1.deliveries.find((d) => d.employeeId === beta.id).mode, 'work')
    assert.equal(sr2.deliveries.find((d) => d.employeeId === alpha.id).mode, 'work')
    assert.equal(sr3.deliveries.find((d) => d.employeeId === beta.id).mode, 'work')
    assert.equal(sr4.deliveries.find((d) => d.employeeId === alpha.id).mode, 'awareness', 'Star-reply to root human message 4th agent turn must downgrade to awareness')

    // 4e. Upward Privilege Escalation Guard: ordinary employee @secretary / @governor / @manager downgrades to awareness!
    const hierarchyGroup = await rpc('chat.create', {
      name: 'Hierarchy Boundary Seminar',
      members: [secretary.id, governor.id, manager.id, alpha.id, beta.id],
      ownerId: secretary.id,
      clientRequestId: 'hierarchy-guard-group',
    })
    const upwardAttempt = await rpc(
      'chat.post',
      {
        id: hierarchyGroup.id,
        kind: 'question',
        text: 'Ordinary employee pinging peers and superiors',
        mentions: [secretary.id, governor.id, manager.id, beta.id],
        clientMessageId: 'upward-escalation-attempt',
      },
      alphaTok,
    )
    assert.equal(upwardAttempt.deliveries.find((d) => d.employeeId === beta.id).mode, 'work', 'Peer employee Beta receives work')
    assert.equal(upwardAttempt.deliveries.find((d) => d.employeeId === secretary.id).mode, 'awareness', 'Ordinary employee @secretary MUST downgrade to awareness')
    assert.equal(upwardAttempt.deliveries.find((d) => d.employeeId === governor.id).mode, 'awareness', 'Ordinary employee @governor MUST downgrade to awareness')
    assert.equal(upwardAttempt.deliveries.find((d) => d.employeeId === manager.id).mode, 'awareness', 'Ordinary employee @manager MUST downgrade to awareness')

    // Secretary has full control over subordinates and CAN dispatch work via @mention
    const downwardAuthorized = await rpc(
      'chat.post',
      {
        id: hierarchyGroup.id,
        kind: 'decision',
        text: 'Secretary dispatching authorized work',
        mentions: [governor.id, manager.id, alpha.id],
        clientMessageId: 'secretary-downward-dispatch',
      },
      secTok,
    )
    assert.equal(downwardAuthorized.deliveries.find((d) => d.employeeId === governor.id).mode, 'work')
    assert.equal(downwardAuthorized.deliveries.find((d) => d.employeeId === manager.id).mode, 'work')
    assert.equal(downwardAuthorized.deliveries.find((d) => d.employeeId === alpha.id).mode, 'work')

    pass(
      'chat.post mentions schema/CLI/tool contract, omitted-replyTo & star-reply loop breakers, and upward @secretary/@governor/@manager downgrade guard verified',
    )
  }

  // -------------------------------------------------------------------------
  // 5. Workbench Live sessionId Resolution & Mission Notebook Event Schedule Passthrough
  // -------------------------------------------------------------------------
  {
    await f.until(async () => !(await f.status(beta.id))?.busy, 'beta idle after seminar relay')
    // 5a. Workbench capture resolves liveSessionId from cardId AND accepts liveSessionId directly
    const holdFile = path.join(f.control, `${beta.id}.hold-user`)
    const approvalFile = path.join(f.control, `${beta.id}.board-approval`)
    fs.writeFileSync(holdFile, '')
    fs.writeFileSync(approvalFile, '')
    try {
      await rpc('session.send', { employee: beta.id, text: 'Hold workbench for live sessionId inspection' }, secTok)
      const liveSt = await f.until(async () => {
        const s = await f.status(beta.id)
        return s?.busy && s?.waitingApproval && s?.sessionId ? s : null
      }, 'beta busy + waitingApproval')
      assert.notEqual(liveSt.sessionId, beta.id)
      await rpc('session.enqueue', { employee: beta.id, text: 'Pending follow-up item' }, secTok)

      const capByCard = await rpc('capture.employee-state', { employee: beta.id }, secTok)
      assert.equal(capByCard.state.employeeId, beta.id)
      assert.equal(capByCard.state.sessionId, liveSt.sessionId)
      assert.equal(capByCard.state.online, true)
      assert.equal(capByCard.state.busy, true)
      assert.equal(capByCard.state.approvals, 1)
      assert.ok(capByCard.state.queueCount >= 1)

      const capByLiveSession = await rpc('capture.employee-state', { employee: liveSt.sessionId }, secTok)
      assert.equal(capByLiveSession.state.employeeId, beta.id)
      assert.equal(capByLiveSession.state.sessionId, liveSt.sessionId)
      assert.equal(capByLiveSession.state.approvals, 1)

      // Direct internal call with NaN width (e.g. Number('abc')) falls back cleanly to 920px
      const wbSrc = fs.readFileSync(path.join(root, 'src/main/visual/capture-workbench.ts'), 'utf8')
      assert.match(wbSrc, /Number\.isFinite\(rawWidth\)\s*\?\s*Math\.round\(rawWidth\)\s*:\s*920/)
    } finally {
      fs.rmSync(holdFile, { force: true })
      fs.rmSync(approvalFile, { force: true })
      const liveSt = await f.status(beta.id)
      if (liveSt?.sessionId) await f.request(secTok, 'session.interrupt', { id: liveSt.sessionId })
    }

    // 5b. Mission Notebook schedule_create lossless passthrough for monitor.output, channel.posted, news.arrived, message.received, session.completed
    const srcRes = await rpc(
      'channel.source-add',
      { plugin: 'telegram', targetId: 'perf-tg-src', locator: 'perf_news', name: 'Perf Channel' },
      secTok,
    )
    const channelId = srcRes.channelId
    await rpc(
      'governance.matrix',
      { operation: 'grant', employee: alpha.id, module: 'channel', resourceId: channelId },
      secTok,
    )
    const mon = await rpc(
      'monitor.create',
      { name: 'Micro-Experiment Probe', program: [process.execPath, '-e', 'process.exit(0)'] },
      alphaTok,
    )
    const watchGroup = await rpc('chat.create', {
      name: 'Notebook Event Group',
      members: [alpha.id],
      ownerId: alpha.id,
      clientRequestId: 'nb-event-group',
    })

    const nbPage = await rpc('notebook.call', {
      method: 'page.create',
      params: { title: 'Event Automation Hub', color: 'white' },
    })
    const btnBlock = await rpc('notebook.call', {
      method: 'button.create',
      params: {
        pageId: nbPage.id,
        label: 'Register All Event Schedules',
        actions: [
          {
            id: 'step_mon',
            type: 'schedule',
            target: nbPage.id,
            title: 'NB Monitor Output Trigger',
            employeeId: alpha.id,
            prompt: 'Inspect probe output',
            scheduleKind: 'event',
            eventName: 'monitor.output',
            eventMonitorId: mon.id,
            eventCooldownSeconds: 15,
          },
          {
            id: 'step_ch_post',
            type: 'schedule',
            target: nbPage.id,
            title: 'NB Channel Posted Trigger',
            employeeId: alpha.id,
            prompt: 'Inspect channel post',
            scheduleKind: 'event',
            eventName: 'channel.posted',
            eventChannelId: channelId,
            eventCooldownSeconds: 25,
          },
          {
            id: 'step_news',
            type: 'schedule',
            target: nbPage.id,
            title: 'NB News Arrived Trigger',
            employeeId: alpha.id,
            prompt: 'Synthesize arrived news',
            scheduleKind: 'event',
            eventName: 'news.arrived',
            eventChannelId: channelId,
            eventCooldownSeconds: 45,
          },
          {
            id: 'step_msg',
            type: 'schedule',
            target: nbPage.id,
            title: 'NB Message Received Trigger',
            employeeId: alpha.id,
            prompt: 'Handle group arrival',
            scheduleKind: 'event',
            eventName: 'message.received',
            eventConversation: `group:${watchGroup.id}`,
            eventCooldownSeconds: 10,
          },
          {
            id: 'step_sess',
            type: 'schedule',
            target: nbPage.id,
            title: 'NB Session Completed Trigger',
            employeeId: secretary.id,
            prompt: 'Audit completed session',
            scheduleKind: 'event',
            eventName: 'session.completed',
            eventEmployeeId: alpha.id,
            eventCooldownSeconds: 0,
          },
        ],
      },
    })
    await rpc('notebook.call', {
      method: 'button.run',
      params: { pageId: nbPage.id, blockId: btnBlock.blockId },
    })

    const jobs = await rpc('schedule.list', { source: `notebook:${nbPage.id}` })
    assert.equal(jobs.length, 5, 'All 5 event schedule variants must be created in Core Scheduler')

    const byName = new Map(jobs.map((j) => [j.name, j]))
    assert.equal(byName.get('NB Monitor Output Trigger').rule.event, 'monitor.output')
    assert.equal(byName.get('NB Monitor Output Trigger').rule.monitorId, mon.id)
    assert.equal(byName.get('NB Monitor Output Trigger').rule.cooldownSeconds, 15)

    assert.equal(byName.get('NB Channel Posted Trigger').rule.event, 'channel.posted')
    assert.ok(byName.get('NB Channel Posted Trigger').rule.channelId)
    assert.equal(byName.get('NB Channel Posted Trigger').rule.cooldownSeconds, 25)

    assert.equal(byName.get('NB News Arrived Trigger').rule.event, 'news.arrived')
    assert.equal(byName.get('NB News Arrived Trigger').rule.channelIds?.length, 1)
    assert.equal(byName.get('NB News Arrived Trigger').rule.cooldownSeconds, 45)

    assert.equal(byName.get('NB Message Received Trigger').rule.event, 'message.received')
    assert.equal(byName.get('NB Message Received Trigger').rule.conversation, `group:${watchGroup.id}`)
    assert.equal(byName.get('NB Message Received Trigger').rule.cooldownSeconds, 10)

    assert.equal(byName.get('NB Session Completed Trigger').rule.event, 'session.completed')
    assert.equal(byName.get('NB Session Completed Trigger').rule.employeeId, alpha.id)
    assert.equal(byName.get('NB Session Completed Trigger').rule.cooldownSeconds, 0)

    await rpc('monitor.remove', { id: mon.id }, alphaTok).catch(() => {})
    pass(
      'capture-workbench resolves live sessionId accurately and mission-notebook schedule_create forwards monitorId/channelId/conversation/employeeId/cooldownSeconds losslessly',
    )
  }

  // -------------------------------------------------------------------------
  // 6. Cross-Modal 4-in-1 Study Note Provenance Persistence (study.cjs & schema.json)
  // -------------------------------------------------------------------------
  {
    const createdSet = await rpc('reader.call', {
      method: 'study.create',
      params: { title: 'Cross-Modal Provenance Set', description: '4-facet trace durability check' },
    })
    const traceInput = {
      documentId: 'doc_arxiv_2611_00001',
      page: 14,
      section: 3,
      quote: 'Morphogenetic gradients converge within 128 steps.',
      quoteOffset: 24,
      channelId: 'ch_arxiv_cs_ai',
      channelPostId: 'np_post_8899',
      channelName: 'arXiv CS.AI Feed',
      author: 'Turing et al.',
      url: 'https://arxiv.org/abs/2611.00001',
      conversation: 'group:cg_11111111-2222-3333-4444-555555555555',
      conversationTitle: 'Hypothesis Tribunal',
      messageId: 'gm_msg_998877',
      missionPageId: 'page_exp_spec_42',
      missionBlockId: 'blk_hypothesis_07',
      missionPageTitle: 'VM-14 Pre-Registered Spec',
    }
    const afterNote = await rpc('reader.call', {
      method: 'study.note.create',
      params: {
        setId: createdSet.id,
        expectedRevision: createdSet.revision,
        title: 'Unified Falsifiable Claim #1',
        text: 'Primary claim body from cross-source synthesis.',
        note: 'Supplementary methodological critique & experimental parameters.',
        color: 'teal',
        tags: ['hypothesis', 'vm-14'],
        trace: traceInput,
      },
    })
    assert.ok(afterNote.lastInsertedCard, 'study.note.create must populate set.lastInsertedCard')
    const createdCard = afterNote.cards.find((c) => c.id === afterNote.lastInsertedCard)
    assert.ok(createdCard, 'lastInsertedCard must match newly created card UUID')
    assert.equal(createdCard.note, 'Supplementary methodological critique & experimental parameters.')
    assert.deepEqual(createdCard.trace, traceInput)

    // Over-limit note (> 20000 chars) must be rejected cleanly by study.note.create
    await deny('reader.call', {
      method: 'study.note.create',
      params: {
        setId: createdSet.id,
        expectedRevision: afterNote.revision,
        title: 'Oversized Note',
        note: 'x'.repeat(20001),
      },
    })

    // Restart Core and verify 100% durable persistence of note, trace, and lastInsertedCard on disk
    await f.stop()
    await f.start()

    const reloadedSet = await rpc('reader.call', {
      method: 'study.get',
      params: { setId: createdSet.id },
    })
    assert.equal(reloadedSet.lastInsertedCard, createdCard.id)
    const reloadedCard = reloadedSet.cards.find((c) => c.id === createdCard.id)
    assert.ok(reloadedCard)
    assert.equal(reloadedCard.title, 'Unified Falsifiable Claim #1')
    assert.equal(reloadedCard.text, 'Primary claim body from cross-source synthesis.')
    assert.equal(reloadedCard.note, 'Supplementary methodological critique & experimental parameters.')
    assert.deepEqual(reloadedCard.trace, traceInput)

    // Verify study.cards.query searches across the persisted note field as well
    const queried = await rpc('reader.call', {
      method: 'study.cards.query',
      params: { setId: createdSet.id, query: 'methodological critique' },
    })
    assert.equal(queried.cards.length, 1)
    assert.equal(queried.cards[0].id, createdCard.id)

    // 6b. Surrogate-pair code-point truncation, trace.url scheme validation, study.card.update trace, & study.notes.batchCreate
    const readerSchemaJson = JSON.parse(fs.readFileSync(path.join(root, 'resources', 'library-reader', 'schema.json'), 'utf8'))
    const noteCreateCmd = readerSchemaJson.commands.find((c) => c.method === 'study.note.create')
    const cardUpdateCmd = readerSchemaJson.commands.find((c) => c.method === 'study.card.update')
    const batchCreateCmd = readerSchemaJson.commands.find((c) => c.method === 'study.notes.batchCreate')
    assert.equal(Object.keys(noteCreateCmd.options.trace.properties).length, 16, 'study.note.create trace schema must declare all 16 fields including quoteOffset')
    assert.equal(Object.keys(cardUpdateCmd.options.trace.properties).length, 16, 'study.card.update trace schema must declare all 16 fields including quoteOffset')
    assert.ok(batchCreateCmd, 'schema.json must declare study.notes.batchCreate')
    assert.equal(Object.keys(batchCreateCmd.options.items.items.properties.trace.properties).length, 16, 'study.notes.batchCreate item trace schema must declare all 16 fields including quoteOffset')

    // Reject dangerous URL schemes in trace.url
    await deny('reader.call', {
      method: 'study.note.create',
      params: {
        setId: createdSet.id,
        expectedRevision: reloadedSet.revision,
        title: 'Bad JS URL',
        trace: { url: 'javascript:alert(1)' },
      },
    })
    await deny('reader.call', {
      method: 'study.note.create',
      params: {
        setId: createdSet.id,
        expectedRevision: reloadedSet.revision,
        title: 'Bad File URL',
        trace: { url: 'file:///etc/passwd' },
      },
    })

    // Surrogate-pair safe truncation on astral code points (Emoji / math symbols)
    const astralAuthor = '🧪🔬🧬'.repeat(90) // 270 code points (540 UTF-16 code units)
    const afterEmojiNote = await rpc('reader.call', {
      method: 'study.note.create',
      params: {
        setId: createdSet.id,
        expectedRevision: reloadedSet.revision,
        title: 'Surrogate Safe Note',
        trace: {
          author: astralAuthor,
          quoteOffset: 37.9,
          url: 'aexus://notebook/page_surrogate_check',
        },
      },
    })
    const emojiCard = afterEmojiNote.cards.find((c) => c.id === afterEmojiNote.lastInsertedCard)
    assert.equal(Array.from(emojiCard.trace.author).length, 200, 'Code-point truncation must retain exact 200 astral code points')
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiCard.trace.author), false, 'Zero lone surrogates allowed')
    assert.equal(emojiCard.trace.quoteOffset, 37, 'study.cjs normalizeTrace must Math.floor valid quoteOffset')
    assert.equal(emojiCard.trace.url, 'aexus://notebook/page_surrogate_check')

    // study.card.update supports updating trace and clearing trace via null
    const afterTraceUpdate = await rpc('reader.call', {
      method: 'study.card.update',
      params: {
        setId: createdSet.id,
        expectedRevision: afterEmojiNote.revision,
        cardId: emojiCard.id,
        trace: { missionPageId: 'page_updated_99', url: 'https://example.org/paper' },
      },
    })
    assert.deepEqual(afterTraceUpdate.cards.find((c) => c.id === emojiCard.id).trace, {
      missionPageId: 'page_updated_99',
      url: 'https://example.org/paper',
    })
    const afterTraceClear = await rpc('reader.call', {
      method: 'study.card.update',
      params: {
        setId: createdSet.id,
        expectedRevision: afterTraceUpdate.revision,
        cardId: emojiCard.id,
        trace: null,
      },
    })
    assert.equal(afterTraceClear.cards.find((c) => c.id === emojiCard.id).trace, undefined, 'trace: null must clear card.trace')

    // study.notes.batchCreate atomically builds an entire MindMap subtree in 1 transaction
    await deny('reader.call', {
      method: 'study.notes.batchCreate',
      params: {
        setId: createdSet.id,
        expectedRevision: afterTraceClear.revision,
        items: [
          { clientId: 'child_first', parentClientId: 'missing_forward_root', title: 'Invalid Forward Ref' },
          { clientId: 'missing_forward_root', title: 'Root Declared Too Late' },
        ],
      },
    })

    const afterBatchTree = await rpc('reader.call', {
      method: 'study.notes.batchCreate',
      params: {
        setId: createdSet.id,
        expectedRevision: afterTraceClear.revision,
        items: [
          {
            clientId: 'root',
            title: 'Batch Subtree Root',
            text: 'Synthesized from 120-block Notebook page',
            color: 'blue',
            tags: ['batch-root'],
            trace: { missionPageId: 'page_120', missionPageTitle: 'Master Blueprint', url: 'aexus://mission/page_120' },
          },
          {
            clientId: 'branch_a',
            parentClientId: 'root',
            title: 'Branch A · Thermodynamics',
            note: 'Energy dissipation bound',
            color: 'green',
          },
          {
            clientId: 'leaf_a1',
            parentClientId: 'branch_a',
            title: 'Leaf A1 · Landauer Limit',
            text: 'kT ln 2 per bit',
          },
          {
            clientId: 'branch_b',
            parentClientId: 'root',
            title: 'Branch B · Falsification Protocol',
            color: 'orange',
          },
        ],
      },
    })
    assert.equal(afterBatchTree.revision, afterTraceClear.revision + 1, 'Batch subtree creation must commit in a single revision bump')
    const batchRoot = afterBatchTree.cards.find((c) => c.title === 'Batch Subtree Root')
    const branchA = afterBatchTree.cards.find((c) => c.title === 'Branch A · Thermodynamics')
    const leafA1 = afterBatchTree.cards.find((c) => c.title === 'Leaf A1 · Landauer Limit')
    const branchB = afterBatchTree.cards.find((c) => c.title === 'Branch B · Falsification Protocol')
    assert.ok(batchRoot && branchA && leafA1 && branchB)
    assert.equal(afterBatchTree.lastInsertedCard, batchRoot.id, 'lastInsertedCard must record first/root batch node ID')
    assert.equal(batchRoot.parentId, null)
    assert.equal(branchA.parentId, batchRoot.id)
    assert.equal(leafA1.parentId, branchA.id)
    assert.equal(branchB.parentId, batchRoot.id)

    pass(
      'study.cjs surrogate-safe truncation, trace.url scheme check, study.card.update trace, and study.notes.batchCreate atomic subtree creation verified',
    )
  }

  // -------------------------------------------------------------------------
  // 7. Scheduler Shutdown Drain Race & Repeated startScheduler() Timer Handle Guard
  // -------------------------------------------------------------------------
  {
    const schedHome = path.join(scratch, 'sched-race-home')
    const schedWork = path.join(scratch, 'sched-race-work')
    fs.mkdirSync(schedHome, { recursive: true })
    fs.mkdirSync(schedWork, { recursive: true })

    const mockExecPath = path.join(scratch, 'mock-sched-execute.ts')
    fs.writeFileSync(
      mockExecPath,
      `
      export async function executeTask(_action: any, _owner: string, signal: AbortSignal, opened: (id: string) => void) {
        opened('sess_mock_active');
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener('abort', () => {
            setTimeout(() => reject(signal.reason ?? new Error('aborted')), 15);
          }, { once: true });
        });
      }
      `,
    )

    const schedBundle = path.join(scratch, 'sched-race-bundle.cjs')
    await build({
      stdin: {
        contents: `
          export { startScheduler, stopScheduler, scheduleRequest } from './src/main/scheduler/service';
          export { patchSession } from './src/main/store';
          export { operatorContext, withCaller } from './src/main/authorization';
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: schedBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      plugins: [
        {
          name: 'mock-scheduler-execute',
          setup(b) {
            b.onResolve({ filter: /^\.\/execute$/ }, (args) =>
              args.importer.includes('scheduler') ? { path: mockExecPath } : null,
            )
          },
        },
      ],
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    const schedScript = path.join(scratch, 'run-sched-race-test.cjs')
    fs.writeFileSync(
      schedScript,
      `
      'use strict';
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const fsp = require('node:fs/promises');
      const path = require('node:path');

      const runsPath = path.join(${JSON.stringify(schedHome)}, 'schedule-runs.jsonl');
      const origAppendFile = fsp.appendFile.bind(fsp);
      const origAppendSync = fs.appendFileSync.bind(fs);
      let postStopWrites = 0;
      let stopped = false;

      // Slow down async appendFile (> 20ms runFlushTimer) to deterministically trigger the stopScheduler() chain race
      fsp.appendFile = async function(target, data, opts) {
        if (stopped && String(target) === runsPath) postStopWrites += 1;
        if (String(target) === runsPath) {
          await new Promise((r) => setTimeout(r, 45));
        }
        return origAppendFile(target, data, opts);
      };
      fs.appendFileSync = function(target, data, opts) {
        if (stopped && String(target) === runsPath) postStopWrites += 1;
        return origAppendSync(target, data, opts);
      };

      const origSetInterval = global.setInterval;
      const origClearInterval = global.clearInterval;
      const origSetTimeout = global.setTimeout;
      const origClearTimeout = global.clearTimeout;
      const liveTickTimers = new Set();
      const liveLongTimeouts = new Set();
      let schedulerTimerRefViolations = 0;
      global.setInterval = function(fn, ms, ...rest) {
        const handle = origSetInterval(fn, ms, ...rest);
        if (ms === 250) {
          liveTickTimers.add(handle);
          queueMicrotask(() => {
            if (liveTickTimers.has(handle) && typeof handle.hasRef === 'function' && handle.hasRef()) {
              schedulerTimerRefViolations += 1;
            }
          });
        }
        return handle;
      };
      global.clearInterval = function(handle) {
        liveTickTimers.delete(handle);
        return origClearInterval(handle);
      };
      global.setTimeout = function(fn, ms, ...rest) {
        const handle = origSetTimeout(fn, ms, ...rest);
        if (ms >= 1000) {
          liveLongTimeouts.add(handle);
          queueMicrotask(() => {
            if (liveLongTimeouts.has(handle) && typeof handle.hasRef === 'function' && handle.hasRef()) {
              schedulerTimerRefViolations += 1;
            }
          });
        }
        return handle;
      };
      global.clearTimeout = function(handle) {
        liveLongTimeouts.delete(handle);
        return origClearTimeout(handle);
      };

      const mod = require(${JSON.stringify(schedBundle)});
      const asOp = (fn) => mod.withCaller(mod.operatorContext(), fn);

      (async () => {
        asOp(() => {
          mod.patchSession('emp_sched_1', {
            title: 'Scheduler Worker',
            engine: 'codex',
            kind: 'worker',
            workspaceMode: 'local',
            cwd: path.join(${JSON.stringify(schedWork)}, 'emp_sched_1'),
            managementRole: 'employee',
            initialization: { status: 'ready' },
            createdAt: Date.now(),
          });
        });

        // 7a. Repeated startScheduler() calls must clear previous interval timer (no handle leak)
        mod.startScheduler(() => {});
        mod.startScheduler(() => {});
        mod.startScheduler(() => {});
        assert.equal(liveTickTimers.size, 1, 'Repeated startScheduler() must keep exactly 1 active 250ms tick interval');

        // 7b. Active run abort + >20ms runWriteChain drain: all run logs synchronously persisted BEFORE stopScheduler() resolves
        const job = await asOp(() =>
          mod.scheduleRequest('create', {
            spec: {
              name: 'Shutdown Race Probe',
              action: { type: 'agent', employeeId: 'emp_sched_1', prompt: 'Hold until shutdown' },
              afterSeconds: 3600,
            },
          }),
        );
        const startedRun = await asOp(() => mod.scheduleRequest('run', { id: job.id }));
        assert.equal(startedRun.status, 'running');
        await Promise.resolve();
        for (const h of liveTickTimers) {
          assert.equal(h.hasRef(), false, 'Scheduler 250ms tick interval must have hasRef() === false');
        }
        assert.ok(liveLongTimeouts.size >= 1, 'Active scheduled run must arm execution timeout timer');
        for (const h of liveLongTimeouts) {
          assert.equal(h.hasRef(), false, 'Scheduler task timeout timer must have hasRef() === false');
        }

        // Wait 25ms so the initial 'running' record flush enters slow (45ms) fsp.appendFile on runWriteChain
        await new Promise((r) => origSetTimeout(r, 25));

        // Now stopScheduler() aborts active run (finish() -> saveRun() arms 20ms runFlushTimer while 45ms runWriteChain is still in flight!)
        await mod.stopScheduler();
        stopped = true;

        assert.equal(schedulerTimerRefViolations, 0, 'Zero scheduler timers may remain ref-ed on the event loop');
        assert.equal(liveTickTimers.size, 0, 'stopScheduler() must clear the 250ms tick interval');
        assert.equal(liveLongTimeouts.size, 0, 'stopScheduler() must clear all active task execution timeout timers');
        assert.ok(fs.existsSync(runsPath), 'schedule-runs.jsonl must exist immediately upon stopScheduler() return');
        const linesAtStop = fs.readFileSync(runsPath, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l));
        const finalRecord = linesAtStop.filter((r) => r.id === startedRun.id).at(-1);
        assert.ok(finalRecord, 'Run record must be present in schedule-runs.jsonl immediately upon stopScheduler() return');
        assert.equal(finalRecord.status, 'cancelled', 'Final cancelled status must already be flushed to disk when stopScheduler() returns');

        // Wait 80ms after stopScheduler() returned to prove ZERO background trailing writes occur
        const bytesAtStop = fs.statSync(runsPath).size;
        await new Promise((r) => origSetTimeout(r, 80));
        assert.equal(postStopWrites, 0, 'Zero async/sync writes to schedule-runs.jsonl may occur after stopScheduler() resolves');
        assert.equal(fs.statSync(runsPath).size, bytesAtStop, 'schedule-runs.jsonl byte size must not mutate after stopScheduler()');
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
      `,
    )

    const schedRun = spawnSync(process.execPath, [schedScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HIDDEN: '1',
        AEXUS_BOT_HOME: schedHome,
        AEXUS_BOT_WORKSPACES: schedWork,
        AEXUS_BOT_EMPLOYEE_WORKSPACES: schedWork,
      },
    })
    assert.equal(schedRun.status, 0, `Scheduler shutdown race test failed:\n${schedRun.stderr || schedRun.stdout}`)
    pass(
      'startScheduler() prevents duplicate interval handle leaks and stopScheduler() drains multi-hop runWriteChain + flushes cancelled runs synchronously with zero post-stop I/O',
    )
  }

  // =========================================================================
  // 8. library/search-index.ts Shutdown Generation Barrier, InFlight Drain & WAL Truncate
  // =========================================================================
  {
    const libSearchBundle = bundleModule('src/main/library/search-index.ts', 'lib-search-index-bench.cjs')
    const libHome = path.join(scratch, 'lib-index-home')
    const libWork = path.join(scratch, 'lib-index-work')
    const libRootStat = path.join(libWork, 'root-stat-phase')
    const libRootMid = path.join(libWork, 'root-mid-traversal')
    fs.mkdirSync(libHome, { recursive: true })
    fs.mkdirSync(libRootStat, { recursive: true })
    fs.mkdirSync(libRootMid, { recursive: true })

    for (let i = 0; i < 24; i++) {
      fs.writeFileSync(path.join(libRootStat, `stat_doc_${i}.md`), `# Stat Probe ${i}\nstat_phase_marker_${i}\n`)
    }
    for (let d = 0; d < 8; d++) {
      const sub = path.join(libRootMid, `dir_${d}`)
      fs.mkdirSync(sub, { recursive: true })
      for (let i = 0; i < 40; i++) {
        const idx = d * 40 + i
        fs.writeFileSync(path.join(sub, `note_${String(idx).padStart(3, '0')}.md`), `# Research Note ${idx}\nquantum_token_${idx}\n`)
      }
    }

    const libRaceScript = path.join(scratch, 'run-lib-search-race.cjs')
    fs.writeFileSync(
      libRaceScript,
      `
      'use strict';
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const fsp = fs.promises;
      const libMod = require(${JSON.stringify(libSearchBundle)});
      const { syncLocalRoots, queryIndexedLocalRoots, closeLibrarySearchIndex, librarySearchIndexPath } = libMod;

      const uncaught = [];
      process.on('uncaughtException', (err) => uncaught.push(err));
      process.on('unhandledRejection', (reason) => uncaught.push(reason));

      const origStat = fsp.stat.bind(fsp);
      const origReadFile = fsp.readFile.bind(fsp);

      const descStat = {
        assetId: 'asset_stat_probe',
        name: 'Stat Probe Root',
        root: ${JSON.stringify(libRootStat)},
        remote: false,
      };
      const descMid = {
        assetId: 'asset_mid_probe',
        name: 'Mid Traversal Root',
        root: ${JSON.stringify(libRootMid)},
        remote: false,
      };

      const dbPath = librarySearchIndexPath();
      const walPath = dbPath + '-wal';
      const shmPath = dbPath + '-shm';
      const { DatabaseSync } = require('node:sqlite');

      (async () => {
        // 8a. Shutdown while inFlight indexing is suspended at fs.promises.stat(desc.root)
        let resolveStatGate;
        let resolveStatEntered;
        const statEntered = new Promise((r) => { resolveStatEntered = r; });
        const statGate = new Promise((r) => { resolveStatGate = r; });
        let interceptStat = true;

        fsp.stat = async function patchedStat(target, ...rest) {
          if (interceptStat && String(target) === descStat.root) {
            interceptStat = false;
            resolveStatEntered();
            await statGate;
          }
          return origStat(target, ...rest);
        };

        const syncStatPromise = syncLocalRoots([descStat]);
        await statEntered;

        // Invoke closeLibrarySearchIndex() while performRootSync is hovering inside stat()
        const closeStatPromise = closeLibrarySearchIndex();

        // While closing is draining inFlight, new sync requests must be rejected without re-opening DB
        const rejectedDuringClose = await syncLocalRoots([descStat]);
        assert.deepEqual(rejectedDuringClose, { indexing: false });

        // Release stat() after close barrier is active; performRootSync must abort before openDb()/writes
        setTimeout(() => resolveStatGate(), 15);
        await Promise.all([closeStatPromise, syncStatPromise]);
        fsp.stat = origStat;

        assert.equal(uncaught.length, 0, 'Zero uncaught errors during stat-phase shutdown');
        const walSizeAfterStatClose = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
        assert.equal(walSizeAfterStatClose, 0, '-wal must be truncated/removed after stat-phase closeLibrarySearchIndex()');
        assert.equal(fs.existsSync(shmPath), false, '-shm lock must be removed proving zero open DB connections remain');

        // Wait 25ms to confirm no delayed background step re-opens the DB or writes WAL frames
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0, 'No late WAL resurrection after stat-phase close');
        assert.equal(fs.existsSync(shmPath), false, 'No late DB connection re-opened after stat-phase close');
        {
          const probe = new DatabaseSync(dbPath);
          const cnt = Number(probe.prepare('SELECT COUNT(*) AS c FROM files WHERE root_id = ?').get(descStat.assetId).c);
          probe.exec('PRAGMA wal_checkpoint(TRUNCATE)');
          probe.close();
          assert.equal(cnt, 0, 'Aborted stat-phase sync must not persist any rows');
        }

        // 8b. Shutdown while large-directory inFlight indexing is mid-traversal (after >=1 WAL batch commit)
        let readCount = 0;
        let resolveMidEntered;
        let resolveMidGate;
        const midEntered = new Promise((r) => { resolveMidEntered = r; });
        const midGate = new Promise((r) => { resolveMidGate = r; });
        let interceptRead = true;

        fsp.readFile = async function patchedReadFile(target, ...rest) {
          if (interceptRead && String(target).startsWith(descMid.root)) {
            readCount += 1;
            // BATCH_COMMIT_SIZE is 120; at file #150 the first 120-row batch has already committed into -wal
            if (readCount === 150) {
              interceptRead = false;
              resolveMidEntered();
              await midGate;
            }
          }
          return origReadFile(target, ...rest);
        };

        const syncMidPromise = syncLocalRoots([descMid]);
        await midEntered;

        assert.ok(fs.existsSync(walPath) && fs.statSync(walPath).size > 0, '-wal must contain active frames mid-traversal after first batch commit');

        const closeMidPromise = closeLibrarySearchIndex();
        setTimeout(() => resolveMidGate(), 15);
        await Promise.all([closeMidPromise, syncMidPromise]);
        fsp.readFile = origReadFile;

        assert.equal(uncaught.length, 0, 'Zero database-is-not-open or uncaught errors during mid-traversal shutdown');
        const walSizeAfterMidClose = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
        assert.equal(walSizeAfterMidClose, 0, '-wal must be truncated/removed via PRAGMA wal_checkpoint(TRUNCATE) on mid-traversal close');
        assert.equal(fs.existsSync(shmPath), false, '-shm lock must be removed after mid-traversal close proving DB stayed closed');

        await new Promise((r) => setTimeout(r, 25));
        assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0, 'DB must stay closed with zero WAL growth after mid-traversal close');

        // 8c. Clean re-open on next generation after closeLibrarySearchIndex() completes
        await syncLocalRoots([descMid]);
        const hits = queryIndexedLocalRoots({
          rootIds: [descMid.assetId],
          query: 'quantum_token_319',
          includeFiles: true,
          includeContent: true,
          limit: 10,
        });
        assert.equal(hits.length, 1, 'Next-generation re-open must cleanly index and query all 320 files');
        assert.ok(hits[0].relPath.endsWith('note_319.md'));

        await closeLibrarySearchIndex();
        assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0, 'Final closeLibrarySearchIndex() leaves zero WAL bytes');
        assert.equal(uncaught.length, 0, 'Zero uncaught exceptions/rejections across entire lifecycle suite');
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
      `,
    )

    const libRun = spawnSync(process.execPath, [libRaceScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HIDDEN: '1',
        AEXUS_BOT_HOME: libHome,
        AEXUS_BOT_WORKSPACES: libWork,
        AEXUS_BOT_EMPLOYEE_WORKSPACES: libWork,
      },
    })
    assert.equal(libRun.status, 0, `Library search-index shutdown race test failed:\n${libRun.stderr || libRun.stdout}`)
    pass(
      'library/search-index.ts lifecycleGen barrier drains inFlight stat & mid-traversal syncs cleanly, prevents DB re-open, and truncates -wal to zero bytes',
    )
  }

  // =========================================================================
  // 9. message-index-client/worker removeIndexedConversation + closeMessageIndex() Drain & WAL Truncate
  // =========================================================================
  {
    const msgClientBundle = bundleModule('src/main/message-index-client.ts', 'msg-index-client-bench.cjs')
    const msgHome = path.join(scratch, 'msg-index-home')
    fs.mkdirSync(msgHome, { recursive: true })

    const msgRaceScript = path.join(scratch, 'run-msg-index-race.cjs')
    fs.writeFileSync(
      msgRaceScript,
      `
      'use strict';
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const client = require(${JSON.stringify(msgClientBundle)});

      const errorLogs = [];
      const origConsoleError = console.error.bind(console);
      console.error = (...args) => {
        errorLogs.push(args.map((a) => String(a?.stack || a)).join(' '));
        origConsoleError(...args);
      };
      const uncaught = [];
      process.on('uncaughtException', (err) => uncaught.push(err));
      process.on('unhandledRejection', (reason) => uncaught.push(reason));

      const dbPath = path.join(${JSON.stringify(msgHome)}, 'cache', 'message-index.sqlite');
      const walPath = dbPath + '-wal';
      const shmPath = dbPath + '-shm';
      const searchOpts = { query: 'checkpoint_probe', author: 'all', filter: 'all', offset: 0, limit: 10 };

      let readCounts = new Map();
      function makeSource(id, count = 600) {
        return {
          id,
          version: 'v1-' + count,
          read: () => {
            readCounts.set(id, (readCounts.get(id) || 0) + 1);
            return Array.from({ length: count }, (_, idx) => ({
              conversation: id,
              id: 'msg_' + idx,
              text: 'checkpoint_probe payload ' + id + ' #' + idx,
              createdAt: 1700000000000 + idx,
              author: 'researcher',
              role: 'assistant',
              authorIdentity: { kind: 'agent', employeeId: 'emp_alpha' },
              images: [],
            }));
          },
        };
      }

      (async () => {
        const sources = [
          makeSource('employee:emp_keep', 800),
          ...Array.from({ length: 8 }, (_, i) => makeSource('group:drop_' + i, 600)),
        ];

        const seeded = await client.queryMessageIndex('search', sources, {}, searchOpts);
        assert.equal(seeded.total, 800 + 8 * 600);
        await client.closeMessageIndex();

        assert.equal(fs.existsSync(dbPath), true, 'message-index.sqlite must exist after durable indexing');
        assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0, '-wal must be truncated/removed on clean closeMessageIndex()');
        assert.equal(fs.existsSync(shmPath), false, '-shm must be removed after worker closes DB cleanly');

        // 9a. Cold-worker race: fire 8 un-awaited removeIndexedConversation calls + immediate closeMessageIndex()
        for (let i = 0; i < 8; i++) {
          client.removeIndexedConversation('group:drop_' + i);
        }
        await client.closeMessageIndex();

        assert.equal(uncaught.length, 0, 'Zero uncaught errors during cold removeIndexedConversation + closeMessageIndex() race');
        assert.equal(
          errorLogs.some((line) => /worker stopped|Message index invalidation/i.test(line)),
          false,
          'Zero "Message index worker stopped" errors allowed, got: ' + JSON.stringify(errorLogs),
        );
        assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0, '-wal must be truncated after remove+close race');
        assert.equal(fs.existsSync(shmPath), false, '-shm must not linger after remove+close race');

        // Verify all 8 removed conversations were genuinely purged before shutdown, while employee:emp_keep remained cached
        const keepReadsBefore = readCounts.get('employee:emp_keep') || 0;
        const drop0ReadsBefore = readCounts.get('group:drop_0') || 0;
        const drop7ReadsBefore = readCounts.get('group:drop_7') || 0;

        const rechecked = await client.queryMessageIndex(
          'search',
          [makeSource('employee:emp_keep', 800), makeSource('group:drop_0', 600), makeSource('group:drop_7', 600)],
          {},
          searchOpts,
        );
        assert.equal(rechecked.total, 800 + 600 + 600);
        assert.equal(readCounts.get('employee:emp_keep'), keepReadsBefore, 'Untouched durable source must remain cached');
        assert.equal(readCounts.get('group:drop_0'), drop0ReadsBefore + 1, 'Removed group:drop_0 must reload because remove drained before close');
        assert.equal(readCounts.get('group:drop_7'), drop7ReadsBefore + 1, 'Removed group:drop_7 must reload because remove drained before close');

        // 9b. Hot-worker concurrent query + removeIndexedConversation + closeMessageIndex() race
        const hotQuery = client.queryMessageIndex('search', [makeSource('group:hot_new', 900)], {}, searchOpts);
        client.removeIndexedConversation('group:drop_0');
        client.removeIndexedConversation('group:drop_7');
        const hotClose = client.closeMessageIndex();
        await assert.rejects(
          client.queryMessageIndex('search', [makeSource('group:after_close', 10)], {}, searchOpts),
          /closing/,
        );
        const hotRes = await hotQuery;
        assert.equal(hotRes.total, 900);
        await hotClose;

        assert.equal(uncaught.length, 0, 'Zero uncaught errors during hot query+remove+close race');
        assert.equal(
          errorLogs.some((line) => /worker stopped|Message index invalidation/i.test(line)),
          false,
          'Zero worker stopped errors during hot race, got: ' + JSON.stringify(errorLogs),
        );
        assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0, '-wal must be 0 bytes / unlinked after hot close');
        assert.equal(fs.existsSync(shmPath), false, '-shm must be unlinked after hot close');
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
      `,
    )

    const msgRun = spawnSync(process.execPath, [msgRaceScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HIDDEN: '1',
        AEXUS_BOT_HOME: msgHome,
        AEXUS_BOT_PACKAGE_ROOT: root,
      },
    })
    assert.equal(msgRun.status, 0, `Message-index worker shutdown race test failed:\n${msgRun.stderr || msgRun.stdout}`)
    pass(
      'message-index-client/worker drains concurrent removeIndexedConversation + queryMessageIndex cleanly with zero worker-stopped errors and truncates -wal on close',
    )
  }

  // =========================================================================
  // 10. Recoverable Storage Clean -> Anti-Zombie Tombstone -> Self-Clean Restore -> Zero History Loss (Groups & Transcripts)
  // =========================================================================
  {
    // 10a. Live Headless Core Socket RPC End-to-End Verification
    const restoreGrp = await rpc('chat.create', {
      name: 'Trash Restore Integrity Group',
      members: [alpha.id, beta.id],
      ownerId: alpha.id,
      clientRequestId: 'trash-restore-integrity-grp',
    })
    await rpc('chat.post', { id: restoreGrp.id, text: 'History #1 before clean', clientMessageId: 'tr-msg-1' }, alphaTok)
    await rpc('chat.post', { id: restoreGrp.id, text: 'History #2 before clean', clientMessageId: 'tr-msg-2' }, betaTok)
    await rpc('chat.post', { id: restoreGrp.id, text: 'History #3 before clean', clientMessageId: 'tr-msg-3' }, alphaTok)

    const beforeCleanHist = await rpc('chat.history', { id: restoreGrp.id, limit: 20 })
    assert.deepEqual(
      beforeCleanHist.messages.map((m) => m.text),
      ['History #1 before clean', 'History #2 before clean', 'History #3 before clean'],
    )

    const chatsRootPath = path.join(f.env.AEXUS_BOT_HOME, 'chats')
    const grpFilePath = path.join(chatsRootPath, `${restoreGrp.id}.json`)
    assert.equal(fs.existsSync(grpFilePath), true)

    const cleanReq = await rpc('storage.request-clean', {
      domain: 'groupsAndChannels',
      targetPath: chatsRootPath,
      mode: 'targets',
      paths: [`${restoreGrp.id}.json`],
      recoverable: true,
      reason: 'Verify recoverable clean + restore tombstone clearance',
    })
    const cleanExec = await rpc('storage.approve', {
      requestId: cleanReq.request.id,
      decision: 'approve',
      executeNow: true,
    })
    assert.equal(cleanExec.executed, true)
    assert.ok(cleanExec.trashId, 'Recoverable cleanup must produce trashId')
    assert.equal(fs.existsSync(grpFilePath), false, 'Group history JSON must be moved into trash')

    const duringTrashHist = await rpc('chat.history', { id: restoreGrp.id, limit: 20 })
    assert.equal(duringTrashHist.messages.length, 0, 'Trashed group must read 0 messages while in trash')

    const restoredBatch = await rpc('storage.restore', { trashId: cleanExec.trashId })
    assert.equal(restoredBatch.restored, true)
    assert.equal(restoredBatch.restoredCount, 1)
    assert.equal(fs.existsSync(grpFilePath), true, 'Group history JSON must be restored on disk')

    const afterRestoreHist = await rpc('chat.history', { id: restoreGrp.id, limit: 20 })
    assert.deepEqual(
      afterRestoreHist.messages.map((m) => m.text),
      ['History #1 before clean', 'History #2 before clean', 'History #3 before clean'],
      'Immediate read after storage.restore must return all 3 restored history messages (tombstone cleared)',
    )

    await rpc('chat.post', { id: restoreGrp.id, text: 'History #4 after restore', clientMessageId: 'tr-msg-4' }, betaTok)
    const afterAppendHist = await rpc('chat.history', { id: restoreGrp.id, limit: 20 })
    assert.deepEqual(
      afterAppendHist.messages.map((m) => m.text),
      [
        'History #1 before clean',
        'History #2 before clean',
        'History #3 before clean',
        'History #4 after restore',
      ],
      'Appending a new message after restore must preserve all restored history + new message',
    )
    assert.deepEqual(
      afterAppendHist.messages.map((m) => m.sequence),
      [1, 2, 3, 4],
    )
    const persistedDiskMsgs = JSON.parse(fs.readFileSync(grpFilePath, 'utf8'))
    assert.equal(persistedDiskMsgs.length, 4, 'On-disk group JSON must contain all 4 messages without overwrite loss')

    // 10b. Deterministic Mid-Rename Async Race + Scanner Clean + Self-Clean Restore Suite (Groups & Transcripts)
    const restoreSuiteEntry = path.join(scratch, 'restore-tombstone-entry.ts')
    const restoreSuiteBundle = path.join(scratch, 'restore-tombstone-bundle.cjs')
    fs.writeFileSync(
      restoreSuiteEntry,
      [
        `export * from ${JSON.stringify(path.join(root, 'src/main/chat-group-store.ts'))}`,
        `export * from ${JSON.stringify(path.join(root, 'src/main/transcripts.ts'))}`,
        `export * from ${JSON.stringify(path.join(root, 'src/main/storage/scanner.ts'))}`,
        `export { storageRestore } from ${JSON.stringify(path.join(root, 'src/main/storage/self-clean.ts'))}`,
        `export { operatorContext, withCaller } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}`,
      ].join('\n') + '\n',
    )
    buildSync({
      entryPoints: [restoreSuiteEntry],
      outfile: restoreSuiteBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      external: ['electron'],
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    const restoreHome = path.join(scratch, 'restore-race-home')
    const restoreWork = path.join(scratch, 'restore-race-work')
    fs.mkdirSync(restoreHome, { recursive: true })
    fs.mkdirSync(restoreWork, { recursive: true })

    const restoreRaceScript = path.join(scratch, 'run-restore-tombstone-race.cjs')
    fs.writeFileSync(
      restoreRaceScript,
      `
      'use strict';
      const assert = require('node:assert/strict');
      const crypto = require('node:crypto');
      const fs = require('node:fs');
      const fsp = fs.promises;
      const path = require('node:path');
      const mod = require(${JSON.stringify(restoreSuiteBundle)});

      const origRename = fsp.rename.bind(fsp);

      function makeMsg(seq, text) {
        return {
          id: 'gm_race_' + seq,
          sequence: seq,
          createdAt: 1700000100000 + seq,
          author: { kind: 'operator' },
          authorName: 'You',
          text,
          kind: 'message',
          mentions: [],
          deliveries: [],
          clientMessageId: 'cm_' + seq,
          fingerprint: 'fp_' + seq,
        };
      }

      (async () => {
        // --- Part A: Chat Group mid-rename zombie block -> storageRestore -> read & append ---
        const gid = 'cg_' + crypto.randomUUID();
        const gFile = mod.historyFile(gid);
        const initialHistory = [makeMsg(1, 'G-1'), makeMsg(2, 'G-2'), makeMsg(3, 'G-3'), makeMsg(4, 'G-4')];
        mod.saveChatMessages(gid, initialHistory, 'sync');
        assert.equal(mod.messagesReadOnly(gid).length, 4);

        let resolveGroupRenameEntered;
        let releaseGroupRename;
        const groupRenameEntered = new Promise((r) => { resolveGroupRenameEntered = r; });
        const groupRenameGate = new Promise((r) => { releaseGroupRename = r; });
        let interceptGroupRename = true;

        fsp.rename = async function hookedGroupRename(src, dest) {
          if (interceptGroupRename && String(dest) === gFile) {
            interceptGroupRename = false;
            resolveGroupRenameEntered();
            await groupRenameGate;
          }
          return origRename(src, dest);
        };

        // Schedule a coalesced async write that becomes stale when scanner cleans the group
        mod.saveChatMessages(gid, [...initialHistory, makeMsg(99, 'STALE_INFLIGHT_ZOMBIE')], 'coalesced');
        await groupRenameEntered;

        // While async write is suspended right at rename(temp, gFile), run scanner recoverable cleanup!
        const chatsDir = path.dirname(gFile);
        const grpCandidates = mod.collectCleanupCandidates(chatsDir, 'targets', [path.basename(gFile)]);
        const grpCleaned = mod.executeCandidatesCleanup(chatsDir, 'groupsAndChannels', grpCandidates.candidates, {
          recoverable: true,
        });
        assert.ok(grpCleaned.trashId);
        assert.equal(fs.existsSync(gFile), false, 'File moved to trash before in-flight rename finishes');

        // Release stale in-flight rename and verify 100% anti-zombie protection!
        releaseGroupRename();
        await mod.flushAllPendingChatGroups();
        fsp.rename = origRename;

        assert.equal(fs.existsSync(gFile), false, 'Stale in-flight rename MUST NOT resurrect zombie group file');
        assert.equal(mod.messagesReadOnly(gid).length, 0, 'Tombstoned group must return 0 messages while deleted');
        assert.equal(mod.chatMessageIndex(gid).messages.length, 0);

        // Now restore via self-clean storageRestore!
        const grpRestoreRes = mod.withCaller(mod.operatorContext(), () =>
          mod.storageRestore({ trashId: grpCleaned.trashId }),
        );
        assert.equal(grpRestoreRes.restoredCount, 1);
        assert.equal(fs.existsSync(gFile), true);

        // Immediate read MUST see all 4 restored messages (not 0)!
        assert.deepEqual(
          mod.messagesReadOnly(gid).map((m) => m.text),
          ['G-1', 'G-2', 'G-3', 'G-4'],
        );
        assert.deepEqual(
          mod.chatMessageIndex(gid).messages.map((m) => m.text),
          ['G-1', 'G-2', 'G-3', 'G-4'],
        );

        // Append new messages (sync + coalesced) and verify 100% lossless persistence!
        const with5 = [...mod.messagesReadOnly(gid), makeMsg(5, 'G-5-after-restore')];
        mod.saveChatMessages(gid, with5, 'sync');
        const with6 = [...mod.messagesReadOnly(gid), makeMsg(6, 'G-6-coalesced-after-restore')];
        mod.saveChatMessages(gid, with6, 'coalesced');
        await mod.flushAllPendingChatGroups();

        const finalGroupDisk = JSON.parse(fs.readFileSync(gFile, 'utf8'));
        assert.deepEqual(
          finalGroupDisk.map((m) => m.text),
          ['G-1', 'G-2', 'G-3', 'G-4', 'G-5-after-restore', 'G-6-coalesced-after-restore'],
        );

        // --- Part B: Transcript (closed & live session) mid-rename zombie block -> storageRestore -> read & append ---
        const cardClosed = 'emp_closed_restore';
        const sessInit = 'sess_init_closed';
        const tFileClosed = mod.transcriptFilePath(cardClosed);
        mod.restoreTranscript(sessInit, cardClosed, 'codex');
        mod.recordUser(sessInit, 'T-User-1');
        mod.recordCodex(sessInit, { type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: 'T-Assistant-1' } });
        mod.recordUser(sessInit, 'T-User-2');
        mod.forget(sessInit);
        assert.equal(mod.transcriptItemsReadOnly(cardClosed).length, 3);

        let resolveTransRenameEntered;
        let releaseTransRename;
        const transRenameEntered = new Promise((r) => { resolveTransRenameEntered = r; });
        const transRenameGate = new Promise((r) => { releaseTransRename = r; });
        let interceptTransRename = true;

        fsp.rename = async function hookedTransRename(src, dest) {
          if (interceptTransRename && String(dest) === tFileClosed) {
            interceptTransRename = false;
            resolveTransRenameEntered();
            await transRenameGate;
          }
          return origRename(src, dest);
        };

        // Trigger coalesced async transcript save and pause at rename(temp, tFileClosed)
        mod.scheduleTranscriptSave(cardClosed, 1);
        await transRenameEntered;

        const transDir = mod.transcriptDirectory;
        const transCandidates = mod.collectCleanupCandidates(transDir, 'targets', [path.basename(tFileClosed)]);
        const transCleaned = mod.executeCandidatesCleanup(transDir, 'employees', transCandidates.candidates, {
          recoverable: true,
        });
        assert.ok(transCleaned.trashId);

        releaseTransRename();
        await mod.flushAllPendingTranscripts();
        fsp.rename = origRename;

        assert.equal(fs.existsSync(tFileClosed), false, 'Stale in-flight transcript rename MUST NOT resurrect zombie file');
        assert.equal(mod.transcriptItemsReadOnly(cardClosed).length, 0, 'Tombstoned transcript must return 0 items while in trash');

        // Restore closed transcript via storageRestore
        const transRestoreRes = mod.withCaller(mod.operatorContext(), () =>
          mod.storageRestore({ trashId: transCleaned.trashId }),
        );
        assert.equal(transRestoreRes.restoredCount, 1);
        assert.equal(mod.transcriptItemsReadOnly(cardClosed).length, 3, 'Restored transcript must immediately return all 3 items');

        // Re-open session, append a new turn, and persist
        const sessReopened = 'sess_reopened_closed';
        mod.restoreTranscript(sessReopened, cardClosed, 'codex');
        mod.recordUser(sessReopened, 'T-User-3-after-restore');
        mod.saveTranscript(sessReopened, 'sync');
        mod.forget(sessReopened);

        const finalClosedDisk = JSON.parse(fs.readFileSync(tFileClosed, 'utf8'));
        assert.equal(finalClosedDisk.length, 4, 'Appending turn after transcript restore must preserve all 3 history items + 1 new item');
        assert.equal(finalClosedDisk[0].text, 'T-User-1');
        assert.equal(finalClosedDisk[3].text, 'T-User-3-after-restore');

        // Also verify LIVE session transcript clean + restore + append without closing session!
        const cardLive = 'emp_live_restore';
        const sessLive = 'sess_live_active';
        const tFileLive = mod.transcriptFilePath(cardLive);
        mod.restoreTranscript(sessLive, cardLive, 'codex');
        mod.recordUser(sessLive, 'Live-1');
        mod.recordUser(sessLive, 'Live-2');
        mod.saveTranscript(sessLive, 'sync');
        assert.equal(mod.transcriptItemsReadOnly(sessLive).length, 2);

        const liveCandidates = mod.collectCleanupCandidates(transDir, 'targets', [path.basename(tFileLive)]);
        const liveCleaned = mod.executeCandidatesCleanup(transDir, 'employees', liveCandidates.candidates, {
          recoverable: true,
        });
        assert.equal(mod.transcriptItemsReadOnly(sessLive).length, 0);
        assert.equal(mod.transcriptItemsReadOnly(cardLive).length, 0);

        mod.withCaller(mod.operatorContext(), () => mod.storageRestore({ trashId: liveCleaned.trashId }));
        assert.equal(mod.transcriptItemsReadOnly(sessLive).length, 2, 'Live session mirror must immediately refresh to 2 restored items');
        mod.recordUser(sessLive, 'Live-3-after-restore');
        mod.saveTranscript(sessLive, 'sync');
        const finalLiveDisk = JSON.parse(fs.readFileSync(tFileLive, 'utf8'));
        assert.deepEqual(
          finalLiveDisk.map((it) => it.text),
          ['Live-1', 'Live-2', 'Live-3-after-restore'],
        );

        // --- Part C: Unannounced external disk restore self-healing fallback ---
        const extGid = 'cg_' + crypto.randomUUID();
        const extFile = mod.historyFile(extGid);
        mod.saveChatMessages(extGid, [makeMsg(1, 'Ext-1'), makeMsg(2, 'Ext-2')], 'sync');
        const extBackup = fs.readFileSync(extFile, 'utf8');
        mod.deleteGroupFileSafe(extGid);
        assert.equal(mod.messagesReadOnly(extGid).length, 0);
        // Simulate external manual file restore without calling storageRestore
        fs.writeFileSync(extFile, extBackup);
        assert.deepEqual(
          mod.messagesReadOnly(extGid).map((m) => m.text),
          ['Ext-1', 'Ext-2'],
          'Self-healing fallback must auto-revive disk-restored group once no inFlightWrites are active',
        );
        mod.saveChatMessages(extGid, [...mod.messagesReadOnly(extGid), makeMsg(3, 'Ext-3')], 'sync');
        assert.equal(JSON.parse(fs.readFileSync(extFile, 'utf8')).length, 3);
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
      `,
    )

    const restoreRun = spawnSync(process.execPath, [restoreRaceScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HIDDEN: '1',
        AEXUS_BOT_HOME: restoreHome,
        AEXUS_BOT_WORKSPACES: restoreWork,
        AEXUS_BOT_EMPLOYEE_WORKSPACES: restoreWork,
      },
    })
    assert.equal(
      restoreRun.status,
      0,
      `Trash restore tombstone & anti-zombie race suite failed:\n${restoreRun.stderr || restoreRun.stdout}`,
    )
    pass(
      'Recoverable storage clean + anti-zombie tombstone + self-clean storageRestore preserves 100% of group & transcript history on read and subsequent writes',
    )
  }

  console.log('\n=== COMMERCIAL CORE PERF & ARCHITECTURE SUMMARY ===')
  console.log(JSON.stringify({ passed: true, totalChecks: checks.length, metrics }, null, 2))
} finally {
  await f?.close()
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
