// Round 3 Seat 06 regression suite:
// - R3-SEC-01: Dynamic APP_HOME & SOCKET_PATH in agent-process-isolation.ts + empirical macOS sandbox-exec EPERM on 127.0.0.1, localhost, ::1, 0.0.0.0 while preserving Unix socket IPC
// - R3-SEC-03: Dynamic APP_HOME & SOCKET_PATH + filePath operator token cache invalidation in agent-access.ts
// - R3-SEC-03: 2 MiB stdout/stderr cap + terminateTree process-group teardown + dynamic socket resolution in remote-agent-access.ts
// - Store invariant: 0 mutable readStore() calls across all 3 Seat 06 modules
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const runFile = promisify(execFile)
const root = path.resolve(import.meta.dirname, '..')
const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

async function waitForPidExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !isPidAlive(pid)
}

function listenTcp(host) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.end('unexpected'))
    server.once('error', reject)
    server.listen(0, host, () => {
      resolve({ server, port: server.address().port })
    })
  })
}

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r3-06-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

let coreFixture = null
let shortHome = null

try {
  const bundleCjs = path.join(temp, 'seat-r3-06-bundle.cjs')
  await build({
    stdin: {
      contents: `
        export * from './src/main/agent-process-isolation'
        export * from './src/main/agent-access'
        export * from './src/main/remote-agent-access'
        export { writeStore, readStoreReadOnly } from './src/main/store'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    outfile: bundleCjs,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  // ===========================================================================
  // Test 1 (R3-SEC-01): Import agent-process-isolation BEFORE setting AEXUS_BOT_HOME,
  // then switch process.env.AEXUS_BOT_HOME between homeA and homeB in-process.
  // ===========================================================================
  {
    const fakeUserHome = path.join(temp, 'fake-user-home-t1')
    const defaultAppHome = path.join(fakeUserHome, '.aexus-bot')
    const homeA = path.join(temp, 'dynamic-home-a')
    const homeB = path.join(temp, 'dynamic-home-b')
    const workspacesDir = path.join(temp, 'workspaces-t1')
    const empCwd = path.join(workspacesDir, 'emp-iso-dyn')
    for (const dir of [defaultAppHome, homeA, homeB, empCwd]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    const empId = 'emp_r3_06_dyn'
    fs.writeFileSync(
      path.join(defaultAppHome, 'sessions.json'),
      JSON.stringify(
        {
          sessions: [
            {
              id: empId,
              title: 'Dynamic Home Isolated Employee',
              cwd: empCwd,
              engine: 'codex',
              permissionMode: 'bypassPermissions',
              accessMode: 'isolated',
              managementRole: 'employee',
              createdAt: Date.now(),
            },
          ],
        },
        null,
        2,
      ) + '\n',
    )

    const cleanEnv = { ...process.env }
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith('AEXUS_BOT_')) delete cleanEnv[key]
    }
    cleanEnv.HOME = fakeUserHome
    cleanEnv.USERPROFILE = fakeUserHome
    cleanEnv.AEXUS_BOT_PACKAGE_ROOT = root
    cleanEnv.AEXUS_BOT_EMPLOYEE_WORKSPACES = workspacesDir
    cleanEnv.CODEX_HOME = path.join(temp, 'codex-t1')
    cleanEnv.CLAUDE_CONFIG_DIR = path.join(temp, 'claude-t1')
    fs.mkdirSync(cleanEnv.CODEX_HOME, { recursive: true })
    fs.mkdirSync(cleanEnv.CLAUDE_CONFIG_DIR, { recursive: true })

    const t1Script = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      // 1. Confirm AEXUS_BOT_HOME is unset BEFORE requiring the bundle
      assert.equal(process.env.AEXUS_BOT_HOME, undefined);
      const mod = require(${JSON.stringify(bundleCjs)});

      const empId = ${JSON.stringify(empId)};
      const defaultAppHome = fs.realpathSync(${JSON.stringify(defaultAppHome)});
      const homeA = fs.realpathSync(${JSON.stringify(homeA)});
      const homeB = fs.realpathSync(${JSON.stringify(homeB)});

      // 2. Switch to homeA in-process
      process.env.AEXUS_BOT_HOME = homeA;
      const optA = mod.employeeProcessOptions(empId);
      assert.equal(optA.env.AEXUS_BOT_HOME, homeA);
      assert.equal(optA.env.AEXUS_BOT_SOCKET, path.join(homeA, 'agents.sock'));
      assert.equal(optA.env.CODEX_HOME, path.join(homeA, 'agent-access', empId, 'codex'));
      if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
        assert.ok(optA.profile.includes(homeA), 'Profile under homeA must reference homeA');
        assert.ok(optA.profile.includes(path.join(homeA, 'agents.sock')), 'Profile under homeA must allow homeA socket');
        assert.equal(optA.profile.includes(defaultAppHome), false, 'Profile under homeA must NOT reference default ~/.aexus-bot');
        assert.equal(optA.profile.includes(homeB), false, 'Profile under homeA must NOT reference homeB');
      }

      // 3. Switch to homeB in the exact same process
      process.env.AEXUS_BOT_HOME = homeB;
      const optB = mod.employeeProcessOptions(empId);
      assert.equal(optB.env.AEXUS_BOT_HOME, homeB);
      assert.equal(optB.env.AEXUS_BOT_SOCKET, path.join(homeB, 'agents.sock'));
      assert.equal(optB.env.CODEX_HOME, path.join(homeB, 'agent-access', empId, 'codex'));
      assert.equal(optB.env.AEXUS_BOT_TOKEN_FILE, path.join(homeB, 'agent-access', empId, 'token'));
      if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
        assert.ok(optB.profile.includes(homeB), 'Profile under homeB must reference homeB');
        assert.ok(optB.profile.includes(path.join(homeB, 'agents.sock')), 'Profile under homeB must allow homeB socket');
        assert.equal(optB.profile.includes(homeA), false, 'Profile under homeB must NOT retain stale homeA');
        assert.equal(optB.profile.includes(defaultAppHome), false, 'Profile under homeB must NOT reference default ~/.aexus-bot');
      }

      // 4. Explicit AEXUS_BOT_SOCKET override is also honored dynamically
      const customSock = path.join(homeB, 'custom-override.sock');
      process.env.AEXUS_BOT_SOCKET = customSock;
      const optCustom = mod.employeeProcessOptions(empId);
      assert.equal(optCustom.env.AEXUS_BOT_SOCKET, customSock);
      if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
        assert.ok(optCustom.profile.includes(customSock), 'Profile must allow overridden AEXUS_BOT_SOCKET');
      }
      console.log('TEST1_DYNAMIC_HOME_OK');
    `
    const t1Res = await runFile(process.execPath, ['-e', t1Script], {
      env: cleanEnv,
      timeout: 15000,
    })
    assert.match(t1Res.stdout, /TEST1_DYNAMIC_HOME_OK/)
    pass('Test 1 (R3-SEC-01): employeeProcessOptions dynamically resolves AEXUS_BOT_HOME & AEXUS_BOT_SOCKET across in-process homeA -> homeB switches')
  }

  // ===========================================================================
  // Test 2 (R3-SEC-01): Real macOS sandbox-exec blocks 127.0.0.1, localhost, ::1, and 0.0.0.0
  // with EPERM (0 exit=65 SBPL errors), while Unix socket IPC (agents.sock & runtime/ipc) succeeds.
  // ===========================================================================
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    shortHome = fs.realpathSync(fs.mkdtempSync('/tmp/s06r3-'))
    const isolatedUserHome = path.join(temp, 'isolated-user-home-t2')
    fs.mkdirSync(isolatedUserHome, { recursive: true })
    const daemonCjs = path.join(temp, 'daemon-r3-06.cjs')
    await build({
      entryPoints: [path.join(root, 'src/main/daemon.ts')],
      outfile: daemonCjs,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    coreFixture = await fixtureCore(
      { HOME: isolatedUserHome, USERPROFILE: isolatedUserHome, AEXUS_BOT_HOME: shortHome },
      daemonCjs,
    )
    const createRes = await coreFixture.request(null, 'card.create', {
      title: 'Seat06R3 Loopback Sandbox Probe',
      engine: 'codex',
      model: 'gpt-6-luna',
      effort: 'low',
      permissionMode: 'bypassPermissions',
      accessMode: 'isolated',
    })
    assert.equal(createRes.ok, true, `card.create failed: ${createRes.error}`)
    const isoEmp = createRes.data
    await coreFixture.ready(isoEmp.id)

    const tcp4 = await listenTcp('0.0.0.0')
    let tcp6 = null
    try {
      tcp6 = await listenTcp('::1')
    } catch {
      tcp6 = null
    }

    // Prepare a Unix domain socket inside <runtime>/ipc to verify runtimeIpcReal unix-socket allowance
    const runtimeIpcDir = path.join(coreFixture.env.AEXUS_BOT_HOME, 'agent-access', isoEmp.id, 'ipc')
    fs.mkdirSync(runtimeIpcDir, { recursive: true, mode: 0o700 })
    const ipcSockPath = path.join(runtimeIpcDir, 'p.sock')
    const ipcServer = net.createServer((sock) => {
      sock.end('IPC_PONG')
    })
    await new Promise((resolve, reject) => {
      ipcServer.once('error', reject)
      ipcServer.listen(ipcSockPath, resolve)
    })

    try {
      const runnerScript = `
        const mod = require(${JSON.stringify(bundleCjs)});
        const child = mod.spawnEmployeeProcess(
          ${JSON.stringify(isoEmp.id)},
          ${JSON.stringify(process.execPath)},
          ['-e', process.argv[1]],
          { env: process.env, cwd: ${JSON.stringify(isoEmp.cwd)} },
        );
        child.stdout.pipe(process.stdout);
        child.stderr.pipe(process.stderr);
        child.on('close', (code) => process.exit(code ?? 1));
      `

      const targets = [
        { label: '127.0.0.1', host: '127.0.0.1', port: tcp4.port },
        { label: 'localhost', host: 'localhost', port: tcp4.port },
        { label: '0.0.0.0', host: '0.0.0.0', port: tcp4.port },
        ...(tcp6 ? [{ label: '::1', host: '::1', port: tcp6.port }] : []),
      ]

      const sandboxProbe = `
        const assert = require('node:assert/strict');
        const net = require('node:net');
        const { execFileSync } = require('node:child_process');

        function isEpermError(err) {
          if (!err) return false;
          if (err.code === 'EPERM') return true;
          if (Array.isArray(err.errors) && err.errors.length > 0) {
            return err.errors.every((inner) => inner && inner.code === 'EPERM');
          }
          return false;
        }

        function assertLoopbackBlocked(target) {
          return new Promise((resolve, reject) => {
            const socket = net.connect({ host: target.host, port: target.port });
            socket.setTimeout(3000, () => {
              socket.destroy();
              reject(new Error('Timed out connecting to ' + target.label + ':' + target.port));
            });
            socket.once('connect', () => {
              socket.destroy();
              reject(new Error('Unexpectedly connected to loopback ' + target.label + ':' + target.port));
            });
            socket.once('error', (err) => {
              if (isEpermError(err)) {
                resolve();
              } else {
                reject(new Error('Expected EPERM for ' + target.label + ', got ' + (err.code || err.message)));
              }
            });
          });
        }

        function checkUnixSocket(sockPath) {
          return new Promise((resolve, reject) => {
            let buf = '';
            const client = net.connect(sockPath);
            client.setEncoding('utf8');
            client.once('error', reject);
            client.on('data', (chunk) => { buf += chunk; });
            client.once('end', () => resolve(buf));
          });
        }

        (async () => {
          const targets = ${JSON.stringify(targets)};
          for (const t of targets) {
            await assertLoopbackBlocked(t);
          }

          // Verify runtimeIpcReal unix socket succeeds
          const pong = await checkUnixSocket(${JSON.stringify(ipcSockPath)});
          assert.equal(pong, 'IPC_PONG');

          // Verify dynamic Core SOCKET_PATH CLI auth whoami succeeds
          const who = JSON.parse(
            execFileSync(process.execPath, [${JSON.stringify(path.join(root, 'bin/agents'))}, 'auth', 'whoami', '--json'], {
              encoding: 'utf8',
            }),
          );
          assert.equal(who.ok, true);
          assert.equal(who.data.principal.employeeId, ${JSON.stringify(isoEmp.id)});
          console.log('TEST2_SANDBOX_LOOPBACK_EPERM_OK:' + targets.map((t) => t.label).join(','));
        })().catch((err) => {
          console.error(err);
          process.exit(1);
        });
      `

      const sbRes = await runFile(process.execPath, ['-e', runnerScript, sandboxProbe], {
        env: { ...coreFixture.env, AEXUS_BOT_PACKAGE_ROOT: root },
        timeout: 15000,
      })
      assert.match(sbRes.stdout, /TEST2_SANDBOX_LOOPBACK_EPERM_OK:127\.0\.0\.1,localhost,0\.0\.0\.0/)
      if (tcp6) {
        assert.match(sbRes.stdout, /::1/)
      }
    } finally {
      await new Promise((r) => ipcServer.close(() => r()))
      await new Promise((r) => tcp4.server.close(() => r()))
      if (tcp6) await new Promise((r) => tcp6.server.close(() => r()))
      await coreFixture.close()
      coreFixture = null
      fs.rmSync(shortHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
    pass('Test 2 (R3-SEC-01): real macOS sandbox-exec blocks 127.0.0.1, localhost, ::1, and 0.0.0.0 with EPERM while preserving Unix socket IPC')
  }

  // ===========================================================================
  // Test 3 (R3-SEC-03): agent-access.ts dynamic home switching & filePath cache invalidation
  // (including identical stat metadata edge case).
  // ===========================================================================
  {
    const fakeUserHome = path.join(temp, 'fake-user-home-t3')
    const defaultAppHome = path.join(fakeUserHome, '.aexus-bot')
    const homeA = path.join(temp, 'access-home-a')
    const homeB = path.join(temp, 'access-home-b')
    const empCwd = path.join(temp, 'emp-cwd-t3')
    for (const dir of [defaultAppHome, homeA, homeB, empCwd]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    const empId = 'emp_r3_06_access'
    fs.writeFileSync(
      path.join(defaultAppHome, 'sessions.json'),
      JSON.stringify(
        {
          sessions: [
            {
              id: empId,
              title: 'Access Dynamic Employee',
              cwd: empCwd,
              engine: 'codex',
              managementRole: 'employee',
              createdAt: Date.now(),
            },
          ],
        },
        null,
        2,
      ) + '\n',
    )

    const cleanEnv = { ...process.env }
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith('AEXUS_BOT_')) delete cleanEnv[key]
    }
    cleanEnv.HOME = fakeUserHome
    cleanEnv.USERPROFILE = fakeUserHome
    cleanEnv.AEXUS_BOT_PACKAGE_ROOT = root

    const t3Script = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const mod = require(${JSON.stringify(bundleCjs)});

      const empId = ${JSON.stringify(empId)};
      const homeA = fs.realpathSync(${JSON.stringify(homeA)});
      const homeB = fs.realpathSync(${JSON.stringify(homeB)});

      // 1. Initialize & cache under homeA
      process.env.AEXUS_BOT_HOME = homeA;
      mod.initializeAccessChannel();
      const tokenA = fs.readFileSync(path.join(homeA, 'control.token'), 'utf8').trim();
      assert.equal(tokenA.length, 64);
      assert.equal(mod.authenticate(tokenA).principal.kind, 'operator');

      const credA = mod.agentCredential(empId);
      assert.ok(credA.file.startsWith(homeA));
      assert.deepEqual(mod.authenticate(credA.token).principal, { kind: 'agent', employeeId: empId });
      const envA = mod.agentEnvironment(empId);
      assert.equal(envA.AEXUS_BOT_HOME, homeA);
      assert.equal(envA.AEXUS_BOT_SOCKET, path.join(homeA, 'agents.sock'));
      assert.equal(envA.AEXUS_BOT_DOCS, path.join(homeA, 'api-docs'));

      // 2. Prepare distinct control.token under homeB and even force identical stat metadata
      const tokenB = (tokenA[0] === 'a' ? 'b' : 'a') + tokenA.slice(1);
      const tokenFileA = path.join(homeA, 'control.token');
      const tokenFileB = path.join(homeB, 'control.token');
      fs.writeFileSync(tokenFileB, tokenB, { mode: 0o600 });
      const statA = fs.statSync(tokenFileA, { bigint: true });

      const origStatSync = fs.statSync;
      fs.statSync = function patchedStatSync(target, opts) {
        const res = origStatSync.call(fs, target, opts);
        if (String(target) === tokenFileB && opts && opts.bigint) {
          return Object.assign(Object.create(Object.getPrototypeOf(res)), res, {
            ino: statA.ino,
            size: statA.size,
            mtimeNs: statA.mtimeNs,
            ctimeNs: statA.ctimeNs,
          });
        }
        return res;
      };

      try {
        // Switch AEXUS_BOT_HOME to homeB: filePath check MUST invalidate cachedOperator!
        process.env.AEXUS_BOT_HOME = homeB;
        assert.throws(
          () => mod.authenticate(tokenA),
          /Invalid or revoked Agent credential/,
          'tokenA from homeA must be rejected immediately after switching to homeB even with identical stat tuple',
        );
        assert.throws(
          () => mod.authenticate(credA.token),
          /Invalid or revoked Agent credential/,
          'Agent token issued in homeA must be rejected in homeB',
        );
        assert.equal(mod.authenticate(tokenB).principal.kind, 'operator');
      } finally {
        fs.statSync = origStatSync;
      }

      // 3. Issue agent credential & environment in homeB and verify revocation isolation
      const credB = mod.agentCredential(empId);
      assert.ok(credB.file.startsWith(homeB));
      assert.notEqual(credB.token, credA.token);
      assert.deepEqual(mod.authenticate(credB.token).principal, { kind: 'agent', employeeId: empId });
      const envB = mod.agentEnvironment(empId);
      assert.equal(envB.AEXUS_BOT_HOME, homeB);
      assert.equal(envB.AEXUS_BOT_SOCKET, path.join(homeB, 'agents.sock'));
      assert.equal(envB.AEXUS_BOT_TOKEN_FILE, credB.file);
      assert.ok(envB.AEXUS_BOT_CLI.startsWith(path.join(homeB, 'cli', 'bin')));

      mod.removeAgentAccessData(empId);
      assert.equal(fs.existsSync(path.join(homeB, 'agent-access', empId)), false);
      // homeA credential remains untouched
      assert.equal(fs.existsSync(credA.file), true);
      console.log('TEST3_ACCESS_CACHE_OK');
    `
    const t3Res = await runFile(process.execPath, ['-e', t3Script], {
      env: cleanEnv,
      timeout: 15000,
    })
    assert.match(t3Res.stdout, /TEST3_ACCESS_CACHE_OK/)
    pass('Test 3 (R3-SEC-03): agent-access.ts invalidates cachedOperator across filePath switches (even with identical stat tuples) and isolates dynamic home credentials')
  }

  // ===========================================================================
  // Test 4 (R3-SEC-03): parseRemoteArguments normal parse + >2 MiB stdout/stderr cap + terminateTree
  // ===========================================================================
  {
    const fakePkgRoot = path.join(temp, 'fake-pkg-t4')
    fs.mkdirSync(path.join(fakePkgRoot, 'bin'), { recursive: true })
    fs.writeFileSync(
      path.join(fakePkgRoot, 'package.json'),
      JSON.stringify({ name: 'aexus-bot', version: '0.58.1' }),
    )
    const stdoutGrandchildPidFile = path.join(temp, 'stdout-flood-grandchild.pid')
    const stderrGrandchildPidFile = path.join(temp, 'stderr-flood-grandchild.pid')
    fs.writeFileSync(
      path.join(fakePkgRoot, 'bin', 'agents'),
      `#!${process.execPath}
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const mode = process.argv[2];
if (mode === 'stdout-flood') {
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(${JSON.stringify(stdoutGrandchildPidFile)}, String(sleeper.pid));
  const chunk = Buffer.alloc(256 * 1024, 0x41);
  for (let i = 0; i < 12; i++) process.stdout.write(chunk); // 3 MiB > 2 MiB
  setInterval(() => {}, 1000);
} else if (mode === 'stderr-flood') {
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(${JSON.stringify(stderrGrandchildPidFile)}, String(sleeper.pid));
  const chunk = Buffer.alloc(256 * 1024, 0x45);
  for (let i = 0; i < 12; i++) process.stderr.write(chunk); // 3 MiB > 2 MiB
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(JSON.stringify({ cmd: 'status', args: {} }) + '\\n');
}
`,
      { mode: 0o755 },
    )

    const cleanEnv = { ...process.env }
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith('AEXUS_BOT_')) delete cleanEnv[key]
    }
    cleanEnv.HOME = path.join(temp, 'fake-user-home-t4')
    fs.mkdirSync(cleanEnv.HOME, { recursive: true })

    const t4Script = `
      const assert = require('node:assert/strict');
      const mod = require(${JSON.stringify(bundleCjs)});
      (async () => {
        // 1. Real bin/agents normal parse
        process.env.AEXUS_BOT_PACKAGE_ROOT = ${JSON.stringify(root)};
        const parsed = await mod.parseRemoteArguments(['status']);
        assert.equal(parsed.cmd, 'status');
        await assert.rejects(() => mod.parseRemoteArguments('not-an-array'), /Invalid remote CLI arguments/);

        // 2. >2 MiB stdout & stderr flood via fixture package root
        process.env.AEXUS_BOT_PACKAGE_ROOT = ${JSON.stringify(fakePkgRoot)};
        const t0 = Date.now();
        await assert.rejects(
          () => mod.parseRemoteArguments(['stdout-flood']),
          /Remote CLI stdout exceeded 2 MiB limit/,
        );
        await assert.rejects(
          () => mod.parseRemoteArguments(['stderr-flood']),
          /Remote CLI stderr exceeded 2 MiB limit/,
        );
        assert.ok(Date.now() - t0 < 5000, 'Overflow termination must abort promptly without waiting for 10s timeout');
        console.log('TEST4_REMOTE_CAP_OK');
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `
    const t4Res = await runFile(process.execPath, ['-e', t4Script], {
      env: cleanEnv,
      timeout: 15000,
    })
    assert.match(t4Res.stdout, /TEST4_REMOTE_CAP_OK/)

    const stdoutGrandchildPid = Number(fs.readFileSync(stdoutGrandchildPidFile, 'utf8').trim())
    const stderrGrandchildPid = Number(fs.readFileSync(stderrGrandchildPidFile, 'utf8').trim())
    assert.equal(
      await waitForPidExit(stdoutGrandchildPid, 4000),
      true,
      'terminateTree(child, true) must reap grandchild process on stdout > 2 MiB overflow',
    )
    assert.equal(
      await waitForPidExit(stderrGrandchildPid, 4000),
      true,
      'terminateTree(child, true) must reap grandchild process on stderr > 2 MiB overflow',
    )

    // 4B. prepareRemoteAgentAccess dynamically resolves SOCKET_PATH & rotates gateway across AEXUS_BOT_HOME switches
    const shortGwRoot = fs.realpathSync(fs.mkdtempSync('/tmp/s06gw-'))
    try {
      const gwHomeA = path.join(shortGwRoot, 'a')
      const gwHomeB = path.join(shortGwRoot, 'b')
      const fakePyDir = path.join(temp, 'fake-py-t4b')
      const defaultRemoteAppHome = path.join(cleanEnv.HOME, '.aexus-bot')
      const remoteEmpCwd = path.join(temp, 'emp-remote-t4b')
      for (const dir of [gwHomeA, gwHomeB, fakePyDir, defaultRemoteAppHome, remoteEmpCwd]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      }
      const remoteEmpId = 'emp_r3_06_remote'
      fs.writeFileSync(
        path.join(defaultRemoteAppHome, 'sessions.json'),
        JSON.stringify(
          {
            sessions: [
              {
                id: remoteEmpId,
                title: 'Remote Gateway Dynamic Socket Probe',
                cwd: remoteEmpCwd,
                engine: 'codex',
                managementRole: 'employee',
                createdAt: Date.now(),
              },
            ],
          },
          null,
          2,
        ) + '\n',
      )

      const gatewayPortFile = path.join(shortGwRoot, 'gw-port.txt')
      const fakePy = path.join(fakePyDir, 'python3')
      fs.writeFileSync(
        fakePy,
        `#!${process.execPath}
const fs = require('node:fs');
const mode = process.argv[3];
if (mode === 'gateway') {
  const decoded = JSON.parse(Buffer.from(process.argv[4], 'base64url').toString('utf8'));
  fs.writeFileSync(${JSON.stringify(gatewayPortFile)}, String(decoded.port));
  process.stderr.write('Allocated port 45219\\n');
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (mode === 'access-bootstrap') {
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
} else {
  process.exit(0);
}
`,
        { mode: 0o755 },
      )

      const t4GatewayScript = `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const net = require('node:net');
        const path = require('node:path');
        assert.equal(process.env.AEXUS_BOT_HOME, undefined);
        const mod = require(${JSON.stringify(bundleCjs)});

        function startMockCoreUnixSocket(sockPath, label) {
          return new Promise((resolve, reject) => {
            const srv = net.createServer((sock) => {
              let buf = '';
              sock.setEncoding('utf8');
              sock.on('data', (chunk) => {
                buf += chunk;
                const nl = buf.indexOf('\\n');
                if (nl !== -1) {
                  const req = JSON.parse(buf.slice(0, nl));
                  buf = buf.slice(nl + 1);
                  sock.write(JSON.stringify({ ok: true, home: label, cmd: req.cmd }) + '\\n');
                }
              });
            });
            srv.once('error', reject);
            srv.listen(sockPath, () => resolve(srv));
          });
        }

        function queryGateway(port, payload) {
          return new Promise((resolve, reject) => {
            const client = net.connect(port, '127.0.0.1', () => {
              client.write(JSON.stringify(payload) + '\\n');
            });
            let buf = '';
            client.setEncoding('utf8');
            client.once('error', reject);
            client.on('data', (chunk) => {
              buf += chunk;
              const nl = buf.indexOf('\\n');
              if (nl !== -1) {
                const parsed = JSON.parse(buf.slice(0, nl));
                client.destroy();
                resolve(parsed);
              }
            });
          });
        }

        (async () => {
          process.env.AEXUS_BOT_PACKAGE_ROOT = ${JSON.stringify(root)};
          const empId = ${JSON.stringify(remoteEmpId)};
          const homeA = ${JSON.stringify(gwHomeA)};
          const homeB = ${JSON.stringify(gwHomeB)};
          const sockA = await startMockCoreUnixSocket(path.join(homeA, 'agents.sock'), 'A');
          const sockB = await startMockCoreUnixSocket(path.join(homeB, 'agents.sock'), 'B');
          const target = {
            hostId: 'h_r3_06',
            host: '127.0.0.1',
            port: 22,
            user: 'tester',
            os: 'linux',
            authType: 'agent',
            directory: '/tmp/remote-r3-06',
          };

          try {
            process.env.AEXUS_BOT_HOME = homeA;
            await mod.prepareRemoteAgentAccess(empId, target);
            const portA = Number(fs.readFileSync(${JSON.stringify(gatewayPortFile)}, 'utf8').trim());
            const tokenA = mod.agentCredential(empId).token;
            const resA = await queryGateway(portA, { auth: tokenA, argv: ['status'] });
            assert.deepEqual(resA, { ok: true, home: 'A', cmd: 'status' });

            // Switch AEXUS_BOT_HOME in-process to homeB -> must re-bootstrap gateway & forward to homeB/agents.sock
            process.env.AEXUS_BOT_HOME = homeB;
            await mod.prepareRemoteAgentAccess(empId, target);
            const portB = Number(fs.readFileSync(${JSON.stringify(gatewayPortFile)}, 'utf8').trim());
            assert.notEqual(portB, portA, 'Switching AEXUS_BOT_HOME must replace cached gateway');
            const tokenB = mod.agentCredential(empId).token;
            const rejectStale = await queryGateway(portB, { auth: tokenA, argv: ['status'] });
            assert.equal(rejectStale.ok, false);
            const resB = await queryGateway(portB, { auth: tokenB, argv: ['status'] });
            assert.deepEqual(resB, { ok: true, home: 'B', cmd: 'status' });
          } finally {
            mod.closeRemoteAgentAccess(empId);
            await new Promise((r) => sockA.close(() => r()));
            await new Promise((r) => sockB.close(() => r()));
          }
          console.log('TEST4B_REMOTE_GATEWAY_DYNAMIC_SOCKET_OK');
        })().catch((err) => {
          console.error(err);
          process.exit(1);
        });
      `
      const t4bRes = await runFile(process.execPath, ['-e', t4GatewayScript], {
        env: { ...cleanEnv, PATH: `${fakePyDir}${path.delimiter}${cleanEnv.PATH || ''}` },
        timeout: 15000,
      })
      assert.match(t4bRes.stdout, /TEST4B_REMOTE_GATEWAY_DYNAMIC_SOCKET_OK/)
    } finally {
      fs.rmSync(shortGwRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
    pass('Test 4 (R3-SEC-03): parseRemoteArguments enforces 2 MiB stdout/stderr caps + terminateTree, and prepareRemoteAgentAccess dynamically resolves SOCKET_PATH across home switches')
  }

  // ===========================================================================
  // Test 5: Zero readStore() calls, zero static APP_HOME/SOCKET_PATH imports, & frozen public API surface
  // ===========================================================================
  {
    const seat06Files = [
      'src/main/agent-process-isolation.ts',
      'src/main/agent-access.ts',
      'src/main/remote-agent-access.ts',
    ]
    for (const rel of seat06Files) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8')
      assert.equal(
        src.match(/\breadStore\s*\(/g),
        null,
        `${rel} must contain 0 mutable readStore() calls`,
      )
      assert.equal(
        /\bimport\s*\{[^}]*\b(APP_HOME|SOCKET_PATH)\b[^}]*\}/.test(src),
        false,
        `${rel} must not bind static module-load APP_HOME or SOCKET_PATH imports`,
      )
    }

    const exportCheck = await runFile(
      process.execPath,
      [
        '-e',
        `
        const assert = require('node:assert/strict');
        const mod = require(${JSON.stringify(bundleCjs)});
        for (const fn of [
          'employeeProcessOptions',
          'spawnEmployeeProcess',
          'initializeAccessChannel',
          'authenticate',
          'credentialActive',
          'agentCredential',
          'revokeAgentCredential',
          'removeAgentAccessData',
          'agentEnvironment',
          'remoteAgentBin',
          'closeRemoteAgentAccess',
          'verifyGatewayToken',
          'parseRemoteArguments',
          'prepareRemoteAgentAccess',
          'prepareRemoteEmployeeDocuments',
        ]) {
          assert.equal(typeof mod[fn], 'function', 'Missing frozen export: ' + fn);
        }
        console.log('TEST5_HYGIENE_OK');
        `,
      ],
      {
        env: { ...process.env, HOME: path.join(temp, 'fake-user-home-t4'), AEXUS_BOT_PACKAGE_ROOT: root },
        timeout: 10000,
      },
    )
    assert.match(exportCheck.stdout, /TEST5_HYGIENE_OK/)
    pass('Test 5: 0 readStore() calls, 0 static APP_HOME/SOCKET_PATH imports, and all 15 frozen Seat 06 exports verified')
  }

  console.log(`\nALL ${checks.length} SEAT-06 ROUND-3 ISOLATION & ACCESS CHECKS PASSED`)
} finally {
  if (coreFixture) {
    await coreFixture.close().catch(() => {})
  }
  if (shortHome) {
    fs.rmSync(shortHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
