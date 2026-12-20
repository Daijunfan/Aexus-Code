// Round 4 Seat 03 regression suite (R4-SEC-04):
// Verifies macOS sandbox-exec centralRootReal read-denial hardening for isolated build employees:
// 1. employeeProcessOptions(empA.id) includes centralRoot & centralRootReal in deniedReadPaths
//    ((require-not (subpath ...))) while keeping (allow file-read* (subpath "<empA cwdReal>")) immediately after.
// 2. Real /usr/bin/sandbox-exec allows reading/executing own cwd files (including realpathSync & CJS module load)
//    while blocking sibling employee workspaces, group folders, and centralRoot directory listing with EPERM/EACCES.
// 3. Guards tampered cwd === centralRoot and resolves canonical ancestor symlinks even before centralRoot exists.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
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

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r4-03-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')
const shortRoot = fs.mkdtempSync('/tmp/s03r4-') // Deliberately un-realpathed (/tmp -> /private/tmp on macOS)

let coreFixture = null

try {
  const bundleCjs = path.join(temp, 'seat-r4-03-bundle.cjs')
  await build({
    stdin: {
      contents: `
        export { employeeProcessOptions, spawnEmployeeProcess } from './src/main/agent-process-isolation'
        export { centralizedWorkspacesRoot } from './src/main/workspaces'
        export { readStoreReadOnly } from './src/main/store'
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

  const daemonCjs = path.join(temp, 'daemon-r4-03.cjs')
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

  const isolatedUserHome = path.join(temp, 'user-home')
  const shortAppHome = path.join(fs.realpathSync(shortRoot), 'home')
  // Use /tmp/s03r4-.../workspaces (symlinked via /tmp -> /private/tmp on macOS) to exercise both path.resolve & canonical!
  const symlinkedWorkspacesRoot = path.join(shortRoot, 'workspaces')
  fs.mkdirSync(isolatedUserHome, { recursive: true, mode: 0o700 })
  fs.mkdirSync(shortAppHome, { recursive: true, mode: 0o700 })
  fs.mkdirSync(symlinkedWorkspacesRoot, { recursive: true, mode: 0o700 })
  const centralRootResolved = path.resolve(symlinkedWorkspacesRoot)
  const centralRootReal = fs.realpathSync(symlinkedWorkspacesRoot)

  coreFixture = await fixtureCore(
    {
      HOME: isolatedUserHome,
      USERPROFILE: isolatedUserHome,
      AEXUS_BOT_HOME: shortAppHome,
      AEXUS_BOT_EMPLOYEE_WORKSPACES: symlinkedWorkspacesRoot,
    },
    daemonCjs,
  )

  const createEmp = async (title, permissionMode = 'bypassPermissions') => {
    const res = await coreFixture.request(null, 'card.create', {
      title,
      engine: 'codex',
      model: 'gpt-6-luna',
      effort: 'low',
      permissionMode,
      accessMode: 'isolated',
    })
    assert.equal(res.ok, true, `card.create(${title}) failed: ${res.error}`)
    await coreFixture.ready(res.data.id)
    return res.data
  }

  const empA = await createEmp('Seat03R4 Isolated Build Alice', 'bypassPermissions')
  const empB = await createEmp('Seat03R4 Isolated Build Bob', 'bypassPermissions')

  const empACwdReal = fs.realpathSync(empA.cwd)
  const empBCwdReal = fs.realpathSync(empB.cwd)
  assert.notEqual(empACwdReal, empBCwdReal)
  assert.equal(empACwdReal.startsWith(centralRootReal + path.sep), true)
  assert.equal(empBCwdReal.startsWith(centralRootReal + path.sep), true)

  fs.writeFileSync(path.join(empA.cwd, 'own.txt'), 'alice-own-data-r4-03')
  fs.mkdirSync(path.join(empA.cwd, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(empA.cwd, 'nested', 'deep.txt'), 'alice-nested-ok')
  fs.writeFileSync(
    path.join(empA.cwd, 'local-helper.cjs'),
    'module.exports = { tag: "loaded-from-own-cwd" };\n',
  )

  fs.writeFileSync(path.join(empB.cwd, 'sibling-secret.txt'), 'TOP-SECRET-BOB-WORKSPACE')
  const groupSecretDir = path.join(centralRootReal, 'groups', 'grp-confidential')
  fs.mkdirSync(groupSecretDir, { recursive: true })
  fs.writeFileSync(path.join(groupSecretDir, 'group-secret.txt'), 'TOP-SECRET-GROUP-WORKSPACE')

  // ===========================================================================
  // Test 1: Profile generation verifies centralRoot & centralRootReal in (require-not (subpath ...))
  // and (allow file-read* (subpath "<empA cwdReal>")) immediately following.
  // ===========================================================================
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    const profileCheckScript = `
      const assert = require('node:assert/strict');
      const mod = require(${JSON.stringify(bundleCjs)});
      const optA = mod.employeeProcessOptions(${JSON.stringify(empA.id)});
      assert.equal(typeof optA.profile, 'string');
      const lines = optA.profile.split('\\n').map((l) => l.trim()).filter(Boolean);

      const readDenyIdx = lines.findIndex((l) => l.startsWith('(allow file-read* (require-all '));
      assert.ok(readDenyIdx >= 0, 'Missing (allow file-read* (require-all ...)) rule');
      const readDenyLine = lines[readDenyIdx];

      const expectedRealDeny = '(require-not (subpath ' + JSON.stringify(${JSON.stringify(centralRootReal)}) + '))';
      const expectedResolvedDeny = '(require-not (subpath ' + JSON.stringify(${JSON.stringify(centralRootResolved)}) + '))';
      assert.equal(
        readDenyLine.includes(expectedRealDeny),
        true,
        'file-read* deny list must contain centralRootReal: ' + expectedRealDeny,
      );
      assert.equal(
        readDenyLine.includes(expectedResolvedDeny),
        true,
        'file-read* deny list must contain resolved centralRoot: ' + expectedResolvedDeny,
      );

      const expectedOwnAllow = '(allow file-read* (subpath ' + JSON.stringify(${JSON.stringify(empACwdReal)}) + '))';
      assert.equal(
        lines[readDenyIdx + 1],
        expectedOwnAllow,
        'Employee own cwdReal allow rule must immediately follow deny-all-deniedReadPaths allow rule',
      );
      assert.equal(
        optA.profile.includes(JSON.stringify(${JSON.stringify(empBCwdReal)})),
        false,
        'Profile for empA must never reference sibling empB cwd',
      );
      process.stdout.write(JSON.stringify({ profile: optA.profile, env: optA.env }));
    `
    const pRes = await runFile(process.execPath, ['-e', profileCheckScript], {
      env: { ...coreFixture.env, AEXUS_BOT_PACKAGE_ROOT: root },
      timeout: 15000,
    })
    const { profile: empAProfile, env: empAEnv } = JSON.parse(pRes.stdout)
    pass('Test 1 (R4-SEC-04): employeeProcessOptions generates SBPL profile with centralRootReal in (require-not (subpath ...)) and immediate own-cwdReal re-allow')

    // =========================================================================
    // Test 2A: Direct /usr/bin/sandbox-exec -p <profile> node -e ... empirical check
    // =========================================================================
    const directProbe = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');

      const assertDenied = (label, fn) => {
        let threw = false;
        try {
          fn();
        } catch (err) {
          threw = true;
          assert.ok(
            err && (err.code === 'EPERM' || err.code === 'EACCES'),
            label + ': expected EPERM/EACCES, got ' + (err && (err.code || err.message)),
          );
        }
        assert.equal(threw, true, label + ': unexpectedly succeeded inside sandbox-exec!');
      };

      // 1. Own workspace read, nested read, realpathSync, readdirSync, write & CJS require succeed
      assert.equal(fs.readFileSync(${JSON.stringify(path.join(empA.cwd, 'own.txt'))}, 'utf8'), 'alice-own-data-r4-03');
      assert.equal(fs.readFileSync(${JSON.stringify(path.join(empACwdReal, 'nested', 'deep.txt'))}, 'utf8'), 'alice-nested-ok');
      assert.equal(
        fs.realpathSync(${JSON.stringify(path.join(empA.cwd, 'own.txt'))}),
        ${JSON.stringify(path.join(empACwdReal, 'own.txt'))},
      );
      assert.ok(fs.readdirSync(${JSON.stringify(empACwdReal)}).includes('own.txt'));
      const helper = require(${JSON.stringify(path.join(empACwdReal, 'local-helper.cjs'))});
      assert.equal(helper.tag, 'loaded-from-own-cwd');
      fs.writeFileSync(${JSON.stringify(path.join(empACwdReal, 'sandbox-written.txt'))}, 'written-ok');
      assert.equal(fs.readFileSync(${JSON.stringify(path.join(empACwdReal, 'sandbox-written.txt'))}, 'utf8'), 'written-ok');

      // 2. Sibling employee workspace & shared centralRoot containers are strictly unreadable (EPERM/EACCES)
      assertDenied('read sibling-secret.txt (canonical)', () =>
        fs.readFileSync(${JSON.stringify(path.join(empBCwdReal, 'sibling-secret.txt'))}, 'utf8'),
      );
      assertDenied('read sibling-secret.txt (via /tmp symlink)', () =>
        fs.readFileSync(${JSON.stringify(path.join(symlinkedWorkspacesRoot, path.basename(empBCwdReal), 'sibling-secret.txt'))}, 'utf8'),
      );
      assertDenied('stat sibling-secret.txt', () =>
        fs.statSync(${JSON.stringify(path.join(empBCwdReal, 'sibling-secret.txt'))}),
      );
      assertDenied('readdir sibling workspace', () =>
        fs.readdirSync(${JSON.stringify(empBCwdReal)}),
      );
      assertDenied('readdir centralRootReal', () =>
        fs.readdirSync(${JSON.stringify(centralRootReal)}),
      );
      assertDenied('read group workspace secret under centralRootReal', () =>
        fs.readFileSync(${JSON.stringify(path.join(groupSecretDir, 'group-secret.txt'))}, 'utf8'),
      );
      assertDenied('write into sibling workspace', () =>
        fs.writeFileSync(${JSON.stringify(path.join(empBCwdReal, 'pwn.txt'))}, 'nope'),
      );
      console.log('DIRECT_SANDBOX_EXEC_OK');
    `
    const directOut = await runFile(
      '/usr/bin/sandbox-exec',
      ['-p', empAProfile, process.execPath, '-e', directProbe],
      {
        cwd: empACwdReal,
        env: { ...coreFixture.env, ...empAEnv },
        timeout: 15000,
      },
    )
    assert.match(directOut.stdout, /DIRECT_SANDBOX_EXEC_OK/)
    pass('Test 2A (R4-SEC-04): /usr/bin/sandbox-exec -p <profile> allows own-cwd read/realpath/require/write and blocks sibling & centralRoot reads with EPERM/EACCES')

    // =========================================================================
    // Test 2B: Executing a script file directly inside empA.cwd via spawnEmployeeProcess + CLI auth whoami
    // =========================================================================
    const inCwdScriptPath = path.join(empACwdReal, 'run-in-cwd.cjs')
    fs.writeFileSync(
      inCwdScriptPath,
      `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { execFileSync } = require('node:child_process');

      assert.equal(fs.readFileSync(path.join(__dirname, 'own.txt'), 'utf8'), 'alice-own-data-r4-03');
      assert.throws(
        () => fs.readFileSync(${JSON.stringify(path.join(empBCwdReal, 'sibling-secret.txt'))}, 'utf8'),
        (err) => err && (err.code === 'EPERM' || err.code === 'EACCES'),
      );
      const who = JSON.parse(
        execFileSync(process.execPath, [${JSON.stringify(path.join(root, 'bin/agents'))}, 'auth', 'whoami', '--json'], {
          encoding: 'utf8',
        }),
      );
      assert.equal(who.ok, true);
      assert.equal(who.data.principal.employeeId, ${JSON.stringify(empA.id)});
      console.log('SPAWN_EMPLOYEE_IN_CWD_OK');
      `,
    )
    const spawnRunner = `
      const mod = require(${JSON.stringify(bundleCjs)});
      const child = mod.spawnEmployeeProcess(
        ${JSON.stringify(empA.id)},
        ${JSON.stringify(process.execPath)},
        [${JSON.stringify(inCwdScriptPath)}],
        { env: process.env, cwd: ${JSON.stringify(empACwdReal)} },
      );
      child.stdout.pipe(process.stdout);
      child.stderr.pipe(process.stderr);
      child.on('close', (code) => process.exit(code ?? 1));
    `
    const spawnOut = await runFile(process.execPath, ['-e', spawnRunner], {
      env: { ...coreFixture.env, AEXUS_BOT_PACKAGE_ROOT: root },
      timeout: 15000,
    })
    assert.match(spawnOut.stdout, /SPAWN_EMPLOYEE_IN_CWD_OK/)
    pass('Test 2B (R4-SEC-04): spawnEmployeeProcess executes entry script inside empA.cwd, preserves CLI socket auth, and denies sibling workspace reads')

    // =========================================================================
    // Test 3: Guard against tampered cwd === centralRoot & symlinked uncreated centralRoot TOCTOU
    // =========================================================================
    await coreFixture.close()
    coreFixture = null

    const unitAppHome = path.join(fs.realpathSync(shortRoot), 'unit-home')
    const externalEmpCwd = path.join(temp, 'external-bound-emp')
    const lateSymlinkCentral = path.join(shortRoot, 'late-created-workspaces') // Does NOT exist yet!
    const lateCanonicalCentral = path.join(fs.realpathSync(shortRoot), 'late-created-workspaces')
    fs.mkdirSync(unitAppHome, { recursive: true, mode: 0o700 })
    fs.mkdirSync(externalEmpCwd, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(externalEmpCwd, 'ext-own.txt'), 'external-own-ok')

    fs.writeFileSync(
      path.join(unitAppHome, 'sessions.json'),
      JSON.stringify(
        {
          sessions: [
            {
              id: 'emp_tampered_root',
              title: 'Tampered Root Cwd Employee',
              cwd: centralRootReal,
              engine: 'codex',
              permissionMode: 'default',
              accessMode: 'isolated',
              managementRole: 'employee',
              createdAt: Date.now(),
            },
            {
              id: 'emp_external_bound',
              title: 'External Bound Isolated Employee',
              cwd: externalEmpCwd,
              engine: 'codex',
              permissionMode: 'default',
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

    const edgeScript = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { execFileSync } = require('node:child_process');
      const mod = require(${JSON.stringify(bundleCjs)});

      // 3a. Tampered cwd === centralRoot must be rejected before generating a profile
      process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = ${JSON.stringify(symlinkedWorkspacesRoot)};
      assert.throws(
        () => mod.employeeProcessOptions('emp_tampered_root'),
        /Strict employees must use a dedicated workspace subdirectory/,
      );

      // 3b. Uncreated symlinked centralRoot (/tmp/.../late-created-workspaces) resolves canonical /private/tmp/...
      process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = ${JSON.stringify(lateSymlinkCentral)};
      assert.equal(fs.existsSync(${JSON.stringify(lateSymlinkCentral)}), false);
      const extOpt = mod.employeeProcessOptions('emp_external_bound');
      assert.equal(
        extOpt.profile.includes('(require-not (subpath ' + JSON.stringify(${JSON.stringify(lateCanonicalCentral)}) + '))'),
        true,
        'Uncreated centralRoot under /tmp must still record canonical /private/tmp subpath in deniedReadPaths',
      );

      // Now materialize lateSymlinkCentral + sibling secret AFTER profile generation and verify sandbox-exec blocks it!
      const lateSibling = path.join(${JSON.stringify(lateSymlinkCentral)}, 'emp-late', 'secret.txt');
      fs.mkdirSync(path.dirname(lateSibling), { recursive: true });
      fs.writeFileSync(lateSibling, 'late-secret');

      const out = execFileSync(
        '/usr/bin/sandbox-exec',
        [
          '-p',
          extOpt.profile,
          process.execPath,
          '-e',
          'const assert = require("node:assert/strict"); const fs = require("node:fs"); ' +
          'assert.equal(fs.readFileSync(' + JSON.stringify(path.join(${JSON.stringify(externalEmpCwd)}, 'ext-own.txt')) + ', "utf8"), "external-own-ok"); ' +
          'assert.throws(() => fs.readFileSync(' + JSON.stringify(lateSibling) + ', "utf8"), (e) => e && (e.code === "EPERM" || e.code === "EACCES")); ' +
          'console.log("EDGE_SANDBOX_OK");',
        ],
        { cwd: ${JSON.stringify(externalEmpCwd)}, encoding: 'utf8' },
      );
      assert.match(out, /EDGE_SANDBOX_OK/);

      // 3c. Custom store.preferences.employeeWorkspacesRoot is also honored in deniedReadPaths
      const customPrefRoot = path.join(${JSON.stringify(temp)}, 'custom-pref-workspaces');
      const customPrefSibling = path.join(customPrefRoot, 'emp-pref-sib', 'pref-secret.txt');
      fs.mkdirSync(path.dirname(customPrefSibling), { recursive: true });
      fs.writeFileSync(customPrefSibling, 'pref-secret-data');
      const sessionsFile = path.join(${JSON.stringify(unitAppHome)}, 'sessions.json');
      const parsedStore = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
      parsedStore.preferences = { ...(parsedStore.preferences || {}), employeeWorkspacesRoot: customPrefRoot };
      fs.writeFileSync(sessionsFile, JSON.stringify(parsedStore, null, 2) + '\\n');

      const prefOpt = mod.employeeProcessOptions('emp_external_bound');
      const customPrefReal = fs.realpathSync(customPrefRoot);
      assert.equal(
        prefOpt.profile.includes('(require-not (subpath ' + JSON.stringify(customPrefReal) + '))'),
        true,
        'preferences.employeeWorkspacesRoot must be included in deniedReadPaths',
      );
      const prefOut = execFileSync(
        '/usr/bin/sandbox-exec',
        [
          '-p',
          prefOpt.profile,
          process.execPath,
          '-e',
          'const assert = require("node:assert/strict"); const fs = require("node:fs"); ' +
          'assert.throws(() => fs.readFileSync(' + JSON.stringify(customPrefSibling) + ', "utf8"), (e) => e && (e.code === "EPERM" || e.code === "EACCES")); ' +
          'assert.throws(() => fs.writeFileSync(' + JSON.stringify(path.join(${JSON.stringify(externalEmpCwd)}, 'ro-blocked.txt')) + ', "x"), (e) => e && (e.code === "EPERM" || e.code === "EACCES")); ' +
          'console.log("PREF_ROOT_SANDBOX_OK");',
        ],
        { cwd: ${JSON.stringify(externalEmpCwd)}, encoding: 'utf8' },
      );
      assert.match(prefOut, /PREF_ROOT_SANDBOX_OK/);
      console.log('TEST3_EDGES_OK');
    `
    const edgeOut = await runFile(process.execPath, ['-e', edgeScript], {
      env: {
        ...process.env,
        HOME: isolatedUserHome,
        USERPROFILE: isolatedUserHome,
        AEXUS_BOT_HOME: unitAppHome,
        AEXUS_BOT_PACKAGE_ROOT: root,
        CODEX_HOME: path.join(temp, 'unit-codex'),
        CLAUDE_CONFIG_DIR: path.join(temp, 'unit-claude'),
      },
      timeout: 15000,
    })
    assert.match(edgeOut.stdout, /TEST3_EDGES_OK/)
    pass('Test 3 (R4-SEC-04): rejects tampered cwd === centralRoot and blocks late-created centralRoot workspaces under symlinked /tmp')
  } else {
    console.log('SKIP macOS /usr/bin/sandbox-exec checks on non-darwin platform')
  }

  console.log(`\nALL ${checks.length} SEAT-R4-03 SANDBOX CENTRAL-ROOT CHECKS PASSED`)
} finally {
  if (coreFixture) await coreFixture.close()
  fs.rmSync(shortRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
